import {
  EditorSelection,
  RangeSetBuilder,
  StateEffect,
  StateField,
  type Extension
} from '@codemirror/state'
import { Decoration, type DecorationSet, EditorView } from '@codemirror/view'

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

const ASCII_WORD_CHAR_RE = /[A-Za-z0-9_]/
const LETTER_UPPER_RE = /[A-Z]/
const LETTER_LOWER_RE = /[a-z]/
const FIRST_LETTER_RE = /[A-Za-z]/

function isWordChar(ch: string | undefined): boolean {
  return Boolean(ch && ASCII_WORD_CHAR_RE.test(ch))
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
  const firstCh = text[from]
  const lastCh = text[to - 1]
  if (isWordChar(firstCh) && from > 0 && isWordChar(text[from - 1])) {
    return false
  }
  if (isWordChar(lastCh) && to < text.length && isWordChar(text[to])) {
    return false
  }
  return true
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

function collectLiteralMatches(
  text: string,
  query: string,
  ranges: readonly SearchTextRange[],
  caseSensitive: boolean,
  wholeWord: boolean,
  maxMatches: number
): EditorSearchResult {
  const matches: EditorSearchMatch[] = []
  let truncated = false
  let haystack = text
  let needle = query

  if (!caseSensitive) {
    const lowerText = text.toLowerCase()
    const lowerQuery = query.toLowerCase()
    // 极个别 Unicode 字符大小写转换后码元长度变化时，安全降级为转义正则路径
    if (lowerText.length !== text.length || lowerQuery.length !== query.length) {
      const { regex } = compileSearchRegex(escapeRegExp(query), false)
      if (!regex) {
        return { matches: [], total: 0, truncated: false, error: null }
      }
      return collectRegexMatches(text, regex, ranges, wholeWord, maxMatches)
    }
    haystack = lowerText
    needle = lowerQuery
  }

  const needleLen = needle.length
  for (const range of ranges) {
    let pos = range.from
    while (pos + needleLen <= range.to) {
      const found = haystack.indexOf(needle, pos)
      if (found === -1 || found + needleLen > range.to) break
      const to = found + needleLen
      pos = to
      if (wholeWord && !isWordBoundaryMatch(text, found, to)) {
        continue
      }
      if (matches.length >= maxMatches) {
        truncated = true
        return { matches, total: matches.length, truncated, error: null }
      }
      matches.push({ from: found, to })
    }
  }

  return { matches, total: matches.length, truncated, error: null }
}

function collectRegexMatches(
  text: string,
  regex: RegExp,
  ranges: readonly SearchTextRange[],
  wholeWord: boolean,
  maxMatches: number
): EditorSearchResult {
  const matches: EditorSearchMatch[] = []
  let truncated = false

  for (const range of ranges) {
    regex.lastIndex = range.from
    while (regex.lastIndex <= range.to) {
      const execRes = regex.exec(text)
      if (!execRes) break

      const from = execRes.index
      const matchedStr = execRes[0]
      const to = from + matchedStr.length

      if (from > range.to) break

      if (matchedStr.length === 0) {
        const nextIdx = advancePastZeroLength(text, regex.lastIndex)
        regex.lastIndex = nextIdx
        if (to > range.to || wholeWord) {
          continue
        }
      } else if (to > range.to) {
        // 跨越选区末端：继续从下一字符探测或终止当前区间
        regex.lastIndex = advancePastZeroLength(text, from)
        continue
      }

      if (wholeWord && !isWordBoundaryMatch(text, from, to)) {
        continue
      }

      if (matches.length >= maxMatches) {
        truncated = true
        return { matches, total: matches.length, truncated, error: null }
      }

      const item: EditorSearchMatch = { from, to }
      if (execRes.length > 1) {
        item.groups = execRes.slice(1)
      }
      if (execRes.groups) {
        item.namedGroups = { ...execRes.groups }
      }
      matches.push(item)
    }
  }

  return { matches, total: matches.length, truncated, error: null }
}

/**
 * 纯函数极速文本匹配引擎。
 * - 默认最多收集 5000 个匹配项，超过时截断计数并标记 truncated: true；
 * - 正则非法时返回 error 字段而不抛出异常。
 */
export function findSearchMatches(
  text: string,
  options: EditorSearchOptions,
  execOptions: SearchExecutionOptions = {}
): EditorSearchResult {
  const query = options.query ?? ''
  if (!query) {
    return { matches: [], total: 0, truncated: false, error: null }
  }

  const maxMatches =
    typeof execOptions.maxMatches === 'number' && execOptions.maxMatches > 0
      ? execOptions.maxMatches
      : DEFAULT_MAX_SEARCH_MATCHES

  const ranges = resolveSearchRanges(text.length, options, execOptions.selection)

  if (options.isRegex) {
    const { regex, error } = compileSearchRegex(query, Boolean(options.caseSensitive))
    if (!regex) {
      return { matches: [], total: 0, truncated: false, error }
    }
    if (ranges.length === 0) {
      return { matches: [], total: 0, truncated: false, error: null }
    }
    return collectRegexMatches(text, regex, ranges, Boolean(options.wholeWord), maxMatches)
  }

  if (ranges.length === 0) {
    return { matches: [], total: 0, truncated: false, error: null }
  }

  return collectLiteralMatches(
    text,
    query,
    ranges,
    Boolean(options.caseSensitive),
    Boolean(options.wholeWord),
    maxMatches
  )
}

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
  text: string,
  options: EditorSearchOptions,
  replaceTemplate: string,
  selection?: SearchTextRange | readonly SearchTextRange[] | null
): EditorReplaceAllResult {
  const res = findSearchMatches(text, options, {
    selection,
    maxMatches: MAX_REPLACE_ALL_MATCHES
  })
  if (res.error) {
    return { text, replacedCount: 0, changes: [], error: res.error }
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
  direction: 'next' | 'prev'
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
    if (tr.docChanged && value.decorations !== Decoration.none) {
      const mapped = value.decorations.map(tr.changes)
      const mappedMatches: SearchTextRange[] = []
      let nextActiveIndex = -1
      for (let i = 0; i < value.matches.length; i += 1) {
        const m = value.matches[i]
        const from = tr.changes.mapPos(m.from, 1)
        const to = tr.changes.mapPos(m.to, -1)
        if (to > from) {
          if (i === value.activeIndex) {
            nextActiveIndex = mappedMatches.length
          }
          mappedMatches.push({ from, to })
        }
      }
      return {
        matches: mappedMatches,
        activeIndex: nextActiveIndex,
        decorations: mapped
      }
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

/**
 * 组合好的 CodeMirror 6 高亮扩展，挂载后即可通过 dispatchEditorSearchHighlight 驱动全篇检索高亮。
 */
export function editorSearchHighlightExtension(): Extension {
  return [editorSearchHighlightField, editorSearchHighlightTheme]
}

/**
 * 向 CodeMirror 6 编辑器视图派发最新匹配高亮集合与当前激活索引。
 */
export function dispatchEditorSearchHighlight(
  view: EditorView,
  matches: readonly SearchTextRange[],
  activeIndex: number
): void {
  view.dispatch({
    effects: setEditorSearchHighlightEffect.of({ matches, activeIndex })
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

/**
 * 滚动 CodeMirror 6 编辑器视图到目标匹配范围（居中对齐），可选同步选中该匹配文本。
 */
export function scrollEditorToMatch(
  view: EditorView,
  match: SearchTextRange,
  options?: { selectMatch?: boolean }
): void {
  const docLen = view.state.doc.length
  const from = Math.max(0, Math.min(docLen, match.from))
  const to = Math.max(from, Math.min(docLen, match.to))
  const sel = EditorSelection.range(from, to)
  view.dispatch({
    selection: options?.selectMatch ? sel : undefined,
    effects: EditorView.scrollIntoView(sel, { y: 'center' })
  })
}

/**
 * 在 CodeMirror 6 编辑器中执行单次或全部替换（通过单次事务提交，支持一次 Ctrl+Z 完整撤销）。
 */
export function applyEditorViewChanges(
  view: EditorView,
  changes: readonly EditorSearchChange[],
  nextSelection?: SearchTextRange | null
): void {
  if (changes.length === 0) return
  view.dispatch({
    changes: changes.map((c) => ({ from: c.from, to: c.to, insert: c.insert })),
    selection: nextSelection
      ? EditorSelection.range(nextSelection.from, nextSelection.to)
      : undefined,
    scrollIntoView: Boolean(nextSelection)
  })
}
