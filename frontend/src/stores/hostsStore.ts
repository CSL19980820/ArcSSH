import { create } from 'zustand'
import { backendApi, onEvent } from '@/api/backend'
import { readBootSnapshot, UI_FONT_PRESETS } from '@/lib/themes'
import { useHostProbesStore } from '@/stores/hostProbesStore'
import type {
  AppLanguage,
  AppPrefs,
  CredentialKey,
  CustomTerminalTheme,
  EditorOpenMode,
  EditorSplitLayout,
  EditorTabSize,
  GlobalBookmark,
  Group,
  HostConfig,
  HostKeyChallenge,
  HostSummary,
  HostViewMode,
  Identity,
  ProxyProfile,
  RightClickAction,
  SftpConflictStrategy,
  SftpDockMode,
  SshConfigCandidate,
  TerminalFontWeight,
  TerminalHighlightRule,
  ThemeMode
} from '@/types/arcssh'

export type NavKey = 'all' | 'favorites' | 'recent' | 'frequent' | string
export type SearchScope = 'current' | 'all'

export interface GroupTreeNode {
  group: Group
  depth: number
  children: GroupTreeNode[]
  directHostCount: number
  totalHostCount: number
}

export const DEFAULT_PREFS: AppPrefs = {
  language: '',
  themeMode: 'dark',
  darkTheme: 'obsidian',
  lightTheme: 'paper-light',
  eyeCareTheme: 'eye-care-green',
  terminalThemeId: '',
  hostViewMode: 'grid',
  customTerminalThemes: [],
  globalHotkey: '',
  explorerContextMenu: false,
  sessionLogEnabled: false,
  sessionLogMaxMB: 50,
  sessionLogRetentionDays: 30,
  packedTransferEnabled: true,
  sftpDefaultConflict: 'ask',
  bridgeReadOnly: false,
  mcpPseudonymize: false,
  verticalTabs: false,
  verticalTabsAutoHide: true,
  verticalTabsGroupByHost: false,
  inputCompatGuard: true,
  shellIntegrationEnabled: true,
  autoCheckUpdates: true,
  theme: 'obsidian',
  accentColor: '',
  uiFontFamily: UI_FONT_PRESETS[0].value,
  uiFontSize: 13,
  uiDensity: 'compact',
  terminalLineHeight: 1.25,
  terminalCursorStyle: 'block',
  terminalCursorBlink: true,
  terminalFontWeight: '400',
  terminalFontWeightBold: '600',
  terminalLetterSpacing: 0,
  terminalInlineGhost: true,
  maxEditFileSizeMB: 5,
  privacyMask: false,
  showHostMetrics: true,
  sidebarCollapsed: false,
  closeToTray: false,
  fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', 'Cascadia Mono', Consolas, monospace",
  fontSize: 14,
  scrollback: 3000,
  visibleColumns: ['favorite', 'os', 'latency', 'name', 'address', 'metrics', 'note', 'actions'],
  copyOnSelect: true,
  rightClickAction: 'menu',
  confirmMultiLinePaste: true,
  autoReconnect: true,
  sftpDockMode: 'left',
  sftpSidebarWidth: 260,
  vaultSidebarWidth: 212,
  sftpBottomHeight: 240,
  monitorSidebarWidth: 280,
  aiDrawerWidth: 420,
  focusSidebarWidth: 208,
  editorRightWidth: 480,
  editorBottomTerminalHeight: 260,
  terminalMinHeight: 160,
  defaultDownloadDir: '',
  showExtensions: true,
  showSnippetBar: false,
  sftpShowHidden: true,
  editorOpenMode: 'split',
  editorSplitLayout: 'top',
  editorWordWrap: true,
  editorTabSize: 2,
  editorFontSize: 13,
  editorBackupBeforeSave: false,
  defaultHostTimeoutMs: 10000,
  defaultHostKeepaliveMs: 10000,
  defaultHostKeepaliveMaxCount: 5,
  defaultHostTermType: 'xterm-256color',
  defaultHostEncoding: 'utf-8',
  defaultHostCompression: false,
  defaultHostFollowCwd: true,
  defaultHostOpenFiles: true,
  defaultHostOpenMonitor: false,
  keybindings: {},
  bookmarks: [],
  terminalHighlightEnabled: true,
  terminalHighlightRules: []
}

const VALID_LANGUAGES = new Set<AppLanguage>(['', 'zh-CN', 'en'])
const VALID_THEME_MODES = new Set<ThemeMode>(['dark', 'light', 'eye-care', 'system'])
const VALID_HOST_VIEW_MODES = new Set<HostViewMode>(['grid', 'list', 'tree', 'monitor'])
const VALID_SFTP_CONFLICTS = new Set<SftpConflictStrategy>([
  'ask',
  'skip',
  'keep-both',
  'merge',
  'overwrite'
])

const VALID_DENSITIES = new Set<AppPrefs['uiDensity']>(['compact', 'default', 'comfortable'])
const VALID_CURSORS = new Set<AppPrefs['terminalCursorStyle']>(['block', 'underline', 'bar'])
const VALID_RIGHT_CLICK = new Set<RightClickAction>(['menu', 'smart', 'paste'])
const VALID_SFTP_DOCK = new Set<SftpDockMode>(['left', 'bottom'])
const VALID_FONT_WEIGHTS = new Set<TerminalFontWeight>([
  'normal',
  'bold',
  '100',
  '200',
  '300',
  '400',
  '500',
  '600',
  '700',
  '800',
  '900'
])
const VALID_EDITOR_OPEN_MODES = new Set<EditorOpenMode>(['split', 'modal'])
const VALID_EDITOR_SPLIT_LAYOUTS = new Set<EditorSplitLayout>(['top', 'right'])
const VALID_EDITOR_TAB_SIZES = new Set<EditorTabSize>([2, 4, 8])

function clampInt(value: unknown, minVal: number, maxVal: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(maxVal, Math.max(minVal, Math.round(value)))
}

function normalizeBookmarks(raw: unknown): GlobalBookmark[] {
  if (!Array.isArray(raw)) return []
  const out: GlobalBookmark[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Partial<GlobalBookmark>
    const path = typeof rec.path === 'string' ? rec.path.trim() : ''
    if (!path) continue
    const id =
      typeof rec.id === 'string' && rec.id.trim()
        ? rec.id.trim()
        : `bm-${out.length + 1}-${path}`
    if (seen.has(id)) continue
    seen.add(id)
    const name =
      typeof rec.name === 'string' && rec.name.trim()
        ? rec.name.trim()
        : path === '/'
          ? '/'
          : path.split('/').filter(Boolean).pop() || path
    const hostId = typeof rec.hostId === 'string' && rec.hostId.trim() ? rec.hostId.trim() : undefined
    out.push(hostId ? { id, name, path, hostId } : { id, name, path })
  }
  return out
}

function normalizeHighlightRules(raw: unknown): TerminalHighlightRule[] {
  if (!Array.isArray(raw)) return []
  const out: TerminalHighlightRule[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Partial<TerminalHighlightRule>
    const pattern = typeof rec.pattern === 'string' ? rec.pattern.trim() : ''
    if (!pattern) continue
    const id =
      typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : `hl-${out.length + 1}`
    if (seen.has(id)) continue
    seen.add(id)
    const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : pattern
    const color = typeof rec.color === 'string' && rec.color.trim() ? rec.color.trim() : 'cyan'
    out.push({
      id,
      name,
      pattern,
      color,
      enabled: typeof rec.enabled === 'boolean' ? rec.enabled : true,
      ...(typeof rec.builtin === 'boolean' ? { builtin: rec.builtin } : {})
    })
  }
  return out
}

function normalizeCustomTerminalThemes(raw: unknown): CustomTerminalTheme[] {
  if (!Array.isArray(raw)) return []
  const out: CustomTerminalTheme[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Partial<CustomTerminalTheme>
    const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : `custom-term-${out.length + 1}`
    if (seen.has(id)) continue
    seen.add(id)
    const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : id
    const pick = (v: unknown, fallback: string) =>
      typeof v === 'string' && v.trim() ? v.trim() : fallback
    out.push({
      id,
      name,
      mode: rec.mode === 'light' ? 'light' : 'dark',
      foreground: pick(rec.foreground, '#e5e7eb'),
      background: pick(rec.background, '#121212'),
      cursor: pick(rec.cursor, '#f3f4f6'),
      cursorAccent: typeof rec.cursorAccent === 'string' && rec.cursorAccent.trim() ? rec.cursorAccent.trim() : undefined,
      selectionBackground: pick(rec.selectionBackground, '#264f78'),
      black: pick(rec.black, '#1f2430'),
      red: pick(rec.red, '#f87171'),
      green: pick(rec.green, '#4ade80'),
      yellow: pick(rec.yellow, '#facc15'),
      blue: pick(rec.blue, '#60a5fa'),
      magenta: pick(rec.magenta, '#c084fc'),
      cyan: pick(rec.cyan, '#22d3ee'),
      white: pick(rec.white, '#e5e7eb'),
      brightBlack: pick(rec.brightBlack, '#6b7280'),
      brightRed: pick(rec.brightRed, '#fca5a5'),
      brightGreen: pick(rec.brightGreen, '#86efac'),
      brightYellow: pick(rec.brightYellow, '#fde047'),
      brightBlue: pick(rec.brightBlue, '#93c5fd'),
      brightMagenta: pick(rec.brightMagenta, '#d8b4fe'),
      brightCyan: pick(rec.brightCyan, '#67e8f9'),
      brightWhite: pick(rec.brightWhite, '#ffffff')
    })
  }
  return out
}

/**
 * 合并后端下发的 AppPrefs 与默认值，对旧配置缺省字段及零值做安全补全。
 */
export function normalizeAppPrefs(raw?: Partial<AppPrefs> | null): AppPrefs {
  if (!raw) {
    return {
      ...DEFAULT_PREFS,
      customTerminalThemes: [],
      visibleColumns: [...DEFAULT_PREFS.visibleColumns],
      keybindings: {},
      bookmarks: [],
      terminalHighlightRules: []
    }
  }
  const normWeight = (v: unknown, fallback: TerminalFontWeight): TerminalFontWeight => {
    const s = typeof v === 'string' ? v.trim().toLowerCase() : ''
    return VALID_FONT_WEIGHTS.has(s as TerminalFontWeight) ? (s as TerminalFontWeight) : fallback
  }
  const resolvedTheme = raw.theme?.trim() || DEFAULT_PREFS.theme
  return {
    language: VALID_LANGUAGES.has(raw.language as AppLanguage)
      ? (raw.language as AppLanguage)
      : DEFAULT_PREFS.language,
    themeMode: VALID_THEME_MODES.has(raw.themeMode as ThemeMode)
      ? (raw.themeMode as ThemeMode)
      : DEFAULT_PREFS.themeMode,
    darkTheme: raw.darkTheme?.trim() || DEFAULT_PREFS.darkTheme,
    lightTheme: raw.lightTheme?.trim() || DEFAULT_PREFS.lightTheme,
    eyeCareTheme: raw.eyeCareTheme?.trim() || DEFAULT_PREFS.eyeCareTheme,
    terminalThemeId:
      typeof raw.terminalThemeId === 'string'
        ? raw.terminalThemeId.trim()
        : DEFAULT_PREFS.terminalThemeId,
    hostViewMode: VALID_HOST_VIEW_MODES.has(raw.hostViewMode as HostViewMode)
      ? (raw.hostViewMode as HostViewMode)
      : DEFAULT_PREFS.hostViewMode,
    customTerminalThemes: normalizeCustomTerminalThemes(raw.customTerminalThemes),
    globalHotkey:
      typeof raw.globalHotkey === 'string' ? raw.globalHotkey.trim() : DEFAULT_PREFS.globalHotkey,
    explorerContextMenu:
      typeof raw.explorerContextMenu === 'boolean'
        ? raw.explorerContextMenu
        : DEFAULT_PREFS.explorerContextMenu,
    sessionLogEnabled:
      typeof raw.sessionLogEnabled === 'boolean'
        ? raw.sessionLogEnabled
        : DEFAULT_PREFS.sessionLogEnabled,
    sessionLogMaxMB: clampInt(
      raw.sessionLogMaxMB && raw.sessionLogMaxMB > 0 ? raw.sessionLogMaxMB : undefined,
      1,
      2048,
      DEFAULT_PREFS.sessionLogMaxMB ?? 50
    ),
    sessionLogRetentionDays: clampInt(
      raw.sessionLogRetentionDays && raw.sessionLogRetentionDays > 0
        ? raw.sessionLogRetentionDays
        : undefined,
      1,
      365,
      DEFAULT_PREFS.sessionLogRetentionDays ?? 30
    ),
    packedTransferEnabled:
      typeof raw.packedTransferEnabled === 'boolean'
        ? raw.packedTransferEnabled
        : DEFAULT_PREFS.packedTransferEnabled,
    sftpDefaultConflict: VALID_SFTP_CONFLICTS.has(raw.sftpDefaultConflict as SftpConflictStrategy)
      ? (raw.sftpDefaultConflict as SftpConflictStrategy)
      : DEFAULT_PREFS.sftpDefaultConflict,
    bridgeReadOnly:
      typeof raw.bridgeReadOnly === 'boolean'
        ? raw.bridgeReadOnly
        : DEFAULT_PREFS.bridgeReadOnly,
    mcpPseudonymize:
      typeof raw.mcpPseudonymize === 'boolean'
        ? raw.mcpPseudonymize
        : DEFAULT_PREFS.mcpPseudonymize,
    verticalTabs:
      typeof raw.verticalTabs === 'boolean' ? raw.verticalTabs : DEFAULT_PREFS.verticalTabs,
    verticalTabsAutoHide:
      typeof raw.verticalTabsAutoHide === 'boolean'
        ? raw.verticalTabsAutoHide
        : DEFAULT_PREFS.verticalTabsAutoHide,
    verticalTabsGroupByHost:
      typeof raw.verticalTabsGroupByHost === 'boolean'
        ? raw.verticalTabsGroupByHost
        : DEFAULT_PREFS.verticalTabsGroupByHost,
    inputCompatGuard:
      typeof raw.inputCompatGuard === 'boolean'
        ? raw.inputCompatGuard
        : DEFAULT_PREFS.inputCompatGuard,
    shellIntegrationEnabled:
      typeof raw.shellIntegrationEnabled === 'boolean'
        ? raw.shellIntegrationEnabled
        : DEFAULT_PREFS.shellIntegrationEnabled,
    autoCheckUpdates:
      typeof raw.autoCheckUpdates === 'boolean'
        ? raw.autoCheckUpdates
        : DEFAULT_PREFS.autoCheckUpdates,
    theme: resolvedTheme,
    accentColor: typeof raw.accentColor === 'string' ? raw.accentColor : DEFAULT_PREFS.accentColor,
    uiFontFamily: raw.uiFontFamily?.trim() || DEFAULT_PREFS.uiFontFamily,
    uiFontSize:
      typeof raw.uiFontSize === 'number' && raw.uiFontSize >= 10 && raw.uiFontSize <= 22
        ? raw.uiFontSize
        : DEFAULT_PREFS.uiFontSize,
    uiDensity: VALID_DENSITIES.has(raw.uiDensity as AppPrefs['uiDensity'])
      ? (raw.uiDensity as AppPrefs['uiDensity'])
      : DEFAULT_PREFS.uiDensity,
    terminalLineHeight:
      typeof raw.terminalLineHeight === 'number' &&
      raw.terminalLineHeight >= 1 &&
      raw.terminalLineHeight <= 2
        ? raw.terminalLineHeight
        : DEFAULT_PREFS.terminalLineHeight,
    terminalCursorStyle: VALID_CURSORS.has(raw.terminalCursorStyle as AppPrefs['terminalCursorStyle'])
      ? (raw.terminalCursorStyle as AppPrefs['terminalCursorStyle'])
      : DEFAULT_PREFS.terminalCursorStyle,
    terminalCursorBlink:
      typeof raw.terminalCursorBlink === 'boolean'
        ? raw.terminalCursorBlink
        : DEFAULT_PREFS.terminalCursorBlink,
    terminalFontWeight: normWeight(raw.terminalFontWeight, DEFAULT_PREFS.terminalFontWeight),
    terminalFontWeightBold: normWeight(
      raw.terminalFontWeightBold,
      DEFAULT_PREFS.terminalFontWeightBold
    ),
    terminalLetterSpacing: clampInt(
      raw.terminalLetterSpacing,
      -2,
      6,
      DEFAULT_PREFS.terminalLetterSpacing
    ),
    terminalInlineGhost:
      typeof raw.terminalInlineGhost === 'boolean'
        ? raw.terminalInlineGhost
        : DEFAULT_PREFS.terminalInlineGhost,
    maxEditFileSizeMB:
      typeof raw.maxEditFileSizeMB === 'number' && raw.maxEditFileSizeMB > 0
        ? raw.maxEditFileSizeMB
        : DEFAULT_PREFS.maxEditFileSizeMB,
    privacyMask: typeof raw.privacyMask === 'boolean' ? raw.privacyMask : DEFAULT_PREFS.privacyMask,
    showHostMetrics:
      typeof raw.showHostMetrics === 'boolean'
        ? raw.showHostMetrics
        : DEFAULT_PREFS.showHostMetrics,
    sidebarCollapsed:
      typeof raw.sidebarCollapsed === 'boolean'
        ? raw.sidebarCollapsed
        : DEFAULT_PREFS.sidebarCollapsed,
    closeToTray:
      typeof raw.closeToTray === 'boolean' ? raw.closeToTray : DEFAULT_PREFS.closeToTray,
    fontFamily: raw.fontFamily?.trim() || DEFAULT_PREFS.fontFamily,
    fontSize:
      typeof raw.fontSize === 'number' && raw.fontSize >= 10 && raw.fontSize <= 32
        ? raw.fontSize
        : DEFAULT_PREFS.fontSize,
    scrollback:
      typeof raw.scrollback === 'number' && raw.scrollback >= 200
        ? raw.scrollback
        : DEFAULT_PREFS.scrollback,
    visibleColumns:
      Array.isArray(raw.visibleColumns) && raw.visibleColumns.length > 0
        ? raw.visibleColumns
        : [...DEFAULT_PREFS.visibleColumns],
    copyOnSelect:
      typeof raw.copyOnSelect === 'boolean' ? raw.copyOnSelect : DEFAULT_PREFS.copyOnSelect,
    rightClickAction: VALID_RIGHT_CLICK.has(raw.rightClickAction as RightClickAction)
      ? (raw.rightClickAction as RightClickAction)
      : DEFAULT_PREFS.rightClickAction,
    confirmMultiLinePaste:
      typeof raw.confirmMultiLinePaste === 'boolean'
        ? raw.confirmMultiLinePaste
        : DEFAULT_PREFS.confirmMultiLinePaste,
    autoReconnect:
      typeof raw.autoReconnect === 'boolean' ? raw.autoReconnect : DEFAULT_PREFS.autoReconnect,
    sftpDockMode: VALID_SFTP_DOCK.has(raw.sftpDockMode as SftpDockMode)
      ? (raw.sftpDockMode as SftpDockMode)
      : DEFAULT_PREFS.sftpDockMode,
    sftpSidebarWidth: clampInt(
      raw.sftpSidebarWidth && raw.sftpSidebarWidth > 0 ? raw.sftpSidebarWidth : undefined,
      180,
      720,
      DEFAULT_PREFS.sftpSidebarWidth
    ),
    vaultSidebarWidth: clampInt(
      raw.vaultSidebarWidth && raw.vaultSidebarWidth > 0 ? raw.vaultSidebarWidth : undefined,
      180,
      420,
      DEFAULT_PREFS.vaultSidebarWidth
    ),
    sftpBottomHeight: clampInt(
      raw.sftpBottomHeight && raw.sftpBottomHeight > 0 ? raw.sftpBottomHeight : undefined,
      140,
      560,
      DEFAULT_PREFS.sftpBottomHeight
    ),
    monitorSidebarWidth: clampInt(
      raw.monitorSidebarWidth && raw.monitorSidebarWidth > 0 ? raw.monitorSidebarWidth : undefined,
      220,
      680,
      DEFAULT_PREFS.monitorSidebarWidth
    ),
    aiDrawerWidth: clampInt(
      raw.aiDrawerWidth && raw.aiDrawerWidth > 0 ? raw.aiDrawerWidth : undefined,
      320,
      900,
      DEFAULT_PREFS.aiDrawerWidth
    ),
    focusSidebarWidth: clampInt(
      raw.focusSidebarWidth && raw.focusSidebarWidth > 0 ? raw.focusSidebarWidth : undefined,
      160,
      420,
      DEFAULT_PREFS.focusSidebarWidth
    ),
    editorRightWidth: clampInt(
      raw.editorRightWidth && raw.editorRightWidth > 0 ? raw.editorRightWidth : undefined,
      300,
      900,
      DEFAULT_PREFS.editorRightWidth
    ),
    editorBottomTerminalHeight: clampInt(
      raw.editorBottomTerminalHeight && raw.editorBottomTerminalHeight > 0
        ? raw.editorBottomTerminalHeight
        : undefined,
      140,
      600,
      DEFAULT_PREFS.editorBottomTerminalHeight
    ),
    terminalMinHeight: clampInt(
      raw.terminalMinHeight && raw.terminalMinHeight > 0 ? raw.terminalMinHeight : undefined,
      120,
      360,
      DEFAULT_PREFS.terminalMinHeight
    ),
    defaultDownloadDir:
      typeof raw.defaultDownloadDir === 'string'
        ? raw.defaultDownloadDir
        : DEFAULT_PREFS.defaultDownloadDir,
    showExtensions:
      typeof raw.showExtensions === 'boolean' ? raw.showExtensions : DEFAULT_PREFS.showExtensions,
    showSnippetBar:
      typeof raw.showSnippetBar === 'boolean' ? raw.showSnippetBar : DEFAULT_PREFS.showSnippetBar,
    sftpShowHidden:
      typeof raw.sftpShowHidden === 'boolean' ? raw.sftpShowHidden : DEFAULT_PREFS.sftpShowHidden,
    editorOpenMode: VALID_EDITOR_OPEN_MODES.has(raw.editorOpenMode as EditorOpenMode)
      ? (raw.editorOpenMode as EditorOpenMode)
      : DEFAULT_PREFS.editorOpenMode,
    editorSplitLayout: VALID_EDITOR_SPLIT_LAYOUTS.has(raw.editorSplitLayout as EditorSplitLayout)
      ? (raw.editorSplitLayout as EditorSplitLayout)
      : DEFAULT_PREFS.editorSplitLayout,
    editorWordWrap:
      typeof raw.editorWordWrap === 'boolean' ? raw.editorWordWrap : DEFAULT_PREFS.editorWordWrap,
    editorTabSize: VALID_EDITOR_TAB_SIZES.has(raw.editorTabSize as EditorTabSize)
      ? (raw.editorTabSize as EditorTabSize)
      : DEFAULT_PREFS.editorTabSize,
    editorFontSize: clampInt(
      raw.editorFontSize && raw.editorFontSize > 0 ? raw.editorFontSize : undefined,
      11,
      20,
      DEFAULT_PREFS.editorFontSize
    ),
    editorBackupBeforeSave:
      typeof raw.editorBackupBeforeSave === 'boolean'
        ? raw.editorBackupBeforeSave
        : DEFAULT_PREFS.editorBackupBeforeSave,
    defaultHostTimeoutMs: clampInt(
      raw.defaultHostTimeoutMs && raw.defaultHostTimeoutMs > 0
        ? raw.defaultHostTimeoutMs
        : undefined,
      1000,
      120000,
      DEFAULT_PREFS.defaultHostTimeoutMs
    ),
    defaultHostKeepaliveMs: clampInt(
      raw.defaultHostKeepaliveMs,
      0,
      300000,
      DEFAULT_PREFS.defaultHostKeepaliveMs
    ),
    defaultHostKeepaliveMaxCount: clampInt(
      raw.defaultHostKeepaliveMaxCount && raw.defaultHostKeepaliveMaxCount > 0
        ? raw.defaultHostKeepaliveMaxCount
        : undefined,
      1,
      30,
      DEFAULT_PREFS.defaultHostKeepaliveMaxCount
    ),
    defaultHostTermType: raw.defaultHostTermType?.trim() || DEFAULT_PREFS.defaultHostTermType,
    defaultHostEncoding: raw.defaultHostEncoding?.trim() || DEFAULT_PREFS.defaultHostEncoding,
    defaultHostCompression:
      typeof raw.defaultHostCompression === 'boolean'
        ? raw.defaultHostCompression
        : DEFAULT_PREFS.defaultHostCompression,
    defaultHostFollowCwd:
      typeof raw.defaultHostFollowCwd === 'boolean'
        ? raw.defaultHostFollowCwd
        : DEFAULT_PREFS.defaultHostFollowCwd,
    defaultHostOpenFiles:
      typeof raw.defaultHostOpenFiles === 'boolean'
        ? raw.defaultHostOpenFiles
        : DEFAULT_PREFS.defaultHostOpenFiles,
    defaultHostOpenMonitor:
      typeof raw.defaultHostOpenMonitor === 'boolean'
        ? raw.defaultHostOpenMonitor
        : DEFAULT_PREFS.defaultHostOpenMonitor,
    keybindings:
      raw.keybindings && typeof raw.keybindings === 'object' ? { ...raw.keybindings } : {},
    bookmarks: normalizeBookmarks(raw.bookmarks),
    terminalHighlightEnabled:
      typeof raw.terminalHighlightEnabled === 'boolean'
        ? raw.terminalHighlightEnabled
        : DEFAULT_PREFS.terminalHighlightEnabled,
    terminalHighlightRules: normalizeHighlightRules(raw.terminalHighlightRules)
  }
}

function compareGroups(a: Group, b: Group): number {
  if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder
  return a.name.localeCompare(b.name, 'zh-CN')
}

/**
 * 按 parentId 构建多级分组树，容错悬空父节点与循环引用，并统计直属/累计主机数量。
 */
export function buildGroupTree(groups: Group[], hosts: HostSummary[]): GroupTreeNode[] {
  const byId = new Map<string, GroupTreeNode>()
  for (const group of groups) {
    byId.set(group.id, { group, depth: -1, children: [], directHostCount: 0, totalHostCount: 0 })
  }
  for (const host of hosts) {
    if (!host.groupId) continue
    const node = byId.get(host.groupId)
    if (node) node.directHostCount++
  }

  const ordered: GroupTreeNode[] = []
  for (const node of byId.values()) {
    node.totalHostCount = node.directHostCount
    const parentId = node.group.parentId?.trim()
    const parent = parentId && byId.get(parentId)
    if (parent) {
      parent.children.push(node)
    } else {
      node.depth = 0
      ordered.push(node)
    }
  }

  // 每组最多只有一个父组，沿根节点向下标深度，再逆序汇总主机数。
  for (const parent of ordered) {
    for (const child of parent.children) {
      child.depth = parent.depth + 1
      ordered.push(child)
    }
  }
  const compareNodes = (a: GroupTreeNode, b: GroupTreeNode) => compareGroups(a.group, b.group)
  for (let i = ordered.length - 1; i >= 0; i--) {
    const node = ordered[i]
    if (node.children.length > 1) node.children.sort(compareNodes)
    for (const child of node.children) node.totalHostCount += child.totalHostCount
  }

  const roots: GroupTreeNode[] = []
  for (const node of byId.values()) {
    // 无法从根到达的分组都在环上或依附于环，沿用逐个平铺的展示规则。
    if (node.depth < 0) {
      node.depth = 0
      node.children.length = 0
    }
    if (node.depth === 0) roots.push(node)
  }
  return roots.sort(compareNodes)
}

/**
 * 收集指定分组及其全部子孙分组 ID（含自身），用于选中父分组时展示全量下属主机。
 */
export function collectDescendantGroupIds(groups: Group[], rootGroupId: string): Set<string> {
  const children = new Map<string, string[]>()
  for (const group of groups) {
    const parentId = group.parentId
    if (!parentId) continue
    const list = children.get(parentId)
    if (list) list.push(group.id)
    else children.set(parentId, [group.id])
  }

  // Set 遍历会继续访问新加入的成员，遇到环也只会处理每个分组一次。
  const result = new Set<string>([rootGroupId])
  for (const id of result) {
    const list = children.get(id)
    if (!list) continue
    for (const child of list) result.add(child)
  }
  return result
}

export interface HostsState {
  groups: Group[]
  hosts: HostSummary[]
  keychains: CredentialKey[]
  identities: Identity[]
  proxyProfiles: ProxyProfile[]
  prefs: AppPrefs
  hasLoaded: boolean
  loadFailed: boolean
  prefsHydrated: boolean
  loading: boolean
  selectedNav: NavKey
  searchQuery: string
  searchScope: SearchScope
  challengeQueue: HostKeyChallenge[]
  setSelectedNav: (nav: NavKey) => void
  setSearchQuery: (q: string) => void
  setSearchScope: (scope: SearchScope) => void
  setKeychains: (items: CredentialKey[]) => void
  setIdentities: (items: Identity[]) => void
  setProxyProfiles: (items: ProxyProfile[]) => void
  initEvents: () => void
  disposeEvents: () => void
  refreshList: (reason?: 'afterWrite') => Promise<void>
  saveGroup: (group: Group) => Promise<Group>
  deleteGroup: (groupId: string) => Promise<void>
  saveHost: (cfg: HostConfig) => Promise<HostSummary>
  deleteHost: (hostId: string) => Promise<void>
  deleteHosts: (hostIds: string[]) => Promise<void>
  moveHostsToGroup: (hostIds: string[], groupId: string) => Promise<HostSummary[]>
  duplicateHost: (hostId: string) => Promise<HostSummary>
  toggleFavorite: (host: HostSummary) => Promise<void>
  markHostConnected: (hostId: string) => void
  updateHostBookmarks: (hostId: string, bookmarks: string[]) => Promise<HostSummary>
  parseOpenSSHConfig: () => Promise<SshConfigCandidate[]>
  importOpenSSHConfigs: (items: SshConfigCandidate[], groupId?: string) => Promise<HostSummary[]>
  exportHostsJSON: (includeSecrets?: boolean) => Promise<string>
  importHostsJSON: (rawJSON: string) => Promise<number>
  updatePrefs: (patch: Partial<AppPrefs>) => Promise<void>
  probeHosts: (hostIds: string[], includeMetrics?: boolean) => Promise<void>
  syncProbingLoop: (hostIds: string[]) => Promise<void>
  stopProbingLoop: () => Promise<void>
  enqueueChallenge: (challenge: HostKeyChallenge) => void
  resolveChallenge: (challengeId: string, accept: boolean) => Promise<void>
}

function createInitialPrefs(): AppPrefs {
  const snapPrefs = readBootSnapshot()?.prefs
  if (!snapPrefs) {
    return normalizeAppPrefs(DEFAULT_PREFS)
  }
  return normalizeAppPrefs({
    ...DEFAULT_PREFS,
    ...snapPrefs
  })
}

let unsubEvents: Array<() => void> = []
let initialNavApplied = false
type HostChange = (hosts: HostSummary[]) => HostSummary[]
let inFlightRefresh: { promise: Promise<void>; changes: HostChange[] } | null = null
let savingPrefs: Promise<void> | null = null
const favoriteWrites = new Map<string, { confirmed: boolean; next: boolean; saving?: Promise<void> }>()

// 只在读取列表的短暂窗口内记录本机改动。应用回执时保留同时刷新的其他主机。
function applyHostChange(change: HostChange) {
  inFlightRefresh?.changes.push(change)
  useHostsStore.setState((s) => ({ hosts: change(s.hosts) }))
}

function forgetHosts(ids: string[]) {
  useHostProbesStore.getState().removeProbes(ids)
  const removed = new Set(ids)
  applyHostChange((hosts) => hosts.filter((host) => !removed.has(host.id)))
}

function putHost(saved: HostSummary) {
  applyHostChange((hosts) => {
    const index = hosts.findIndex((host) => host.id === saved.id)
    if (index === -1) return [...hosts, saved]
    return hosts.with(index, saved)
  })
}

function patchHost(id: string, patch: Partial<HostSummary>) {
  applyHostChange((hosts) => {
    const index = hosts.findIndex((host) => host.id === id)
    if (index === -1) return hosts
    return hosts.with(index, { ...hosts[index], ...patch })
  })
}

export const useHostsStore = create<HostsState>((set, get) => ({
  groups: [],
  hosts: [],
  keychains: [],
  identities: [],
  proxyProfiles: [],
  prefs: createInitialPrefs(),
  hasLoaded: false,
  loadFailed: false,
  prefsHydrated: false,
  loading: false,
  selectedNav: 'all',
  searchQuery: '',
  searchScope: 'current',
  challengeQueue: [],

  setSelectedNav: (selectedNav) => set({ selectedNav }),
  setSearchQuery: (searchQuery) => set({ searchQuery }),
  setSearchScope: (searchScope) => set({ searchScope }),
  setKeychains: (keychains) => set({ keychains }),
  setIdentities: (identities) => set({ identities }),
  setProxyProfiles: (proxyProfiles) => set({ proxyProfiles }),

  initEvents: () => {
    if (unsubEvents.length > 0) return
    unsubEvents.push(
      onEvent<HostKeyChallenge>('hostkey:challenge', (challenge) => {
        set((s) => {
          if (s.challengeQueue.some((c) => c.challengeId === challenge.challengeId)) return s
          return { challengeQueue: [...s.challengeQueue, challenge] }
        })
      })
    )
  },

  disposeEvents: () => {
    for (const off of unsubEvents) off()
    unsubEvents = []
  },

  refreshList: (reason) => {
    if (inFlightRefresh && reason !== 'afterWrite') return inFlightRefresh.promise
    const changes: HostChange[] = []
    if (favoriteWrites.size > 0) {
      const pending = new Map(Array.from(favoriteWrites, ([id, item]) => [id, item.next]))
      changes.push((rows) => rows.map((h) => pending.has(h.id) ? { ...h, favorite: pending.get(h.id)! } : h))
    }
    const originalPrefs = get().prefs
    const writingPrefs = savingPrefs !== null
    const load = async () => {
      try {
        const payload = await backendApi.listHosts()
        if (inFlightRefresh?.changes !== changes) return inFlightRefresh?.promise
        const groups = payload.groups ?? []
        const hosts = changes.reduce((rows, change) => change(rows), payload.hosts ?? [])
        const prefs = writingPrefs || get().prefs !== originalPrefs ? get().prefs : normalizeAppPrefs(payload.prefs)
        set((s) => {
          let nav = s.selectedNav
          // First load after startup opens the first group instead of "all hosts".
          if (!initialNavApplied) {
            initialNavApplied = true
            if (nav === 'all') nav = buildGroupTree(groups, hosts)[0]?.group.id ?? 'all'
          }
          if (
            nav !== 'all' &&
            nav !== 'favorites' &&
            nav !== 'recent' &&
            nav !== 'frequent' &&
            !groups.some((g) => g.id === nav)
          ) {
            nav = 'all'
          }
          return {
            groups,
            hosts,
            prefs,
            selectedNav: nav,
            loading: false,
            hasLoaded: true,
            prefsHydrated: true
          }
        })
      } catch (err) {
        if (inFlightRefresh?.changes !== changes) return inFlightRefresh?.promise
        set({ loading: false, loadFailed: true })
        throw err
      } finally {
        if (inFlightRefresh?.changes === changes) inFlightRefresh = null
      }
    }
    const promise = load()
    inFlightRefresh = { promise, changes }
    set({ loading: true, loadFailed: false })
    return promise
  },

  saveGroup: async (group) => {
    const saved = await backendApi.saveGroup(group)
    await get().refreshList('afterWrite')
    return saved
  },

  deleteGroup: async (groupId) => {
    await backendApi.deleteGroup(groupId)
    if (get().selectedNav === groupId) set({ selectedNav: 'all' })
    await get().refreshList('afterWrite')
  },

  saveHost: async (cfg) => {
    const saved = await backendApi.saveHost(cfg)
    putHost(saved)
    return saved
  },

  deleteHost: async (hostId) => {
    await backendApi.deleteHost(hostId)
    forgetHosts([hostId])
  },

  deleteHosts: async (hostIds) => {
    await backendApi.deleteHosts(hostIds)
    forgetHosts(hostIds)
  },

  moveHostsToGroup: async (hostIds, groupId) => {
    const moved = await backendApi.moveHostsToGroup(hostIds, groupId)
    if (moved.length > 0) {
      const updates = new Map(moved.map((host) => [host.id, host]))
      applyHostChange((hosts) => hosts.map((host) => {
        const next = updates.get(host.id)
        return next ? { ...host, groupId: next.groupId, updatedAt: next.updatedAt } : host
      }))
    }
    return moved
  },

  duplicateHost: async (hostId) => {
    const copy = await backendApi.duplicateHost(hostId)
    putHost(copy)
    return copy
  },

  toggleFavorite: async (host) => {
    // 同一主机按点击顺序写入。较早的失败不能覆盖下一次点击。
    const { id } = host
    const next = !host.favorite
    const item = favoriteWrites.get(id) ?? { confirmed: host.favorite, next }
    item.next = next
    const save = async () => {
      await backendApi.toggleFavorite(id, next)
      item.confirmed = next
    }
    const request = item.saving ? item.saving.then(save, save) : save()
    item.saving = request
    favoriteWrites.set(id, item)
    patchHost(id, { favorite: next })
    try {
      await request
    } finally {
      if (item.saving === request) {
        favoriteWrites.delete(id)
        if (next !== item.confirmed) patchHost(id, { favorite: item.confirmed })
      }
    }
  },

  markHostConnected: (hostId) => {
    const host = get().hosts.find((h) => h.id === hostId)
    if (!host) return
    patchHost(hostId, { useCount: (host.useCount || 0) + 1, lastConnectedAt: Date.now() })
  },

  updateHostBookmarks: async (hostId, bookmarks) => {
    const cleaned = Array.from(
      new Set(bookmarks.map((b) => b.trim()).filter(Boolean))
    )
    const updated = await backendApi.updateHostBookmarks(hostId, cleaned)
    patchHost(hostId, { bookmarks: updated.bookmarks, updatedAt: updated.updatedAt })
    return updated
  },

  parseOpenSSHConfig: () => backendApi.parseOpenSSHConfig(),

  importOpenSSHConfigs: async (items, groupId = '') => {
    const created = await backendApi.importOpenSSHConfigs(items, groupId)
    await get().refreshList('afterWrite')
    return created ?? []
  },

  exportHostsJSON: (includeSecrets = false) => backendApi.exportHostsJSON(includeSecrets),

  importHostsJSON: async (rawJSON) => {
    const importedCount = await backendApi.importHostsJSON(rawJSON)
    if (importedCount > 0) {
      await get().refreshList('afterWrite')
    }
    return importedCount
  },

  updatePrefs: async (patch) => {
    // 启动快照只含主题等显示选项，不能用它覆盖尚未读取的完整偏好。
    if (!get().prefsHydrated) await get().refreshList()
    const next = normalizeAppPrefs({ ...get().prefs, ...patch })
    set({ prefs: next })
    const save = () => backendApi.saveAppPrefs(next)
    const request = savingPrefs ? savingPrefs.then(save, save) : save()
    savingPrefs = request
    try {
      await request
    } finally {
      if (savingPrefs === request) savingPrefs = null
    }
  },

  probeHosts: async (hostIds, includeMetrics) => {
    if (hostIds.length === 0) return
    const withMetrics = includeMetrics ?? get().prefs.showHostMetrics
    const results = await backendApi.probeHostsOnce(hostIds, withMetrics)
    if (!results || results.length === 0) return
    useHostProbesStore.getState().applyBatch(results)
  },

  syncProbingLoop: async (hostIds) => {
    if (hostIds.length === 0) {
      await backendApi.stopHostProbing()
      return
    }
    await backendApi.startHostProbing(hostIds, get().prefs.showHostMetrics)
  },

  stopProbingLoop: async () => {
    await backendApi.stopHostProbing()
  },

  enqueueChallenge: (challenge) => {
    set((s) => {
      if (s.challengeQueue.some((c) => c.challengeId === challenge.challengeId)) return s
      return { challengeQueue: [...s.challengeQueue, challenge] }
    })
  },

  resolveChallenge: async (challengeId, accept) => {
    await backendApi.respondHostKey(challengeId, accept)
    set((s) => ({
      challengeQueue: s.challengeQueue.filter((c) => c.challengeId !== challengeId)
    }))
  }
}))
