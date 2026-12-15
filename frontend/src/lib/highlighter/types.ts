import type { ITheme } from '@xterm/xterm'
import type { TerminalHighlightRule } from '@/types/arcssh'

/**
 * 终端语义高亮内置标准色板键
 */
export type HighlightColorKey =
  | 'cyan'
  | 'blue'
  | 'green'
  | 'yellow'
  | 'amber'
  | 'red'
  | 'purple'
  | 'muted'

/**
 * 语义高亮规则所属业务分类
 */
export type HighlightRuleCategory =
  | 'terminal'
  | 'ops'
  | 'network'
  | 'language'
  | 'data'

/**
 * 语义高亮规则分类中文元数据
 */
export interface HighlightRuleCategoryMeta {
  id: HighlightRuleCategory
  label: string
  description: string
}

/**
 * 明/暗双模式调色盘 RGB 定义
 */
export interface HighlightColorPalette {
  dark: readonly [number, number, number]
  light: readonly [number, number, number]
}

/**
 * 文本修饰样式标志（支持按需精确开闭而不破坏远端 SGR 状态）
 */
export interface HighlightStyleFlags {
  bold?: boolean
  dim?: boolean
  underline?: boolean
}

/**
 * 高亮渲染后的原子文本片段（同时服务于终端 ANSI 生成与设置/日志预览渲染）
 */
export interface HighlightStyledSegment extends HighlightStyleFlags {
  text: string
  tone?: HighlightColorKey
  color?: string
  isDraft?: boolean
}

/**
 * 内置子规则契约（用于同一语义主题下不同状态的分级配色或精细片段拆解）
 */
export interface BuiltinSubRuleSpec extends HighlightStyleFlags {
  id: string
  pattern: string
  flags?: string
  color: HighlightColorKey
  priority: number
  prefilter?: (line: string) => boolean
  /** 必须同时命中的行特征位掩码（(lineMask & mask) === mask） */
  prefilterMask?: number
  /** 至少命中其中之一的行特征位掩码（(lineMask & anyMask) !== 0） */
  prefilterAnyMask?: number
  renderSegments?: (match: RegExpExecArray) => HighlightStyledSegment[]
}

/**
 * 内置主规则契约
 */
export interface BuiltinRuleSpec extends HighlightStyleFlags {
  id: string
  name: string
  category: HighlightRuleCategory
  sample: string
  pattern: string
  flags: string
  color: HighlightColorKey
  priority: number
  prefilter?: (line: string) => boolean
  /** 主规则必须同时命中的行特征位掩码（当主规则为纯容器 pattern === '' 时自动升级为整组守卫） */
  prefilterMask?: number
  /** 主规则至少命中其中之一的行特征位掩码（当主规则为纯容器 pattern === '' 时自动升级为整组守卫） */
  prefilterAnyMask?: number
  /** 显式组级预过滤（不满足时直接跳过主规则及全部 subRules） */
  groupPrefilter?: (line: string) => boolean
  /** 显式组级必需行特征位掩码 */
  groupPrefilterMask?: number
  /** 显式组级任一行特征位掩码 */
  groupPrefilterAnyMask?: number
  renderSegments?: (match: RegExpExecArray) => HighlightStyledSegment[]
  subRules?: readonly BuiltinSubRuleSpec[]
  overrideSubRulesColor?: boolean
}

/**
 * 预编译预览器实例（避免逐行重复编译正则，适用于设置页多场景预览与大日志回放）
 */
export interface PreviewHighlighter {
  highlightLine: (line: string) => {
    segments: HighlightStyledSegment[]
    draftHits: number
  }
}

/**
 * 流式 ANSI 状态机追踪快照
 */
export interface AnsiSgrState {
  hasExplicitFg: boolean
  inInverse: boolean
  inBold: boolean
  inDim: boolean
  inUnderline: boolean
  inAltScreen: boolean
}

/**
 * 高亮引擎编译期入参配置（允许按需传入自定义内置规则集）
 */
export interface CompileHighlightRulesOptions {
  customRules?: readonly TerminalHighlightRule[]
  mode: 'dark' | 'light'
  terminalTheme?: ITheme
  draftRule?: { pattern: string; color: string }
  builtinSpecs?: readonly BuiltinRuleSpec[]
}
