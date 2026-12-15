import { registerBuiltinHighlightSpecs } from './engine'
import { DATA_LOGS_RULES } from './rules/dataAndLogs'
import { LANGUAGES_BUILD_RULES } from './rules/languagesBuild'
import { NETWORK_CLOUD_GIT_RULES } from './rules/networkCloudGit'
import { SHELL_SYSTEM_RULES } from './rules/shellSystem'
import type { BuiltinRuleSpec } from './types'

/**
 * 全生态语义高亮内置规则全集（汇总四大规则分域，严格保持既有 18 个规则 ID 向后兼容）
 */
export const BUILTIN_HIGHLIGHT_SPECS: readonly BuiltinRuleSpec[] = [
  ...SHELL_SYSTEM_RULES,
  ...NETWORK_CLOUD_GIT_RULES,
  ...LANGUAGES_BUILD_RULES,
  ...DATA_LOGS_RULES
]

// 模块加载即刻注册默认全集规则，使引擎与门面层无需循环导入 rules 目录
registerBuiltinHighlightSpecs(BUILTIN_HIGHLIGHT_SPECS)

export type {
  AnsiSgrState,
  BuiltinRuleSpec,
  BuiltinSubRuleSpec,
  CompileHighlightRulesOptions,
  HighlightColorKey,
  HighlightColorPalette,
  HighlightRuleCategory,
  HighlightRuleCategoryMeta,
  HighlightStyleFlags,
  HighlightStyledSegment,
  PreviewHighlighter
} from './types'

export {
  HIGHLIGHT_COLOR_PALETTE,
  HIGHLIGHT_LINE_MASK,
  HIGHLIGHT_RULE_CATEGORIES,
  LINE_MASK,
  parseHexToRgb,
  resolveColorRgb,
  resolveColorSgr,
  resolveHighlightCssColor
} from './palette'

export {
  addTempHighlightRule,
  clearTempHighlightRules,
  compileHighlightPlan,
  compileHighlightRules,
  computeLineMask,
  createPreviewHighlighter,
  getRegisteredBuiltinSpecs,
  getTempHighlightRules,
  highlightLineToPreviewSegments,
  makeTempHighlightScope,
  registerBuiltinHighlightSpecs,
  removeTempHighlightRule,
  resolvePromptPreviewSegments,
  subscribeTempHighlights,
  TerminalSemanticHighlighter,
  validateHighlightPattern
} from './engine'

export {
  DATA_LOGS_RULES,
  LANGUAGES_BUILD_RULES,
  NETWORK_CLOUD_GIT_RULES,
  SHELL_SYSTEM_RULES
}
