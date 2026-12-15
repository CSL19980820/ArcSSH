/**
 * 终端语义高亮统一门面（向后兼容保留全部既有导出名、类型签名与临时规则微存储）
 * 模块化核心实现已拆分至 `@/lib/highlighter`
 */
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
} from './highlighter'

export {
  addTempHighlightRule,
  BUILTIN_HIGHLIGHT_SPECS,
  clearTempHighlightRules,
  compileHighlightPlan,
  compileHighlightRules,
  computeLineMask,
  createPreviewHighlighter,
  DATA_LOGS_RULES,
  getRegisteredBuiltinSpecs,
  getTempHighlightRules,
  HIGHLIGHT_COLOR_PALETTE,
  HIGHLIGHT_LINE_MASK,
  HIGHLIGHT_RULE_CATEGORIES,
  highlightLineToPreviewSegments,
  LANGUAGES_BUILD_RULES,
  LINE_MASK,
  makeTempHighlightScope,
  NETWORK_CLOUD_GIT_RULES,
  parseHexToRgb,
  registerBuiltinHighlightSpecs,
  removeTempHighlightRule,
  resolveColorRgb,
  resolveColorSgr,
  resolveHighlightCssColor,
  resolvePromptPreviewSegments,
  SHELL_SYSTEM_RULES,
  subscribeTempHighlights,
  TerminalSemanticHighlighter,
  validateHighlightPattern
} from './highlighter'
