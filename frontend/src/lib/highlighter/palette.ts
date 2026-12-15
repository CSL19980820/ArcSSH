import type { ITheme } from '@xterm/xterm'
import type {
  HighlightColorKey,
  HighlightColorPalette,
  HighlightRuleCategoryMeta
} from './types'

/**
 * 八色语义高亮调色板（兼顾深色/浅色终端高对比度与视觉克制感）
 */
export const HIGHLIGHT_COLOR_PALETTE: Record<HighlightColorKey, HighlightColorPalette> = {
  cyan: { dark: [103, 212, 224], light: [14, 124, 134] },
  blue: { dark: [110, 178, 245], light: [34, 108, 196] },
  green: { dark: [102, 204, 142], light: [34, 134, 78] },
  yellow: { dark: [230, 200, 118], light: [158, 106, 16] },
  amber: { dark: [232, 162, 82], light: [176, 94, 14] },
  red: { dark: [236, 118, 126], light: [190, 52, 62] },
  purple: { dark: [186, 152, 242], light: [122, 78, 188] },
  muted: { dark: [130, 138, 154], light: [108, 114, 128] }
}

/**
 * 语义高亮单趟行特征位掩码常量（占 bit 0..30，保证 JS 按位运算全程非负整数、零堆分配）
 */
export const HIGHLIGHT_LINE_MASK = {
  DIGIT: 1 << 0,
  LOWER: 1 << 1,
  UPPER: 1 << 2,
  UPPER_PAIR: 1 << 3,
  FOUR_DIGITS: 1 << 4,
  CJK: 1 << 5,
  SPACE: 1 << 6,
  COLON: 1 << 7,
  SLASH: 1 << 8,
  BACKSLASH: 1 << 9,
  DASH: 1 << 10,
  EQ: 1 << 11,
  DOT: 1 << 12,
  AT: 1 << 13,
  HASH: 1 << 14,
  DOLLAR: 1 << 15,
  PERCENT: 1 << 16,
  LBRACKET: 1 << 17,
  RBRACKET: 1 << 18,
  LT: 1 << 19,
  GT: 1 << 20,
  PIPE: 1 << 21,
  SQUOTE: 1 << 22,
  DQUOTE: 1 << 23,
  PLUS: 1 << 24,
  AMP: 1 << 25,
  LPAREN: 1 << 26,
  UNDERSCORE: 1 << 27,
  THREE_DOTS: 1 << 28,
  TWO_COLONS: 1 << 29,
  ALPHA_DIGIT: 1 << 30
} as const

export const LINE_MASK = HIGHLIGHT_LINE_MASK

/**
 * 语义高亮五分域中文分类元数据
 */
export const HIGHLIGHT_RULE_CATEGORIES: readonly HighlightRuleCategoryMeta[] = [
  {
    id: 'terminal',
    label: '基础终端',
    description: '多壳体提示符、命令与管道符、选项参数与通用键值要素'
  },
  {
    id: 'ops',
    label: '系统与运维',
    description: '运维表头、文件权限位、硬件容量速率、信号与系统错误码'
  },
  {
    id: 'network',
    label: '网络云原生与Git',
    description: 'URL 连接串、IP/端口/网卡、HTTP 状态、容器编排、Git 与证书'
  },
  {
    id: 'language',
    label: '编程语言与构建',
    description: '多语言异常堆栈、编译构建工具、测试断言与数据库报错'
  },
  {
    id: 'data',
    label: '日志与数据格式',
    description: '中英文状态与日志级别、时间耗时、路径行列、结构化配置文本'
  }
]

const HEX6_RE = /^#?([0-9a-f]{6})$/i
const HEX3_RE = /^#?([0-9a-f]{3})$/i

/**
 * 解析 #RRGGBB 或 #RGB 十六进制颜色为 RGB 三元组
 */
export function parseHexToRgb(raw?: string): readonly [number, number, number] | null {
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
      return terminalTheme.yellow
    case 'amber':
      return undefined
    case 'red':
      return terminalTheme.red
    case 'purple':
      return terminalTheme.magenta
    case 'muted':
      return terminalTheme.brightBlack
  }
}

/**
 * 解析语义色键或自定义十六进制色值为当前终端主题对应的 RGB 三元组
 */
export function resolveColorRgb(
  color: string,
  mode: 'dark' | 'light',
  terminalTheme?: ITheme
): readonly [number, number, number] {
  const key = color.trim().toLowerCase()
  if (key === 'amber') {
    const yellowRgb = parseHexToRgb(terminalTheme?.yellow)
    const redRgb = parseHexToRgb(terminalTheme?.red)
    if (yellowRgb && redRgb) {
      return [
        Math.round(yellowRgb[0] * 0.58 + redRgb[0] * 0.42),
        Math.round(yellowRgb[1] * 0.58 + redRgb[1] * 0.42),
        Math.round(yellowRgb[2] * 0.58 + redRgb[2] * 0.42)
      ]
    }
    return HIGHLIGHT_COLOR_PALETTE.amber[mode]
  }
  if (key in HIGHLIGHT_COLOR_PALETTE) {
    const themeHex = pickThemeAnsiColor(key as HighlightColorKey, terminalTheme)
    const themeRgb = parseHexToRgb(themeHex)
    return themeRgb ?? HIGHLIGHT_COLOR_PALETTE[key as HighlightColorKey][mode]
  }
  const customRgb = parseHexToRgb(key)
  if (customRgb) return customRgb
  return parseHexToRgb(terminalTheme?.blue) ?? HIGHLIGHT_COLOR_PALETTE.blue[mode]
}

/**
 * 解析语义高亮颜色为可直接用于 DOM/CSS 的 `rgb(r, g, b)` 字符串
 */
export function resolveHighlightCssColor(
  color: string,
  mode: 'dark' | 'light',
  terminalTheme?: ITheme
): string {
  const [r, g, b] = resolveColorRgb(color, mode, terminalTheme)
  return `rgb(${r}, ${g}, ${b})`
}

/**
 * 解析语义高亮颜色为 24-bit TrueColor 前景 SGR 转义前缀
 */
export function resolveColorSgr(
  color: string,
  mode: 'dark' | 'light',
  terminalTheme?: ITheme
): string {
  const [r, g, b] = resolveColorRgb(color, mode, terminalTheme)
  return `\x1b[38;2;${r};${g};${b}m`
}
