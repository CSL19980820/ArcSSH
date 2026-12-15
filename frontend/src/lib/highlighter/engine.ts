import type { ITheme } from '@xterm/xterm'
import type { TerminalHighlightRule } from '@/types/arcssh'
import { HIGHLIGHT_LINE_MASK, resolveColorSgr, resolveHighlightCssColor } from './palette'
import type {
  AnsiSgrState,
  BuiltinRuleSpec,
  HighlightColorKey,
  HighlightStyleFlags,
  HighlightStyledSegment,
  PreviewHighlighter
} from './types'

interface CompiledRule extends HighlightStyleFlags {
  id: string
  regex: RegExp
  priority: number
  tone?: HighlightColorKey
  color: string
  sgr: string
  isDraft?: boolean
  prefilter?: (line: string) => boolean
  prefilterMask: number
  prefilterAnyMask: number
  renderSegments?: (match: RegExpExecArray) => HighlightStyledSegment[]
}

interface CompiledRuleGroup {
  groupPrefilter?: (line: string) => boolean
  groupPrefilterMask: number
  groupPrefilterAnyMask: number
  rules: CompiledRule[]
}

interface CompiledRulePlan {
  flatRules: CompiledRule[]
  groups: CompiledRuleGroup[]
}

interface MatchSpan {
  start: number
  end: number
  rule: CompiledRule
  match?: RegExpExecArray
  segments?: HighlightStyledSegment[]
}

const MAX_HIGHLIGHT_CHUNK_BYTES = 64 * 1024
const SHORT_INTERACTIVE_MAX_BYTES = 8
const MAX_HIGHLIGHT_LINE_LEN = 8192
const MAX_HIGHLIGHT_PATTERN_LEN = 256
const MAX_MATCHES_PER_RULE = 2000
const EMPTY_BYTES = new Uint8Array(0)

const SGR_RESET_FG = '\x1b[39m'
const SGR_BOLD_ON = '\x1b[1m'
const SGR_DIM_ON = '\x1b[2m'
const SGR_BOLD_DIM_OFF = '\x1b[22m'
const SGR_UNDERLINE_ON = '\x1b[4m'
const SGR_UNDERLINE_OFF = '\x1b[24m'

const HIGHLIGHT_TONE_KEYS = new Set<string>([
  'cyan',
  'blue',
  'green',
  'yellow',
  'amber',
  'red',
  'purple',
  'muted'
])

let registeredBuiltinSpecs: readonly BuiltinRuleSpec[] = []

/**
 * 注册默认内置规则集合（由 highlighter/index.ts 在模块初始化时汇总注入）
 */
export function registerBuiltinHighlightSpecs(specs: readonly BuiltinRuleSpec[]): void {
  registeredBuiltinSpecs = specs
}

/**
 * 获取当前已注册的内置高亮规则集合
 */
export function getRegisteredBuiltinSpecs(): readonly BuiltinRuleSpec[] {
  return registeredBuiltinSpecs
}

function asColorTone(color: string): HighlightColorKey | undefined {
  const lower = color.trim().toLowerCase()
  return HIGHLIGHT_TONE_KEYS.has(lower) ? (lower as HighlightColorKey) : undefined
}

function normalizeGlobalFlags(flags?: string): string {
  if (!flags) return 'g'
  let out = 'g'
  for (let i = 0; i < flags.length; i += 1) {
    const ch = flags[i]
    if (ch === 'g' || ch === 'y') continue
    if (ch === 'i' || ch === 'm' || ch === 's' || ch === 'u' || ch === 'v') {
      if (!out.includes(ch)) out += ch
    }
  }
  return out
}

function tryCompileRegex(pattern: string, flags?: string): RegExp | null {
  if (!pattern) return null
  try {
    return new RegExp(pattern, normalizeGlobalFlags(flags))
  } catch {
    return null
  }
}

/**
 * 静态检测易触发指数回溯（ReDoS）的高危正则构造，例如 (a+)+、(\w+)*、(a|aa)+ 等
 */
function hasCatastrophicBacktrackingRisk(pattern: string): string | null {
  if (pattern.length > MAX_HIGHLIGHT_PATTERN_LEN) {
    return `正则表达式过长（超过 ${MAX_HIGHLIGHT_PATTERN_LEN} 字符）`
  }
  const stack: Array<{ hasQuantifier: boolean; hasAlternation: boolean }> = []
  let inCharClass = false
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]
    if (ch === '\\') {
      i += 1
      continue
    }
    if (inCharClass) {
      if (ch === ']') inCharClass = false
      continue
    }
    if (ch === '[') {
      inCharClass = true
      continue
    }
    if (ch === '(') {
      stack.push({ hasQuantifier: false, hasAlternation: false })
      continue
    }
    if (ch === ')') {
      const group = stack.pop()
      const next = pattern[i + 1]
      const outerQuant = next === '+' || next === '*' || next === '{'
      if (group && outerQuant) {
        if (group.hasQuantifier) {
          return '检测到嵌套重复量词，可能导致终端卡顿（ReDoS 风险）'
        }
        if (group.hasAlternation) {
          return '检测到重复分支交替分组，可能存在回溯卡顿风险，请改写为明确前缀'
        }
      }
      if (group && stack.length > 0 && (group.hasQuantifier || outerQuant)) {
        stack[stack.length - 1].hasQuantifier = true
      }
      continue
    }
    if (ch === '|' && stack.length > 0) {
      stack[stack.length - 1].hasAlternation = true
      continue
    }
    if ((ch === '+' || ch === '*' || ch === '{') && stack.length > 0) {
      stack[stack.length - 1].hasQuantifier = true
    }
  }
  if (/(?:\.\*|\.\+){2,}/.test(pattern)) {
    return '检测到连续通配重复（如 .*.*），存在回溯卡顿风险'
  }
  return null
}

/**
 * 校验用户自定义正则表达式是否合法且无明显 ReDoS 灾难性回溯风险
 */
export function validateHighlightPattern(pattern: string): { valid: boolean; error?: string } {
  const trimmed = pattern.trim()
  if (!trimmed) return { valid: false, error: '正则表达式不能为空' }
  const redosErr = hasCatastrophicBacktrackingRisk(trimmed)
  if (redosErr) return { valid: false, error: redosErr }
  try {
    new RegExp(trimmed, 'g')
    return { valid: true }
  } catch (err) {
    return { valid: false, error: err instanceof Error ? err.message : '正则表达式语法无效' }
  }
}

// ============================================================================
// 当前会话 / 单主机临时关键词高亮微存储（从 TerminalStatusBar 即加即生效并触发视口重绘）
// ============================================================================

const tempRulesByScope = new Map<string, TerminalHighlightRule[]>()
const tempRuleListeners = new Set<(scopeKey: string) => void>()

export function makeTempHighlightScope(hostId?: string, sessionId?: string): string {
  return hostId ? `host:${hostId}` : `session:${sessionId || 'global'}`
}

export function getTempHighlightRules(scopeKey: string): readonly TerminalHighlightRule[] {
  return tempRulesByScope.get(scopeKey) ?? []
}

function notifyTempRuleListeners(scopeKey: string): void {
  for (const fn of tempRuleListeners) fn(scopeKey)
}

export function addTempHighlightRule(
  scopeKey: string,
  pattern: string,
  color: HighlightColorKey = 'amber',
  isRegex = false
): { ok: true; rule: TerminalHighlightRule } | { ok: false; error: string } {
  const trimmed = pattern.trim()
  if (!trimmed) return { ok: false, error: '关键词不能为空' }
  const finalPattern = isRegex ? trimmed : trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const check = validateHighlightPattern(finalPattern)
  if (!check.valid) return { ok: false, error: check.error || '正则无效' }

  const rule: TerminalHighlightRule = {
    id: `temp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    name: trimmed,
    pattern: finalPattern,
    color,
    enabled: true
  }
  const prev = tempRulesByScope.get(scopeKey) ?? []
  tempRulesByScope.set(scopeKey, [...prev, rule])
  notifyTempRuleListeners(scopeKey)
  return { ok: true, rule }
}

export function removeTempHighlightRule(scopeKey: string, ruleId: string): void {
  const prev = tempRulesByScope.get(scopeKey)
  if (!prev) return
  const next = prev.filter((r) => r.id !== ruleId)
  if (next.length === 0) tempRulesByScope.delete(scopeKey)
  else tempRulesByScope.set(scopeKey, next)
  notifyTempRuleListeners(scopeKey)
}

export function clearTempHighlightRules(scopeKey: string): void {
  if (!tempRulesByScope.has(scopeKey)) return
  tempRulesByScope.delete(scopeKey)
  notifyTempRuleListeners(scopeKey)
}

export function subscribeTempHighlights(listener: (scopeKey: string) => void): () => void {
  tempRuleListeners.add(listener)
  return () => {
    tempRuleListeners.delete(listener)
  }
}

// ============================================================================
// 提示符向后兼容片段解析（保留供外部兼容 API 调用）
// ============================================================================

function buildFallbackPromptSegments(match: RegExpExecArray): HighlightStyledSegment[] {
  const segs: HighlightStyledSegment[] = []
  const lead = match[1] ?? ''
  if (lead) segs.push({ text: lead })

  const venv = match[2]
  if (venv) {
    segs.push(
      { text: '(', tone: 'muted' },
      { text: venv, tone: 'muted' },
      { text: ') ', tone: 'muted' }
    )
  }

  if (match[3]) {
    const user = match[3]
    const host = match[4]
    const sep = match[5]
    const dir = match[6]
    const sym = match[7]
    segs.push(
      { text: '[', tone: 'muted' },
      { text: user, tone: user === 'root' ? 'red' : 'green', bold: user === 'root' },
      { text: '@', tone: 'muted' },
      { text: host, tone: 'cyan' },
      sep === ':' ? { text: sep, tone: 'muted' } : { text: sep },
      { text: dir, tone: 'blue' },
      { text: ']', tone: 'muted' },
      { text: sym, tone: sym === '#' ? 'red' : 'muted' }
    )
    return segs
  }

  if (match[8]) {
    const user = match[8]
    const host = match[9]
    const dir = match[10]
    const sym = match[11]
    segs.push(
      { text: user, tone: user === 'root' ? 'red' : 'green', bold: user === 'root' },
      { text: '@', tone: 'muted' },
      { text: host, tone: 'cyan' },
      { text: ':', tone: 'muted' },
      { text: dir, tone: 'blue' },
      { text: sym, tone: sym === '#' ? 'red' : 'muted' }
    )
    return segs
  }

  const psDir = match[12] ?? ''
  const psSym = match[13] ?? '>'
  segs.push(
    { text: 'PS ', tone: 'cyan' },
    { text: psDir, tone: 'blue' },
    { text: psSym, tone: 'muted' }
  )
  return segs
}

/**
 * 供设置页语义高亮预览复用：将命中的提示符拆解为与真实终端一致的多色片段
 */
export function resolvePromptPreviewSegments(
  match: RegExpExecArray,
  mode: 'dark' | 'light',
  terminalTheme?: ITheme
): Array<{ text: string; color?: string }> {
  const promptSpec = registeredBuiltinSpecs.find((s) => s.id === 'builtin-prompt')
  const rawSegs = promptSpec?.renderSegments
    ? promptSpec.renderSegments(match)
    : buildFallbackPromptSegments(match)

  return rawSegs.map((seg) => {
    if (!seg.tone && !seg.color) return { text: seg.text }
    const cssColor = seg.color ?? resolveHighlightCssColor(seg.tone!, mode, terminalTheme)
    return { text: seg.text, color: cssColor }
  })
}

// ============================================================================
// 规则编译、前置快筛与区间重叠消解
// ============================================================================

export function compileHighlightPlan(
  customRules: readonly TerminalHighlightRule[] | undefined,
  mode: 'dark' | 'light',
  terminalTheme?: ITheme,
  draftRule?: { pattern: string; color: string },
  builtinSpecs: readonly BuiltinRuleSpec[] = registeredBuiltinSpecs
): CompiledRulePlan {
  const flatRules: CompiledRule[] = []
  const groups: CompiledRuleGroup[] = []
  let openUngrouped: CompiledRuleGroup | null = null

  const pushUngrouped = (rule: CompiledRule) => {
    flatRules.push(rule)
    if (!openUngrouped) {
      openUngrouped = { groupPrefilterMask: 0, groupPrefilterAnyMask: 0, rules: [] }
      groups.push(openUngrouped)
    }
    openUngrouped.rules.push(rule)
  }

  const disabledBuiltinIds = new Set<string>()
  const builtinColorOverrides = new Map<string, string>()

  const cssCache = new Map<string, string>()
  const sgrCache = new Map<string, string>()

  const getCachedCss = (color: string): string => {
    let val = cssCache.get(color)
    if (val === undefined) {
      val = resolveHighlightCssColor(color, mode, terminalTheme)
      cssCache.set(color, val)
    }
    return val
  }

  const getCachedSgr = (color: string): string => {
    let val = sgrCache.get(color)
    if (val === undefined) {
      val = resolveColorSgr(color, mode, terminalTheme)
      sgrCache.set(color, val)
    }
    return val
  }

  if (draftRule?.pattern?.trim() && !hasCatastrophicBacktrackingRisk(draftRule.pattern.trim())) {
    const regex = tryCompileRegex(draftRule.pattern.trim(), 'g')
    if (regex) {
      const color = draftRule.color || 'cyan'
      pushUngrouped({
        id: 'preview-draft',
        regex,
        priority: 120,
        tone: asColorTone(color),
        color: getCachedCss(color),
        sgr: getCachedSgr(color),
        isDraft: true,
        prefilterMask: 0,
        prefilterAnyMask: 0
      })
    }
  }

  if (Array.isArray(customRules)) {
    let customPriority = 92
    for (const rule of customRules) {
      if (!rule) continue
      if (rule.builtin) {
        if (rule.enabled === false) {
          disabledBuiltinIds.add(rule.id)
        } else if (rule.color?.trim()) {
          builtinColorOverrides.set(rule.id, rule.color.trim())
        }
        continue
      }
      if (!rule.enabled || !rule.pattern?.trim()) continue
      if (hasCatastrophicBacktrackingRisk(rule.pattern)) continue
      const regex = tryCompileRegex(rule.pattern, 'g')
      if (!regex) continue
      const color = rule.color || 'blue'
      pushUngrouped({
        id: rule.id || `custom-${flatRules.length}`,
        regex,
        priority: customPriority,
        tone: asColorTone(color),
        color: getCachedCss(color),
        sgr: getCachedSgr(color),
        prefilterMask: 0,
        prefilterAnyMask: 0
      })
      customPriority = Math.max(60, customPriority - 0.1)
    }
  }

  const buildSpecRule = (
    id: string,
    pattern: string,
    flags: string | undefined,
    color: string,
    priority: number,
    options?: {
      prefilter?: (line: string) => boolean
      prefilterMask?: number
      prefilterAnyMask?: number
      renderSegments?: (match: RegExpExecArray) => HighlightStyledSegment[]
      bold?: boolean
      dim?: boolean
      underline?: boolean
    }
  ): CompiledRule | null => {
    const trimmedPattern = pattern.trim()
    if (!trimmedPattern) return null
    const regex = tryCompileRegex(pattern, flags)
    if (!regex) return null
    return {
      id,
      regex,
      priority,
      tone: asColorTone(color),
      color: getCachedCss(color),
      sgr: getCachedSgr(color),
      prefilter: options?.prefilter,
      prefilterMask: options?.prefilterMask ?? 0,
      prefilterAnyMask: options?.prefilterAnyMask ?? 0,
      renderSegments: options?.renderSegments,
      bold: options?.bold,
      dim: options?.dim,
      underline: options?.underline
    }
  }

  for (const spec of builtinSpecs) {
    if (disabledBuiltinIds.has(spec.id)) continue
    const hasOverride = builtinColorOverrides.has(spec.id)
    const effectiveColor = builtinColorOverrides.get(spec.id) || spec.color
    const hasSubRules = Boolean(spec.subRules && spec.subRules.length > 0)
    const isPureContainer = hasSubRules && spec.pattern.trim() === ''
    const hasExplicitGroupGuard = Boolean(
      spec.groupPrefilter || spec.groupPrefilterMask || spec.groupPrefilterAnyMask
    )
    const useDedicatedGroup =
      hasExplicitGroupGuard ||
      (isPureContainer && Boolean(spec.prefilter || spec.prefilterMask || spec.prefilterAnyMask))

    let targetGroup: CompiledRuleGroup | null = null
    if (useDedicatedGroup) {
      openUngrouped = null
      targetGroup = {
        groupPrefilter: spec.groupPrefilter ?? (isPureContainer ? spec.prefilter : undefined),
        groupPrefilterMask:
          spec.groupPrefilterMask ?? (isPureContainer ? (spec.prefilterMask ?? 0) : 0),
        groupPrefilterAnyMask:
          spec.groupPrefilterAnyMask ?? (isPureContainer ? (spec.prefilterAnyMask ?? 0) : 0),
        rules: []
      }
    }

    const pushBuiltRule = (compiledRule: CompiledRule | null) => {
      if (!compiledRule) return
      if (targetGroup) {
        flatRules.push(compiledRule)
        targetGroup.rules.push(compiledRule)
      } else {
        pushUngrouped(compiledRule)
      }
    }

    if (spec.subRules && spec.subRules.length > 0) {
      const overrideSubs = hasOverride && Boolean(spec.overrideSubRulesColor)
      for (const sub of spec.subRules) {
        const subColor = overrideSubs ? effectiveColor : sub.color
        pushBuiltRule(
          buildSpecRule(sub.id, sub.pattern, sub.flags ?? spec.flags, subColor, sub.priority, {
            prefilter: sub.prefilter,
            prefilterMask: sub.prefilterMask,
            prefilterAnyMask: sub.prefilterAnyMask,
            renderSegments: overrideSubs ? undefined : sub.renderSegments,
            bold: sub.bold,
            dim: sub.dim
          })
        )
      }
    }

    if (spec.pattern.trim()) {
      pushBuiltRule(
        buildSpecRule(spec.id, spec.pattern, spec.flags, effectiveColor, spec.priority, {
          prefilter: spec.prefilter,
          prefilterMask: spec.prefilterMask,
          prefilterAnyMask: spec.prefilterAnyMask,
          renderSegments: hasOverride ? undefined : spec.renderSegments,
          bold: spec.bold,
          dim: spec.dim,
          underline: spec.underline
        })
      )
    }

    if (targetGroup && targetGroup.rules.length > 0) {
      groups.push(targetGroup)
    }
  }

  return { flatRules, groups }
}

export function compileHighlightRules(
  customRules: readonly TerminalHighlightRule[] | undefined,
  mode: 'dark' | 'light',
  terminalTheme?: ITheme,
  draftRule?: { pattern: string; color: string },
  builtinSpecs: readonly BuiltinRuleSpec[] = registeredBuiltinSpecs
): CompiledRule[] {
  return compileHighlightPlan(customRules, mode, terminalTheme, draftRule, builtinSpecs).flatRules
}

// ============================================================================
// 单趟 O(N) ASCII 查表行特征分析器与分组高速匹配调度
// ============================================================================

const ASCII_CHAR_MASK = new Int32Array(128)
for (let c = 48; c <= 57; c += 1) ASCII_CHAR_MASK[c] = HIGHLIGHT_LINE_MASK.DIGIT
for (let c = 97; c <= 122; c += 1) ASCII_CHAR_MASK[c] = HIGHLIGHT_LINE_MASK.LOWER
for (let c = 65; c <= 90; c += 1) ASCII_CHAR_MASK[c] = HIGHLIGHT_LINE_MASK.UPPER
ASCII_CHAR_MASK[32] = HIGHLIGHT_LINE_MASK.SPACE
ASCII_CHAR_MASK[9] = HIGHLIGHT_LINE_MASK.SPACE
ASCII_CHAR_MASK[58] = HIGHLIGHT_LINE_MASK.COLON
ASCII_CHAR_MASK[47] = HIGHLIGHT_LINE_MASK.SLASH
ASCII_CHAR_MASK[92] = HIGHLIGHT_LINE_MASK.BACKSLASH
ASCII_CHAR_MASK[45] = HIGHLIGHT_LINE_MASK.DASH
ASCII_CHAR_MASK[61] = HIGHLIGHT_LINE_MASK.EQ
ASCII_CHAR_MASK[46] = HIGHLIGHT_LINE_MASK.DOT
ASCII_CHAR_MASK[64] = HIGHLIGHT_LINE_MASK.AT
ASCII_CHAR_MASK[35] = HIGHLIGHT_LINE_MASK.HASH
ASCII_CHAR_MASK[36] = HIGHLIGHT_LINE_MASK.DOLLAR
ASCII_CHAR_MASK[37] = HIGHLIGHT_LINE_MASK.PERCENT
ASCII_CHAR_MASK[91] = HIGHLIGHT_LINE_MASK.LBRACKET
ASCII_CHAR_MASK[93] = HIGHLIGHT_LINE_MASK.RBRACKET
ASCII_CHAR_MASK[60] = HIGHLIGHT_LINE_MASK.LT
ASCII_CHAR_MASK[62] = HIGHLIGHT_LINE_MASK.GT
ASCII_CHAR_MASK[124] = HIGHLIGHT_LINE_MASK.PIPE
ASCII_CHAR_MASK[39] = HIGHLIGHT_LINE_MASK.SQUOTE
ASCII_CHAR_MASK[34] = HIGHLIGHT_LINE_MASK.DQUOTE
ASCII_CHAR_MASK[43] = HIGHLIGHT_LINE_MASK.PLUS
ASCII_CHAR_MASK[38] = HIGHLIGHT_LINE_MASK.AMP
ASCII_CHAR_MASK[40] = HIGHLIGHT_LINE_MASK.LPAREN
ASCII_CHAR_MASK[95] = HIGHLIGHT_LINE_MASK.UNDERSCORE

/**
 * 合并检查行长、二进制控制字符垃圾、纯空白行与全量行特征位掩码（单趟 O(N) 无分配）
 * 返回 -1 表示应跳过整行；非负整数表示有效 lineMask
 */
function analyzeLineFast(text: string, enforceLimits: boolean): number {
  const len = text.length
  if (enforceLimits && (len < 2 || len > MAX_HIGHLIGHT_LINE_LEN)) return -1

  let mask = 0
  let ctrlCount = 0
  let hasVisible = false
  // prevKind: 0=other, 1=digit, 2=lower, 3=upper
  let prevKind = 0
  let digitRun = 0
  let dotCount = 0
  let colonCount = 0

  for (let i = 0; i < len; i += 1) {
    const code = text.charCodeAt(i)
    if (code < 128) {
      if (code < 0x20) {
        if (code !== 0x09) {
          ctrlCount += 1
          if (enforceLimits && ctrlCount >= 2) return -1
        } else {
          mask |= HIGHLIGHT_LINE_MASK.SPACE
        }
        prevKind = 0
        digitRun = 0
        continue
      }

      if (code !== 0x20) hasVisible = true
      mask |= ASCII_CHAR_MASK[code]

      if (code >= 48 && code <= 57) {
        digitRun += 1
        if (digitRun === 4) mask |= HIGHLIGHT_LINE_MASK.FOUR_DIGITS
        if (prevKind >= 2) mask |= HIGHLIGHT_LINE_MASK.ALPHA_DIGIT
        prevKind = 1
      } else if (code >= 65 && code <= 90) {
        digitRun = 0
        if (prevKind === 3) mask |= HIGHLIGHT_LINE_MASK.UPPER_PAIR
        else if (prevKind === 1) mask |= HIGHLIGHT_LINE_MASK.ALPHA_DIGIT
        prevKind = 3
      } else if (code >= 97 && code <= 122) {
        digitRun = 0
        if (prevKind === 1) mask |= HIGHLIGHT_LINE_MASK.ALPHA_DIGIT
        prevKind = 2
      } else {
        digitRun = 0
        prevKind = 0
        if (code === 46) {
          dotCount += 1
          if (dotCount === 3) mask |= HIGHLIGHT_LINE_MASK.THREE_DOTS
        } else if (code === 58) {
          colonCount += 1
          if (colonCount === 2) mask |= HIGHLIGHT_LINE_MASK.TWO_COLONS
        }
      }
    } else {
      if (enforceLimits && code === 0xfffd) return -1
      hasVisible = true
      digitRun = 0
      prevKind = 0
      if (code >= 0x4e00 && code <= 0x9fff) {
        mask |= HIGHLIGHT_LINE_MASK.CJK
      }
    }
  }

  if (enforceLimits && !hasVisible) return -1
  return mask
}

/**
 * 供外部单测或自定义调试计算单行语义特征位掩码
 */
export function computeLineMask(line: string): number {
  return analyzeLineFast(line, false)
}

function compareSpanPriorityDesc(a: MatchSpan, b: MatchSpan): number {
  const priDiff = b.rule.priority - a.rule.priority
  if (priDiff !== 0) return priDiff
  const lenDiff = b.end - b.start - (a.end - a.start)
  if (lenDiff !== 0) return lenDiff
  return a.start - b.start
}

function finalizeSpan(s: MatchSpan): MatchSpan {
  if (s.rule.renderSegments && s.match && !s.segments) {
    s.segments = s.rule.renderSegments(s.match)
  }
  return s
}

function resolveMatchedSpans(text: string, groups: readonly CompiledRuleGroup[]): MatchSpan[] | null {
  if (groups.length === 0) return null
  const lineMask = analyzeLineFast(text, true)
  if (lineMask < 0) return null

  let spans: MatchSpan[] | null = null

  for (let g = 0; g < groups.length; g += 1) {
    const grp = groups[g]
    if (
      grp.groupPrefilterMask !== 0 &&
      (lineMask & grp.groupPrefilterMask) !== grp.groupPrefilterMask
    ) {
      continue
    }
    if (grp.groupPrefilterAnyMask !== 0 && (lineMask & grp.groupPrefilterAnyMask) === 0) {
      continue
    }
    if (grp.groupPrefilter && !grp.groupPrefilter(text)) {
      continue
    }

    const rules = grp.rules
    for (let i = 0; i < rules.length; i += 1) {
      const rule = rules[i]
      if (rule.prefilterMask !== 0 && (lineMask & rule.prefilterMask) !== rule.prefilterMask) {
        continue
      }
      if (rule.prefilterAnyMask !== 0 && (lineMask & rule.prefilterAnyMask) === 0) {
        continue
      }
      if (rule.prefilter && !rule.prefilter(text)) {
        continue
      }

      const re = rule.regex
      re.lastIndex = 0
      let match: RegExpExecArray | null
      let guard = 0
      while ((match = re.exec(text)) !== null) {
        guard += 1
        if (guard > MAX_MATCHES_PER_RULE) break
        const matched = match[0]
        if (!matched) {
          if (re.lastIndex >= text.length) break
          const code = text.charCodeAt(re.lastIndex)
          re.lastIndex += code >= 0xd800 && code <= 0xdbff ? 2 : 1
          continue
        }
        if (!spans) spans = []
        spans.push({
          start: match.index,
          end: match.index + matched.length,
          rule,
          match: rule.renderSegments ? match : undefined,
          segments: undefined
        })
        if (!re.global) break
      }
    }
  }

  if (!spans || spans.length === 0) return null
  if (spans.length === 1) {
    finalizeSpan(spans[0])
    return spans
  }

  // 高频双区间免排序快速路径：消除绝大多数短行的排序与数组分配开销
  if (spans.length === 2) {
    const a = spans[0]
    const b = spans[1]
    if (a.end <= b.start) {
      finalizeSpan(a)
      finalizeSpan(b)
      return spans
    }
    if (b.end <= a.start) {
      finalizeSpan(b)
      finalizeSpan(a)
      return [b, a]
    }
    const winner = compareSpanPriorityDesc(a, b) <= 0 ? a : b
    finalizeSpan(winner)
    return [winner]
  }

  // 按优先级降序、跨度降序、起点升序消解重叠；小列表走手工插入排序消灭 JS sort 回调分配
  const n = spans.length
  if (n <= 32) {
    for (let i = 1; i < n; i += 1) {
      const cur = spans[i]
      let j = i - 1
      while (j >= 0 && compareSpanPriorityDesc(spans[j], cur) > 0) {
        spans[j + 1] = spans[j]
        j -= 1
      }
      spans[j + 1] = cur
    }
  } else {
    spans.sort(compareSpanPriorityDesc)
  }

  // accepted 保持按 start 严格升序且互不重叠，查重与插入定位在一次扫描内早停完成
  const accepted: MatchSpan[] = []
  for (let i = 0; i < n; i += 1) {
    const s = spans[i]
    const sStart = s.start
    const sEnd = s.end
    const accLen = accepted.length
    let insertAt = accLen
    let overlaps = false

    for (let j = 0; j < accLen; j += 1) {
      const a = accepted[j]
      if (a.end <= sStart) continue
      if (a.start < sEnd) {
        overlaps = true
      } else {
        insertAt = j
      }
      break
    }

    if (!overlaps) {
      finalizeSpan(s)
      if (insertAt === accLen) {
        accepted.push(s)
      } else {
        accepted.push(s)
        for (let k = accLen; k > insertAt; k -= 1) {
          accepted[k] = accepted[k - 1]
        }
        accepted[insertAt] = s
      }
    }
  }

  return accepted
}

// ============================================================================
// ANSI SGR 精确开闭与远端修饰还原
// ============================================================================

const DEFAULT_BASE_SGR_STATE: AnsiSgrState = {
  hasExplicitFg: false,
  inInverse: false,
  inBold: false,
  inDim: false,
  inUnderline: false,
  inAltScreen: false
}

function formatStyledTextAnsi(
  text: string,
  fgSgr: string,
  wantBold: boolean,
  wantDim: boolean,
  wantUnderline: boolean,
  baseState: AnsiSgrState
): string {
  const hasFg = fgSgr.length > 0
  if (!wantBold && !wantDim && !wantUnderline) {
    return hasFg ? `${fgSgr}${text}${SGR_RESET_FG}` : text
  }

  const openBold = wantBold && !baseState.inBold
  const openDim = wantDim && !baseState.inDim
  const openUnderline = wantUnderline && !baseState.inUnderline

  if (!hasFg && !openBold && !openDim && !openUnderline) {
    return text
  }

  let prefix = ''
  if (openBold) prefix += SGR_BOLD_ON
  if (openDim) prefix += SGR_DIM_ON
  if (openUnderline) prefix += SGR_UNDERLINE_ON
  if (hasFg) prefix += fgSgr

  let suffix = ''
  if (openBold || openDim) {
    suffix += SGR_BOLD_DIM_OFF
    if (baseState.inBold && !openBold) suffix += SGR_BOLD_ON
    if (baseState.inDim && !openDim) suffix += SGR_DIM_ON
  }
  if (openUnderline) {
    suffix += SGR_UNDERLINE_OFF
  }
  if (hasFg) {
    suffix += SGR_RESET_FG
  }

  return `${prefix}${text}${suffix}`
}

const TONE_KEY_LIST: readonly HighlightColorKey[] = [
  'cyan',
  'blue',
  'green',
  'yellow',
  'amber',
  'red',
  'purple',
  'muted'
]

function createSgrResolver(mode: 'dark' | 'light', terminalTheme?: ITheme): (key: string) => string {
  const table: Record<string, string> = Object.create(null)
  for (let i = 0; i < TONE_KEY_LIST.length; i += 1) {
    const k = TONE_KEY_LIST[i]
    table[k] = resolveColorSgr(k, mode, terminalTheme)
  }
  return (key: string): string => {
    let val = table[key]
    if (val === undefined) {
      val = resolveColorSgr(key, mode, terminalTheme)
      table[key] = val
    }
    return val
  }
}

function createCssResolver(mode: 'dark' | 'light', terminalTheme?: ITheme): (key: string) => string {
  const table: Record<string, string> = Object.create(null)
  for (let i = 0; i < TONE_KEY_LIST.length; i += 1) {
    const k = TONE_KEY_LIST[i]
    table[k] = resolveHighlightCssColor(k, mode, terminalTheme)
  }
  return (key: string): string => {
    let val = table[key]
    if (val === undefined) {
      val = resolveHighlightCssColor(key, mode, terminalTheme)
      table[key] = val
    }
    return val
  }
}

function pushStyledTextAnsiParts(
  parts: string[],
  text: string,
  fgSgr: string,
  wantBold: boolean,
  wantDim: boolean,
  wantUnderline: boolean,
  baseState: AnsiSgrState
): void {
  const hasFg = fgSgr.length > 0
  if (!wantBold && !wantDim && !wantUnderline) {
    if (hasFg) {
      parts.push(fgSgr, text, SGR_RESET_FG)
    } else {
      parts.push(text)
    }
    return
  }

  const openBold = wantBold && !baseState.inBold
  const openDim = wantDim && !baseState.inDim
  const openUnderline = wantUnderline && !baseState.inUnderline

  if (!hasFg && !openBold && !openDim && !openUnderline) {
    parts.push(text)
    return
  }

  if (openBold) parts.push(SGR_BOLD_ON)
  if (openDim) parts.push(SGR_DIM_ON)
  if (openUnderline) parts.push(SGR_UNDERLINE_ON)
  if (hasFg) parts.push(fgSgr)
  parts.push(text)
  if (openBold || openDim) {
    parts.push(SGR_BOLD_DIM_OFF)
    if (baseState.inBold && !openBold) parts.push(SGR_BOLD_ON)
    if (baseState.inDim && !openDim) parts.push(SGR_DIM_ON)
  }
  if (openUnderline) parts.push(SGR_UNDERLINE_OFF)
  if (hasFg) parts.push(SGR_RESET_FG)
}

function pushStyledSegmentsAnsiParts(
  parts: string[],
  segs: readonly HighlightStyledSegment[],
  resolveSgr: (key: string) => string,
  baseState: AnsiSgrState,
  parentFlags: HighlightStyleFlags
): void {
  for (let i = 0; i < segs.length; i += 1) {
    const s = segs[i]
    if (!s.text) continue
    const colorKey = s.tone ?? s.color
    const fgSgr = colorKey ? resolveSgr(colorKey) : ''
    const hasAccent = Boolean(colorKey)
    const wantBold = s.bold ?? (hasAccent ? Boolean(parentFlags.bold) : false)
    const wantDim = s.dim ?? (hasAccent ? Boolean(parentFlags.dim) : false)
    const wantUnderline = s.underline ?? (hasAccent ? Boolean(parentFlags.underline) : false)

    pushStyledTextAnsiParts(parts, s.text, fgSgr, wantBold, wantDim, wantUnderline, baseState)
  }
}

function renderStyledSegmentsAnsi(
  segs: readonly HighlightStyledSegment[],
  resolveSgr: (key: string) => string,
  baseState: AnsiSgrState,
  parentFlags: HighlightStyleFlags
): string {
  const parts: string[] = []
  pushStyledSegmentsAnsiParts(parts, segs, resolveSgr, baseState, parentFlags)
  return parts.join('')
}

function highlightPlainSegment(
  text: string,
  groups: readonly CompiledRuleGroup[],
  resolveSgr: (key: string) => string,
  baseState: AnsiSgrState
): string {
  const spans = resolveMatchedSpans(text, groups)
  if (!spans) return text

  // 常见单区间命中快速路径：跳过临时数组分配
  if (spans.length === 1) {
    const only = spans[0]
    const r = only.rule
    if (only.segments) {
      const rendered = renderStyledSegmentsAnsi(only.segments, resolveSgr, baseState, r)
      return `${text.slice(0, only.start)}${rendered}${text.slice(only.end)}`
    }
    const styled = formatStyledTextAnsi(
      text.slice(only.start, only.end),
      r.sgr,
      Boolean(r.bold),
      Boolean(r.dim),
      Boolean(r.underline),
      baseState
    )
    return `${text.slice(0, only.start)}${styled}${text.slice(only.end)}`
  }

  // 双区间无分段渲染且无修饰快速路径：零 parts 数组与 join 分配
  if (spans.length === 2) {
    const a = spans[0]
    const b = spans[1]
    const ra = a.rule
    const rb = b.rule
    if (
      !a.segments &&
      !b.segments &&
      !ra.bold &&
      !ra.dim &&
      !ra.underline &&
      !rb.bold &&
      !rb.dim &&
      !rb.underline
    ) {
      const s0 = a.start > 0 ? text.slice(0, a.start) : ''
      const t1 = text.slice(a.start, a.end)
      const mid = b.start > a.end ? text.slice(a.end, b.start) : ''
      const t2 = text.slice(b.start, b.end)
      const tail = b.end < text.length ? text.slice(b.end) : ''
      return `${s0}${ra.sgr}${t1}${SGR_RESET_FG}${mid}${rb.sgr}${t2}${SGR_RESET_FG}${tail}`
    }
  }

  const parts: string[] = []
  let pos = 0
  for (let i = 0; i < spans.length; i += 1) {
    const span = spans[i]
    const r = span.rule
    if (span.start > pos) {
      parts.push(text.slice(pos, span.start))
    }
    if (span.segments) {
      pushStyledSegmentsAnsiParts(parts, span.segments, resolveSgr, baseState, r)
    } else if (!r.bold && !r.dim && !r.underline) {
      if (r.sgr) {
        parts.push(r.sgr, text.slice(span.start, span.end), SGR_RESET_FG)
      } else {
        parts.push(text.slice(span.start, span.end))
      }
    } else {
      pushStyledTextAnsiParts(
        parts,
        text.slice(span.start, span.end),
        r.sgr,
        Boolean(r.bold),
        Boolean(r.dim),
        Boolean(r.underline),
        baseState
      )
    }
    pos = span.end
  }
  if (pos < text.length) {
    parts.push(text.slice(pos))
  }
  return parts.join('')
}

// ============================================================================
// 高复用预编译预览器与向后兼容单行预览 API
// ============================================================================

/**
 * 创建可重复调用的预编译行级高亮预览器（适用于设置页多场景预览及会话日志大批次回放）
 */
export function createPreviewHighlighter(
  mode: 'dark' | 'light',
  customRules?: readonly TerminalHighlightRule[],
  terminalTheme?: ITheme,
  draftRule?: { pattern: string; color: string },
  builtinSpecs: readonly BuiltinRuleSpec[] = registeredBuiltinSpecs
): PreviewHighlighter {
  const { groups } = compileHighlightPlan(customRules, mode, terminalTheme, draftRule, builtinSpecs)
  const getCssColor = createCssResolver(mode, terminalTheme)

  return {
    highlightLine(line: string): { segments: HighlightStyledSegment[]; draftHits: number } {
      if (!line) return { segments: [], draftHits: 0 }
      const spans = resolveMatchedSpans(line, groups)
      if (!spans) {
        return { segments: [{ text: line }], draftHits: 0 }
      }

      const segments: HighlightStyledSegment[] = []
      let pos = 0
      let draftHits = 0

      for (let i = 0; i < spans.length; i += 1) {
        const span = spans[i]
        const r = span.rule
        if (span.start > pos) {
          segments.push({ text: line.slice(pos, span.start) })
        }
        if (r.isDraft) draftHits += 1

        if (span.segments) {
          for (let j = 0; j < span.segments.length; j += 1) {
            const seg = span.segments[j]
            if (!seg.text) continue
            const rawColor = seg.color ?? seg.tone
            const hasAccent = Boolean(rawColor)
            const bold = seg.bold ?? (hasAccent ? r.bold : undefined)
            const dim = seg.dim ?? (hasAccent ? r.dim : undefined)
            const underline = seg.underline ?? (hasAccent ? r.underline : undefined)

            const item: HighlightStyledSegment = { text: seg.text }
            if (seg.tone) item.tone = seg.tone
            if (rawColor) item.color = seg.color ?? getCssColor(rawColor)
            if (r.isDraft || seg.isDraft) item.isDraft = true
            if (bold) item.bold = true
            if (dim) item.dim = true
            if (underline) item.underline = true
            segments.push(item)
          }
        } else {
          const item: HighlightStyledSegment = {
            text: line.slice(span.start, span.end),
            color: r.color
          }
          if (r.tone) item.tone = r.tone
          if (r.isDraft) item.isDraft = true
          if (r.bold) item.bold = true
          if (r.dim) item.dim = true
          if (r.underline) item.underline = true
          segments.push(item)
        }
        pos = span.end
      }

      if (pos < line.length) {
        segments.push({ text: line.slice(pos) })
      }
      return { segments, draftHits }
    }
  }
}

/**
 * 供设置页语义高亮预览复用：与真实终端引擎共用完全一致的规则编译与区间消解逻辑
 */
export function highlightLineToPreviewSegments(
  line: string,
  mode: 'dark' | 'light',
  customRules?: readonly TerminalHighlightRule[],
  terminalTheme?: ITheme,
  draftRule?: { pattern: string; color: string }
): { segments: HighlightStyledSegment[]; draftHits: number } {
  return createPreviewHighlighter(mode, customRules, terminalTheme, draftRule).highlightLine(line)
}

// ============================================================================
// 流式 ANSI 安全语义高亮处理器
// ============================================================================

/**
 * 判断纯 ASCII 短交互回显包（<= 8 字节且不含换行/空格/斜杠/点号/冒号/高位 UTF-8 续字节）
 * 返回 null 表示不满足短包直通条件，需走常规解码与解析
 */
function inspectShortInteractivePayload(payload: Uint8Array): { hasEsc: boolean } | null {
  const len = payload.byteLength
  if (len > SHORT_INTERACTIVE_MAX_BYTES) return null
  let hasEsc = false
  for (let i = 0; i < len; i += 1) {
    const b = payload[i]
    // 含多字节 UTF-8 时不跳过解码，防止上游分包截断的半个字符滞留在解码器缓冲中
    if (b >= 0x80) return null
    // 0x0a(\n), 0x20( ), 0x2f(/), 0x2e(.), 0x3a(:)
    if (b === 0x0a || b === 0x20 || b === 0x2f || b === 0x2e || b === 0x3a) {
      return null
    }
    if (b === 0x1b) hasEsc = true
  }
  return { hasEsc }
}

type AnsiParserState =
  | 'text'
  | 'esc'
  | 'csi'
  | 'osc'
  | 'osc_esc'
  | 'string_seq'
  | 'string_esc'
  | 'charset'

/**
 * 流式 ANSI 安全语义高亮处理器
 */
export class TerminalSemanticHighlighter {
  private ansiState: AnsiParserState = 'text'
  private csiBuf = ''
  private readonly sgrState: AnsiSgrState = {
    hasExplicitFg: false,
    inInverse: false,
    inBold: false,
    inDim: false,
    inUnderline: false,
    inAltScreen: false
  }
  private decoder = new TextDecoder('utf-8', { fatal: false })
  private encoder = new TextEncoder()
  private utf8Need = 0
  private utf8LowerBound = 0x80
  private utf8UpperBound = 0xbf
  private readonly pendingUtf8Bytes = new Uint8Array(3)
  private pendingUtf8Len = 0
  private groups: CompiledRuleGroup[]
  private resolveSgr: (key: string) => string
  private builtinSpecsOverride?: readonly BuiltinRuleSpec[]

  constructor(
    mode: 'dark' | 'light',
    customRules?: readonly TerminalHighlightRule[],
    terminalTheme?: ITheme,
    builtinSpecs?: readonly BuiltinRuleSpec[]
  ) {
    this.builtinSpecsOverride = builtinSpecs
    this.resolveSgr = createSgrResolver(mode, terminalTheme)
    this.groups = compileHighlightPlan(
      customRules,
      mode,
      terminalTheme,
      undefined,
      builtinSpecs ?? registeredBuiltinSpecs
    ).groups
  }

  public updateConfig(
    mode: 'dark' | 'light',
    customRules?: readonly TerminalHighlightRule[],
    terminalTheme?: ITheme,
    builtinSpecs?: readonly BuiltinRuleSpec[]
  ) {
    if (builtinSpecs !== undefined) {
      this.builtinSpecsOverride = builtinSpecs
    }
    this.resolveSgr = createSgrResolver(mode, terminalTheme)
    this.groups = compileHighlightPlan(
      customRules,
      mode,
      terminalTheme,
      undefined,
      this.builtinSpecsOverride ?? registeredBuiltinSpecs
    ).groups
  }

  public reset() {
    this.ansiState = 'text'
    this.csiBuf = ''
    this.sgrState.hasExplicitFg = false
    this.sgrState.inInverse = false
    this.sgrState.inBold = false
    this.sgrState.inDim = false
    this.sgrState.inUnderline = false
    this.sgrState.inAltScreen = false
    this.resetUtf8Decoder()
  }

  private resetUtf8Decoder() {
    this.decoder = new TextDecoder('utf-8', { fatal: false })
    this.utf8Need = 0
    this.utf8LowerBound = 0x80
    this.utf8UpperBound = 0xbf
    this.pendingUtf8Len = 0
  }

  private feedUtf8StateByte(b: number) {
    if (this.utf8Need > 0) {
      if (b >= this.utf8LowerBound && b <= this.utf8UpperBound) {
        this.utf8Need -= 1
        this.utf8LowerBound = 0x80
        this.utf8UpperBound = 0xbf
        if (this.utf8Need === 0) {
          this.pendingUtf8Len = 0
        } else {
          this.pendingUtf8Bytes[this.pendingUtf8Len] = b
          this.pendingUtf8Len += 1
        }
        return
      }
      this.utf8Need = 0
      this.utf8LowerBound = 0x80
      this.utf8UpperBound = 0xbf
      this.pendingUtf8Len = 0
    }
    if (b < 0x80) return
    if (b >= 0xc2 && b <= 0xdf) {
      this.utf8Need = 1
    } else if (b === 0xe0) {
      this.utf8Need = 2
      this.utf8LowerBound = 0xa0
    } else if (b === 0xed) {
      this.utf8Need = 2
      this.utf8UpperBound = 0x9f
    } else if ((b >= 0xe1 && b <= 0xec) || b === 0xee || b === 0xef) {
      this.utf8Need = 2
    } else if (b === 0xf0) {
      this.utf8Need = 3
      this.utf8LowerBound = 0x90
    } else if (b >= 0xf1 && b <= 0xf3) {
      this.utf8Need = 3
    } else if (b === 0xf4) {
      this.utf8Need = 3
      this.utf8UpperBound = 0x8f
    }
    if (this.utf8Need > 0) {
      this.pendingUtf8Bytes[0] = b
      this.pendingUtf8Len = 1
    }
  }

  private updateUtf8TailState(payload: Uint8Array) {
    const len = payload.byteLength
    if (len === 0) return
    if (payload[len - 1] < 0x80) {
      this.utf8Need = 0
      this.utf8LowerBound = 0x80
      this.utf8UpperBound = 0xbf
      this.pendingUtf8Len = 0
      return
    }
    if (this.utf8Need > 0 && len < 4) {
      for (let i = 0; i < len; i += 1) {
        this.feedUtf8StateByte(payload[i])
      }
      return
    }
    this.utf8Need = 0
    this.utf8LowerBound = 0x80
    this.utf8UpperBound = 0xbf
    this.pendingUtf8Len = 0
    const start = len > 4 ? len - 4 : 0
    for (let i = start; i < len; i += 1) {
      this.feedUtf8StateByte(payload[i])
    }
  }

  public getAnsiState(): AnsiSgrState {
    return { ...this.sgrState }
  }

  private resetSgrAttributes() {
    this.sgrState.hasExplicitFg = false
    this.sgrState.inInverse = false
    this.sgrState.inBold = false
    this.sgrState.inDim = false
    this.sgrState.inUnderline = false
  }

  private applySgrParams(rawParams: string) {
    if (!rawParams) {
      this.resetSgrAttributes()
      return
    }
    const parts = rawParams.split(';')
    for (let i = 0; i < parts.length; i += 1) {
      const token = parts[i]
      if (token.includes(':')) {
        const subParts = token.split(':')
        const primary = subParts[0] === '' ? 0 : Number.parseInt(subParts[0], 10)
        if (!Number.isFinite(primary)) continue
        if (primary === 0) {
          this.resetSgrAttributes()
        } else if (primary === 4) {
          const styleCode = subParts[1] === '' || subParts[1] === undefined ? 1 : Number.parseInt(subParts[1], 10)
          this.sgrState.inUnderline = Number.isFinite(styleCode) ? styleCode !== 0 : true
        } else if (primary === 38) {
          this.sgrState.hasExplicitFg = true
        }
        continue
      }

      const code = token === '' ? 0 : Number.parseInt(token, 10)
      if (!Number.isFinite(code)) continue
      if (code === 0) {
        this.resetSgrAttributes()
      } else if (code === 1) {
        this.sgrState.inBold = true
      } else if (code === 2) {
        this.sgrState.inDim = true
      } else if (code === 4) {
        this.sgrState.inUnderline = true
      } else if (code === 7) {
        this.sgrState.inInverse = true
      } else if (code === 22) {
        this.sgrState.inBold = false
        this.sgrState.inDim = false
      } else if (code === 24) {
        this.sgrState.inUnderline = false
      } else if (code === 27) {
        this.sgrState.inInverse = false
      } else if (code === 39) {
        this.sgrState.hasExplicitFg = false
      } else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) {
        this.sgrState.hasExplicitFg = true
      } else if (code === 38) {
        this.sgrState.hasExplicitFg = true
        const sub = Number.parseInt(parts[i + 1] ?? '', 10)
        if (sub === 5) i += 2
        else if (sub === 2) i += 4
      } else if (code === 48 || code === 58) {
        const sub = Number.parseInt(parts[i + 1] ?? '', 10)
        if (sub === 5) i += 2
        else if (sub === 2) i += 4
      }
    }
  }

  private handleCsiFinal(finalChar: string) {
    const buf = this.csiBuf
    this.csiBuf = ''

    if (finalChar === 'm') {
      if (buf === '' || /^[0-9;:]*$/.test(buf)) {
        this.applySgrParams(buf)
      }
      return
    }

    if ((finalChar === 'h' || finalChar === 'l') && buf.startsWith('?')) {
      const codes = buf.slice(1).split(';')
      for (const c of codes) {
        if (c === '1049' || c === '1047' || c === '47') {
          this.sgrState.inAltScreen = finalChar === 'h'
        }
      }
    }
  }

  /**
   * 仅推进状态机（用于备用屏、后台标签节流或超大流式输出时保持 SGR / AltScreen 状态同步而不做着色与字符串分配）
   */
  public feedPassthrough(payload: Uint8Array): void {
    const hadPending = this.utf8Need > 0
    const text = this.decoder.decode(payload, { stream: true })
    this.updateUtf8TailState(payload)
    if (text) {
      this.processText(text, false)
    }
    // 透传模式已把原始 payload 交予终端直接解码；若残留半字节需重置，防止切回高亮时重复吐字
    if (hadPending || this.utf8Need > 0) {
      this.resetUtf8Decoder()
    }
  }

  /**
   * 对普通缓冲区 PTY 输出做语义高亮；短交互回显包走 O(1) 快速通道零正则返回
   */
  public transform(payload: Uint8Array, isNormalBuffer: boolean): Uint8Array {
    if (payload.byteLength === 0) return payload

    const hadPending = this.utf8Need > 0
    if (!hadPending) {
      const shortInfo = inspectShortInteractivePayload(payload)
      if (shortInfo) {
        if (shortInfo.hasEsc || this.ansiState !== 'text') {
          this.feedPassthrough(payload)
        }
        return payload
      }
    }

    if (!isNormalBuffer || payload.byteLength > MAX_HIGHLIGHT_CHUNK_BYTES) {
      if (hadPending) {
        const prefixLen = this.pendingUtf8Len
        const prefix = this.pendingUtf8Bytes.slice(0, prefixLen)
        this.feedPassthrough(payload)
        const merged = new Uint8Array(prefixLen + payload.byteLength)
        merged.set(prefix, 0)
        merged.set(payload, prefixLen)
        return merged
      }
      this.feedPassthrough(payload)
      return payload
    }

    const decoded = this.decoder.decode(payload, { stream: true })
    this.updateUtf8TailState(payload)
    const hasPendingNow = this.utf8Need > 0

    if (!decoded) {
      return hadPending || hasPendingNow ? EMPTY_BYTES : payload
    }

    const { output, changed } = this.processText(decoded, true)
    if (!changed && !hadPending && !hasPendingNow) {
      return payload
    }
    return this.encoder.encode(output)
  }

  /**
   * 纯文本辅助接口（供单测或设置页预览调用）
   */
  public highlightString(input: string): string {
    return this.processText(input, true).output
  }

  private processText(input: string, emitHighlight: boolean): { output: string; changed: boolean } {
    const len = input.length
    if (len === 0) return { output: input, changed: false }

    // 单行纯文本无 ANSI 转义快速路径
    if (
      this.ansiState === 'text' &&
      input.indexOf('\x1b') === -1 &&
      input.indexOf('\n') === -1 &&
      input.indexOf('\r') === -1
    ) {
      if (
        !emitHighlight ||
        this.sgrState.inAltScreen ||
        this.sgrState.hasExplicitFg ||
        this.sgrState.inInverse
      ) {
        return { output: input, changed: false }
      }
      const colored = highlightPlainSegment(input, this.groups, this.resolveSgr, this.sgrState)
      return colored === input ? { output: input, changed: false } : { output: colored, changed: true }
    }

    let chunks: string[] | null = null
    let rawCursor = 0

    const emitPlainSlice = (start: number, end: number) => {
      if (end <= start) return
      const seg = input.slice(start, end)
      const colored = highlightPlainSegment(seg, this.groups, this.resolveSgr, this.sgrState)
      if (colored !== seg) {
        if (!chunks) chunks = []
        if (start > rawCursor) chunks.push(input.slice(rawCursor, start))
        chunks.push(colored)
        rawCursor = end
      }
    }

    const emitPlainLineByCr = (start: number, end: number) => {
      if (end <= start) return
      const firstCr = input.indexOf('\r', start)
      if (firstCr === -1 || firstCr >= end) {
        emitPlainSlice(start, end)
        return
      }
      let pos = start
      let cr = firstCr
      while (pos < end) {
        if (cr === -1 || cr >= end) {
          emitPlainSlice(pos, end)
          break
        }
        emitPlainSlice(pos, cr)
        pos = cr + 1
        cr = pos < end ? input.indexOf('\r', pos) : -1
      }
    }

    const emitPlainBlock = (blockStart: number, blockEnd: number) => {
      let pos = blockStart
      let nl = input.indexOf('\n', pos)
      while (pos < blockEnd) {
        if (nl === -1 || nl >= blockEnd) {
          emitPlainLineByCr(pos, blockEnd)
          break
        }
        emitPlainLineByCr(pos, nl)
        pos = nl + 1
        nl = pos < blockEnd ? input.indexOf('\n', pos) : -1
      }
    }

    let cursor = 0
    while (cursor < len) {
      if (this.ansiState === 'text') {
        const nextEsc = input.indexOf('\x1b', cursor)
        const plainEnd = nextEsc === -1 ? len : nextEsc
        if (
          plainEnd > cursor &&
          emitHighlight &&
          !this.sgrState.inAltScreen &&
          !this.sgrState.hasExplicitFg &&
          !this.sgrState.inInverse
        ) {
          emitPlainBlock(cursor, plainEnd)
        }
        if (nextEsc === -1) break
        this.ansiState = 'esc'
        cursor = nextEsc + 1
        continue
      }

      const code = input.charCodeAt(cursor)
      switch (this.ansiState) {
        case 'esc': {
          const ch = input[cursor]
          if (ch === '[') {
            this.csiBuf = ''
            this.ansiState = 'csi'
          } else if (ch === ']') {
            this.ansiState = 'osc'
          } else if (ch === 'P' || ch === '_' || ch === '^' || ch === 'X') {
            this.ansiState = 'string_seq'
          } else if (ch === '(' || ch === ')' || ch === '*' || ch === '+' || ch === '#') {
            this.ansiState = 'charset'
          } else {
            this.ansiState = 'text'
          }
          break
        }
        case 'charset': {
          this.ansiState = 'text'
          break
        }
        case 'csi': {
          if (code === 0x1b) {
            this.csiBuf = ''
            this.ansiState = 'esc'
          } else if (code >= 0x40 && code <= 0x7e) {
            this.handleCsiFinal(input[cursor])
            this.ansiState = 'text'
          } else if (this.csiBuf.length < 64) {
            this.csiBuf += input[cursor]
          }
          break
        }
        case 'osc': {
          if (code === 0x07) {
            this.ansiState = 'text'
          } else if (code === 0x1b) {
            this.ansiState = 'osc_esc'
          }
          break
        }
        case 'osc_esc': {
          if (code === 0x5c) {
            this.ansiState = 'text'
          } else if (code !== 0x1b) {
            this.ansiState = 'osc'
          }
          break
        }
        case 'string_seq': {
          if (code === 0x1b) {
            this.ansiState = 'string_esc'
          }
          break
        }
        case 'string_esc': {
          if (code === 0x5c) {
            this.ansiState = 'text'
          } else if (code !== 0x1b) {
            this.ansiState = 'string_seq'
          }
          break
        }
      }
      cursor += 1
    }

    if (!chunks) {
      return { output: input, changed: false }
    }
    const outChunks: string[] = chunks
    if (rawCursor < len) {
      outChunks.push(input.slice(rawCursor))
    }
    return { output: outChunks.join(''), changed: true }
  }
}

export { DEFAULT_BASE_SGR_STATE }
