import { getPlatformOS, type PlatformOS } from './platform'

/**
 * 跨平台纯 SSH 运维快捷键体系（Windows / macOS / Linux）。
 * - 支持逻辑修饰键 Mod（macOS 映射 Meta/⌘，Windows/Linux 映射 Ctrl）
 * - 所有平台均严格保护 Bash / Vim / Readline 核心单 Ctrl 控制键，确保终端交互零误拦
 * - macOS 默认预设全面采用地道 Cmd 组合，彻底避开 Option+字母输入特殊字符的陷阱
 */

export type ShortcutCategory = 'tabs' | 'panes' | 'terminal' | 'workspace' | 'app'

export type ShortcutId =
  | 'tab.switch1'
  | 'tab.switch2'
  | 'tab.switch3'
  | 'tab.switch4'
  | 'tab.switch5'
  | 'tab.switch6'
  | 'tab.switch7'
  | 'tab.switch8'
  | 'tab.switch9'
  | 'tab.next'
  | 'tab.prev'
  | 'tab.new'
  | 'pane.close'
  | 'pane.splitRight'
  | 'pane.splitDown'
  | 'pane.focusUp'
  | 'pane.focusDown'
  | 'pane.focusLeft'
  | 'pane.focusRight'
  | 'pane.toggleMaximize'
  | 'terminal.copy'
  | 'terminal.paste'
  | 'terminal.search'
  | 'terminal.clear'
  | 'terminal.snippets'
  | 'terminal.newShell'
  | 'terminal.historySearch'
  | 'terminal.exportLog'
  | 'terminal.zoomIn'
  | 'terminal.zoomOut'
  | 'terminal.zoomReset'
  | 'broadcast.toggle'
  | 'workspace.toggleFiles'
  | 'workspace.toggleMonitor'
  | 'workspace.toggleEditorFocus'
  | 'workspace.quickOpenFile'
  | 'app.commandPalette'
  | 'app.settings'

export interface ShortcutDefinition {
  id: ShortcutId
  label: string
  category: ShortcutCategory
  /** Windows / Linux 默认绑定 */
  defaultBinding: string
  /** macOS 地道默认绑定（未设置时复用 defaultBinding，其中 Mod 自动解析为 Meta/⌘） */
  macDefaultBinding?: string
  /** 在终端聚焦时是否由应用拦截而不发送给远端 Shell */
  interceptInTerminal: boolean
}

export interface ParsedShortcut {
  ctrl: boolean
  alt: boolean
  shift: boolean
  meta: boolean
  /** 规范化主键，如 'a', '1', 'Tab', 'ArrowLeft', '=', '-', ',', 'Enter' */
  key: string
}

export interface KeyEventLike {
  key: string
  code?: string
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
  metaKey: boolean
}

export interface ShortcutConflict {
  binding: string
  shortcutIds: ShortcutId[]
}

export const SHORTCUT_DEFINITIONS: readonly ShortcutDefinition[] = [
  // 标签切换
  { id: 'tab.switch1', label: '切换到第 1 个标签', category: 'tabs', defaultBinding: 'Alt+1', macDefaultBinding: 'Mod+1', interceptInTerminal: true },
  { id: 'tab.switch2', label: '切换到第 2 个标签', category: 'tabs', defaultBinding: 'Alt+2', macDefaultBinding: 'Mod+2', interceptInTerminal: true },
  { id: 'tab.switch3', label: '切换到第 3 个标签', category: 'tabs', defaultBinding: 'Alt+3', macDefaultBinding: 'Mod+3', interceptInTerminal: true },
  { id: 'tab.switch4', label: '切换到第 4 个标签', category: 'tabs', defaultBinding: 'Alt+4', macDefaultBinding: 'Mod+4', interceptInTerminal: true },
  { id: 'tab.switch5', label: '切换到第 5 个标签', category: 'tabs', defaultBinding: 'Alt+5', macDefaultBinding: 'Mod+5', interceptInTerminal: true },
  { id: 'tab.switch6', label: '切换到第 6 个标签', category: 'tabs', defaultBinding: 'Alt+6', macDefaultBinding: 'Mod+6', interceptInTerminal: true },
  { id: 'tab.switch7', label: '切换到第 7 个标签', category: 'tabs', defaultBinding: 'Alt+7', macDefaultBinding: 'Mod+7', interceptInTerminal: true },
  { id: 'tab.switch8', label: '切换到第 8 个标签', category: 'tabs', defaultBinding: 'Alt+8', macDefaultBinding: 'Mod+8', interceptInTerminal: true },
  { id: 'tab.switch9', label: '切换到第 9 个标签', category: 'tabs', defaultBinding: 'Alt+9', macDefaultBinding: 'Mod+9', interceptInTerminal: true },
  { id: 'tab.next', label: '切换到下一个标签', category: 'tabs', defaultBinding: 'Ctrl+Tab', macDefaultBinding: 'Ctrl+Tab', interceptInTerminal: true },
  { id: 'tab.prev', label: '切换到上一个标签', category: 'tabs', defaultBinding: 'Ctrl+Shift+Tab', macDefaultBinding: 'Ctrl+Shift+Tab', interceptInTerminal: true },
  { id: 'tab.new', label: '快速连接 / 新建标签', category: 'tabs', defaultBinding: 'Ctrl+Shift+T', macDefaultBinding: 'Mod+T', interceptInTerminal: true },

  // 分屏与窗格
  { id: 'pane.close', label: '关闭当前窗格或标签', category: 'panes', defaultBinding: 'Ctrl+Shift+W', macDefaultBinding: 'Mod+W', interceptInTerminal: true },
  { id: 'pane.splitRight', label: '向右分屏', category: 'panes', defaultBinding: 'Alt+Shift+D', macDefaultBinding: 'Mod+D', interceptInTerminal: true },
  { id: 'pane.splitDown', label: '向下分屏', category: 'panes', defaultBinding: 'Alt+Shift+E', macDefaultBinding: 'Mod+Shift+D', interceptInTerminal: true },
  { id: 'pane.focusUp', label: '焦点移至上方窗格', category: 'panes', defaultBinding: 'Alt+ArrowUp', macDefaultBinding: 'Mod+Alt+ArrowUp', interceptInTerminal: true },
  { id: 'pane.focusDown', label: '焦点移至下方窗格', category: 'panes', defaultBinding: 'Alt+ArrowDown', macDefaultBinding: 'Mod+Alt+ArrowDown', interceptInTerminal: true },
  { id: 'pane.focusLeft', label: '焦点移至左侧窗格', category: 'panes', defaultBinding: 'Alt+ArrowLeft', macDefaultBinding: 'Mod+Alt+ArrowLeft', interceptInTerminal: true },
  { id: 'pane.focusRight', label: '焦点移至右侧窗格', category: 'panes', defaultBinding: 'Alt+ArrowRight', macDefaultBinding: 'Mod+Alt+ArrowRight', interceptInTerminal: true },
  { id: 'pane.toggleMaximize', label: '最大化 / 还原当前窗格', category: 'panes', defaultBinding: 'Ctrl+Shift+Z', macDefaultBinding: 'Mod+Shift+Enter', interceptInTerminal: true },

  // 终端操作
  { id: 'terminal.copy', label: '复制选中文本', category: 'terminal', defaultBinding: 'Ctrl+Shift+C', macDefaultBinding: 'Mod+C', interceptInTerminal: true },
  { id: 'terminal.paste', label: '粘贴到终端', category: 'terminal', defaultBinding: 'Ctrl+Shift+V', macDefaultBinding: 'Mod+V', interceptInTerminal: true },
  { id: 'terminal.search', label: '终端内查找', category: 'terminal', defaultBinding: 'Ctrl+Shift+F', macDefaultBinding: 'Mod+F', interceptInTerminal: true },
  { id: 'terminal.clear', label: '清空终端屏幕', category: 'terminal', defaultBinding: 'Ctrl+Shift+K', macDefaultBinding: 'Mod+K', interceptInTerminal: true },
  { id: 'terminal.snippets', label: '打开快捷命令', category: 'terminal', defaultBinding: 'Alt+S', macDefaultBinding: 'Mod+Shift+K', interceptInTerminal: true },
  { id: 'terminal.newShell', label: '新建当前主机子终端', category: 'terminal', defaultBinding: 'Ctrl+Shift+S', macDefaultBinding: 'Mod+Shift+T', interceptInTerminal: true },
  { id: 'terminal.historySearch', label: '搜索本机命令历史', category: 'terminal', defaultBinding: 'Mod+Shift+R', macDefaultBinding: 'Mod+Shift+R', interceptInTerminal: true },
  { id: 'terminal.exportLog', label: '导出终端日志', category: 'terminal', defaultBinding: '', macDefaultBinding: '', interceptInTerminal: true },
  { id: 'terminal.zoomIn', label: '放大终端字体', category: 'terminal', defaultBinding: 'Mod+=', macDefaultBinding: 'Mod+=', interceptInTerminal: true },
  { id: 'terminal.zoomOut', label: '缩小终端字体', category: 'terminal', defaultBinding: 'Mod+-', macDefaultBinding: 'Mod+-', interceptInTerminal: true },
  { id: 'terminal.zoomReset', label: '重置终端字体', category: 'terminal', defaultBinding: 'Mod+0', macDefaultBinding: 'Mod+0', interceptInTerminal: true },

  // 工作区与广播
  { id: 'broadcast.toggle', label: '开关多窗格广播输入', category: 'workspace', defaultBinding: 'Mod+Shift+B', macDefaultBinding: 'Mod+Shift+B', interceptInTerminal: true },
  { id: 'workspace.toggleFiles', label: '切换文件管理面板', category: 'workspace', defaultBinding: 'Mod+Shift+E', macDefaultBinding: 'Mod+Shift+E', interceptInTerminal: true },
  { id: 'workspace.toggleMonitor', label: '切换实时监控面板', category: 'workspace', defaultBinding: 'Mod+Shift+M', macDefaultBinding: 'Mod+Shift+M', interceptInTerminal: true },
  { id: 'workspace.toggleEditorFocus', label: '编辑器与终端切换焦点', category: 'workspace', defaultBinding: 'Mod+`', macDefaultBinding: 'Mod+`', interceptInTerminal: true },
  { id: 'workspace.quickOpenFile', label: '快速打开远端文件', category: 'workspace', defaultBinding: 'Mod+Shift+O', macDefaultBinding: 'Mod+Shift+O', interceptInTerminal: true },

  // 应用级
  { id: 'app.commandPalette', label: '打开命令面板', category: 'app', defaultBinding: 'Mod+Shift+P', macDefaultBinding: 'Mod+Shift+P', interceptInTerminal: true },
  { id: 'app.settings', label: '打开应用设置', category: 'app', defaultBinding: 'Mod+,', macDefaultBinding: 'Mod+,', interceptInTerminal: true }
] as const

const DEFINITION_MAP = new Map<ShortcutId, ShortcutDefinition>(
  SHORTCUT_DEFINITIONS.map((def) => [def.id, def])
)

/** Bash / Vim / Readline 核心单 Ctrl 保留键（无 Alt/Shift/Meta 时绝不误拦截） */
const PROTECTED_CTRL_TERMINAL_KEYS = new Set([
  'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l',
  'm', 'n', 'o', 'p', 'q', 'r', 's', 't', 'u', 'v', 'w', 'x', 'y', 'z',
  '[', ']', '\\', '^', '_'
])

const SPECIAL_KEY_ALIASES: Record<string, string> = {
  tab: 'Tab',
  enter: 'Enter',
  return: 'Enter',
  esc: 'Escape',
  escape: 'Escape',
  space: 'Space',
  ' ': 'Space',
  backspace: 'Backspace',
  delete: 'Delete',
  del: 'Delete',
  up: 'ArrowUp',
  arrowup: 'ArrowUp',
  down: 'ArrowDown',
  arrowdown: 'ArrowDown',
  left: 'ArrowLeft',
  arrowleft: 'ArrowLeft',
  right: 'ArrowRight',
  arrowright: 'ArrowRight',
  plus: '=',
  equal: '=',
  '=': '=',
  '+': '=',
  minus: '-',
  '-': '-',
  comma: ',',
  ',': ',',
  period: '.',
  '.': '.',
  slash: '/',
  '/': '/',
  backquote: '`',
  '`': '`'
}

function normalizeMainKeyToken(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  const lower = trimmed.toLowerCase()
  if (SPECIAL_KEY_ALIASES[lower]) return SPECIAL_KEY_ALIASES[lower]
  if (/^f([1-9]|1[0-2])$/.test(lower)) return lower.toUpperCase()
  if (trimmed.length === 1) return lower
  return trimmed
}

/**
 * 解析快捷键字符串，支持逻辑修饰键 Mod（macOS -> Meta/⌘，其他平台 -> Ctrl）。
 */
export function parseShortcut(
  binding: string,
  platform: PlatformOS = getPlatformOS()
): ParsedShortcut | null {
  const cleaned = binding.trim()
  if (!cleaned) return null

  const parts = cleaned.split('+').map((p) => p.trim()).filter(Boolean)
  if (parts.length === 0) return null

  let ctrl = false
  let alt = false
  let shift = false
  let meta = false
  let mainKey = ''

  for (let i = 0; i < parts.length; i += 1) {
    const token = parts[i]
    const lower = token.toLowerCase()
    const isLast = i === parts.length - 1
    if (!isLast) {
      if (lower === 'mod') {
        if (platform === 'macos') meta = true
        else ctrl = true
        continue
      }
      if (lower === 'ctrl' || lower === 'control') {
        ctrl = true
        continue
      }
      if (lower === 'alt' || lower === 'option') {
        alt = true
        continue
      }
      if (lower === 'shift') {
        shift = true
        continue
      }
      if (lower === 'meta' || lower === 'cmd' || lower === 'command' || lower === 'super') {
        meta = true
        continue
      }
    }
    mainKey = normalizeMainKeyToken(token)
  }

  if (!mainKey) return null
  return { ctrl, alt, shift, meta, key: mainKey }
}

/**
 * 规范化快捷键字符串（按目标平台解析 Mod 为 Ctrl 或 Meta，便于稳定比较与冲突检测）。
 */
export function normalizeShortcut(
  binding: string,
  platform: PlatformOS = getPlatformOS()
): string {
  const parsed = parseShortcut(binding, platform)
  if (!parsed) return ''
  const tokens: string[] = []
  if (parsed.ctrl) tokens.push('Ctrl')
  if (parsed.alt) tokens.push('Alt')
  if (parsed.shift) tokens.push('Shift')
  if (parsed.meta) tokens.push('Meta')
  const keyText =
    parsed.key.length === 1 && /^[a-z]$/.test(parsed.key) ? parsed.key.toUpperCase() : parsed.key
  tokens.push(keyText)
  return tokens.join('+')
}

/**
 * 按指定平台生成规范化默认快捷键表。
 */
export function getDefaultKeybindings(
  platform: PlatformOS = getPlatformOS()
): Record<ShortcutId, string> {
  return SHORTCUT_DEFINITIONS.reduce(
    (acc, def) => {
      const raw =
        platform === 'macos' && def.macDefaultBinding !== undefined
          ? def.macDefaultBinding
          : def.defaultBinding
      acc[def.id] = raw ? normalizeShortcut(raw, platform) : ''
      return acc
    },
    {} as Record<ShortcutId, string>
  )
}

export const DEFAULT_KEYBINDINGS: Record<ShortcutId, string> = getDefaultKeybindings()

function extractEventMainKey(ev: KeyEventLike): string {
  const code = ev.code ?? ''
  if (/^Key[A-Z]$/.test(code)) {
    return code.slice(3).toLowerCase()
  }
  if (/^Digit[0-9]$/.test(code)) {
    return code.slice(5)
  }
  if (/^Numpad[0-9]$/.test(code)) {
    return code.slice(6)
  }
  if (code === 'Equal' || code === 'NumpadAdd') return '='
  if (code === 'Minus' || code === 'NumpadSubtract') return '-'
  if (code === 'Comma') return ','
  if (code === 'Period') return '.'
  if (code === 'Slash') return '/'
  if (code === 'Backquote') return '`'
  if (code === 'Tab') return 'Tab'
  if (code === 'Space') return 'Space'
  if (code === 'Enter' || code === 'NumpadEnter') return 'Enter'
  return normalizeMainKeyToken(ev.key)
}

/**
 * 判断键盘事件是否精确匹配指定快捷键字符串。
 */
export function matchShortcut(
  event: KeyEventLike,
  binding: string,
  platform: PlatformOS = getPlatformOS()
): boolean {
  const parsed = parseShortcut(binding, platform)
  if (!parsed) return false

  if (
    Boolean(event.ctrlKey) !== parsed.ctrl ||
    Boolean(event.altKey) !== parsed.alt ||
    Boolean(event.metaKey) !== parsed.meta
  ) {
    return false
  }

  // 允许 Ctrl+= / Meta+= 在按 Shift++ (部分键盘布局) 或直接按 = / NumpadAdd 时均生效
  const isZoomPlus =
    parsed.key === '=' && (parsed.ctrl || parsed.meta) && !parsed.alt && !parsed.shift
  if (!isZoomPlus && Boolean(event.shiftKey) !== parsed.shift) {
    return false
  }

  const evKey = extractEventMainKey(event)
  if (evKey === parsed.key) return true

  const fallbackKey = normalizeMainKeyToken(event.key)
  return fallbackKey === parsed.key
}

/**
 * 将用户的键盘录制事件转为规范化快捷键字符串（纯修饰键返回空串）。
 */
export function formatShortcutFromEvent(
  event: KeyEventLike,
  platform: PlatformOS = getPlatformOS()
): string {
  const rawLower = event.key.toLowerCase()
  if (
    rawLower === 'control' ||
    rawLower === 'shift' ||
    rawLower === 'alt' ||
    rawLower === 'meta'
  ) {
    return ''
  }
  const key = extractEventMainKey(event)
  if (!key) return ''
  const parts: string[] = []
  if (event.ctrlKey) parts.push('Ctrl')
  if (event.altKey) parts.push('Alt')
  if (event.shiftKey) parts.push('Shift')
  if (event.metaKey) parts.push('Meta')
  const displayKey = key.length === 1 && /^[a-z]$/.test(key) ? key.toUpperCase() : key
  parts.push(displayKey)
  return normalizeShortcut(parts.join('+'), platform)
}

/**
 * 合并当前平台默认快捷键与用户自定义覆盖表。
 * 覆盖值为空字符串表示显式禁用该快捷键。
 */
export function resolveKeybindings(
  overrides?: Record<string, string> | null,
  platform: PlatformOS = getPlatformOS()
): Record<ShortcutId, string> {
  const merged: Record<ShortcutId, string> = getDefaultKeybindings(platform)
  if (!overrides) return merged

  for (const def of SHORTCUT_DEFINITIONS) {
    if (Object.prototype.hasOwnProperty.call(overrides, def.id)) {
      const raw = overrides[def.id]
      if (typeof raw === 'string') {
        merged[def.id] = raw.trim() === '' ? '' : normalizeShortcut(raw, platform)
      }
    }
  }

  // 向后兼容旧版键名 workspace.toggleSnippets（未显式覆盖 terminal.snippets 时自动映射）
  if (
    !Object.prototype.hasOwnProperty.call(overrides, 'terminal.snippets') &&
    Object.prototype.hasOwnProperty.call(overrides, 'workspace.toggleSnippets')
  ) {
    const legacy = overrides['workspace.toggleSnippets']
    if (typeof legacy === 'string') {
      merged['terminal.snippets'] = legacy.trim() === '' ? '' : normalizeShortcut(legacy, platform)
    }
  }

  return merged
}

/**
 * 检测快捷键表中的所有绑定冲突。
 */
export function detectKeybindingConflicts(
  bindings: Record<ShortcutId, string>,
  platform: PlatformOS = getPlatformOS()
): ShortcutConflict[] {
  const byBinding = new Map<string, ShortcutId[]>()
  for (const def of SHORTCUT_DEFINITIONS) {
    const normalized = normalizeShortcut(bindings[def.id] ?? '', platform)
    if (!normalized) continue
    const list = byBinding.get(normalized) ?? []
    list.push(def.id)
    byBinding.set(normalized, list)
  }

  const conflicts: ShortcutConflict[] = []
  for (const [binding, shortcutIds] of byBinding.entries()) {
    if (shortcutIds.length > 1) {
      conflicts.push({ binding, shortcutIds })
    }
  }
  return conflicts
}

/**
 * 检测为某个动作设置候选快捷键时是否与其他动作冲突，返回冲突动作列表。
 */
export function findShortcutConflict(
  bindings: Record<ShortcutId, string>,
  targetId: ShortcutId,
  candidateBinding: string,
  platform: PlatformOS = getPlatformOS()
): ShortcutId[] {
  const normalized = normalizeShortcut(candidateBinding, platform)
  if (!normalized) return []

  const conflicts: ShortcutId[] = []
  for (const def of SHORTCUT_DEFINITIONS) {
    if (def.id === targetId) continue
    if (normalizeShortcut(bindings[def.id] ?? '', platform) === normalized) {
      conflicts.push(def.id)
    }
  }
  return conflicts
}

/**
 * 查找当前键盘事件命中的快捷键 ID（无匹配返回 null）。
 */
export function findMatchedShortcut(
  event: KeyEventLike,
  bindings: Record<ShortcutId, string> = DEFAULT_KEYBINDINGS,
  platform: PlatformOS = getPlatformOS()
): ShortcutId | null {
  for (const def of SHORTCUT_DEFINITIONS) {
    const binding = bindings[def.id]
    if (binding && matchShortcut(event, binding, platform)) {
      return def.id
    }
  }
  return null
}

/**
 * 判断键盘事件是否应直接放行给 xterm / 远端 Shell。
 * 返回 true 表示放行给远端 Shell；返回 false 表示由应用层快捷键拦截处理。
 * 可直接用于 xterm `attachCustomKeyEventHandler`。
 */
export function shouldPassKeyToTerminal(
  event: KeyEventLike,
  bindings: Record<ShortcutId, string> = DEFAULT_KEYBINDINGS,
  platform: PlatformOS = getPlatformOS()
): boolean {
  // 全平台严格保护单 Ctrl 核心终端控制键（Ctrl+C/D/Z/R/A/E/L/U/K/W/P/F 等），永不误抢远端控制权
  if (event.ctrlKey && !event.altKey && !event.shiftKey && !event.metaKey) {
    const k = extractEventMainKey(event)
    if (PROTECTED_CTRL_TERMINAL_KEYS.has(k)) {
      return true
    }
  }

  const matched = findMatchedShortcut(event, bindings, platform)
  if (!matched) return true

  const def = DEFINITION_MAP.get(matched)
  if (!def) return true
  return !def.interceptInTerminal
}

function formatDisplayKey(key: string): string {
  switch (key) {
    case 'ArrowUp':
      return '↑'
    case 'ArrowDown':
      return '↓'
    case 'ArrowLeft':
      return '←'
    case 'ArrowRight':
      return '→'
    default:
      return key.length === 1 && /^[a-z]$/.test(key) ? key.toUpperCase() : key
  }
}

/**
 * 将快捷键字符串渲染为符合当前平台规范的展示文案：
 * - macOS：按苹果标准顺序渲染 ⌃⌥⇧⌘ 符号（如 ⇧⌘P、⌘,、⌥⌘←）
 * - Windows / Linux：渲染为 Ctrl+Shift+P、Alt+← 等直观形式
 */
export function formatShortcutDisplay(
  binding: string,
  platform: PlatformOS = getPlatformOS()
): string {
  const parsed = parseShortcut(binding, platform)
  if (!parsed) return '未绑定'

  const keyLabel = formatDisplayKey(parsed.key)

  if (platform === 'macos') {
    let prefix = ''
    if (parsed.ctrl) prefix += '⌃'
    if (parsed.alt) prefix += '⌥'
    if (parsed.shift) prefix += '⇧'
    if (parsed.meta) prefix += '⌘'
    return `${prefix}${keyLabel}`
  }

  const parts: string[] = []
  if (parsed.ctrl) parts.push('Ctrl')
  if (parsed.alt) parts.push('Alt')
  if (parsed.shift) parts.push('Shift')
  if (parsed.meta) parts.push('Meta')
  parts.push(keyLabel)
  return parts.join('+')
}
