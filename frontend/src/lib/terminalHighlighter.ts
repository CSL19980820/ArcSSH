import type { ITheme } from '@xterm/xterm'
import type { TerminalHighlightRule } from '@/types/arcssh'

export type HighlightColorKey =
  | 'cyan'
  | 'blue'
  | 'green'
  | 'yellow'
  | 'amber'
  | 'red'
  | 'purple'

export interface HighlightColorPalette {
  dark: readonly [number, number, number]
  light: readonly [number, number, number]
}

export const HIGHLIGHT_COLOR_PALETTE: Record<HighlightColorKey, HighlightColorPalette> = {
  cyan: { dark: [103, 212, 224], light: [14, 124, 134] },
  blue: { dark: [110, 178, 245], light: [34, 108, 196] },
  green: { dark: [102, 204, 142], light: [34, 134, 78] },
  yellow: { dark: [230, 200, 118], light: [158, 106, 16] },
  amber: { dark: [232, 174, 86], light: [172, 106, 18] },
  red: { dark: [236, 118, 126], light: [190, 52, 62] },
  purple: { dark: [186, 152, 242], light: [122, 78, 188] }
}

interface CompiledRule {
  id: string
  regex: RegExp
  priority: number
  sgr: string
}

interface MatchSpan {
  start: number
  end: number
  priority: number
  sgr: string
}

const MAX_HIGHLIGHT_CHUNK_BYTES = 64 * 1024
const SHORT_INTERACTIVE_MAX_BYTES = 8
const SGR_RESET_FG = '\x1b[39m'

const HEX6_RE = /^#?([0-9a-f]{6})$/i
const HEX3_RE = /^#?([0-9a-f]{3})$/i

function parseHexToRgb(raw?: string): readonly [number, number, number] | null {
  if (!raw) return null
  const trimmed = raw.trim()
  const m6 = HEX6_RE.exec(trimmed)
  if (m6) {
    const n = Number.parseInt(m6[1], 16)
    return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff]
  }
  const m3 = HEX3_RE.exec(trimmed)
  if (m3) {
    const s = m3[1]
    return [
      Number.parseInt(s[0] + s[0], 16),
      Number.parseInt(s[1] + s[1], 16),
      Number.parseInt(s[2] + s[2], 16)
    ]
  }
  return null
}

function pickThemeAnsiColor(key: HighlightColorKey, terminalTheme?: ITheme): string | undefined {
  if (!terminalTheme) return undefined
  switch (key) {
    case 'cyan':
      return terminalTheme.cyan
    case 'blue':
      return terminalTheme.blue
    case 'green':
      return terminalTheme.green
    case 'yellow':
    case 'amber':
      return terminalTheme.yellow
    case 'red':
      return terminalTheme.red
    case 'purple':
      return terminalTheme.magenta
  }
}

function resolveColorSgr(
  color: string,
  mode: 'dark' | 'light',
  terminalTheme?: ITheme
): string {
  const key = color.trim().toLowerCase()
  if (key in HIGHLIGHT_COLOR_PALETTE) {
    const themeHex = pickThemeAnsiColor(key as HighlightColorKey, terminalTheme)
    const themeRgb = parseHexToRgb(themeHex)
    const [r, g, b] = themeRgb ?? HIGHLIGHT_COLOR_PALETTE[key as HighlightColorKey][mode]
    return `\x1b[38;2;${r};${g};${b}m`
  }
  const customRgb = parseHexToRgb(key)
  if (customRgb) {
    return `\x1b[38;2;${customRgb[0]};${customRgb[1]};${customRgb[2]}m`
  }
  const fallbackRgb = parseHexToRgb(terminalTheme?.blue) ?? HIGHLIGHT_COLOR_PALETTE.blue[mode]
  return `\x1b[38;2;${fallbackRgb[0]};${fallbackRgb[1]};${fallbackRgb[2]}m`
}

export interface BuiltinRuleSpec {
  id: string
  name: string
  pattern: string
  flags: string
  color: HighlightColorKey
  priority: number
}

/**
 * 7 组克制语义高亮内置规则（优先级用于消解重叠区间，如路径内含 error.log 时保留完整路径着色）
 */
export const BUILTIN_HIGHLIGHT_SPECS: readonly BuiltinRuleSpec[] = [
  {
    id: 'builtin-datetime',
    name: '日期时间',
    pattern:
      '\\b(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\\s+\\d{1,2}\\s+\\d{2}:\\d{2}:\\d{2}(?:\\s+[A-Z]{2,5})?\\s+\\d{4}|\\d{4}[-/]\\d{2}[-/]\\d{2}[T\\s]\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{1,6})?(?:Z|[+-]\\d{2}:?\\d{2})?|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\\s+\\d{1,2}\\s+\\d{2}:\\d{2}:\\d{2})\\b',
    flags: 'g',
    color: 'cyan',
    priority: 100
  },
  {
    id: 'builtin-ip',
    name: 'IP 地址与端口',
    pattern:
      '(?<![\\d.])(?:(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)\\.){3}(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)(?::\\d{1,5}|/\\d{1,2})?(?![\\d.])',
    flags: 'g',
    color: 'blue',
    priority: 95
  },
  {
    id: 'builtin-path',
    name: '文件路径',
    pattern:
      '(?:(?<=^)|(?<=[\\s"\'(=:,\\[]))/(?:[A-Za-z0-9._@+-]+(?:/[A-Za-z0-9._@+-]+)*/?)(?=$|[\\s"\')\\],;:])',
    flags: 'g',
    color: 'yellow',
    priority: 85
  },
  {
    id: 'builtin-error',
    name: '错误与失败',
    pattern:
      '\\b(?:ERROR|FATAL|CRITICAL|PANIC|SEVERE|FAILED|FAILURE|Exception|Traceback|OOM|refused)\\b|Permission denied|Connection refused|No such file or directory|command not found',
    flags: 'gi',
    color: 'red',
    priority: 80
  },
  {
    id: 'builtin-warn',
    name: '警告与超时',
    pattern: '\\b(?:WARNING|WARN|DEPRECATED|timeout|timed out)\\b',
    flags: 'gi',
    color: 'yellow',
    priority: 75
  },
  {
    id: 'builtin-success',
    name: '成功与运行态',
    pattern:
      'active\\s+\\(running\\)|\\b(?:SUCCESS|SUCCEEDED|OK|RUNNING|READY|Listening|CONNECTED|PASSED)\\b',
    flags: 'g',
    color: 'green',
    priority: 70
  },
  {
    id: 'builtin-version-http',
    name: '版本号与 HTTP 状态',
    pattern: '\\bv\\d+\\.\\d+(?:\\.\\d+)?(?:[-+][A-Za-z0-9._-]+)?\\b|\\bHTTP/\\d(?:\\.\\d)?\\s+[2-5]\\d{2}\\b',
    flags: 'g',
    color: 'purple',
    priority: 65
  }
]

const HTTP_STATUS_SUBRULES: ReadonlyArray<{
  id: string
  pattern: string
  color: HighlightColorKey
  priority: number
}> = [
  { id: 'builtin-http-5xx', pattern: '\\bHTTP/\\d(?:\\.\\d)?\\s+5\\d{2}\\b', color: 'red', priority: 92 },
  { id: 'builtin-http-4xx', pattern: '\\bHTTP/\\d(?:\\.\\d)?\\s+4\\d{2}\\b', color: 'yellow', priority: 92 },
  { id: 'builtin-http-ok', pattern: '\\bHTTP/\\d(?:\\.\\d)?\\s+[23]\\d{2}\\b', color: 'green', priority: 92 }
]

const SEMVER_ONLY_PATTERN = '\\bv\\d+\\.\\d+(?:\\.\\d+)?(?:[-+][A-Za-z0-9._-]+)?\\b'

/**
 * 校验用户自定义正则表达式是否合法（避免无效正则导致运行期异常）
 */
export function validateHighlightPattern(pattern: string): { valid: boolean; error?: string } {
  const trimmed = pattern.trim()
  if (!trimmed) return { valid: false, error: '正则表达式不能为空' }
  try {
    new RegExp(trimmed, 'g')
    return { valid: true }
  } catch (err) {
    return { valid: false, error: err instanceof Error ? err.message : '正则表达式语法无效' }
  }
}

function compileRules(
  customRules: readonly TerminalHighlightRule[] | undefined,
  mode: 'dark' | 'light',
  terminalTheme?: ITheme
): CompiledRule[] {
  const compiled: CompiledRule[] = []
  const disabledBuiltinIds = new Set<string>()
  const builtinColorOverrides = new Map<string, string>()

  if (Array.isArray(customRules)) {
    let customPriority = 88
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
      try {
        compiled.push({
          id: rule.id || `custom-${compiled.length}`,
          regex: new RegExp(rule.pattern, 'g'),
          priority: customPriority,
          sgr: resolveColorSgr(rule.color || 'blue', mode, terminalTheme)
        })
        customPriority = Math.max(60, customPriority - 0.1)
      } catch {
        // 忽略非法正则，绝不阻塞终端输出
      }
    }
  }

  for (const spec of BUILTIN_HIGHLIGHT_SPECS) {
    if (disabledBuiltinIds.has(spec.id)) continue
    const effectiveColor = builtinColorOverrides.get(spec.id) || spec.color
    if (spec.id === 'builtin-version-http') {
      for (const sub of HTTP_STATUS_SUBRULES) {
        compiled.push({
          id: sub.id,
          regex: new RegExp(sub.pattern, 'g'),
          priority: sub.priority,
          sgr: resolveColorSgr(sub.color, mode, terminalTheme)
        })
      }
      compiled.push({
        id: spec.id,
        regex: new RegExp(SEMVER_ONLY_PATTERN, 'g'),
        priority: spec.priority,
        sgr: resolveColorSgr(effectiveColor, mode, terminalTheme)
      })
      continue
    }
    compiled.push({
      id: spec.id,
      regex: new RegExp(spec.pattern, spec.flags),
      priority: spec.priority,
      sgr: resolveColorSgr(effectiveColor, mode, terminalTheme)
    })
  }

  return compiled
}

function highlightPlainSegment(text: string, rules: readonly CompiledRule[]): string {
  if (text.length < 2 || rules.length === 0) return text
  if (!/[A-Za-z0-9/]/.test(text)) return text

  let spans: MatchSpan[] | null = null

  for (let i = 0; i < rules.length; i += 1) {
    const rule = rules[i]
    const re = rule.regex
    re.lastIndex = 0
    let match: RegExpExecArray | null
    let guard = 0
    while ((match = re.exec(text)) !== null) {
      guard += 1
      if (guard > 2000) break
      const matched = match[0]
      if (!matched) {
        re.lastIndex += 1
        continue
      }
      if (!spans) spans = []
      spans.push({
        start: match.index,
        end: match.index + matched.length,
        priority: rule.priority,
        sgr: rule.sgr
      })
      if (!re.global) break
    }
  }

  if (!spans) return text

  // 常见单区间命中快速路径：跳过排序与临时数组分配
  if (spans.length === 1) {
    const only = spans[0]
    return `${text.slice(0, only.start)}${only.sgr}${text.slice(only.start, only.end)}${SGR_RESET_FG}${text.slice(only.end)}`
  }

  spans.sort((a, b) => {
    if (a.start !== b.start) return a.start - b.start
    if (a.priority !== b.priority) return b.priority - a.priority
    return b.end - a.end
  })

  const parts: string[] = []
  let pos = 0
  for (let i = 0; i < spans.length; i += 1) {
    const span = spans[i]
    if (span.start < pos) continue
    if (span.start > pos) {
      parts.push(text.slice(pos, span.start))
    }
    parts.push(span.sgr, text.slice(span.start, span.end), SGR_RESET_FG)
    pos = span.end
  }
  if (pos === 0) return text
  if (pos < text.length) {
    parts.push(text.slice(pos))
  }
  return parts.join('')
}

/**
 * 判断短交互回显包（<= 8 字节且不含换行/空格/斜杠/点号/冒号），并返回是否含 ESC 字节。
 * 返回 null 表示不满足短包直通条件，需走常规解析。
 */
function inspectShortInteractivePayload(payload: Uint8Array): { hasEsc: boolean } | null {
  const len = payload.byteLength
  if (len > SHORT_INTERACTIVE_MAX_BYTES) return null
  let hasEsc = false
  for (let i = 0; i < len; i += 1) {
    const b = payload[i]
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
  private hasExplicitFg = false
  private inInverse = false
  private inAltScreen = false
  private decoder = new TextDecoder('utf-8', { fatal: false })
  private encoder = new TextEncoder()
  private rules: CompiledRule[]

  constructor(
    mode: 'dark' | 'light',
    customRules?: readonly TerminalHighlightRule[],
    terminalTheme?: ITheme
  ) {
    this.rules = compileRules(customRules, mode, terminalTheme)
  }

  public updateConfig(
    mode: 'dark' | 'light',
    customRules?: readonly TerminalHighlightRule[],
    terminalTheme?: ITheme
  ) {
    this.rules = compileRules(customRules, mode, terminalTheme)
  }

  public reset() {
    this.ansiState = 'text'
    this.csiBuf = ''
    this.hasExplicitFg = false
    this.inInverse = false
    this.inAltScreen = false
    this.decoder = new TextDecoder('utf-8', { fatal: false })
  }

  private applySgrParams(rawParams: string) {
    if (!rawParams) {
      this.hasExplicitFg = false
      this.inInverse = false
      return
    }
    const parts = rawParams.split(';')
    for (let i = 0; i < parts.length; i += 1) {
      const code = parts[i] === '' ? 0 : Number.parseInt(parts[i], 10)
      if (!Number.isFinite(code)) continue
      if (code === 0) {
        this.hasExplicitFg = false
        this.inInverse = false
      } else if (code === 7) {
        this.inInverse = true
      } else if (code === 27) {
        this.inInverse = false
      } else if (code === 39) {
        this.hasExplicitFg = false
      } else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) {
        this.hasExplicitFg = true
      } else if (code === 38) {
        this.hasExplicitFg = true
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
        this.applySgrParams(buf.includes(':') ? buf.replace(/:/g, ';') : buf)
      }
      return
    }

    if ((finalChar === 'h' || finalChar === 'l') && buf.startsWith('?')) {
      const codes = buf.slice(1).split(';')
      for (const c of codes) {
        if (c === '1049' || c === '1047' || c === '47') {
          this.inAltScreen = finalChar === 'h'
        }
      }
    }
  }

  /**
   * 仅推进状态机（用于备用屏、后台标签节流或超大流式输出时保持 SGR / AltScreen 状态同步而不做着色与字符串分配）
   */
  public feedPassthrough(payload: Uint8Array): void {
    const text = this.decoder.decode(payload, { stream: true })
    if (!text) return
    this.processText(text, false)
  }

  /**
   * 对普通缓冲区 PTY 输出做语义高亮；短交互回显包走 O(1) 快速通道零正则返回。
   */
  public transform(payload: Uint8Array, isNormalBuffer: boolean): Uint8Array {
    if (payload.byteLength === 0) return payload

    const shortInfo = inspectShortInteractivePayload(payload)
    if (shortInfo) {
      if (shortInfo.hasEsc || this.ansiState !== 'text') {
        this.feedPassthrough(payload)
      }
      return payload
    }

    if (!isNormalBuffer || payload.byteLength > MAX_HIGHLIGHT_CHUNK_BYTES) {
      this.feedPassthrough(payload)
      return payload
    }

    const decoded = this.decoder.decode(payload, { stream: true })
    if (!decoded) return payload

    const { output, changed } = this.processText(decoded, true)
    if (!changed) return payload
    return this.encoder.encode(output)
  }

  /**
   * 纯文本辅助接口（供单测或设置页预览调用）
   */
  public highlightString(input: string): string {
    return this.processText(input, true).output
  }

  private processText(input: string, emitHighlight: boolean): { output: string; changed: boolean } {
    let chunks: string[] | null = null
    let rawCursor = 0
    let plainStart = -1

    for (let i = 0; i <= input.length; i += 1) {
      const atEnd = i === input.length
      const code = atEnd ? 0 : input.charCodeAt(i)
      const shouldFlush =
        plainStart >= 0 &&
        (atEnd ||
          (this.ansiState === 'text' && (code === 0x1b || code === 0x0d || code === 0x0a)))

      if (shouldFlush) {
        const start = plainStart
        plainStart = -1
        if (emitHighlight && !this.inAltScreen && !this.hasExplicitFg && !this.inInverse) {
          const seg = input.slice(start, i)
          const colored = highlightPlainSegment(seg, this.rules)
          if (colored !== seg) {
            if (!chunks) chunks = []
            if (start > rawCursor) chunks.push(input.slice(rawCursor, start))
            chunks.push(colored)
            rawCursor = i
          }
        }
      }

      if (atEnd) break

      switch (this.ansiState) {
        case 'text': {
          if (code === 0x1b) {
            this.ansiState = 'esc'
          } else if (code !== 0x0d && code !== 0x0a && emitHighlight && plainStart < 0) {
            plainStart = i
          }
          break
        }
        case 'esc': {
          const ch = input[i]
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
          if (code >= 0x40 && code <= 0x7e) {
            this.handleCsiFinal(input[i])
            this.ansiState = 'text'
          } else if (this.csiBuf.length < 64) {
            this.csiBuf += input[i]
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
    }

    if (!chunks) {
      return { output: input, changed: false }
    }
    if (rawCursor < input.length) {
      chunks.push(input.slice(rawCursor))
    }
    return { output: chunks.join(''), changed: true }
  }
}
