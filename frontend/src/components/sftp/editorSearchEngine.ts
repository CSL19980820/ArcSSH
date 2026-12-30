import { invertedEffects, isolateHistory } from '@codemirror/commands'
import {
  EditorSelection,
  RangeSetBuilder,
  StateEffect,
  StateField,
  type ChangeDesc,
  type EditorState,
  type Extension,
  type TransactionSpec
} from '@codemirror/state'
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate } from '@codemirror/view'

/** 查找结果默认最大收集条数，超出后截断计数并标记 truncated */
export const DEFAULT_MAX_SEARCH_MATCHES = 5000

/** 替换全部时单次最大安全处理条数上限 */
const MAX_REPLACE_ALL_MATCHES = 500_000

/** 行摘录预览最大长度 */
const DEFAULT_LINE_PREVIEW_MAX_CHARS = 240

export interface EditorSearchOptions {
  query: string
  isRegex?: boolean
  caseSensitive?: boolean
  wholeWord?: boolean
  preserveCase?: boolean
  inSelectionOnly?: boolean
}

// 同一份不可变文档上连续输入查询时，只在首次需要忽略大小写时转换全文。
export function indexEditorText(text: string) {
  let lower: string | undefined
  return {
    text,
    get lowerText() {
      return lower ??= text.toLowerCase()
    }
  }
}

type SearchInput = string | ReturnType<typeof indexEditorText>

export interface SearchTextRange {
  from: number
  to: number
}

export interface EditorSearchMatch extends SearchTextRange {
  /** 正则匹配到的捕获组（$1, $2, ...），仅正则有捕获组时填充 */
  groups?: (string | undefined)[]
  /** 正则匹配到的具名捕获组 */
  namedGroups?: Record<string, string | undefined>
}

export interface EditorSearchResult {
  matches: EditorSearchMatch[]
  total: number
  truncated: boolean
  error: string | null
}

export interface SearchExecutionOptions {
  /** 选区范围（当 options.inSelectionOnly 为真时生效） */
  selection?: SearchTextRange | readonly SearchTextRange[] | null
  /** 最多收集的匹配数量，默认 DEFAULT_MAX_SEARCH_MATCHES (5000) */
  maxMatches?: number
}

export interface EditorSearchChange {
  from: number
  to: number
  insert: string
}

export interface EditorReplaceAllResult {
  text: string
  replacedCount: number
  changes: EditorSearchChange[]
  error: string | null
}

export interface PositionedSearchMatch extends EditorSearchMatch {
  /** 1-based 行号 */
  line: number
  /** 1-based 列号 */
  col: number
  /** 所在行内容片段（超长行自动裁剪） */
  lineText: string
}

export interface PositionedSearchResult {
  matches: PositionedSearchMatch[]
  total: number
  truncated: boolean
  error: string | null
}

export interface HighlightTextSegment {
  text: string
  isMatch: boolean
  isActive: boolean
  matchIndex: number
}

const LETTER_UPPER_RE = /[A-Z]/
const LETTER_LOWER_RE = /[a-z]/
const FIRST_LETTER_RE = /[A-Za-z]/
// 纯中文、数字、表情等无需转换全文。单独的代理项仍可能匹配到有大小写的字符的一半。
const NEEDS_CASE_FOLD = /[\p{Cased}\p{Surrogate}]/u

function isWordChar(code: number): boolean {
  // 全词沿用 [A-Za-z0-9_] 边界，避免对每个匹配的四个字符各执行一次正则。
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || code === 95
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function formatRegexError(err: unknown): string {
  if (!(err instanceof Error)) return '正则表达式语法无效'
  const raw = err.message.replace(/^Invalid regular expression:\s*/i, '').trim()
  return raw ? `正则表达式无效：${raw}` : '正则表达式语法无效'
}

/**
 * 安全编译查找正则，语法错误时不抛出异常而是返回结构化 error 文案。
 */
export function compileSearchRegex(
  pattern: string,
  caseSensitive = false
): { regex: RegExp | null; error: string | null } {
  if (!pattern) return { regex: null, error: null }
  try {
    const flags = caseSensitive ? 'gm' : 'gmi'
    return { regex: new RegExp(pattern, flags), error: null }
  } catch (err) {
    return { regex: null, error: formatRegexError(err) }
  }
}

/**
 * 校验给定匹配区间是否满足全词边界：
 * 若匹配首字符为词字符，则其前一位必须不是词字符；
 * 若匹配尾字符为词字符，则其后一位必须不是词字符。
 */
export function isWordBoundaryMatch(text: string, from: number, to: number): boolean {
  if (from >= to) return false
  return !(from > 0 && isWordChar(text.charCodeAt(from - 1)) && isWordChar(text.charCodeAt(from)))
    && !(to < text.length && isWordChar(text.charCodeAt(to)) && isWordChar(text.charCodeAt(to - 1)))
}

/**
 * 将单个或一组选区规范化为有序、互不重叠且钳位到 [0, textLength] 的非空区间列表。
 */
export function normalizeSelectionRanges(
  selection: SearchTextRange | readonly SearchTextRange[] | null | undefined,
  textLength: number
): SearchTextRange[] {
  if (!selection) return []
  const rawList = Array.isArray(selection) ? selection : [selection]
  const valid: SearchTextRange[] = []
  for (const item of rawList) {
    if (!item) continue
    const from = Math.max(0, Math.min(textLength, Math.min(item.from, item.to)))
    const to = Math.max(0, Math.min(textLength, Math.max(item.from, item.to)))
    if (to > from) {
      valid.push({ from, to })
    }
  }
  if (valid.length <= 1) return valid
  valid.sort((a, b) => a.from - b.from || a.to - b.to)
  const merged: SearchTextRange[] = [valid[0]]
  for (let i = 1; i < valid.length; i += 1) {
    const prev = merged[merged.length - 1]
    const cur = valid[i]
    if (cur.from <= prev.to) {
      prev.to = Math.max(prev.to, cur.to)
    } else {
      merged.push(cur)
    }
  }
  return merged
}

/**
 * 推进零长度匹配游标，避免正则匹配空串（如 `^`、`a*`）时陷入死循环，并兼容 UTF-16 代理对。
 */
function advancePastZeroLength(text: string, index: number): number {
  if (index >= text.length) return text.length + 1
  const code = text.charCodeAt(index)
  if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
    const nextCode = text.charCodeAt(index + 1)
    if (nextCode >= 0xdc00 && nextCode <= 0xdfff) {
      return index + 2
    }
  }
  return index + 1
}

function resolveSearchRanges(
  textLength: number,
  options: EditorSearchOptions,
  selection: SearchTextRange | readonly SearchTextRange[] | null | undefined
): SearchTextRange[] {
  if (!options.inSelectionOnly) {
    return textLength > 0 ? [{ from: 0, to: textLength }] : []
  }
  return normalizeSelectionRanges(selection, textLength)
}

const MATCH_PAGE_SIZE = 512
const RUN_PROBE_INTERVAL = 128
type MatchVisitor = (from: number, to: number, raw?: RegExpExecArray) => boolean
// 计数时直接写页索引，只有预览、替换及页内取值才逐项回调。
interface MatchIndex {
  total: number
  starts: number[]
  first: EditorSearchMatch[]
}
type MatchScanner = (start: number, target: MatchVisitor | MatchIndex) => void

function recordMatch(target: MatchVisitor | MatchIndex, from: number, to: number, raw?: RegExpExecArray): boolean {
  if (typeof target === 'function') return target(from, to, raw)
  const index = target.total++
  if (index % MATCH_PAGE_SIZE === 0) target.starts.push(from)
  if (index < MATCH_PAGE_SIZE) target.first.push(collectMatch(from, to, raw))
  return true
}

function recordRun(index: MatchIndex, from: number, stride: number, count: number, length: number) {
  const firstPageStart = (MATCH_PAGE_SIZE - index.total % MATCH_PAGE_SIZE) % MATCH_PAGE_SIZE
  for (let i = firstPageStart; i < count; i += MATCH_PAGE_SIZE) index.starts.push(from + i * stride)
  for (let i = 0; i < count && index.first.length < MATCH_PAGE_SIZE; i++) {
    const start = from + i * stride
    index.first.push({ from: start, to: start + length })
  }
  index.total += count
}

// 搜索、跳转和替换共用相同的扫描顺序。恢复扫描时只改变起点，正则前后文仍为原文。
function createMatchScanner(
  input: SearchInput,
  options: EditorSearchOptions,
  selection?: SearchExecutionOptions['selection']
): { scan: MatchScanner; error: string | null } {
  const text = typeof input === 'string' ? input : input.text
  const { query, caseSensitive, wholeWord } = options
  const empty = () => {}
  if (!query) return { scan: empty, error: null }
  const ranges = resolveSearchRanges(text.length, options, selection)
  if (!ranges.length && !options.isRegex) return { scan: empty, error: null }
  let haystack = text
  let needle = query
  if (!options.isRegex && !caseSensitive && NEEDS_CASE_FOLD.test(query)) {
    haystack = typeof input === 'string' ? text.toLowerCase() : input.lowerText
    needle = query.toLowerCase()
  }
  // 个别字符转为小写后长度改变，必须在原文中确定偏移。
  if (options.isRegex || haystack.length !== text.length || needle.length !== query.length) {
    const { regex, error } = compileSearchRegex(options.isRegex ? query : escapeRegExp(query), caseSensitive)
    if (!regex) return { scan: empty, error }
    const scan: MatchScanner = (start, target) => {
      for (const range of ranges) {
        if (range.to < start) continue
        regex.lastIndex = Math.max(start, range.from)
        while (regex.lastIndex <= range.to) {
          const raw = regex.exec(text)
          // 正则必须在原文中执行以保留断言。已确认没有匹配的后续选区无需再扫。
          if (!raw) return
          if (raw.index > range.to) {
            start = raw.index
            break
          }
          const from = raw.index
          const to = regex.lastIndex
          if (from === to) {
            regex.lastIndex = advancePastZeroLength(text, from)
          } else if (to > range.to) {
            regex.lastIndex = advancePastZeroLength(text, from)
            continue
          }
          if (wholeWord && !isWordBoundaryMatch(text, from, to)) continue
          if (!recordMatch(target, from, to, raw)) return
        }
      }
    }
    return { scan, error: null }
  }

  if (options.inSelectionOnly) haystack = haystack.slice(0, ranges[ranges.length - 1].to)
  const scan: MatchScanner = (start, target) => {
    for (const range of ranges) {
      let pos = Math.max(start, range.from)
      let untilProbe = RUN_PROBE_INTERVAL
      while (pos + needle.length <= range.to) {
        const found = haystack.indexOf(needle, pos)
        if (found === -1) return
        if (found + needle.length > range.to) {
          start = found
          break
        }
        const stride = found + needle.length - pos
        pos = found + needle.length
        if (wholeWord && !isWordBoundaryMatch(text, found, pos)) continue
        // 普通日志每扫描 128 项才试一次。已证实为长重复段时，下一项就检查余下的尾段。
        // 从上次扫描的起点到这次命中的末尾（含间隔）完整重复，才能跳过同样多的
        // 非重叠命中。全词需查相邻字符，预览和页内取值需逐项返回，均不跳过。
        if (typeof target !== 'function' && !wholeWord && --untilProbe === 0) {
          let count = 1
          for (let size = stride; pos + size <= range.to; size *= 2) {
            if (haystack.slice(pos - size, pos) !== haystack.slice(pos, pos + size)) break
            pos += size
            count *= 2
          }
          untilProbe = count >= RUN_PROBE_INTERVAL ? 1 : RUN_PROBE_INTERVAL
          if (count > 1) {
            recordRun(target, found, stride, count, needle.length)
            continue
          }
        }
        if (!recordMatch(target, found, pos)) return
      }
    }
  }
  return { scan, error: null }
}

function collectMatch(from: number, to: number, raw?: RegExpExecArray): EditorSearchMatch {
  const match: EditorSearchMatch = { from, to }
  if (raw && raw.length > 1) match.groups = raw.slice(1)
  if (raw?.groups) match.namedGroups = { ...raw.groups }
  return match
}

/** 供结果预览和整批替换使用。到达调用方的收集上限时明确报告截断。 */
export function findSearchMatches(
  input: SearchInput,
  options: EditorSearchOptions,
  execOptions: SearchExecutionOptions = {}
): EditorSearchResult {
  const max = execOptions.maxMatches && execOptions.maxMatches > 0 ? execOptions.maxMatches : DEFAULT_MAX_SEARCH_MATCHES
  const { scan, error } = createMatchScanner(input, options, execOptions.selection)
  const matches: EditorSearchMatch[] = []
  let truncated = false
  scan(0, (from, to, raw) => {
    if (matches.length >= max) {
      truncated = true
      return false
    }
    matches.push(collectMatch(from, to, raw))
    return true
  })
  return { matches, total: matches.length, truncated, error }
}

// 每页只记住首个匹配的位置，保留最近两页供跨页滚动、首尾回绕。
// 从页首重新扫描能保留非重叠匹配、前后断言和选区语义。
export function createSearchNavigation(
  input: SearchInput,
  options: EditorSearchOptions,
  selection?: SearchExecutionOptions['selection']
) {
  const { scan, error } = createMatchScanner(input, options, selection)
  const pages: MatchIndex = { total: 0, starts: [], first: [] }
  scan(0, pages)
  const { starts, total } = pages
  let cached = { index: 0, items: pages.first }
  let previous: typeof cached | undefined

  function pageAt(offset: number) {
    let lo = 0, hi = starts.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (starts[mid] <= offset) lo = mid + 1
      else hi = mid
    }
    return Math.max(0, lo - 1)
  }

  function readPage(index: number) {
    // 末页已知条数，收齐即停，避免再次扫过最后一项之后的大段正文。
    const count = Math.min(MATCH_PAGE_SIZE, total - index * MATCH_PAGE_SIZE)
    const items: EditorSearchMatch[] = []
    scan(starts[index], (from, to, raw) => {
      items.push(collectMatch(from, to, raw))
      return items.length < count
    })
    return { index, items }
  }

  function page(index: number) {
    if (index !== cached.index) {
      const next = previous && previous.index === index ? previous : readPage(index)
      previous = cached
      cached = next
    }
    return cached.items
  }

  function at(index: number) {
    return page(Math.floor(index / MATCH_PAGE_SIZE))[index % MATCH_PAGE_SIZE]
  }

  function locate(from: number, to: number, direction: 'next' | 'prev' | 'initial') {
    if (!total) return -1
    const next = direction !== 'prev'
    let offset = next ? Math.max(from, to) : Math.min(from, to)
    // 首次定位允许保留已选中的匹配。若它紧挨下一页，末端偏移已属下一页。
    if (direction === 'initial' && from !== to) offset--
    const index = pageAt(offset)
    const items = page(index)
    const hit = findNextMatchIndex(items, from, to, direction === 'initial' ? 'next' : direction, direction === 'initial')
    const base = index * MATCH_PAGE_SIZE
    if (!hit.wrapped) return base + hit.index
    return next ? (base + items.length) % total : (base + total - 1) % total
  }

  function visible(from: number, to: number) {
    const matches: EditorSearchMatch[] = []
    for (let n = pageAt(from); n < starts.length && starts[n] < to; n++) {
      for (const match of page(n)) {
        if (match.from >= to) return matches
        if (match.to > from && match.to > match.from) matches.push(match)
      }
    }
    return matches
  }

  return { total, error, at, locate, visible }
}

export type EditorSearchNavigation = ReturnType<typeof createSearchNavigation>

/**
 * 展开正则替换模板，完整支持 $$、$&、$`、$'、$1..$99 以及具名捕获组 $<name>。
 */
export function expandRegexReplacement(
  text: string,
  match: EditorSearchMatch,
  replaceTemplate: string
): string {
  if (!replaceTemplate.includes('$')) return replaceTemplate

  const matchedText = text.slice(match.from, match.to)
  const groups = match.groups ?? []
  const namedGroups = match.namedGroups

  let out = ''
  let i = 0
  while (i < replaceTemplate.length) {
    const ch = replaceTemplate[i]
    if (ch !== '$' || i + 1 >= replaceTemplate.length) {
      out += ch
      i += 1
      continue
    }

    const next = replaceTemplate[i + 1]
    if (next === '$') {
      out += '$'
      i += 2
      continue
    }
    if (next === '&') {
      out += matchedText
      i += 2
      continue
    }
    if (next === '`') {
      out += text.slice(0, match.from)
      i += 2
      continue
    }
    if (next === "'") {
      out += text.slice(match.to)
      i += 2
      continue
    }
    if (next === '<') {
      const closeIdx = replaceTemplate.indexOf('>', i + 2)
      if (closeIdx > i + 2) {
        const groupName = replaceTemplate.slice(i + 2, closeIdx)
        if (namedGroups && Object.prototype.hasOwnProperty.call(namedGroups, groupName)) {
          out += namedGroups[groupName] ?? ''
          i = closeIdx + 1
          continue
        }
      }
    }

    if (next >= '0' && next <= '9') {
      const twoDigitStr =
        i + 2 < replaceTemplate.length &&
        replaceTemplate[i + 2] >= '0' &&
        replaceTemplate[i + 2] <= '9'
          ? replaceTemplate.slice(i + 1, i + 3)
          : ''
      if (twoDigitStr) {
        const idx2 = Number(twoDigitStr)
        if (idx2 >= 1 && idx2 <= groups.length) {
          out += groups[idx2 - 1] ?? ''
          i += 3
          continue
        }
      }
      const idx1 = Number(next)
      if (idx1 >= 1 && idx1 <= groups.length) {
        out += groups[idx1 - 1] ?? ''
        i += 2
        continue
      }
    }

    out += '$'
    i += 1
  }

  return out
}

/**
 * 保留大小写替换辅助：
 * - 原词全大写 -> 替换词全大写；
 * - 原词全小写 -> 替换词全小写；
 * - 原词首字母大写其余全小写 -> 替换词首字母大写其余全小写；
 * - 混合驼峰 -> 对齐首个字母的大小写并保留替换词后续内部大小写。
 */
export function applyPreserveCase(matchedText: string, replacement: string): string {
  if (!replacement || !matchedText) return replacement

  let hasUpper = false
  let hasLower = false
  let firstLetterUpper: boolean | null = null
  let restHasUpper = false

  for (let i = 0; i < matchedText.length; i += 1) {
    const ch = matchedText[i]
    if (LETTER_UPPER_RE.test(ch)) {
      hasUpper = true
      if (firstLetterUpper === null) firstLetterUpper = true
      else restHasUpper = true
    } else if (LETTER_LOWER_RE.test(ch)) {
      hasLower = true
      if (firstLetterUpper === null) firstLetterUpper = false
    }
  }

  if (!hasUpper && !hasLower) return replacement
  if (hasUpper && !hasLower) return replacement.toUpperCase()
  if (hasLower && !hasUpper) return replacement.toLowerCase()

  const firstIdx = replacement.search(FIRST_LETTER_RE)
  if (firstIdx < 0) return replacement

  if (firstLetterUpper && !restHasUpper) {
    return (
      replacement.slice(0, firstIdx) +
      replacement[firstIdx].toUpperCase() +
      replacement.slice(firstIdx + 1).toLowerCase()
    )
  }

  const headChar = firstLetterUpper
    ? replacement[firstIdx].toUpperCase()
    : replacement[firstIdx].toLowerCase()
  return replacement.slice(0, firstIdx) + headChar + replacement.slice(firstIdx + 1)
}

/**
 * 计算单个匹配项最终应填入的替换文本（自动叠加正则捕获组展开与保留大小写）。
 */
export function computeReplacementText(
  text: string,
  match: EditorSearchMatch,
  replaceTemplate: string,
  options: Pick<EditorSearchOptions, 'isRegex' | 'preserveCase'>
): string {
  const expanded = options.isRegex
    ? expandRegexReplacement(text, match, replaceTemplate)
    : replaceTemplate

  if (!options.preserveCase) return expanded
  return applyPreserveCase(text.slice(match.from, match.to), expanded)
}

/**
 * 计算替换当前单条匹配项后的文本与变更区间。
 */
export function replaceSingleMatch(
  text: string,
  match: EditorSearchMatch,
  replaceTemplate: string,
  options: Pick<EditorSearchOptions, 'isRegex' | 'preserveCase'>
): { text: string; change: EditorSearchChange } {
  const insert = computeReplacementText(text, match, replaceTemplate, options)
  const nextText = text.slice(0, match.from) + insert + text.slice(match.to)
  return {
    text: nextText,
    change: { from: match.from, to: match.to, insert }
  }
}

/**
 * 批量计算全部替换后的新文本及变更列表（不受 5000 展示截断上限限制）。
 */
export function replaceAllMatches(
  input: SearchInput,
  options: EditorSearchOptions,
  replaceTemplate: string,
  selection?: SearchTextRange | readonly SearchTextRange[] | null
): EditorReplaceAllResult {
  const text = typeof input === 'string' ? input : input.text
  const res = findSearchMatches(input, options, {
    selection,
    maxMatches: MAX_REPLACE_ALL_MATCHES
  })
  if (res.error) {
    return { text, replacedCount: 0, changes: [], error: res.error }
  }
  if (res.truncated) {
    return { text, replacedCount: 0, changes: [], error: '超过 50 万处，未替换。请缩小选区' }
  }
  if (res.matches.length === 0) {
    return { text, replacedCount: 0, changes: [], error: null }
  }

  const parts: string[] = []
  const changes: EditorSearchChange[] = []
  let cursor = 0

  for (const match of res.matches) {
    if (match.from < cursor) continue
    const insert = computeReplacementText(text, match, replaceTemplate, options)
    parts.push(text.slice(cursor, match.from), insert)
    changes.push({ from: match.from, to: match.to, insert })
    cursor = match.to
  }
  parts.push(text.slice(cursor))

  return {
    text: parts.join(''),
    replacedCount: changes.length,
    changes,
    error: null
  }
}

/**
 * 使用二分查找定位当前光标/选区对应的下一个或上一个匹配索引（支持环绕回卷）。
 */
export function findNextMatchIndex(
  matches: readonly EditorSearchMatch[],
  cursorFrom: number,
  cursorTo: number,
  direction: 'next' | 'prev',
  includeCurrent = false
): { index: number; wrapped: boolean } {
  const len = matches.length
  if (len === 0) return { index: -1, wrapped: false }

  const normFrom = Math.min(cursorFrom, cursorTo)
  const normTo = Math.max(cursorFrom, cursorTo)

  // 二分查找第一个 from >= normFrom 的位置，确认当前选区是否精确命中某条匹配
  let lo = 0
  let hi = len
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (matches[mid].from < normFrom) lo = mid + 1
    else hi = mid
  }
  if (lo < len && matches[lo].from === normFrom && matches[lo].to === normTo) {
    if (includeCurrent) return { index: lo, wrapped: false }
    if (direction === 'next') {
      const next = (lo + 1) % len
      return { index: next, wrapped: lo + 1 >= len }
    }
    const prev = (lo - 1 + len) % len
    return { index: prev, wrapped: lo === 0 }
  }

  if (direction === 'next') {
    let l = 0
    let r = len
    while (l < r) {
      const mid = (l + r) >> 1
      if (matches[mid].from < normTo) l = mid + 1
      else r = mid
    }
    if (l < len) return { index: l, wrapped: false }
    return { index: 0, wrapped: true }
  }

  let l = 0
  let r = len
  while (l < r) {
    const mid = (l + r) >> 1
    if (matches[mid].to <= normFrom) l = mid + 1
    else r = mid
  }
  const prevIdx = l - 1
  if (prevIdx >= 0) return { index: prevIdx, wrapped: false }
  return { index: len - 1, wrapped: true }
}

/**
 * 计算文本中每一行的起始字符偏移（0-based 数组，返回 1-based 行号映射基础）。
 */
export function computeLineOffsets(text: string): number[] {
  const offsets: number[] = [0]
  let idx = text.indexOf('\n')
  while (idx !== -1) {
    offsets.push(idx + 1)
    idx = text.indexOf('\n', idx + 1)
  }
  return offsets
}

/**
 * 将字符偏移转换为 1-based 行号与列号。
 */
export function offsetToLineCol(
  lineOffsets: readonly number[],
  offset: number
): { line: number; col: number } {
  let lo = 0
  let hi = lineOffsets.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (lineOffsets[mid] <= offset) lo = mid + 1
    else hi = mid
  }
  const lineIdx = Math.max(0, lo - 1)
  return {
    line: lineIdx + 1,
    col: Math.max(1, offset - lineOffsets[lineIdx] + 1)
  }
}

function buildLinePreview(
  text: string,
  lineStart: number,
  lineEnd: number,
  matchFrom: number,
  maxChars: number
): string {
  const len = lineEnd - lineStart
  if (len <= maxChars) return text.slice(lineStart, lineEnd)
  const relMatch = Math.max(0, matchFrom - lineStart)
  const half = Math.floor(maxChars / 2)
  const start = Math.max(lineStart, Math.min(lineEnd - maxChars, lineStart + relMatch - half))
  const end = Math.min(lineEnd, start + maxChars)
  const prefix = start > lineStart ? '…' : ''
  const suffix = end < lineEnd ? '…' : ''
  return prefix + text.slice(start, end) + suffix
}

/**
 * 普通文本 / 大文件分块窗口用的查找辅助：
 * 返回匹配集合并附带 1-based 行列号及安全裁剪的所在行预览。
 */
export function findMatchesWithPositions(
  text: string,
  options: EditorSearchOptions,
  execOptions: SearchExecutionOptions = {}
): PositionedSearchResult {
  const res = findSearchMatches(text, options, execOptions)
  if (res.error || res.matches.length === 0) {
    return { matches: [], total: 0, truncated: res.truncated, error: res.error }
  }

  const lineOffsets = computeLineOffsets(text)
  const positioned: PositionedSearchMatch[] = res.matches.map((m) => {
    const pos = offsetToLineCol(lineOffsets, m.from)
    const lineStart = lineOffsets[pos.line - 1]
    const rawLineEnd =
      pos.line < lineOffsets.length ? lineOffsets[pos.line] - 1 : text.length
    const lineEnd =
      rawLineEnd > lineStart && text[rawLineEnd - 1] === '\r' ? rawLineEnd - 1 : rawLineEnd
    return {
      ...m,
      line: pos.line,
      col: pos.col,
      lineText: buildLinePreview(text, lineStart, lineEnd, m.from, DEFAULT_LINE_PREVIEW_MAX_CHARS)
    }
  })

  return {
    matches: positioned,
    total: res.total,
    truncated: res.truncated,
    error: null
  }
}

/**
 * 将单行或普通文本块按匹配区间切分为高亮片段，供只读大文件查看器直接渲染高亮文本。
 */
export function splitTextHighlightSegments(
  text: string,
  matches: readonly SearchTextRange[],
  activeIndex = -1
): HighlightTextSegment[] {
  if (!text) return []
  if (matches.length === 0) {
    return [{ text, isMatch: false, isActive: false, matchIndex: -1 }]
  }

  const segments: HighlightTextSegment[] = []
  let cursor = 0
  for (let i = 0; i < matches.length; i += 1) {
    const m = matches[i]
    const from = Math.max(cursor, Math.min(text.length, m.from))
    const to = Math.max(from, Math.min(text.length, m.to))
    if (to <= from) continue
    if (from > cursor) {
      segments.push({
        text: text.slice(cursor, from),
        isMatch: false,
        isActive: false,
        matchIndex: -1
      })
    }
    segments.push({
      text: text.slice(from, to),
      isMatch: true,
      isActive: i === activeIndex,
      matchIndex: i
    })
    cursor = to
  }
  if (cursor < text.length) {
    segments.push({
      text: text.slice(cursor),
      isMatch: false,
      isActive: false,
      matchIndex: -1
    })
  }
  return segments
}

// ============================================================================
// CodeMirror 6 兼容高亮扩展与事务辅助（供 CodeMirrorDocument 直接接入）
// ============================================================================

export interface EditorSearchHighlightState {
  navigation?: EditorSearchNavigation
  matches: readonly SearchTextRange[]
  activeIndex: number
}

interface InternalHighlightFieldState extends EditorSearchHighlightState {
  decorations: DecorationSet
}

export const setEditorSearchHighlightEffect = StateEffect.define<EditorSearchHighlightState>()
export const clearEditorSearchHighlightEffect = StateEffect.define<void>()

const searchMatchMark = Decoration.mark({ class: 'cm-arc-search-match' })
const activeSearchMatchMark = Decoration.mark({
  class: 'cm-arc-search-match cm-arc-search-match-active'
})

/**
 * 基于已匹配的偏移区间构建 CodeMirror 6 DecorationSet（自动排序并安全钳位到文档长度）。
 */
export function buildSearchDecorations(
  matches: readonly SearchTextRange[],
  activeIndex: number,
  docLength: number
): DecorationSet {
  if (matches.length === 0 || docLength <= 0) return Decoration.none

  const normalized: Array<{ from: number; to: number; active: boolean }> = []
  for (let i = 0; i < matches.length; i += 1) {
    const item = matches[i]
    const from = Math.max(0, Math.min(docLength, item.from))
    const to = Math.max(0, Math.min(docLength, item.to))
    if (to > from) {
      normalized.push({ from, to, active: i === activeIndex })
    }
  }
  if (normalized.length === 0) return Decoration.none

  let needSort = false
  for (let i = 1; i < normalized.length; i += 1) {
    if (normalized[i].from < normalized[i - 1].from) {
      needSort = true
      break
    }
  }
  if (needSort) {
    normalized.sort((a, b) => a.from - b.from || a.to - b.to)
  }

  const builder = new RangeSetBuilder<Decoration>()
  let lastTo = 0
  for (const item of normalized) {
    const from = Math.max(item.from, lastTo)
    if (item.to <= from) continue
    builder.add(from, item.to, item.active ? activeSearchMatchMark : searchMatchMark)
    lastTo = item.to
  }
  return builder.finish()
}

export const editorSearchHighlightField = StateField.define<InternalHighlightFieldState>({
  create() {
    return { matches: [], activeIndex: -1, decorations: Decoration.none }
  },
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(clearEditorSearchHighlightEffect)) {
        return { matches: [], activeIndex: -1, decorations: Decoration.none }
      }
      if (effect.is(setEditorSearchHighlightEffect)) {
        const next = effect.value
        if (next.navigation) {
          const match = next.navigation.at(next.activeIndex)
          const decorations = match.to > match.from
            ? Decoration.set(activeSearchMatchMark.range(match.from, match.to))
            : Decoration.none
          return { ...next, decorations }
        }
        return {
          matches: next.matches,
          activeIndex: next.activeIndex,
          decorations: buildSearchDecorations(
            next.matches,
            next.activeIndex,
            tr.state.doc.length
          )
        }
      }
    }
    if (tr.docChanged && (value.matches.length || value.navigation)) {
      // 文档变化后编辑器会立刻重查。逐个映射旧高亮会让替换和撤销消耗匹配数 × 改动数的时间。
      return { matches: [], activeIndex: -1, decorations: Decoration.none }
    }
    return value
  },
  provide(field) {
    return EditorView.decorations.from(field, (v) => v.decorations)
  }
})

export const editorSearchHighlightTheme = EditorView.baseTheme({
  '.cm-arc-search-match': {
    backgroundColor: 'color-mix(in srgb, var(--status-warning-fg) 26%, transparent)',
    borderRadius: '2px'
  },
  '.cm-arc-search-match-active': {
    backgroundColor: 'color-mix(in srgb, var(--brand) 36%, transparent)',
    outline: '1px solid color-mix(in srgb, var(--brand) 82%, transparent)',
    outlineOffset: '-1px'
  }
})

// 普通高亮只跟随屏幕和查询变化。前后跳转通常只需移动一个活动标记。
const visibleHighlights = ViewPlugin.fromClass(class {
  decorations: DecorationSet = Decoration.none
  constructor(view: EditorView) {
    this.draw(view)
  }
  update(update: ViewUpdate) {
    if (update.viewportChanged || update.startState.field(editorSearchHighlightField).navigation !==
        update.state.field(editorSearchHighlightField).navigation) this.draw(update.view)
  }
  draw(view: EditorView) {
    const nav = view.state.field(editorSearchHighlightField).navigation
    if (!nav) {
      this.decorations = Decoration.none
      return
    }
    const matches = view.visibleRanges.flatMap(({ from, to }) => nav.visible(from, to))
    this.decorations = buildSearchDecorations(matches, -1, view.state.doc.length)
  }
}, { decorations: plugin => plugin.decorations })

export function editorSearchHighlightExtension(): Extension {
  return [editorSearchHighlightField, visibleHighlights, editorSearchHighlightTheme, searchSelectionField]
}

export function dispatchEditorSearchHighlight(
  view: EditorView,
  navigation: EditorSearchNavigation,
  activeIndex: number,
  move: 'none' | 'scroll' | 'select' = 'none'
) {
  const effect = setEditorSearchHighlightEffect.of({ navigation, matches: [], activeIndex })
  if (move === 'none') {
    view.dispatch({ effects: effect })
    return
  }
  const match = navigation.at(activeIndex)
  const sel = EditorSelection.range(match.from, match.to)
  view.dispatch({
    selection: move === 'select' ? sel : undefined,
    effects: [effect, EditorView.scrollIntoView(sel, { y: 'center' })]
  })
}

/**
 * 清除 CodeMirror 6 编辑器内全部检索高亮。
 */
export function clearEditorSearchHighlight(view: EditorView): void {
  view.dispatch({
    effects: clearEditorSearchHighlightEffect.of()
  })
}

// 边界上的普通插入属于选区外。查找栏主动替换零宽匹配时，插入内容仍属于本次选区。
export function mapSearchSelection(
  ranges: readonly SearchTextRange[],
  changes: ChangeDesc,
  replacing = false
): SearchTextRange[] {
  return ranges.map(({ from, to }) => {
    const start = changes.mapPos(from, replacing ? -1 : 1)
    const end = changes.mapPos(to, replacing ? 1 : -1)
    return { from: start, to: Math.max(start, end) }
  })
}

interface SearchSelection {
  id: symbol
  ranges: SearchTextRange[]
}

const setSearchSelection = StateEffect.define<SearchTextRange[] | null>()
// 合并连续输入时保留整组修改前的范围，丢掉中间步骤的坐标。
const restoreSearchSelection = StateEffect.define<SearchSelection>({
  map: (selection, changes) => changes.empty ? selection : undefined
})

const searchSelectionField = StateField.define<SearchSelection | null>({
  create: () => null,
  update(scope, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setSearchSelection)) {
        return effect.value ? { id: Symbol(), ranges: effect.value } : null
      }
      // 关闭查找或重新选择范围后，旧撤销记录不能重新启用之前的范围。
      if (effect.is(restoreSearchSelection) && scope?.id === effect.value.id) return effect.value
    }
    if (!scope || !tr.docChanged) return scope
    return {
      id: scope.id,
      ranges: mapSearchSelection(scope.ranges, tr.changes, tr.isUserEvent('input.replace'))
    }
  },
  provide: (field) => invertedEffects.of((tr) => {
    if (!tr.docChanged) return []
    // 删除选区本身后两个端点重合，仅反向映射无法还原被删掉的范围。
    const scope = tr.startState.field(field)
    return scope ? [restoreSearchSelection.of(scope)] : []
  })
})

export function getEditorSearchSelection(state: EditorState): SearchTextRange[] | null {
  return state.field(searchSelectionField)?.ranges ?? null
}

export function setEditorSearchSelection(
  view: { dispatch(spec: TransactionSpec): void },
  ranges: SearchTextRange[] | null
) {
  view.dispatch({ effects: setSearchSelection.of(ranges), annotations: isolateHistory.of('full') })
}

// CodeMirror 会逐项修改文档并逐项生成撤销内容。密集替换时直接取已算好的目标片段，
// 但不跨越光标、搜索范围边界或未修改的整行，避免把这些位置映射到大段文字的两端。
export function groupEditorReplacements(
  result: EditorReplaceAllResult,
  state: EditorState,
  viewportLines: readonly { from: number }[]
): EditorSearchChange[] {
  const { changes, text } = result
  const maxGap = 64
  let pair = 1
  while (pair < changes.length && changes[pair].from - changes[pair - 1].to > maxGap) pair++
  if (pair >= changes.length || text.includes('\r')) return changes

  const boundaries = [...state.selection.ranges, ...(getEditorSearchSelection(state) ?? [])]
    .flatMap(range => [range.from, range.to])
    // 编辑器以视口中某一行的行首保持滚动位置，不能把它折入跨行替换。
    .concat(viewportLines.map(line => line.from))
    .sort((a, b) => a - b)
  const groups: EditorSearchChange[] = []
  let offset = 0
  let boundary = 0
  for (let i = 0; i < changes.length; i++) {
    const first = changes[i]
    while (boundaries[boundary] < first.from) boundary++
    const limit = boundaries[boundary] ?? Infinity
    const start = first.from + offset
    let last = first
    offset += first.insert.length - (first.to - first.from)
    while (i + 1 < changes.length) {
      const next = changes[i + 1]
      // 间隔较长时保留原片段，避免为几次稀疏操作重写大段正文。
      if (next.to >= limit || next.from - last.to > maxGap) break
      const gap = text.slice(last.to + offset, next.from + offset)
      const newline = gap.indexOf('\n')
      if (newline >= 0 && (newline !== gap.lastIndexOf('\n') || state.doc.lineAt(last.to).from === last.to)) break
      offset += next.insert.length - (next.to - next.from)
      last = next
      i++
    }
    groups.push(first === last ? first : {
      from: first.from, to: last.to, insert: text.slice(start, last.to + offset)
    })
  }
  return groups
}

/** 单次事务提交替换，支持一次 Ctrl+Z 完整撤销。 */
export function applyEditorViewChanges(
  view: { dispatch(spec: TransactionSpec): void },
  changes: readonly EditorSearchChange[],
  nextSelection?: SearchTextRange | null
): void {
  if (changes.length === 0) return
  view.dispatch({
    changes,
    userEvent: 'input.replace',
    annotations: isolateHistory.of('full'),
    selection: nextSelection
      ? EditorSelection.range(nextSelection.from, nextSelection.to)
      : undefined,
    scrollIntoView: Boolean(nextSelection)
  })
}
