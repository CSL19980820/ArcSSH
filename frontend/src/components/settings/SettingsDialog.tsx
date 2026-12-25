import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type ComponentType, type ReactNode } from 'react'
import { toast } from 'sonner'
import {
  AlertTriangle, BookMarked, Check, CheckCircle2, ChevronDown, ChevronRight, Download,
  ExternalLink, FolderOpen, FolderSync, Info, Keyboard, Loader2, Lock, Network, Palette, Pencil,
  Plug, Plus, Puzzle, RefreshCw, RotateCcw, ScrollText, Search, Server, Sparkles, Terminal, Trash2, Upload, X
} from '@/components/icons'
import { useShallow } from 'zustand/react/shallow'
import { backendApi } from '@/api/backend'
import { useI18n } from '@/lib/i18n'
import {
  SHORTCUT_DEFINITIONS, detectKeybindingConflicts, findShortcutConflict, formatShortcutDisplay,
  formatShortcutFromEvent, getDefaultKeybindings, resolveKeybindings, type ShortcutCategory, type ShortcutId
} from '@/lib/keybindings'
import { isWindows } from '@/lib/platform'
import {
  BUILTIN_HIGHLIGHT_SPECS,
  HIGHLIGHT_RULE_CATEGORIES,
  createPreviewHighlighter,
  resolveHighlightCssColor,
  validateHighlightPattern,
  type BuiltinRuleSpec,
  type HighlightColorKey,
  type HighlightRuleCategory,
  type HighlightStyledSegment
} from '@/lib/terminalHighlighter'
import { fitAllTerminals } from '@/lib/terminalRegistry'
import { listAllTerminalThemes, parseItermColorsXml, toCustomTerminalThemeRecord } from '@/lib/terminalThemes'
import {
  ACCENT_PRESETS,
  ARC_THEMES,
  UI_FONT_PRESETS,
  buildShellThemeSelectionPatch,
  contrastingTextColor,
  getSystemPreferredMode,
  isDefaultUiFont,
  resolveEffectiveTerminalTheme,
  useEffectiveShellTheme
} from '@/lib/themes'
import { cn } from '@/lib/utils'
import { DEFAULT_PREFS, useHostsStore } from '@/stores/hostsStore'
import { usePiStore } from '@/stores/piStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useUiStore, type SettingsTab } from '@/stores/uiStore'
import type {
  AgentDetectedTool,
  AgentDriverConfig,
  AppLanguage,
  AppPrefs,
  BuildInfo,
  DiagReportResult,
  EditorOpenMode,
  EditorSplitLayout,
  EditorTabSize,
  PiEnvMutation,
  RightClickAction,
  SftpConflictStrategy,
  SftpDockMode,
  TerminalFontWeight,
  ThemeMode,
  UpdateCheckResult,
  UpdateInstallCapability
} from '@/types/arcssh'
import { TabbedModal } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { SegmentedTabs } from '@/components/ui/segmented-tabs'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { StatusBadge } from '@/components/ui/status-badge'
import {
  KeyValueGrid,
  SETTING_CONTROL_WIDTH,
  SectionCard,
  SettingRow
} from '@/components/ui/surface'
import { Switch } from '@/components/ui/switch'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { TerminalFontStackInput } from '@/components/settings/TerminalFontStackInput'

const LazyMcpSettingsPanel = lazy(() =>
  import('@/components/mcp/McpSettingsPanel').then((m) => ({ default: m.McpSettingsPanel }))
)
const LazyPiSkillsManagerModal = lazy(() =>
  import('@/components/pi/PiSkillsManagerModal').then((m) => ({
    default: m.PiSkillsManagerModal
  }))
)
const LazyAgentDriverModal = lazy(() =>
  import('@/components/pi/AgentDriverModal').then((m) => ({
    default: m.AgentDriverModal
  }))
)
const LazyCloudSyncPanel = lazy(() =>
  import('@/components/vault/CloudSyncPanel').then((m) => ({
    default: m.CloudSyncPanel
  }))
)
const LazyAppLockSettingsCard = lazy(() =>
  import('@/components/vault/AppLockOverlay').then((m) => ({
    default: m.AppLockSettingsCard
  }))
)
const LazyKnownHostsManager = lazy(() =>
  import('@/components/settings/KnownHostsManager').then((m) => ({
    default: m.KnownHostsManager
  }))
)
const LazyDiagReportModal = lazy(() =>
  import('@/components/settings/DiagReportModal').then((m) => ({
    default: m.DiagReportModal
  }))
)

type NavGroupId =
  | 'general'
  | 'terminal'
  | 'ssh'
  | 'files'
  | 'hosts'
  | 'shortcuts'
  | 'security'
  | 'sync'
  | 'extensions'
  | 'about'

type NavSubId =
  | 'general-appearance'
  | 'general-behavior'
  | 'general-layout'
  | 'terminal-font'
  | 'terminal-interaction'
  | 'terminal-colors'
  | 'terminal-logs'
  | 'terminal-highlight'
  | 'ssh-defaults'
  | 'files-tree'
  | 'files-editor'
  | 'hosts-list'
  | 'shortcuts-all'
  | 'security-applock'
  | 'security-known-hosts'
  | 'sync-cloud'
  | 'ext-mcp'
  | 'ext-pi'
  | 'ext-services'
  | 'about-version'
  | 'about-data'

interface NavGroupDef {
  id: NavGroupId
  label: string
  labelEn: string
  icon: ComponentType<{ className?: string }>
  children: Array<{ id: NavSubId; label: string; labelEn: string }>
}

const NAV_GROUPS: NavGroupDef[] = [
  { id: 'general', label: '通用', labelEn: 'General', icon: Palette, children: [{ id: 'general-appearance', label: '外观与语言', labelEn: 'Appearance & Language' }, { id: 'general-behavior', label: '启动与行为', labelEn: 'Startup & Behavior' }, { id: 'general-layout', label: '界面布局与尺寸', labelEn: 'Layout & Dimensions' }] },
  { id: 'terminal', label: '终端', labelEn: 'Terminal', icon: Terminal, children: [{ id: 'terminal-font', label: '字体', labelEn: 'Fonts' }, { id: 'terminal-interaction', label: '交互', labelEn: 'Interaction' }, { id: 'terminal-colors', label: '配色', labelEn: 'Colors' }, { id: 'terminal-logs', label: '会话日志', labelEn: 'Session Logs' }, { id: 'terminal-highlight', label: '语义高亮', labelEn: 'Highlighting' }] },
  { id: 'ssh', label: 'SSH 连接', labelEn: 'SSH Defaults', icon: Network, children: [{ id: 'ssh-defaults', label: '新建主机默认值', labelEn: 'New Host Defaults' }] },
  { id: 'files', label: '文件与编辑器', labelEn: 'Files & Editor', icon: FolderOpen, children: [{ id: 'files-tree', label: '文件与传输', labelEn: 'Files & Transfers' }, { id: 'files-editor', label: '编辑器', labelEn: 'Editor' }] },
  { id: 'hosts', label: '主机列表', labelEn: 'Host List', icon: Server, children: [{ id: 'hosts-list', label: '显示与监控', labelEn: 'Display & Probe' }] },
  { id: 'shortcuts', label: '快捷键', labelEn: 'Shortcuts', icon: Keyboard, children: [{ id: 'shortcuts-all', label: '全部快捷键', labelEn: 'All Shortcuts' }] },
  { id: 'security', label: '安全与应用锁', labelEn: 'Security & Lock', icon: Lock, children: [{ id: 'security-applock', label: '应用锁', labelEn: 'App Lock' }, { id: 'security-known-hosts', label: '已知主机指纹', labelEn: 'Known Hosts' }] },
  { id: 'sync', label: '云同步与容灾', labelEn: 'Cloud Sync', icon: FolderSync, children: [{ id: 'sync-cloud', label: '云同步与快照', labelEn: 'Sync & Snapshots' }] },
  { id: 'extensions', label: '扩展', labelEn: 'Extensions', icon: Puzzle, children: [{ id: 'ext-mcp', label: 'MCP 安全网关', labelEn: 'MCP Gateway' }, { id: 'ext-pi', label: 'AI 与 ACP 驱动', labelEn: 'AI & ACP Drivers' }, { id: 'ext-services', label: '服务监控', labelEn: 'Services' }] },
  { id: 'about', label: '关于', labelEn: 'About', icon: Info, children: [{ id: 'about-version', label: '版本信息', labelEn: 'Version' }, { id: 'about-data', label: '数据目录与更新', labelEn: 'Data & Updates' }] }
]

const SUB_TO_GROUP = Object.fromEntries(
  NAV_GROUPS.flatMap((g) => g.children.map((c) => [c.id, g.id]))
) as Record<NavSubId, NavGroupId>

const SUB_META = Object.fromEntries(
  NAV_GROUPS.flatMap((g) =>
    g.children.map((c) => [c.id, { groupLabel: g.label, subLabel: c.label }])
  )
) as Record<NavSubId, { groupLabel: string; subLabel: string }>

const TAB_TO_SUB: Record<SettingsTab, NavSubId> = {
  appearance: 'general-appearance',
  terminal: 'terminal-font',
  files: 'files-tree',
  shortcuts: 'shortcuts-all',
  security: 'security-applock',
  sync: 'sync-cloud',
  mcp: 'ext-mcp',
  pi: 'ext-pi',
  extensions: 'ext-services',
  about: 'about-version'
}

function mapSubToExternalTab(sub: NavSubId): SettingsTab {
  if (sub.startsWith('general-')) return 'appearance'
  if (sub.startsWith('terminal-')) return 'terminal'
  if (sub.startsWith('files-')) return 'files'
  if (sub === 'shortcuts-all') return 'shortcuts'
  if (sub.startsWith('security-')) return 'security'
  if (sub === 'sync-cloud') return 'sync'
  if (sub === 'ext-mcp') return 'mcp'
  if (sub === 'ext-pi') return 'pi'
  if (sub === 'ext-services') return 'extensions'
  if (sub.startsWith('about-')) return 'about'
  return 'appearance'
}

const NORMAL_WEIGHT_OPTIONS: Array<{ value: TerminalFontWeight; label: string }> = [
  { value: '300', label: '300 细体' },
  { value: '400', label: '400 常规' },
  { value: '500', label: '500 中等' },
  { value: '600', label: '600 半粗' },
  { value: '700', label: '700 粗体' }
]

const BOLD_WEIGHT_OPTIONS: Array<{ value: TerminalFontWeight; label: string }> = [
  { value: '500', label: '500 中等' },
  { value: '600', label: '600 半粗' },
  { value: '700', label: '700 粗体' },
  { value: '800', label: '800 特粗' },
  { value: '900', label: '900 黑体' }
]

const HOST_COLUMN_OPTIONS = [
  { id: 'address', label: '地址' },
  { id: 'latency', label: '延迟' },
  { id: 'metrics', label: '实时资源' },
  { id: 'note', label: '备注' }
] as const

const CATEGORY_ORDER: ShortcutCategory[] = ['tabs', 'panes', 'terminal', 'workspace', 'app']
const CATEGORY_LABELS: Record<string, string> = {
  tabs: '标签切换',
  panes: '分屏与窗格',
  terminal: '终端操作',
  workspace: '工作区与广播',
  app: '应用'
}
const SHORTCUT_LABEL_MAP = new Map<ShortcutId, string>(
  SHORTCUT_DEFINITIONS.map((def) => [def.id, def.label])
)

interface DraftEnvRow {
  key: string
  hasValue: boolean
  dirtyValue: string
  cleared: boolean
}

function dataDirModeLabel(mode?: string): string {
  if (mode === 'portable') return '便携模式'
  if (mode === 'env') return '自定义目录'
  return '标准安装'
}

function HighlightText({ text, query }: { text: string; query: string }) {
  const q = query.trim()
  if (!q) return <>{text}</>
  const idx = text.toLowerCase().indexOf(q.toLowerCase())
  if (idx < 0) return <>{text}</>
  return (
    <>
      {text.slice(0, idx)}
      <mark className="rounded-sm bg-brand/20 px-0.5 text-foreground">
        {text.slice(idx, idx + q.length)}
      </mark>
      {text.slice(idx + q.length)}
    </>
  )
}

function SettingItemRow({
  title,
  query,
  align = 'center',
  compact = false,
  children
}: {
  title: string
  query: string
  align?: 'center' | 'start'
  compact?: boolean
  children: ReactNode
}) {
  return (
    <div
      className={cn(
        'flex min-h-10 justify-between px-3.5 py-2',
        compact ? 'gap-3' : 'gap-4',
        align === 'start' ? 'items-start' : 'items-center'
      )}
    >
      <div className={cn('min-w-0 flex-1 text-base font-medium text-foreground', align === 'start' && 'py-1')}>
        <HighlightText text={title} query={query} />
      </div>
      {children}
    </div>
  )
}

function PrefsNumberInput({
  value,
  min,
  max,
  step = 1,
  decimals = 0,
  unit,
  placeholder,
  onCommit,
  className
}: {
  value: number
  min: number
  max: number
  step?: number
  decimals?: number
  unit?: string
  placeholder?: string
  onCommit: (next: number) => void
  className?: string
}) {
  const [text, setText] = useState(String(value))
  useEffect(() => {
    setText(String(value))
  }, [value])

  const commit = () => {
    const parsed = Number(text)
    if (!Number.isFinite(parsed)) {
      setText(String(value))
      return
    }
    const clamped = Math.min(max, Math.max(min, parsed))
    const normalized = decimals > 0 ? Number(clamped.toFixed(decimals)) : Math.round(clamped)
    setText(String(normalized))
    if (normalized !== value) onCommit(normalized)
  }

  const inputEl = (
    <Input
      type="number"
      min={min}
      max={max}
      step={step}
      value={text}
      title={unit ? `范围 ${min}–${max} ${unit}` : `范围 ${min}–${max}`}
      placeholder={placeholder}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur()
      }}
      className={cn(
        unit ? 'w-full pr-8 text-right font-mono tabular-nums' : cn(SETTING_CONTROL_WIDTH.number, 'text-right font-mono tabular-nums', className)
      )}
    />
  )

  if (!unit) return inputEl
  return (
    <div className={cn('relative flex items-center', className ?? 'w-28')}>
      {inputEl}
      <span className="pointer-events-none absolute right-2.5 text-xs text-subtle-foreground select-none">
        {unit}
      </span>
    </div>
  )
}

function PrefsTextInput({
  value,
  placeholder,
  mono = false,
  onCommit,
  className
}: {
  value: string
  placeholder?: string
  mono?: boolean
  onCommit: (next: string) => void
  className?: string
}) {
  const [text, setText] = useState(value)
  useEffect(() => {
    setText(value)
  }, [value])

  const commit = () => {
    const trimmed = text.trim()
    if (trimmed !== value) onCommit(trimmed)
  }

  return (
    <Input
      value={text}
      placeholder={placeholder}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur()
      }}
      className={cn(SETTING_CONTROL_WIDTH.text, mono && 'font-mono', className)}
    />
  )
}

/* ---------- 关于页 ---------- */
function AboutSettingsPane({
  section,
  query
}: {
  section: 'about-version' | 'about-data'
  query: string
}) {
  const [buildInfo, setBuildInfo] = useState<BuildInfo | null>(null)
  const [loadingInfo, setLoadingInfo] = useState(true)
  const [checkingUpdate, setCheckingUpdate] = useState(false)
  const [updateResult, setUpdateResult] = useState<UpdateCheckResult | null>(null)
  const [updateError, setUpdateError] = useState('')
  const [capability, setCapability] = useState<UpdateInstallCapability | null>(null)
  const [applyingUpdate, setApplyingUpdate] = useState(false)
  const [exportingDiag, setExportingDiag] = useState(false)
  const [diagReport, setDiagReport] = useState<DiagReportResult | null>(null)
  const updateStatus = useUiStore((s) => s.updateStatus)

  useEffect(() => {
    let alive = true
    setLoadingInfo(true)
    void Promise.all([
      backendApi.getAppBuildInfo().catch(() => null),
      backendApi.getUpdateCapability().catch(() => null)
    ])
      .then(([info, cap]) => {
        if (!alive) return
        if (info) setBuildInfo(info)
        if (cap) setCapability(cap)
      })
      .finally(() => alive && setLoadingInfo(false))
    return () => {
      alive = false
    }
  }, [])

  const handleOpenDataDir = async () => {
    try {
      await backendApi.openDataDir()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleExportDiag = async () => {
    if (exportingDiag) return
    setExportingDiag(true)
    try {
      const res = await backendApi.exportDiagnosticReport()
      setDiagReport(res)
      toast.success(`已导出脱敏诊断报告：${res.fileName || res.filePath}`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setExportingDiag(false)
    }
  }

  const briefToastError = (msg: string) => (msg.length > 140 ? `${msg.slice(0, 137)}...` : msg)

  const handleCheckUpdate = async () => {
    if (checkingUpdate) return
    setCheckingUpdate(true)
    setUpdateError('')
    try {
      const res = await backendApi.checkForUpdates()
      setUpdateResult(res)
      if (!res.hasUpdate) toast.success(`当前已是最新版本 v${res.currentVersion}`)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setUpdateError(msg)
      toast.error(briefToastError(msg))
    } finally {
      setCheckingUpdate(false)
    }
  }

  const handleDownloadAndApply = async () => {
    if (applyingUpdate) return
    setApplyingUpdate(true)
    setUpdateError('')
    try {
      const st = await backendApi.downloadAndApplyUpdate()
      useUiStore.getState().setUpdateStatus(st)
      if (st.state === 'ready') {
        toast.success(st.message || '更新包已通过 Ed25519 签名校验并准备就绪')
      } else if (st.error) {
        setUpdateError(st.error)
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setUpdateError(msg)
      toast.error(briefToastError(msg))
    } finally {
      setApplyingUpdate(false)
    }
  }

  const handleApplyRestart = async () => {
    try {
      await backendApi.applyUpdateCommand()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  if (section === 'about-version') {
    return (
      <SectionCard title={query ? '关于 / 版本信息' : undefined} padding="none">
        {loadingInfo ? (
          <div className="flex items-center gap-2 px-4 py-3 text-sm text-muted-foreground">
            <Loader2 className="size-3.5 animate-spin" />
            <span>读取版本信息中</span>
          </div>
        ) : buildInfo ? (
          <KeyValueGrid
            bare
            columns={2}
            items={[
              { label: '版本号', value: `v${buildInfo.version}`, mono: true, copyValue: `v${buildInfo.version}` },
              { label: '运行平台', value: `${buildInfo.os} / ${buildInfo.arch}`, mono: true, copyValue: `${buildInfo.os}/${buildInfo.arch}` },
              { label: '构建提交', value: buildInfo.commit || 'dev', mono: true, copyValue: buildInfo.commit || 'dev' },
              { label: '构建时间', value: buildInfo.buildDate || '-', mono: true, copyValue: buildInfo.buildDate || undefined }
            ]}
          />
        ) : (
          <div className="px-4 py-3 text-sm text-muted-foreground">暂未获取到构建信息</div>
        )}
      </SectionCard>
    )
  }

  return (
    <div className="space-y-4">
      <SectionCard
        title="本地数据目录与诊断"
        padding="none"
        action={
          <div className="flex items-center gap-1.5">
            <Button size="sm" variant="secondary" disabled={exportingDiag} onClick={() => void handleExportDiag()}>
              {exportingDiag ? <Loader2 className="size-3.5 animate-spin" /> : <Download className="size-3.5" />}
              <span>{exportingDiag ? '导出中' : '导出诊断报告'}</span>
            </Button>
            <Button size="sm" variant="secondary" onClick={() => void handleOpenDataDir()}>
              <FolderOpen className="size-3.5" />
              <span>打开目录</span>
            </Button>
          </div>
        }
      >
        <KeyValueGrid
          bare
          columns={2}
          items={[
            {
              label: '存储模式',
              value: (
                <StatusBadge tone={buildInfo?.dataDirMode === 'standard' ? 'success' : 'neutral'}>
                  {dataDirModeLabel(buildInfo?.dataDirMode)}
                </StatusBadge>
              )
            },
            { label: '目录路径', value: buildInfo?.dataDir || '-', mono: true, copyValue: buildInfo?.dataDir || undefined }
          ]}
        />
      </SectionCard>

      <SectionCard title="软件更新（签名验证自更新）" padding="none">
        <SettingRow
          label={
            query
              ? '检查软件更新'
              : updateResult?.hasUpdate
                ? `发现新版本 v${updateResult.latestVersion}`
                : updateResult
                  ? `当前 v${updateResult.currentVersion} 已是最新`
                  : buildInfo
                    ? `当前版本 v${buildInfo.version}`
                    : '软件更新'
          }
          description={
            updateResult?.publishedAt
              ? `发布于 ${updateResult.publishedAt}`
              : capability
                ? `${capability.supported ? '支持应用内签名自更新' : '仅手动或包管理器更新'} · ${capability.method}`
                : undefined
          }
        >
          <div className="flex items-center gap-2">
            {updateResult && !updateResult.hasUpdate && <CheckCircle2 className="size-4 text-success" />}
            <Button size="md" variant="secondary" disabled={checkingUpdate} onClick={() => void handleCheckUpdate()}>
              {checkingUpdate ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
              <span>{checkingUpdate ? '检查中' : '检查更新'}</span>
            </Button>
            {capability?.supported && (
              <Button
                size="md"
                disabled={applyingUpdate || updateStatus?.state === 'downloading' || updateStatus?.state === 'verifying' || updateStatus?.state === 'installing'}
                onClick={() => void handleDownloadAndApply()}
              >
                {applyingUpdate ? <Loader2 className="size-3.5 animate-spin" /> : <Download className="size-3.5" />}
                <span>{updateStatus?.state === 'ready' ? '重新验证下载' : '签名在线更新'}</span>
              </Button>
            )}
          </div>
        </SettingRow>

        {capability && !capability.supported && (capability.reason || capability.upgradeCommand) && (
          <div className="space-y-1 border-t border-line-subtle px-4 py-2.5 text-xs text-muted-foreground">
            {capability.reason && <div>{capability.reason}</div>}
            {capability.upgradeCommand && (
              <code className="selectable block rounded-sm bg-surface-1 px-2 py-1 font-mono text-foreground">
                {capability.upgradeCommand}
              </code>
            )}
          </div>
        )}

        {updateStatus && updateStatus.state !== 'idle' && (
          <div className="space-y-2 border-t border-line-subtle px-4 py-2.5 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-foreground">
                {updateStatus.message || `更新状态：${updateStatus.state}`}
                {typeof updateStatus.percent === 'number' && updateStatus.state === 'downloading'
                  ? ` (${Math.round(updateStatus.percent)}%)`
                  : ''}
              </span>
              {updateStatus.state === 'ready' && updateStatus.restartRequired && (
                <Button size="sm" onClick={() => void handleApplyRestart()}>
                  <span>立即重启应用更新</span>
                </Button>
              )}
            </div>
            {updateStatus.state === 'downloading' && typeof updateStatus.percent === 'number' && (
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-meter-track">
                <div
                  className="h-full rounded-full bg-brand transition-[width] duration-150"
                  style={{ width: `${Math.min(100, Math.max(0, updateStatus.percent))}%` }}
                />
              </div>
            )}
            {updateStatus.error && <div className="text-danger">{updateStatus.error}</div>}
          </div>
        )}

        {updateError && (
          <div className="flex flex-wrap items-start justify-between gap-2 border-t border-line-subtle px-4 py-3 text-sm text-danger">
            <span className="min-w-0 flex-1 break-words">{updateError}</span>
            <Button
              size="sm"
              variant="secondary"
              className="shrink-0"
              onClick={() => window.open('https://github.com/CSL19980820/ArcSSH/releases', '_blank', 'noopener,noreferrer')}
            >
              <ExternalLink className="size-3.5" />
              <span>前往 Releases 下载</span>
            </Button>
          </div>
        )}

        {updateResult?.hasUpdate && (
          <div className="space-y-2.5 px-4 py-3">
            <div className="flex items-center justify-between gap-2">
              <StatusBadge tone="success" mono>
                v{updateResult.latestVersion}
              </StatusBadge>
              <div className="flex items-center gap-2">
                {updateResult.releaseUrl && (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => window.open(updateResult.releaseUrl, '_blank', 'noopener,noreferrer')}
                  >
                    <ExternalLink className="size-3.5" />
                    <span>查看说明</span>
                  </Button>
                )}
                {(updateResult.downloadUrl || updateResult.releaseUrl) && (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() =>
                      window.open(updateResult.downloadUrl || updateResult.releaseUrl, '_blank', 'noopener,noreferrer')
                    }
                  >
                    <Download className="size-3.5" />
                    <span>浏览器下载</span>
                  </Button>
                )}
              </div>
            </div>
            {updateResult.notes && (
              <pre className="selectable max-h-36 overflow-auto rounded-md bg-surface-1 p-3 font-sans text-sm leading-relaxed whitespace-pre-wrap text-foreground">
                {updateResult.notes}
              </pre>
            )}
            {updateResult.sha256 && (
              <div className="selectable truncate font-mono text-xs text-muted-foreground">
                SHA-256: {updateResult.sha256}
              </div>
            )}
          </div>
        )}
      </SectionCard>

      {diagReport && (
        <Suspense fallback={null}>
          <LazyDiagReportModal report={diagReport} onClose={() => setDiagReport(null)} />
        </Suspense>
      )}
    </div>
  )
}

/* ---------- 快捷键页 ---------- */
function ShortcutsSettingsPane({ globalQuery = '' }: { globalQuery?: string }) {
  const customBindings = useHostsStore((s) => s.prefs.keybindings)
  const updatePrefs = useHostsStore((s) => s.updatePrefs)
  const [filter, setFilter] = useState('')
  const [recordingId, setRecordingId] = useState<ShortcutId | null>(null)
  const effectiveQuery = (globalQuery || filter).trim().toLowerCase()

  const platformDefaults = useMemo(() => getDefaultKeybindings(), [])
  const resolved = useMemo(() => resolveKeybindings(customBindings), [customBindings])
  const allConflicts = useMemo(() => detectKeybindingConflicts(resolved), [resolved])

  const conflictMap = useMemo(() => {
    const map = new Map<ShortcutId, ShortcutId[]>()
    for (const c of allConflicts) {
      for (const id of c.shortcutIds) {
        map.set(id, c.shortcutIds.filter((other) => other !== id))
      }
    }
    return map
  }, [allConflicts])

  const hasCustomOverride = useMemo(
    () => Boolean(customBindings && Object.keys(customBindings).length > 0),
    [customBindings]
  )

  const saveBinding = useCallback(
    async (id: ShortcutId, nextBinding: string) => {
      const defBinding = platformDefaults[id] ?? ''
      const nextOverrides: Record<string, string> = { ...(customBindings ?? {}) }
      if (nextBinding === defBinding) delete nextOverrides[id]
      else nextOverrides[id] = nextBinding

      if (nextBinding) {
        const conflicts = findShortcutConflict(resolved, id, nextBinding)
        if (conflicts.length > 0) {
          const names = conflicts.map((cid) => SHORTCUT_LABEL_MAP.get(cid) ?? cid).join('、')
          toast.warning(`快捷键 ${formatShortcutDisplay(nextBinding)} 与「${names}」冲突`)
        }
      }
      await updatePrefs({ keybindings: nextOverrides })
    },
    [customBindings, platformDefaults, resolved, updatePrefs]
  )

  useEffect(() => {
    if (!recordingId) return
    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault()
      e.stopPropagation()
      if (e.key === 'Escape') {
        setRecordingId(null)
        return
      }
      if (e.key === 'Backspace' || e.key === 'Delete') {
        const target = recordingId
        setRecordingId(null)
        void saveBinding(target, '')
        return
      }
      const formatted = formatShortcutFromEvent(e)
      if (!formatted) return
      const target = recordingId
      setRecordingId(null)
      void saveBinding(target, formatted)
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [recordingId, saveBinding])

  const grouped = useMemo(() => {
    const ordered: string[] = [...CATEGORY_ORDER]
    for (const def of SHORTCUT_DEFINITIONS) {
      if (!ordered.includes(def.category)) ordered.push(def.category)
    }
    return ordered
      .map((category) => {
        const label = CATEGORY_LABELS[category] ?? category
        const items = SHORTCUT_DEFINITIONS.filter((def) => {
          if (def.category !== category) return false
          if (!effectiveQuery) return true
          const binding = resolved[def.id] ?? ''
          return (
            def.label.toLowerCase().includes(effectiveQuery) ||
            label.toLowerCase().includes(effectiveQuery) ||
            binding.toLowerCase().includes(effectiveQuery) ||
            formatShortcutDisplay(binding).toLowerCase().includes(effectiveQuery)
          )
        })
        return { category, label, items }
      })
      .filter((g) => g.items.length > 0)
  }, [effectiveQuery, resolved])

  return (
    <div className="space-y-4">
      {!globalQuery && (
        <div className="flex items-center gap-2">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="筛选快捷键"
              className="pl-8"
            />
          </div>
          {allConflicts.length > 0 && (
            <StatusBadge tone="warning">
              <AlertTriangle className="size-3" />
              <span>{allConflicts.length} 处冲突</span>
            </StatusBadge>
          )}
          <Button
            size="md"
            variant="secondary"
            disabled={!hasCustomOverride}
            onClick={() => {
              setRecordingId(null)
              void updatePrefs({ keybindings: {} }).then(() => toast.success('已恢复全部默认快捷键'))
            }}
          >
            <RotateCcw className="size-3.5" />
            <span>恢复默认</span>
          </Button>
        </div>
      )}

      {grouped.length === 0 ? (
        <div className="py-10 text-center text-sm text-muted-foreground">没有匹配的快捷键</div>
      ) : (
        grouped.map((group) => (
          <SectionCard key={group.category} title={group.label} padding="none">
            {group.items.map((def) => {
              const current = resolved[def.id] ?? ''
              const defBinding = platformDefaults[def.id] ?? ''
              const isRecording = recordingId === def.id
              const conflicts = conflictMap.get(def.id) ?? []

              return (
                <div key={def.id} className="flex min-h-10 items-center justify-between gap-4 px-3.5 py-2">
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <span className="truncate text-base font-medium text-foreground">
                      <HighlightText text={def.label} query={globalQuery || filter} />
                    </span>
                    {conflicts.length > 0 && (
                      <span className="truncate text-xs text-danger">
                        与「{conflicts.map((cid) => SHORTCUT_LABEL_MAP.get(cid) ?? cid).join('、')}」冲突
                      </span>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setRecordingId(isRecording ? null : def.id)}
                      className={cn(
                        'inline-flex h-7 min-w-28 items-center justify-center rounded-md border px-2.5 font-mono text-sm transition-[color,background-color,border-color,transform] duration-125 ease-[var(--ease-press)] active:scale-[0.985] outline-none focus-visible:ring-2 focus-visible:ring-brand/40',
                        isRecording
                          ? 'border-brand bg-brand/12 text-brand'
                          : conflicts.length > 0
                            ? 'border-[var(--status-danger-border)] bg-[var(--status-danger-bg)] text-danger'
                            : 'border-line bg-[var(--control-bg)] text-foreground hover:border-line-strong hover:bg-[var(--control-bg-hover)]'
                      )}
                      title="点击录制新快捷键，Esc 取消，Backspace 清除"
                    >
                      {isRecording ? '请按键 (Esc)' : formatShortcutDisplay(current)}
                    </button>

                    <Button
                      type="button"
                      size="icon-md"
                      variant="ghost"
                      disabled={current === defBinding}
                      onClick={() => void saveBinding(def.id, defBinding)}
                      title={`恢复默认 (${formatShortcutDisplay(defBinding)})`}
                    >
                      <RotateCcw className="size-3.5" />
                    </Button>
                  </div>
                </div>
              )
            })}
          </SectionCard>
        ))
      )}
    </div>
  )
}

/* ---------- 语义高亮页 ---------- */
const HIGHLIGHT_COLOR_CHOICES: Array<{ value: HighlightColorKey; label: string }> = [
  { value: 'cyan', label: '青' },
  { value: 'blue', label: '蓝' },
  { value: 'green', label: '绿' },
  { value: 'yellow', label: '黄' },
  { value: 'amber', label: '琥珀' },
  { value: 'red', label: '红' },
  { value: 'purple', label: '紫' }
]

type HighlightPreviewSceneId = 'ops' | 'lang' | 'cloud' | 'net' | 'data' | 'win'

const HIGHLIGHT_PREVIEW_SCENES: ReadonlyArray<{
  id: HighlightPreviewSceneId
  label: string
  lines: readonly string[]
}> = [
  {
    id: 'ops',
    label: '运维监控',
    lines: [
      '(prod-venv) [root@prod-01 /etc/nginx]# top -bn1 | head -n 20',
      'top - 08:46:12 up 168 days, 7:54, 0 users, load average: 8.86, 8.56, 8.49',
      'PID USER      PR  NI    VIRT    RES    SHR S  %CPU  %MEM     TIME+ COMMAND',
      '4325 root     20   0   12.7g 747792      0 S   0.0   0.6   2651:12 java',
      '/dev/sda1     ext4  3.6T  2.2T  1.3T  62% /home/qizhi/workdir',
      'drwxr-xr-x 2 root root 4.0K Dec 14 08:46 /etc/nginx/conf.d  # nginx config',
      'CPU0: 42.5°C 4.20GHz 65W | Tasks: 120 total, 0 stopped, 0 zombie',
      'WARN timeout 85% 96% | SIGTERM ECONNREFUSED | active (running)'
    ]
  },
  {
    id: 'lang',
    label: '多语言堆栈',
    lines: [
      '2026-12-14 09:00:01.123 ERROR 1234 --- [main] c.e.DemoApplication : failed',
      'Caused by: java.lang.NullPointerException: missing config',
      '    at com.example.Service.run(Service.java:42)',
      'Traceback (most recent call last): File "app.py", line 18, in main -> ValueError',
      'panic: runtime error: nil pointer | goroutine 1 [running]: main.go:42 +0x1a',
      "error TS2304: Cannot find name 'foo' | error[E0308]: mismatched types --> main.rs:14:9",
      '==128==ERROR: AddressSanitizer: heap-use-after-free | #12 DONE 1.4s | BUILD SUCCESS'
    ]
  },
  {
    id: 'cloud',
    label: '云原生与 Git',
    lines: [
      'NAME                        READY   STATUS             RESTARTS   AGE',
      'api-gw-7c9f6b8d-x2k9p       1/1     Running            0          12d',
      'worker-sync-54d9c-q8m2n     0/1     CrashLoopBackOff   5          3m',
      'pod-init                    0/1     ContainerCreating  | sha256:9f86d081884c7d65',
      'PLAY [deploy prod] | TASK [reload nginx] ok: [app-01] changed: [app-02]',
      'diff --git a/src/app.ts b/src/app.ts',
      '@@ -12,4 +12,5 @@ HEAD -> main | commit a1b2c3d',
      '+  enabled: true',
      '-  enabled: false'
    ]
  },
  {
    id: 'net',
    label: '网络与数据库',
    lines: [
      'GET /api/v1/orders HTTP/1.1 200 12ms | POST /auth HTTP/1.1 502 status=404',
      'eth0: 172.16.23.200:8080 fe80::1 00:1a:2b:3c:4d:5e | GigabitEthernet0/0/1',
      'jdbc:dm://10.0.0.8:5236/PROD | https://api.internal:8443 | git@github.com:org/repo.git',
      "SELECT id, name FROM orders WHERE status = 'PAID' ORDER BY id DESC LIMIT 20;",
      'ORA-00942: table or view does not exist | ERROR 1045 (28000): Access denied',
      '[-70089]: 达梦数据库连接超时 | WRONGTYPE Key holds wrong type | DB::Exception',
      '-----BEGIN CERTIFICATE----- | SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NM'
    ]
  },
  {
    id: 'data',
    label: '日志与配置',
    lines: [
      '2026年12月14日 08:46:12 [严重] 数据库连接超时失败，触发内存溢出',
      '2026-12-14T08:46:12+08:00 WARN [gateway] 响应缓慢，正在重试降级 (0 errors)',
      '2026-12-14 08:46:15 INFO [worker] 服务已启动，运行中，健康检查通过',
      '[Unit] | [Service] | [mysqld]  # systemd & ini section',
      '{"service_name": "gateway", "port": 8080, "enabled": true, "retry": null}',
      'export JAVA_HOME=/opt/jdk-21 | env=${APP_ENV} | ratio=1.5e-8 | v2.4.1',
      'std::vector<int> items;  // 普通英文 go up check ok 保持原色防误伤'
    ]
  },
  {
    id: 'win',
    label: 'Windows/PowerShell',
    lines: [
      'PS C:\\Users\\ops\\ArcSSH> Get-Service -Name sshd | Restart-Service',
      'C:\\Windows\\System32> ipconfig /all | netstat -ano',
      'Directory: C:\\ProgramData\\ArcSSH\\logs\\session-2026.log',
      '\\\\filesrv01\\share\\deploy\\release.zip | %SystemRoot%\\System32\\drivers\\etc\\hosts',
      'Invoke-WebRequest https://api.internal:8443 -TimeoutSec 10',
      'Get-ChildItem env: | status=200 | 0x00000000'
    ]
  }
]

function renderPreviewSegmentNodes(segments: readonly HighlightStyledSegment[], keyPrefix: string): ReactNode[] {
  return segments.map((seg, segIdx) => {
    const hasStyle = Boolean(seg.color || seg.bold || seg.dim || seg.underline || seg.isDraft)
    if (!hasStyle) return seg.text
    return (
      <span
        key={`${keyPrefix}-${segIdx}`}
        style={{
          ...(seg.color ? { color: seg.color } : {}),
          ...(seg.bold ? { fontWeight: 700 } : {}),
          ...(seg.dim ? { opacity: 0.62 } : {})
        }}
        className={cn(
          seg.isDraft && 'rounded-sm bg-hover px-0.5 underline decoration-dotted underline-offset-2',
          !seg.isDraft && seg.underline && 'underline underline-offset-2'
        )}
      >
        {seg.text}
      </span>
    )
  })
}

function TerminalHighlightSettingsPane() {
  const prefs = useHostsStore((s) => s.prefs)
  const updatePrefs = useHostsStore((s) => s.updatePrefs)
  const themeDef = useMemo(() => resolveEffectiveTerminalTheme(prefs), [prefs])

  const [previewScene, setPreviewScene] = useState<HighlightPreviewSceneId>('ops')
  const [ruleSearch, setRuleSearch] = useState('')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [ruleName, setRuleName] = useState('')
  const [rulePattern, setRulePattern] = useState('')
  const [ruleColor, setRuleColor] = useState<HighlightColorKey>('cyan')

  const rules = prefs.terminalHighlightRules ?? []
  const disabledBuiltinIds = useMemo(() => {
    const set = new Set<string>()
    for (const r of rules) if (r.builtin && r.enabled === false) set.add(r.id)
    return set
  }, [rules])
  const customRules = useMemo(() => rules.filter((r) => !r.builtin), [rules])

  const specsByCategory = useMemo(() => {
    const grouped = new Map<HighlightRuleCategory, BuiltinRuleSpec[]>()
    for (const cat of HIGHLIGHT_RULE_CATEGORIES) {
      grouped.set(cat.id, [])
    }
    for (const spec of BUILTIN_HIGHLIGHT_SPECS) {
      const bucket = grouped.get(spec.category)
      if (bucket) bucket.push(spec)
    }
    return grouped
  }, [])

  const trimmedRuleSearch = ruleSearch.trim().toLowerCase()

  const visibleCategories = useMemo(() => {
    return HIGHLIGHT_RULE_CATEGORIES.map((cat) => {
      const allSpecs = specsByCategory.get(cat.id) ?? []
      const enabledCount = allSpecs.reduce((acc, s) => (disabledBuiltinIds.has(s.id) ? acc : acc + 1), 0)
      const filteredSpecs = trimmedRuleSearch
        ? allSpecs.filter(
            (s) =>
              s.name.toLowerCase().includes(trimmedRuleSearch) ||
              s.sample.toLowerCase().includes(trimmedRuleSearch) ||
              s.id.toLowerCase().includes(trimmedRuleSearch)
          )
        : allSpecs
      return {
        category: cat,
        allSpecs,
        filteredSpecs,
        enabledCount,
        totalCount: allSpecs.length
      }
    }).filter((entry) => entry.allSpecs.length > 0 && (!trimmedRuleSearch || entry.filteredSpecs.length > 0))
  }, [specsByCategory, disabledBuiltinIds, trimmedRuleSearch])

  const patternValidation = useMemo(() => {
    if (!rulePattern.trim()) return { valid: false, empty: true, error: '' }
    const res = validateHighlightPattern(rulePattern)
    return { valid: res.valid, empty: false, error: res.error ?? '' }
  }, [rulePattern])

  const activePreviewLines = useMemo(
    () => HIGHLIGHT_PREVIEW_SCENES.find((s) => s.id === previewScene)?.lines ?? HIGHLIGHT_PREVIEW_SCENES[0].lines,
    [previewScene]
  )

  const previewHighlighter = useMemo(() => {
    if (!prefs.terminalHighlightEnabled) return null
    const effectiveRules = editingId ? rules.filter((r) => r.id !== editingId) : rules
    const draftRule = patternValidation.valid
      ? { pattern: rulePattern.trim(), color: ruleColor }
      : undefined
    return createPreviewHighlighter(themeDef.mode, effectiveRules, themeDef.terminal, draftRule)
  }, [prefs.terminalHighlightEnabled, patternValidation.valid, rulePattern, ruleColor, themeDef, rules, editingId])

  const previewData = useMemo(() => {
    if (!previewHighlighter) {
      return {
        lines: activePreviewLines.map((line) => ({ nodes: [line] as ReactNode[], draftHits: 0 })),
        totalDraftHits: 0
      }
    }
    let totalDraftHits = 0
    const lines = activePreviewLines.map((line, lineIdx) => {
      const rendered = previewHighlighter.highlightLine(line)
      totalDraftHits += rendered.draftHits
      return {
        nodes: renderPreviewSegmentNodes(rendered.segments, `${previewScene}-${lineIdx}`),
        draftHits: rendered.draftHits
      }
    })
    return { lines, totalDraftHits }
  }, [previewHighlighter, activePreviewLines, previewScene])

  const toggleBuiltinRule = (specId: string, enabled: boolean) => {
    const spec = BUILTIN_HIGHLIGHT_SPECS.find((s) => s.id === specId)
    if (!spec) return
    const next = rules.filter((r) => r.id !== specId)
    if (!enabled) {
      next.push({ id: spec.id, name: spec.name, pattern: spec.pattern, color: spec.color, enabled: false, builtin: true })
    }
    void updatePrefs({ terminalHighlightRules: next })
  }

  const toggleCategoryRules = (categorySpecs: readonly BuiltinRuleSpec[], enableAll: boolean) => {
    const targetIds = new Set(categorySpecs.map((s) => s.id))
    const next = rules.filter((r) => !(r.builtin && targetIds.has(r.id)))
    if (!enableAll) {
      for (const spec of categorySpecs) {
        next.push({
          id: spec.id,
          name: spec.name,
          pattern: spec.pattern,
          color: spec.color,
          enabled: false,
          builtin: true
        })
      }
    }
    void updatePrefs({ terminalHighlightRules: next })
  }

  const resetForm = () => {
    setEditingId(null)
    setRuleName('')
    setRulePattern('')
    setRuleColor('cyan')
  }

  const submitCustomRule = () => {
    const pat = rulePattern.trim()
    if (!validateHighlightPattern(pat).valid) return
    const name = ruleName.trim() || pat
    const nextRules = editingId
      ? rules.map((r) => (r.id === editingId ? { ...r, name, pattern: pat, color: ruleColor } : r))
      : [...rules, { id: `hl-${Date.now()}`, name, pattern: pat, color: ruleColor, enabled: true }]
    void updatePrefs({ terminalHighlightRules: nextRules })
    resetForm()
    toast.success(editingId ? '已更新高亮规则' : '已添加高亮规则')
  }

  const totalBuiltinCount = BUILTIN_HIGHLIGHT_SPECS.length
  const totalEnabledBuiltinCount = totalBuiltinCount - disabledBuiltinIds.size

  return (
    <div className="space-y-4">
      <SectionCard padding="none">
        <SettingRow label="终端输出语义高亮">
          <Switch
            checked={prefs.terminalHighlightEnabled}
            onCheckedChange={(v) => void updatePrefs({ terminalHighlightEnabled: v })}
          />
        </SettingRow>
        <div className="space-y-2 px-4 py-3">
          <div className="flex items-center justify-between gap-2 overflow-x-auto">
            <SegmentedTabs
              size="xs"
              value={previewScene}
              onChange={setPreviewScene}
              items={HIGHLIGHT_PREVIEW_SCENES.map((s) => ({ value: s.id, label: s.label }))}
            />
          </div>
          <div
            className="space-y-1 overflow-x-auto rounded-md border border-line-subtle bg-terminal px-3.5 py-2.5 font-mono text-sm leading-relaxed text-foreground"
            style={{
              fontFamily: prefs.fontFamily,
              backgroundColor: themeDef.terminal.background,
              color: themeDef.terminal.foreground
            }}
          >
            {previewData.lines.map((item, idx) => (
              <div key={idx} className="whitespace-pre">
                {item.nodes}
              </div>
            ))}
          </div>
        </div>
      </SectionCard>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="relative min-w-[200px] flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={ruleSearch}
            onChange={(e) => setRuleSearch(e.target.value)}
            placeholder="搜索内置规则名称或示例..."
            className="h-8 pl-8 pr-7 text-sm"
          />
          {ruleSearch && (
            <button
              type="button"
              aria-label="清空搜索"
              onClick={() => setRuleSearch('')}
              className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
            >
              <X className="size-3.5" />
            </button>
          )}
        </div>
        <div className="flex items-center gap-2 text-xs text-muted-foreground tabular-nums">
          <span>
            内置已开启 {totalEnabledBuiltinCount} / {totalBuiltinCount}
          </span>
          {disabledBuiltinIds.size > 0 && (
            <Button
              size="sm"
              variant="ghost"
              disabled={!prefs.terminalHighlightEnabled}
              onClick={() => void updatePrefs({ terminalHighlightRules: rules.filter((r) => !r.builtin) })}
            >
              全部开启
            </Button>
          )}
        </div>
      </div>

      {visibleCategories.length === 0 ? (
        <SectionCard padding="default">
          <div className="flex flex-col items-center justify-center gap-2 py-4 text-center text-sm text-muted-foreground">
            <span>未找到匹配的内置规则</span>
            <Button size="sm" variant="ghost" onClick={() => setRuleSearch('')}>
              清空筛选
            </Button>
          </div>
        </SectionCard>
      ) : (
        visibleCategories.map(({ category, allSpecs, filteredSpecs, enabledCount, totalCount }) => (
          <SectionCard
            key={category.id}
            title={`${category.label}（${enabledCount}/${totalCount}）`}
            padding="none"
            action={
              <div className="flex items-center gap-1">
                {enabledCount < totalCount && (
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={!prefs.terminalHighlightEnabled}
                    onClick={() => toggleCategoryRules(allSpecs, true)}
                  >
                    全开
                  </Button>
                )}
                {enabledCount > 0 && (
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={!prefs.terminalHighlightEnabled}
                    onClick={() => toggleCategoryRules(allSpecs, false)}
                  >
                    全关
                  </Button>
                )}
              </div>
            }
          >
            {filteredSpecs.map((spec) => {
              const enabled = !disabledBuiltinIds.has(spec.id)
              const swatch = resolveHighlightCssColor(spec.color, themeDef.mode, themeDef.terminal)
              return (
                <div key={spec.id} className="flex min-h-10 items-center justify-between gap-4 px-4 py-1.5">
                  <div className="flex min-w-0 flex-1 items-center gap-2.5">
                    <span className="size-2.5 shrink-0 rounded-full" style={{ backgroundColor: swatch }} />
                    <span className="shrink-0 text-base font-medium text-foreground">
                      <HighlightText text={spec.name} query={ruleSearch} />
                    </span>
                    {spec.sample && (
                      <code
                        className="hidden min-w-0 truncate font-mono text-xs sm:inline"
                        style={{ color: enabled ? swatch : undefined }}
                      >
                        <HighlightText text={spec.sample} query={ruleSearch} />
                      </code>
                    )}
                  </div>
                  <Switch
                    size="sm"
                    checked={enabled}
                    disabled={!prefs.terminalHighlightEnabled}
                    onCheckedChange={(v) => toggleBuiltinRule(spec.id, v)}
                  />
                </div>
              )
            })}
          </SectionCard>
        ))
      )}

      <SectionCard title="自定义规则" padding="none">
        <div className="space-y-2.5 px-4 py-3">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-5">
            <Input value={ruleName} onChange={(e) => setRuleName(e.target.value)} placeholder="规则名称" className="sm:col-span-2" />
            <Input
              value={rulePattern}
              onChange={(e) => setRulePattern(e.target.value)}
              placeholder="正则表达式，如 OrderService|gateway"
              aria-invalid={!patternValidation.empty && !patternValidation.valid}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && patternValidation.valid) {
                  e.preventDefault()
                  submitCustomRule()
                }
              }}
              className="font-mono sm:col-span-3"
            />
          </div>

          {!patternValidation.empty && !patternValidation.valid && (
            <div className="text-xs text-danger">{patternValidation.error}</div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <div className="flex items-center gap-1.5">
                {HIGHLIGHT_COLOR_CHOICES.map((opt) => {
                  const active = ruleColor === opt.value
                  const swatchColor = resolveHighlightCssColor(opt.value, themeDef.mode, themeDef.terminal)
                  return (
                    <Tooltip key={opt.value}>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          aria-label={`高亮色：${opt.label}`}
                          onClick={() => setRuleColor(opt.value)}
                          className={cn(
                            'inline-flex size-5 shrink-0 items-center justify-center rounded-full ring-1 ring-inset ring-foreground/15 transition-transform duration-125 outline-none hover:scale-110 active:scale-95 focus-visible:ring-2 focus-visible:ring-brand/45 focus-visible:ring-offset-2 focus-visible:ring-offset-popover',
                            active && 'ring-2 ring-foreground/85 ring-offset-2 ring-offset-popover'
                          )}
                          style={{ backgroundColor: swatchColor }}
                        >
                          {active && (
                            <Check
                              className="size-3"
                              style={{ color: contrastingTextColor(swatchColor) }}
                            />
                          )}
                        </button>
                      </TooltipTrigger>
                      <TooltipContent>{opt.label}</TooltipContent>
                    </Tooltip>
                  )
                })}
              </div>
              {patternValidation.valid && (
                <span className="text-xs text-muted-foreground tabular-nums">
                  {previewData.totalDraftHits > 0 ? `当前场景命中 ${previewData.totalDraftHits} 处` : '当前场景未命中'}
                </span>
              )}
            </div>

            <div className="flex items-center gap-1.5">
              {editingId && (
                <Button size="sm" variant="ghost" onClick={resetForm}>
                  取消
                </Button>
              )}
              <Button size="sm" variant="secondary" disabled={!patternValidation.valid} onClick={submitCustomRule}>
                <Plus className="size-3.5" />
                <span>{editingId ? '保存修改' : '添加规则'}</span>
              </Button>
            </div>
          </div>
        </div>

        {customRules.map((rule) => (
          <div key={rule.id} className="flex min-h-11 items-center justify-between gap-3 px-4 py-2">
            <div className="flex min-w-0 flex-1 items-center gap-2.5">
              <Switch
                size="sm"
                checked={rule.enabled}
                disabled={!prefs.terminalHighlightEnabled}
                onCheckedChange={(v) =>
                  void updatePrefs({
                    terminalHighlightRules: rules.map((r) => (r.id === rule.id ? { ...r, enabled: v } : r))
                  })
                }
              />
              <span className="size-2.5 shrink-0 rounded-full" style={{ backgroundColor: resolveHighlightCssColor(rule.color, themeDef.mode, themeDef.terminal) }} />
              <span className="truncate text-base font-medium text-foreground">{rule.name}</span>
              <code className="max-w-52 truncate rounded-sm bg-surface-1 px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
                {rule.pattern}
              </code>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <Button
                size="icon-sm"
                variant="ghost"
                title="编辑规则"
                onClick={() => {
                  setEditingId(rule.id)
                  setRuleName(rule.name)
                  setRulePattern(rule.pattern)
                  const matched = HIGHLIGHT_COLOR_CHOICES.find((c) => c.value === rule.color.trim().toLowerCase())
                  setRuleColor(matched ? matched.value : 'cyan')
                }}
              >
                <Pencil className="size-3.5" />
              </Button>
              <Button
                size="icon-sm"
                variant="destructive-ghost"
                title="删除规则"
                onClick={() => {
                  if (editingId === rule.id) resetForm()
                  void updatePrefs({ terminalHighlightRules: rules.filter((r) => r.id !== rule.id) })
                }}
              >
                <Trash2 className="size-3.5" />
              </Button>
            </div>
          </div>
        ))}
      </SectionCard>
    </div>
  )
}

/* ---------- AI 与 ACP 驱动扩展页 ---------- */
function PiExtensionSettingsPane() {
  const setSettingsOpen = useUiStore((s) => s.setSettingsModalOpen)
  const {
    envCheck,
    envLoading,
    autoDetecting,
    drivers,
    activeDriverId,
    loadStatusAndConfig,
    detectEnvironment,
    autoDetectDrivers,
    setActiveDriver,
    saveConfig
  } = usePiStore(
    useShallow((s) => ({
      envCheck: s.envCheck,
      envLoading: s.envLoading,
      autoDetecting: s.autoDetecting,
      drivers: s.drivers,
      activeDriverId: s.activeDriverId,
      loadStatusAndConfig: s.loadStatusAndConfig,
      detectEnvironment: s.detectEnvironment,
      autoDetectDrivers: s.autoDetectDrivers,
      setActiveDriver: s.setActiveDriver,
      saveConfig: s.saveConfig
    }))
  )
  const [piAllowWrites, setPiAllowWrites] = useState(false)
  const [piEnvRows, setPiEnvRows] = useState<DraftEnvRow[]>([])
  const [newEnvKey, setNewEnvKey] = useState('')
  const [newEnvVal, setNewEnvVal] = useState('')
  const [savingPi, setSavingPi] = useState(false)
  const [skillsModalOpen, setSkillsModalOpen] = useState(false)
  const [driverModalOpen, setDriverModalOpen] = useState(false)
  const [driverModalTool, setDriverModalTool] = useState<AgentDetectedTool | null>(null)
  const [driverModalDriverId, setDriverModalDriverId] = useState<string | null>(null)
  const [enabledSkillsCount, setEnabledSkillsCount] = useState<number | null>(null)

  const refreshSkillsCount = useCallback(() => {
    void backendApi
      .listPiSkills()
      .then((list) => setEnabledSkillsCount(list.filter((item) => item.enabled).length))
      .catch(() => {})
  }, [])

  useEffect(() => {
    refreshSkillsCount()
    if (!usePiStore.getState().envCheck) {
      void detectEnvironment().catch(() => {})
    }
    void loadStatusAndConfig()
      .then(() => {
        const cfg = usePiStore.getState().config
        if (!cfg) return
        setPiAllowWrites(Boolean(cfg.allowWrites))
        setPiEnvRows((cfg.env ?? []).map((item) => ({ key: item.key, hasValue: item.hasValue, dirtyValue: '', cleared: false })))
      })
      .catch(() => {})
  }, [detectEnvironment, loadStatusAndConfig, refreshSkillsCount])

  const openTerminalCommand = (cmd: string, okToast: string) => {
    setSettingsOpen(false)
    window.dispatchEvent(
      new CustomEvent('arcssh:open-local-terminal', {
        detail: { initialCommand: cmd }
      })
    )
    toast.success(okToast)
  }

  const handleInstallTool = (tool: AgentDetectedTool) => {
    const cmd = tool.installCmd?.trim()
    if (!cmd) {
      toast.info(tool.installHint || `请参考 ${tool.name} 官方文档完成本机安装`)
      return
    }
    openTerminalCommand(cmd, `已在本地终端启动 ${tool.name} 安装命令`)
  }

  const handleLoginTool = (tool: AgentDetectedTool) => {
    const cmd = tool.loginCmd?.trim()
    if (!cmd) return
    openTerminalCommand(cmd, `已在本地终端打开 ${tool.name} 登录命令`)
  }

  const handleAutoDetect = async () => {
    try {
      const res = await autoDetectDrivers()
      const changed = (res.added?.length ?? 0) + (res.updated?.length ?? 0)
      const driverCount = res.config?.drivers?.length ?? 0
      if (changed > 0) {
        toast.success(`已识别并更新 ${changed} 个 ACP 驱动`)
      } else if (driverCount > 0) {
        toast.success(`已扫描完成，当前共有 ${driverCount} 个可用 ACP 驱动`)
      } else {
        toast.warning('未检测到可直接运行的 ACP CLI，请先在下方安装或登录')
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const addEnvRow = () => {
    const k = newEnvKey.trim()
    if (!k) {
      toast.warning('请填写变量名称')
      return
    }
    if (piEnvRows.some((r) => r.key.toUpperCase() === k.toUpperCase())) {
      toast.warning(`变量 ${k} 已存在`)
      return
    }
    setPiEnvRows([...piEnvRows, { key: k, hasValue: false, dirtyValue: newEnvVal, cleared: false }])
    setNewEnvKey('')
    setNewEnvVal('')
  }

  const savePiSettings = async () => {
    setSavingPi(true)
    try {
      const envMutations: PiEnvMutation[] = []
      for (const row of piEnvRows) {
        if (row.cleared) envMutations.push({ key: row.key, action: 'clear' })
        else if (row.dirtyValue !== '') envMutations.push({ key: row.key, action: 'set', value: row.dirtyValue })
        else if (row.hasValue) envMutations.push({ key: row.key, action: 'keep' })
      }
      if (newEnvKey.trim() && newEnvVal.trim()) {
        envMutations.push({ key: newEnvKey.trim(), action: 'set', value: newEnvVal.trim() })
        setNewEnvKey('')
        setNewEnvVal('')
      }
      const cfg = usePiStore.getState().config
      const saved = await saveConfig({
        cliPath: '',
        model: cfg?.model || '',
        thinkingLevel: cfg?.thinkingLevel || 'medium',
        allowWrites: piAllowWrites,
        env: envMutations
      })
      setPiEnvRows((saved.env ?? []).map((item) => ({ key: item.key, hasValue: item.hasValue, dirtyValue: '', cleared: false })))
      toast.success('已保存 AI 安全策略与环境变量')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSavingPi(false)
    }
  }

  const enabledDrivers = drivers.filter((d) => d.enabled !== false)
  const currentDriver = enabledDrivers.find((d) => d.id === activeDriverId) ?? enabledDrivers[0] ?? null

  const findDriverForTool = (tool: AgentDetectedTool): AgentDriverConfig | undefined =>
    drivers.find(
      (d) =>
        (tool.adapterKind && d.adapterKind === tool.adapterKind) ||
        d.id === `acp-${tool.id}` ||
        (tool.acpCommand && d.command === tool.acpCommand && d.args?.join(' ') === (tool.acpArgs ?? []).join(' '))
    )

  return (
    <div className="space-y-4">
      <SectionCard
        title="ACP 协议驱动"
        padding="none"
        action={
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="secondary"
              disabled={autoDetecting}
              onClick={() => void handleAutoDetect()}
            >
              {autoDetecting ? <Loader2 className="size-3.5 animate-spin" /> : <Sparkles className="size-3.5" />}
              <span>一键识别本机 CLI</span>
            </Button>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => {
                setDriverModalTool(null)
                setDriverModalDriverId(currentDriver?.id ?? null)
                setDriverModalOpen(true)
              }}
            >
              <Plug className="size-3.5" />
              <span>管理 ACP 驱动</span>
            </Button>
          </div>
        }
      >
        <SettingRow label="当前默认驱动">
          {enabledDrivers.length === 0 ? (
            <Button size="sm" variant="secondary" disabled={autoDetecting} onClick={() => void handleAutoDetect()}>
              <Sparkles className="size-3.5" />
              <span>点击自动探测本机 CLI</span>
            </Button>
          ) : (
            <Select
              value={currentDriver?.id || ''}
              onValueChange={(id) =>
                void setActiveDriver(id)
                  .then(() => toast.success('已切换默认 ACP 驱动'))
                  .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
              }
            >
              <SelectTrigger className={SETTING_CONTROL_WIDTH.select}>
                <SelectValue placeholder="请选择 ACP 驱动" />
              </SelectTrigger>
              <SelectContent>
                {enabledDrivers.map((d) => (
                  <SelectItem key={d.id} value={d.id}>
                    {d.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </SettingRow>
        {currentDriver && (
          <SettingRow label="当前模型与启动命令">
            <div className="flex min-w-0 items-center justify-end gap-2">
              <span className="max-w-[260px] truncate font-mono text-xs text-muted-foreground" title={`${currentDriver.command} ${(currentDriver.args ?? []).join(' ')}`}>
                {currentDriver.model ? `${currentDriver.model} · ` : ''}
                {currentDriver.command} {(currentDriver.args ?? []).join(' ')}
              </span>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  setDriverModalTool(null)
                  setDriverModalDriverId(currentDriver.id)
                  setDriverModalOpen(true)
                }}
              >
                配置模型
              </Button>
            </div>
          </SettingRow>
        )}
      </SectionCard>

      <SectionCard
        title="本机 CLI 工具探测"
        padding="none"
        action={
          <Button
            size="sm"
            variant="secondary"
            disabled={envLoading}
            onClick={() => {
              void detectEnvironment().catch(() => {})
              void loadStatusAndConfig().catch(() => {})
            }}
          >
            <RefreshCw className={cn('size-3.5', envLoading && 'animate-spin')} />
            <span>重新扫描</span>
          </Button>
        }
      >
        <KeyValueGrid
          bare
          columns={2}
          items={[
            {
              label: 'Node / 包管理器',
              value: envCheck ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  <StatusBadge tone={envCheck.hasNode ? 'success' : 'warning'} mono>
                    {envCheck.hasNode ? `Node ${envCheck.nodeVersion || 'OK'}` : '未检出 Node'}
                  </StatusBadge>
                  {envCheck.hasNpm && <StatusBadge tone="neutral" mono>npm</StatusBadge>}
                  {envCheck.hasPnpm && <StatusBadge tone="neutral" mono>pnpm</StatusBadge>}
                  {envCheck.hasWinget && <StatusBadge tone="neutral" mono>winget</StatusBadge>}
                  {envCheck.hasBrew && <StatusBadge tone="neutral" mono>brew</StatusBadge>}
                </div>
              ) : (
                <span className="text-muted-foreground">检测中...</span>
              )
            },
            {
              label: '已接入 ACP 驱动',
              value: (
                <StatusBadge dot tone={enabledDrivers.length > 0 ? 'success' : 'warning'}>
                  {enabledDrivers.length > 0 ? `${enabledDrivers.length} 个已启用` : '尚未接入'}
                </StatusBadge>
              )
            }
          ]}
        />
        {envCheck && envCheck.detectedTools.length > 0 && (
          <div className="divide-y divide-line border-t border-line">
            {envCheck.detectedTools.map((tool) => {
              const linkedDriver = findDriverForTool(tool)
              const launchText = tool.acpCommand
                ? `${tool.acpCommand} ${(tool.acpArgs ?? []).join(' ')}`.trim()
                : tool.resolvedPath || tool.installCmd
              return (
                <div key={tool.id} className="flex min-h-11 items-center justify-between gap-3 px-4 py-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="min-w-0 truncate text-sm font-medium text-foreground">{tool.name}</span>
                      <StatusBadge tone={tool.acpReady ? 'success' : tool.installed ? 'warning' : 'neutral'} mono className="max-w-32 shrink-0 truncate">
                        {tool.acpReady ? tool.version || 'ACP 就绪' : tool.installed ? '缺少桥接环境' : '未安装'}
                      </StatusBadge>
                      {linkedDriver && (
                        <StatusBadge tone="neutral">已接入</StatusBadge>
                      )}
                    </div>
                    {launchText && (
                      <div className="truncate font-mono text-xs text-muted-foreground" title={launchText}>
                        {launchText}
                      </div>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {tool.loginCmd && tool.installed && (
                      <Button size="sm" variant="ghost" onClick={() => handleLoginTool(tool)}>
                        终端登录
                      </Button>
                    )}
                    {tool.acpReady ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => {
                          if (linkedDriver) {
                            setDriverModalTool(null)
                            setDriverModalDriverId(linkedDriver.id)
                          } else {
                            setDriverModalTool(tool)
                            setDriverModalDriverId(null)
                          }
                          setDriverModalOpen(true)
                        }}
                      >
                        {linkedDriver ? '管理配置' : '添加为驱动'}
                      </Button>
                    ) : (
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => handleInstallTool(tool)}
                      >
                        <Terminal className="size-3.5" />
                        <span>终端一键安装</span>
                      </Button>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </SectionCard>

      <SectionCard title="技能与白名单隔离" padding="none">
        <SettingRow label="内置与外部技能">
          <div className="flex items-center gap-2">
            {enabledSkillsCount !== null && (
              <StatusBadge tone={enabledSkillsCount > 0 ? 'success' : 'neutral'} mono>
                已启 {enabledSkillsCount}
              </StatusBadge>
            )}
            <Button size="sm" variant="secondary" onClick={() => setSkillsModalOpen(true)}>
              <BookMarked className="size-3.5" />
              <span>管理技能</span>
            </Button>
          </div>
        </SettingRow>
      </SectionCard>

      <SectionCard
        title="默认安全策略与共享环境变量"
        padding="none"
        action={
          <Button size="sm" disabled={savingPi} onClick={() => void savePiSettings()}>
            {savingPi ? '保存中' : '保存配置'}
          </Button>
        }
      >
        <SettingRow label="允许写入运维命令">
          <Switch checked={piAllowWrites} onCheckedChange={setPiAllowWrites} />
        </SettingRow>
        <SettingRow label="环境变量" wide>
          <div className="space-y-2">
            {piEnvRows.map((row, idx) => (
              <div key={row.key} className={cn('flex items-center gap-2', row.cleared && 'opacity-65')}>
                <code
                  className={cn(
                    'flex h-7 w-36 shrink-0 items-center truncate rounded-md border border-line-subtle bg-surface-1 px-2 font-mono text-sm text-foreground',
                    row.cleared && 'line-through text-muted-foreground'
                  )}
                  title={row.key}
                >
                  {row.key}
                </code>
                <Input
                  type="password"
                  value={row.cleared ? '' : row.dirtyValue}
                  placeholder={row.cleared ? '保存后清除此变量' : row.hasValue ? '••••••••（留空不变）' : '输入变量值'}
                  onChange={(e) => {
                    const val = e.target.value
                    setPiEnvRows((prev) => prev.map((r, i) => (i === idx ? { ...r, dirtyValue: val, cleared: false } : r)))
                  }}
                  className="min-w-0 flex-1 font-mono"
                />
                {row.cleared ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    className="shrink-0 whitespace-nowrap"
                    onClick={() =>
                      setPiEnvRows((prev) => prev.map((r, i) => (i === idx ? { ...r, cleared: false } : r)))
                    }
                  >
                    <RotateCcw className="size-3.5" />
                    <span>恢复</span>
                  </Button>
                ) : (
                  <Button
                    size="icon-md"
                    variant="destructive-ghost"
                    title="清除变量"
                    onClick={() =>
                      setPiEnvRows((prev) => prev.map((r, i) => (i === idx ? { ...r, dirtyValue: '', cleared: true } : r)))
                    }
                  >
                    <Trash2 className="size-3.5" />
                  </Button>
                )}
              </div>
            ))}
            <div className="flex items-center gap-2">
              <Input value={newEnvKey} onChange={(e) => setNewEnvKey(e.target.value)} placeholder="变量名" className="w-36 shrink-0 font-mono" />
              <Input type="password" value={newEnvVal} onChange={(e) => setNewEnvVal(e.target.value)} placeholder="变量值" className="min-w-0 flex-1 font-mono" />
              <Button size="md" variant="secondary" className="shrink-0 whitespace-nowrap" onClick={addEnvRow}>
                <Plus className="size-3.5" />
                <span>添加变量</span>
              </Button>
            </div>
          </div>
        </SettingRow>
      </SectionCard>

      {skillsModalOpen && (
        <Suspense fallback={null}>
          <LazyPiSkillsManagerModal
            open={skillsModalOpen}
            onOpenChange={(nextOpen: boolean) => {
              setSkillsModalOpen(nextOpen)
              if (!nextOpen) refreshSkillsCount()
            }}
          />
        </Suspense>
      )}
      {driverModalOpen && (
        <Suspense fallback={null}>
          <LazyAgentDriverModal
            open={driverModalOpen}
            onOpenChange={(nextOpen: boolean) => {
              setDriverModalOpen(nextOpen)
              if (!nextOpen) {
                setDriverModalTool(null)
                setDriverModalDriverId(null)
              }
            }}
            initialTool={driverModalTool}
            initialDriverId={driverModalDriverId}
          />
        </Suspense>
      )}
    </div>
  )
}

/* ---------- 数据驱动常规设置项清单 ---------- */
interface SearchableSettingEntry {
  id: string
  subId: NavSubId
  groupId: NavGroupId
  title: string
  keywords: string[]
  isSwitch?: boolean
  render: (highlightQuery: string, compact?: boolean) => ReactNode
}

type RequiredPrefs = { [K in keyof AppPrefs]-?: AppPrefs[K] }
type BoolPrefKey = { [K in keyof RequiredPrefs]: RequiredPrefs[K] extends boolean ? K : never }[keyof RequiredPrefs]
type NumPrefKey = { [K in keyof RequiredPrefs]: RequiredPrefs[K] extends number ? K : never }[keyof RequiredPrefs]

interface SwitchSpec { id: string; subId: NavSubId; groupId: NavGroupId; key: BoolPrefKey; title: string; keywords: string[] }
interface NumberSpec { id: string; subId: NavSubId; groupId: NavGroupId; key: NumPrefKey; title: string; min: number; max: number; step?: number; decimals?: number; unit?: string; placeholder?: string; keywords: string[] }
interface SelectSpec { id: string; subId: NavSubId; groupId: NavGroupId; key: keyof RequiredPrefs; title: string; mono?: boolean; keywords: string[]; options: Array<{ value: string; label: string }> }
interface SegmentSpec { id: string; subId: NavSubId; groupId: NavGroupId; key: keyof RequiredPrefs; title: string; isNumeric?: boolean; keywords: string[]; items: Array<{ value: string; label: string }> }

const sw = (id: string, subId: NavSubId, key: BoolPrefKey, title: string, keywords: string[]): SwitchSpec => ({ id, subId, groupId: SUB_TO_GROUP[subId], key, title, keywords })
const num = (id: string, subId: NavSubId, key: NumPrefKey, title: string, min: number, max: number, keywords: string[], opts?: Pick<NumberSpec, 'step' | 'decimals' | 'unit' | 'placeholder'>): NumberSpec => ({ id, subId, groupId: SUB_TO_GROUP[subId], key, title, min, max, keywords, ...opts })

const SWITCH_SPECS: SwitchSpec[] = [
  sw('behavior-close-to-tray', 'general-behavior', 'closeToTray', '关闭窗口时最小化到托盘', ['托盘', '最小化', '后台', '关闭窗口', 'tray']),
  sw('behavior-reconnect', 'general-behavior', 'autoReconnect', '断线自动重连', ['自动重连', '断线', '重连', 'reconnect']),
  sw('behavior-paste-confirm', 'general-behavior', 'confirmMultiLinePaste', '多行粘贴前确认', ['多行粘贴', '粘贴确认', '二次确认', '防误触', 'paste']),
  sw('behavior-snippet-bar', 'general-behavior', 'showSnippetBar', '底部快捷命令常驻栏', ['快捷命令', '命令片段', '常驻栏', 'snippet']),
  sw('behavior-auto-check-updates', 'general-behavior', 'autoCheckUpdates', '启动时自动检查更新', ['自动更新', '检查更新', 'autoCheckUpdates', 'update']),
  sw('layout-vertical-tabs', 'general-layout', 'verticalTabs', '启用左侧垂直标签栏', ['垂直标签', '侧边标签', '标签栏', 'verticalTabs']),
  sw('layout-vertical-tabs-autohide', 'general-layout', 'verticalTabsAutoHide', '垂直标签栏自动隐藏（悬停浮层展开）', ['自动隐藏', '浮层', 'verticalTabsAutoHide']),
  sw('layout-vertical-tabs-groupbyhost', 'general-layout', 'verticalTabsGroupByHost', '垂直标签按同主机聚合分组', ['同主机聚合', '分组折叠', 'verticalTabsGroupByHost']),
  sw('terminal-inline-ghost', 'terminal-interaction', 'terminalInlineGhost', '输入时显示历史联想', ['行内联想', '命令联想', '历史联想', '自动补全', '幽灵提示', 'ghost', 'autocomplete']),
  sw('terminal-input-compat', 'terminal-interaction', 'inputCompatGuard', '中文输入全角符号防误触保护', ['输入法', '全角空格', '弯引号', '防误触', 'inputCompatGuard']),
  sw('terminal-shell-integration', 'terminal-interaction', 'shellIntegrationEnabled', 'Shell 提示符与目录集成钩子', ['shell集成', 'cwd', 'osc133', 'shellIntegration']),
  sw('terminal-copy-on-select', 'terminal-interaction', 'copyOnSelect', '选中即复制', ['选中复制', '复制', '划词', 'copy']),
  sw('terminal-cursor-blink', 'terminal-interaction', 'terminalCursorBlink', '光标闪烁', ['光标闪烁', '闪烁', 'blink']),
  sw('terminal-session-log', 'terminal-logs', 'sessionLogEnabled', '自动记录会话终端日志', ['日志', '会话日志', '录屏', '审计', 'sessionLog']),
  sw('ssh-compression', 'ssh-defaults', 'defaultHostCompression', '默认启用 SSH 压缩', ['压缩', '传输压缩', '低带宽', 'compression', 'ssh']),
  sw('ssh-follow-cwd', 'ssh-defaults', 'defaultHostFollowCwd', '文件树跟随终端目录', ['跟随目录', 'cwd', '同步目录', 'cd']),
  sw('ssh-open-files', 'ssh-defaults', 'defaultHostOpenFiles', '连接后默认打开文件栏', ['文件栏', 'sftp', '默认打开', 'openFiles']),
  sw('ssh-open-monitor', 'ssh-defaults', 'defaultHostOpenMonitor', '连接后默认打开监控栏', ['监控栏', '系统监控', '默认打开', 'openMonitor']),
  sw('files-show-hidden', 'files-tree', 'sftpShowHidden', '显示隐藏文件', ['隐藏文件', '点文件', 'dotfiles', '.env', '.bashrc', 'sftpShowHidden']),
  sw('files-packed-transfer', 'files-tree', 'packedTransferEnabled', '目录传输优先启用流式打包', ['打包传输', '流式打包', 'tar', 'gzip', 'packedTransfer']),
  sw('editor-word-wrap', 'files-editor', 'editorWordWrap', '自动换行', ['自动换行', '折行', 'wordWrap', '编辑器']),
  sw('editor-backup', 'files-editor', 'editorBackupBeforeSave', '保存前备份为 .bak', ['备份', 'bak', '副本', '安全保存', 'backup']),
  sw('hosts-metrics', 'hosts-list', 'showHostMetrics', '实时采集主机资源', ['实时资源', 'cpu', '内存', '监控', '采集', 'showHostMetrics']),
  sw('hosts-privacy', 'hosts-list', 'privacyMask', '隐藏主机地址与端口', ['隐私打码', '打码', '隐藏ip', '录屏', '演示', 'privacyMask'])
]

const NUMBER_SPECS: NumberSpec[] = [
  num('layout-vault-width', 'general-layout', 'vaultSidebarWidth', '左侧主机导航栏宽度', 180, 420, ['导航栏宽度', '左侧边栏', '主机导航', 'vaultSidebarWidth'], { step: 10, unit: 'px' }),
  num('layout-focus-width', 'general-layout', 'focusSidebarWidth', '专注模式会话栏宽度', 160, 420, ['专注模式', '会话栏宽度', 'focusSidebarWidth'], { step: 10, unit: 'px' }),
  num('layout-sftp-width', 'general-layout', 'sftpSidebarWidth', '文件树侧栏默认宽度', 180, 720, ['文件树宽度', '文件栏宽度', '侧栏宽度', 'sftpSidebarWidth'], { step: 10, unit: 'px' }),
  num('layout-sftp-bottom-height', 'general-layout', 'sftpBottomHeight', '底部宽表文件栏高度', 140, 560, ['底部文件栏', '宽表高度', 'sftpBottomHeight'], { step: 10, unit: 'px' }),
  num('layout-monitor-width', 'general-layout', 'monitorSidebarWidth', '右侧系统监控栏宽度', 220, 680, ['监控栏宽度', '系统监控', 'monitorSidebarWidth'], { step: 10, unit: 'px' }),
  num('layout-ai-width', 'general-layout', 'aiDrawerWidth', 'AI 助手抽屉宽度', 320, 900, ['助手宽度', '抽屉宽度', 'aiDrawerWidth'], { step: 10, unit: 'px' }),
  num('layout-editor-right-width', 'general-layout', 'editorRightWidth', '右侧编辑器分栏宽度', 300, 900, ['编辑器宽度', '右侧分栏', 'editorRightWidth'], { step: 10, unit: 'px' }),
  num('layout-editor-bottom-term-height', 'general-layout', 'editorBottomTerminalHeight', '编辑器分栏下方终端高度', 140, 600, ['终端高度', '分栏终端', 'editorBottomTerminalHeight'], { step: 10, unit: 'px' }),
  num('layout-terminal-min-height', 'general-layout', 'terminalMinHeight', '终端最小高度兜底', 120, 360, ['最小高度', '终端兜底', 'terminalMinHeight'], { step: 10, unit: 'px' }),
  num('terminal-font-size', 'terminal-font', 'fontSize', '字号', 11, 24, ['终端字号', '字号', '字体大小', 'fontSize'], { unit: 'px' }),
  num('terminal-line-height', 'terminal-font', 'terminalLineHeight', '行高', 1, 2, ['行高', '行距', '间距', '行间距', '倍率', 'lineHeight'], { step: 0.05, decimals: 2, unit: '倍' }),
  num('terminal-letter-spacing', 'terminal-font', 'terminalLetterSpacing', '字间距', -2, 6, ['字间距', '字距', '字符间距', 'letterSpacing'], { unit: 'px' }),
  num('terminal-scrollback', 'terminal-font', 'scrollback', '保存行数', 500, 50000, ['保存行数', '回滚', '缓冲区', '历史行数', 'scrollback'], { step: 500, unit: '行' }),
  num('terminal-log-max-mb', 'terminal-logs', 'sessionLogMaxMB', '日志存储上限', 1, 2048, ['日志上限', '大小', '磁盘', 'sessionLogMaxMB'], { step: 10, unit: 'MB' }),
  num('terminal-log-retention', 'terminal-logs', 'sessionLogRetentionDays', '日志保留天数', 1, 365, ['保留天数', '过期清理', 'sessionLogRetentionDays'], { unit: '天' }),
  num('ssh-timeout', 'ssh-defaults', 'defaultHostTimeoutMs', '默认连接超时', 1000, 120000, ['超时', '连接超时', '毫秒', 'ssh', 'timeout'], { step: 1000, unit: 'ms' }),
  num('ssh-keepalive', 'ssh-defaults', 'defaultHostKeepaliveMs', '默认心跳间隔', 0, 300000, ['心跳', '保活', '关闭心跳', 'keepalive', 'ssh'], { step: 1000, unit: 'ms', placeholder: '0 关闭' }),
  num('ssh-keepalive-max', 'ssh-defaults', 'defaultHostKeepaliveMaxCount', '心跳失联断开次数', 1, 30, ['心跳次数', '超时次数', '无响应', 'keepaliveMaxCount'], { unit: '次' }),
  num('editor-font-size', 'files-editor', 'editorFontSize', '编辑器字号', 11, 20, ['编辑器字号', '代码字号', 'editorFontSize'], { unit: 'px' }),
  num('editor-max-size', 'files-editor', 'maxEditFileSizeMB', '在线编辑体积上限', 1, 100, ['体积上限', '文件大小', '上限', 'maxEditFileSizeMB'], { unit: 'MB' })
]

const SELECT_SPECS: SelectSpec[] = [
  { id: 'terminal-font-weight', subId: 'terminal-font', groupId: 'terminal', key: 'terminalFontWeight', title: '普通字重', keywords: ['字重', '普通字重', '字体粗细', '非粗体', 'fontWeight'], options: NORMAL_WEIGHT_OPTIONS },
  { id: 'terminal-font-weight-bold', subId: 'terminal-font', groupId: 'terminal', key: 'terminalFontWeightBold', title: '粗体字重', keywords: ['粗体字重', '加粗', '字体粗细', 'fontWeightBold', 'bold'], options: BOLD_WEIGHT_OPTIONS },
  { id: 'terminal-right-click', subId: 'terminal-interaction', groupId: 'terminal', key: 'rightClickAction', title: '右键行为', keywords: ['右键', '粘贴', '菜单', 'rightClick'], options: [{ value: 'menu', label: '弹出右键菜单' }, { value: 'smart', label: '有选区复制，无选区粘贴' }, { value: 'paste', label: '直接粘贴' }] },
  { id: 'terminal-cursor-style', subId: 'terminal-interaction', groupId: 'terminal', key: 'terminalCursorStyle', title: '光标样式', keywords: ['光标', '方块', '竖线', '下划线', 'cursor'], options: [{ value: 'block', label: '实心方块' }, { value: 'bar', label: '竖线' }, { value: 'underline', label: '下划线' }] },
  { id: 'ssh-term-type', subId: 'ssh-defaults', groupId: 'ssh', key: 'defaultHostTermType', title: '默认终端类型', mono: true, keywords: ['term', 'xterm', '终端类型', '环境变量'], options: ['xterm-256color', 'xterm', 'screen-256color', 'tmux-256color', 'vt100'].map((v) => ({ value: v, label: v })) },
  {
    id: 'ssh-encoding',
    subId: 'ssh-defaults',
    groupId: 'ssh',
    key: 'defaultHostEncoding',
    title: '默认字符编码',
    keywords: ['编码', '字符集', 'utf8', 'gbk', 'gb18030', 'big5', 'shift_jis', '乱码', 'encoding'],
    options: [
      { value: 'utf-8', label: 'UTF-8' },
      { value: 'gb18030', label: 'GB18030' },
      { value: 'gbk', label: 'GBK' },
      { value: 'gb2312', label: 'GB2312' },
      { value: 'big5', label: 'Big5' },
      { value: 'shift_jis', label: 'Shift_JIS' },
      { value: 'euc-jp', label: 'EUC-JP' },
      { value: 'euc-kr', label: 'EUC-KR' },
      { value: 'iso-8859-1', label: 'ISO-8859-1' },
      { value: 'iso-8859-15', label: 'ISO-8859-15' },
      { value: 'windows-1252', label: 'Windows-1252' },
      { value: 'koi8-r', label: 'KOI8-R' }
    ]
  },
  {
    id: 'files-default-conflict',
    subId: 'files-tree',
    groupId: 'files',
    key: 'sftpDefaultConflict',
    title: '传输重名默认策略',
    keywords: ['重名', '冲突', '覆盖', '合并', '跳过', 'conflict', 'sftp'],
    options: [
      { value: 'ask', label: '每次询问（推荐）' },
      { value: 'merge', label: '目录合并' },
      { value: 'keep-both', label: '保留副本' },
      { value: 'skip', label: '跳过已有' },
      { value: 'overwrite', label: '直接覆盖' }
    ]
  }
]

const SEGMENT_SPECS: SegmentSpec[] = [
  { id: 'appearance-density', subId: 'general-appearance', groupId: 'general', key: 'uiDensity', title: '列表行高密度', keywords: ['密度', '行高', '紧凑', '标准', '宽松', 'density'], items: [{ value: 'compact', label: '紧凑' }, { value: 'default', label: '标准' }, { value: 'comfortable', label: '宽松' }] },
  { id: 'files-dock-mode', subId: 'files-tree', groupId: 'files', key: 'sftpDockMode', title: '文件栏停靠位置', keywords: ['停靠位置', '侧边栏', '底部宽表', 'sftpDockMode'], items: [{ value: 'left', label: '左侧边栏' }, { value: 'bottom', label: '底部宽表' }] },
  { id: 'editor-open-mode', subId: 'files-editor', groupId: 'files', key: 'editorOpenMode', title: '文件打开方式', keywords: ['打开方式', '分栏', '弹窗', '在线编辑', 'editorOpenMode'], items: [{ value: 'split', label: '终端分栏' }, { value: 'modal', label: '独立弹窗' }] },
  { id: 'editor-split-layout', subId: 'files-editor', groupId: 'files', key: 'editorSplitLayout', title: '分栏布局位置', keywords: ['分栏位置', '上下分屏', '左右分屏', '布局', 'editorSplitLayout'], items: [{ value: 'top', label: '终端上方' }, { value: 'right', label: '右侧分栏' }] },
  { id: 'editor-tab-size', subId: 'files-editor', groupId: 'files', key: 'editorTabSize', title: '缩进宽度', isNumeric: true, keywords: ['tab', '缩进', '空格', '制表符', 'tabSize'], items: [{ value: '2', label: '2 空格' }, { value: '4', label: '4 空格' }, { value: '8', label: '8 空格' }] }
]

function SettingsDialogInner() {
  const { t, locale } = useI18n()
  const isZh = locale === 'zh-CN'
  const prefs = useHostsStore((s) => s.prefs)
  const updatePrefs = useHostsStore((s) => s.updatePrefs)
  const setOpen = useUiStore((s) => s.setSettingsModalOpen)
  const rawTab = useUiStore((s) => s.settingsTab)
  const setRawTab = useUiStore((s) => s.setSettingsTab)

  const [activeSub, setActiveSub] = useState<NavSubId>(() => TAB_TO_SUB[rawTab] ?? 'general-appearance')
  const [searchQuery, setSearchQuery] = useState('')
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({})
  const [accentCustomInput, setAccentCustomInput] = useState(prefs.accentColor)
  const [uiFontCustomMode, setUiFontCustomMode] = useState(
    () => !isDefaultUiFont(prefs.uiFontFamily) && !UI_FONT_PRESETS.some((p) => p.value === prefs.uiFontFamily)
  )
  const [explorerMenuEnabled, setExplorerMenuEnabled] = useState<boolean>(
    Boolean(prefs.explorerContextMenu)
  )
  const [explorerMenuBusy, setExplorerMenuBusy] = useState(false)
  const itermFileInputRef = useRef<HTMLInputElement | null>(null)
  const windowsPlatform = isWindows()

  useEffect(() => {
    setAccentCustomInput(prefs.accentColor)
  }, [prefs.accentColor])

  useEffect(() => {
    if (!windowsPlatform) return
    void backendApi
      .getExplorerContextMenuEnabled()
      .then((enabled) => setExplorerMenuEnabled(Boolean(enabled)))
      .catch(() => {})
  }, [windowsPlatform])

  useEffect(() => {
    const mapped = TAB_TO_SUB[rawTab] ?? 'general-appearance'
    setActiveSub((prev) => (mapSubToExternalTab(prev) === rawTab ? prev : mapped))
  }, [rawTab])

  const selectSub = useCallback(
    (sub: NavSubId) => {
      setActiveSub(sub)
      setCollapsedGroups((prev) => ({ ...prev, [SUB_TO_GROUP[sub]]: false }))
      const ext = mapSubToExternalTab(sub)
      if (ext !== rawTab) setRawTab(ext)
    },
    [rawTab, setRawTab]
  )

  const darkThemes = useMemo(() => ARC_THEMES.filter((th) => th.mode === 'dark'), [])
  const lightThemes = useMemo(() => ARC_THEMES.filter((th) => th.mode === 'light' && !th.eyeCare), [])
  const eyeCareThemes = useMemo(() => ARC_THEMES.filter((th) => Boolean(th.eyeCare)), [])
  const activeThemeDef = useEffectiveShellTheme(prefs)
  const effectiveTerminalTheme = useMemo(() => resolveEffectiveTerminalTheme(prefs), [prefs])
  const allTerminalThemes = useMemo(
    () => listAllTerminalThemes(prefs.customTerminalThemes),
    [prefs.customTerminalThemes]
  )

  const handleToggleExplorerMenu = useCallback(
    async (checked: boolean) => {
      setExplorerMenuBusy(true)
      try {
        const next = await backendApi.setExplorerContextMenuEnabled(checked)
        setExplorerMenuEnabled(next)
        await updatePrefs({ explorerContextMenu: next })
        toast.success(next ? '已注册资源管理器右键「Open in ArcSSH」' : '已移除资源管理器右键菜单')
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err))
      } finally {
        setExplorerMenuBusy(false)
      }
    },
    [updatePrefs]
  )

  const handleImportItermColors = useCallback(
    async (e: ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0]
      e.target.value = ''
      if (!file) return
      try {
        const xmlText = await file.text()
        const baseName = file.name.replace(/\.(itermcolors|xml)$/i, '') || 'Imported Theme'
        const parsed = parseItermColorsXml(xmlText, baseName)
        const record = toCustomTerminalThemeRecord(
          `custom-${Date.now().toString(36)}`,
          parsed.name,
          parsed.colors
        )
        const nextCustom = [...(prefs.customTerminalThemes ?? []), record]
        await updatePrefs({
          customTerminalThemes: nextCustom,
          terminalThemeId: record.id
        })
        toast.success(`已导入并应用终端配色「${record.name}」`)
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err))
      }
    },
    [prefs.customTerminalThemes, updatePrefs]
  )

  const toggleVisibleColumn = useCallback(
    (colId: string, checked: boolean) => {
      const current = new Set(prefs.visibleColumns)
      if (checked) current.add(colId)
      else current.delete(colId)
      current.add('name')
      current.add('actions')
      void updatePrefs({ visibleColumns: Array.from(current) })
    },
    [prefs.visibleColumns, updatePrefs]
  )

  const handleToggleExtensions = useCallback(
    (enabled: boolean) => {
      void updatePrefs({ showExtensions: enabled })
      if (!enabled && useSessionsStore.getState().activeView === 'services') {
        useSessionsStore.getState().switchToHosts()
      }
    },
    [updatePrefs]
  )

  const searchableEntries = useMemo<SearchableSettingEntry[]>(() => {
    const renderThemeRow = (key: string, label: string, themes: typeof darkThemes, q: string) => (
      <div key={key} className="flex min-h-11 items-start justify-between gap-4 px-4 py-2.5">
        <div className="w-24 shrink-0 pt-1.5 text-base font-medium text-foreground">
          <HighlightText text={label} query={q} />
        </div>
        <div className="grid min-w-0 flex-1 grid-cols-2 gap-1.5 sm:grid-cols-3">
          {themes.map((theme) => {
            const active = activeThemeDef.id === theme.id
            return (
              <button
                key={theme.id}
                type="button"
                onClick={() => {
                  void updatePrefs(buildShellThemeSelectionPatch(prefs, theme))
                }}
                className={cn(
                  'flex h-9 items-center gap-2 rounded-md border px-2.5 text-left transition-[color,background-color,border-color,box-shadow,transform] duration-125 ease-[var(--ease-press)] active:scale-[0.985] outline-none focus-visible:ring-2 focus-visible:ring-brand/40',
                  active
                    ? 'border-brand/65 bg-surface-3 text-foreground shadow-[var(--btn-secondary-shadow)]'
                    : 'border-line-subtle bg-transparent text-muted-foreground hover:border-line hover:bg-hover hover:text-foreground'
                )}
              >
                <span className="flex size-4 shrink-0 overflow-hidden rounded-sm border border-line">
                  <span className="h-full w-2.5" style={{ backgroundColor: theme.previewColors[0] }} />
                  <span className="h-full w-1.5" style={{ backgroundColor: theme.previewColors[2] }} />
                </span>
                <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
                  {theme.name}
                </span>
                {active && <Check className="size-3.5 shrink-0 text-brand" />}
              </button>
            )
          })}
        </div>
      </div>
    )

    const uiFontSelectValue = uiFontCustomMode
      ? '__custom'
      : isDefaultUiFont(prefs.uiFontFamily)
        ? UI_FONT_PRESETS[0].value
        : UI_FONT_PRESETS.some((p) => p.value === prefs.uiFontFamily)
          ? prefs.uiFontFamily
          : '__custom'

    const makeEntry = (sp: { id: string; subId: NavSubId; groupId: NavGroupId; title: string; keywords: string[]; isSwitch?: boolean }, render: SearchableSettingEntry['render']): SearchableSettingEntry => ({
      id: sp.id, subId: sp.subId, groupId: sp.groupId, title: sp.title, keywords: sp.keywords, isSwitch: sp.isSwitch, render
    })

    const dataDrivenEntries: SearchableSettingEntry[] = [
      ...SWITCH_SPECS.map((sp) => makeEntry({ ...sp, isSwitch: true }, (q, compact) => (
        <SettingItemRow key={sp.id} title={sp.title} query={q} compact={compact}>
          <Switch checked={Boolean(prefs[sp.key])} onCheckedChange={(v) => void updatePrefs({ [sp.key]: v } as Partial<AppPrefs>)} />
        </SettingItemRow>
      ))),
      ...NUMBER_SPECS.map((sp) => makeEntry(sp, (q) => (
        <SettingItemRow key={sp.id} title={sp.title} query={q}>
          <PrefsNumberInput
            value={Number(prefs[sp.key])}
            min={sp.min}
            max={sp.max}
            step={sp.step}
            decimals={sp.decimals}
            unit={sp.unit}
            placeholder={sp.placeholder}
            onCommit={(v) =>
              void updatePrefs({ [sp.key]: v } as Partial<AppPrefs>).then(() => {
                if (sp.subId === 'general-layout' || sp.subId === 'terminal-font') {
                  window.requestAnimationFrame(() => fitAllTerminals())
                }
              })
            }
          />
        </SettingItemRow>
      ))),
      ...SELECT_SPECS.map((sp) => makeEntry(sp, (q) => (
        <SettingItemRow key={sp.id} title={sp.title} query={q}>
          <Select value={String(prefs[sp.key] ?? '')} onValueChange={(v) => void updatePrefs({ [sp.key]: v as SftpConflictStrategy } as Partial<AppPrefs>)}>
            <SelectTrigger className={cn(SETTING_CONTROL_WIDTH.select, sp.mono && 'font-mono')}><SelectValue /></SelectTrigger>
            <SelectContent>{sp.options.map((opt) => <SelectItem key={opt.value} value={opt.value} className={sp.mono ? 'font-mono' : undefined}>{opt.label}</SelectItem>)}</SelectContent>
          </Select>
        </SettingItemRow>
      ))),
      ...SEGMENT_SPECS.map((sp) => makeEntry(sp, (q) => (
        <SettingItemRow key={sp.id} title={sp.title} query={q}>
          <SegmentedTabs<string>
            size="sm"
            items={sp.items}
            value={String(prefs[sp.key])}
            onChange={(val) => void updatePrefs({ [sp.key]: sp.isNumeric ? (Number(val) as EditorTabSize) : (val as SftpDockMode | EditorOpenMode | EditorSplitLayout | RightClickAction) } as Partial<AppPrefs>)}
          />
        </SettingItemRow>
      )))
    ]

    const customEntries: SearchableSettingEntry[] = [
      {
        id: 'appearance-language',
        subId: 'general-appearance',
        groupId: 'general',
        title: '界面语言',
        keywords: ['语言', '中文', '英文', '双语', 'language', 'i18n', 'english'],
        render: (q) => (
          <SettingItemRow key="appearance-lang" title="界面语言" query={q}>
            <SegmentedTabs<string>
              size="sm"
              items={[
                { value: '', label: '跟随系统' },
                { value: 'zh-CN', label: '简体中文' },
                { value: 'en', label: 'English' }
              ]}
              value={prefs.language ?? ''}
              onChange={(val) => void updatePrefs({ language: val as AppLanguage })}
            />
          </SettingItemRow>
        )
      },
      {
        id: 'appearance-theme-mode',
        subId: 'general-appearance',
        groupId: 'general',
        title: '外观模式',
        keywords: ['外观模式', '深浅色', '护眼', '豆沙绿', '暖杏', '跟随系统', '昼夜', 'themeMode', 'dark', 'light', 'eye-care', 'system'],
        render: (q) => (
          <SettingItemRow key="appearance-mode" title="外观模式" query={q}>
            <SegmentedTabs<string>
              size="sm"
              items={[
                { value: 'dark', label: '深色' },
                { value: 'light', label: '浅色' },
                { value: 'eye-care', label: '护眼' },
                { value: 'system', label: '跟随系统' }
              ]}
              value={prefs.themeMode ?? 'dark'}
              onChange={(val) => {
                const nextMode = val as ThemeMode
                const patch: Partial<AppPrefs> = { themeMode: nextMode }
                if (nextMode === 'dark' && prefs.darkTheme) patch.theme = prefs.darkTheme
                if (nextMode === 'light' && prefs.lightTheme) patch.theme = prefs.lightTheme
                if (nextMode === 'eye-care') patch.theme = prefs.eyeCareTheme || 'eye-care-green'
                if (nextMode === 'system') {
                  patch.theme =
                    getSystemPreferredMode() === 'light'
                      ? prefs.lightTheme || 'paper-light'
                      : prefs.darkTheme || 'obsidian'
                }
                void updatePrefs(patch)
              }}
            />
          </SettingItemRow>
        )
      },
      {
        id: 'appearance-theme-dark',
        subId: 'general-appearance',
        groupId: 'general',
        title: '深色主题',
        keywords: ['主题', '配色主题', '深色', '暗色', '皮肤', '配色', 'theme', 'dark'],
        render: (q) => renderThemeRow('theme-dark', '深色主题', darkThemes, q)
      },
      {
        id: 'appearance-theme-light',
        subId: 'general-appearance',
        groupId: 'general',
        title: '浅色主题',
        keywords: ['主题', '配色主题', '浅色', '亮色', '白色', '皮肤', '配色', 'theme', 'light'],
        render: (q) => renderThemeRow('theme-light', '浅色主题', lightThemes, q)
      },
      {
        id: 'appearance-theme-eye-care',
        subId: 'general-appearance',
        groupId: 'general',
        title: '护眼主题',
        keywords: ['护眼', '护眼模式', '豆沙绿', '暖杏', '羊皮纸', '柔和', '防刺眼', 'eye-care', 'theme'],
        render: (q) => renderThemeRow('theme-eye-care', '护眼主题', eyeCareThemes, q)
      },
      {
        id: 'appearance-accent',
        subId: 'general-appearance',
        groupId: 'general',
        title: '强调色',
        keywords: ['强调色', '品牌色', '主色', '颜色', 'accent', 'color'],
        render: (q) => (
          <div key="accent" className="flex min-h-11 flex-wrap items-center justify-between gap-3 px-4 py-2">
            <div className="w-24 shrink-0 text-base font-medium text-foreground">
              <HighlightText text="强调色" query={q} />
            </div>
            <div className="flex min-w-0 flex-1 flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => void updatePrefs({ accentColor: '' })}
                className={cn(
                  'inline-flex h-7 shrink-0 items-center rounded-md border px-2.5 text-sm whitespace-nowrap transition-[color,background-color,border-color,transform] duration-125 active:scale-[0.985] outline-none focus-visible:ring-2 focus-visible:ring-brand/40',
                  prefs.accentColor === ''
                    ? 'border-brand/65 bg-surface-3 font-medium text-foreground'
                    : 'border-line-subtle bg-transparent text-muted-foreground hover:bg-hover hover:text-foreground'
                )}
              >
                跟随主题
              </button>
              <div className="flex shrink-0 flex-wrap items-center gap-1.5 px-0.5">
                {ACCENT_PRESETS.filter((p) => p.color).map((preset) => {
                  const active = prefs.accentColor.toLowerCase() === preset.color.toLowerCase()
                  return (
                    <Tooltip key={preset.label}>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          aria-label={`强调色：${preset.label}`}
                          onClick={() => void updatePrefs({ accentColor: preset.color })}
                          className={cn(
                            'inline-flex size-5 shrink-0 items-center justify-center rounded-full ring-1 ring-inset ring-foreground/15 transition-transform duration-125 outline-none hover:scale-110 active:scale-95 focus-visible:ring-2 focus-visible:ring-brand/45 focus-visible:ring-offset-2 focus-visible:ring-offset-popover',
                            active && 'ring-2 ring-foreground/85 ring-offset-2 ring-offset-popover'
                          )}
                          style={{ backgroundColor: preset.color }}
                        >
                          {active && (
                            <Check
                              className="size-3"
                              style={{ color: contrastingTextColor(preset.color) }}
                            />
                          )}
                        </button>
                      </TooltipTrigger>
                      <TooltipContent>{preset.label}</TooltipContent>
                    </Tooltip>
                  )
                })}
              </div>
              <Input
                value={accentCustomInput}
                onChange={(e) => setAccentCustomInput(e.target.value)}
                onBlur={() => {
                  const v = accentCustomInput.trim()
                  if (v !== prefs.accentColor) void updatePrefs({ accentColor: v })
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') e.currentTarget.blur()
                }}
                placeholder="#4C8DFF"
                aria-label="自定义强调色值"
                className="w-24 shrink-0 font-mono text-sm"
              />
            </div>
          </div>
        )
      },
      {
        id: 'appearance-ui-font',
        subId: 'general-appearance',
        groupId: 'general',
        title: '界面字体',
        keywords: ['界面字体', '字体', '无衬线', 'sans', 'font'],
        render: (q) => (
          <SettingItemRow key="ui-font" title="界面字体" query={q} align={uiFontSelectValue === '__custom' ? 'start' : 'center'}>
            <div className="flex shrink-0 flex-col items-end gap-2">
              <Select
                value={uiFontSelectValue}
                onValueChange={(v) => {
                  if (v === '__custom') {
                    setUiFontCustomMode(true)
                  } else {
                    setUiFontCustomMode(false)
                    void updatePrefs({ uiFontFamily: v })
                  }
                }}
              >
                <SelectTrigger className={SETTING_CONTROL_WIDTH.select}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {UI_FONT_PRESETS.map((p) => (
                    <SelectItem key={p.label} value={p.value}>
                      {p.label}
                    </SelectItem>
                  ))}
                  <SelectItem value="__custom">自定义字体</SelectItem>
                </SelectContent>
              </Select>
              {uiFontSelectValue === '__custom' && (
                <PrefsTextInput
                  value={prefs.uiFontFamily}
                  placeholder="字体族名称"
                  mono
                  onCommit={(v) => void updatePrefs({ uiFontFamily: v || UI_FONT_PRESETS[0].value })}
                  className={SETTING_CONTROL_WIDTH.select}
                />
              )}
            </div>
          </SettingItemRow>
        )
      },
      {
        id: 'appearance-ui-size',
        subId: 'general-appearance',
        groupId: 'general',
        title: '界面字号',
        keywords: ['界面字号', '字号', '缩放', '字体大小', 'fontSize', 'scale'],
        render: (q) => (
          <SettingItemRow key="ui-size" title="界面字号" query={q}>
            <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
              <SegmentedTabs<string>
                size="sm"
                items={[
                  { value: '12', label: '12px' },
                  { value: '13', label: '13px' },
                  { value: '14', label: '14px' },
                  { value: '15', label: '15px' }
                ]}
                value={String(prefs.uiFontSize)}
                onChange={(val) => void updatePrefs({ uiFontSize: Number(val) })}
              />
              <PrefsNumberInput
                value={prefs.uiFontSize}
                min={11}
                max={18}
                unit="px"
                onCommit={(v) => void updatePrefs({ uiFontSize: v })}
                className="w-20"
              />
            </div>
          </SettingItemRow>
        )
      },
      {
        id: 'terminal-font-stack',
        subId: 'terminal-font',
        groupId: 'terminal',
        title: '终端字体',
        keywords: ['终端字体', '等宽字体', '字体栈', '备选字体', '回退', 'consolas', 'jetbrains', 'font'],
        render: (q) => (
          <div key="term-font-stack" className="space-y-2.5 px-4 py-3">
            <div className="text-base font-medium text-foreground">
              <HighlightText text="终端字体" query={q} />
            </div>
            <TerminalFontStackInput value={prefs.fontFamily} onChange={(next) => void updatePrefs({ fontFamily: next })} />
            <div
              className="truncate rounded-md border border-line-subtle px-3 py-2"
              style={{
                fontFamily: prefs.fontFamily,
                fontSize: `${prefs.fontSize}px`,
                fontWeight: prefs.terminalFontWeight,
                lineHeight: prefs.terminalLineHeight,
                letterSpacing: `${prefs.terminalLetterSpacing}px`,
                backgroundColor: effectiveTerminalTheme.terminal.background,
                color: effectiveTerminalTheme.terminal.foreground
              }}
            >
              <span style={{ color: effectiveTerminalTheme.terminal.green, fontWeight: prefs.terminalFontWeightBold }}>
                ops@prod-01
              </span>
              <span style={{ opacity: 0.65 }}>:</span>
              <span style={{ color: effectiveTerminalTheme.terminal.blue, fontWeight: prefs.terminalFontWeightBold }}>
                /etc/nginx
              </span>
              <span>$ nginx -t &amp;&amp; echo &quot;0O1lI != ===&quot;</span>
            </div>
          </div>
        )
      },
      {
        id: 'behavior-global-hotkey',
        subId: 'general-behavior',
        groupId: 'general',
        title: '全局唤起热键',
        keywords: ['全局热键', '快捷键', '唤起', '老板键', 'hotkey', 'globalHotkey'],
        render: (q) => (
          <SettingItemRow key="global-hotkey" title="全局唤起热键" query={q}>
            <div className="flex items-center gap-1.5">
              <PrefsTextInput
                value={prefs.globalHotkey ?? ''}
                placeholder="如 Alt+Space 或 Ctrl+Alt+T"
                mono
                onCommit={(v) => {
                  void updatePrefs({ globalHotkey: v })
                    .then(() => toast.success(v ? `已注册全局热键 ${v}` : '已关闭全局唤起热键'))
                    .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
                }}
              />
              {prefs.globalHotkey && (
                <Button
                  size="icon-md"
                  variant="ghost"
                  title="清除热键"
                  onClick={() => void updatePrefs({ globalHotkey: '' })}
                >
                  <X className="size-3.5" />
                </Button>
              )}
            </div>
          </SettingItemRow>
        )
      },
      ...(windowsPlatform
        ? [
            {
              id: 'behavior-explorer-menu',
              subId: 'general-behavior' as NavSubId,
              groupId: 'general' as NavGroupId,
              title: '资源管理器右键「Open in ArcSSH」',
              keywords: ['右键菜单', '资源管理器', 'windows', 'explorer', 'contextMenu'],
              isSwitch: true,
              render: (q: string, compact?: boolean) => (
                <SettingItemRow key="explorer-menu" title="资源管理器右键「Open in ArcSSH」" query={q} compact={compact}>
                  <Switch
                    checked={explorerMenuEnabled}
                    disabled={explorerMenuBusy}
                    onCheckedChange={(v) => void handleToggleExplorerMenu(v)}
                  />
                </SettingItemRow>
              )
            }
          ]
        : []),
      {
        id: 'terminal-color-scheme',
        subId: 'terminal-colors',
        groupId: 'terminal',
        title: '终端 ANSI 配色方案',
        keywords: ['终端配色', 'ansi', '调色板', '背景色', '颜色', 'itermcolors'],
        render: (q) => {
          const term = effectiveTerminalTheme.terminal
          const swatches = [
            term.black, term.red, term.green, term.yellow,
            term.blue, term.magenta, term.cyan, term.white,
            term.brightBlack, term.brightRed, term.brightGreen, term.brightYellow,
            term.brightBlue, term.brightMagenta, term.brightCyan, term.brightWhite
          ]
          return (
            <div key="term-colors" className="space-y-3 px-4 py-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex min-w-0 items-center gap-2">
                  <div className="text-base font-medium whitespace-nowrap text-foreground">
                    <HighlightText text="独立终端配色" query={q} />
                  </div>
                  <StatusBadge tone="neutral" className="truncate">{effectiveTerminalTheme.themeId}</StatusBadge>
                </div>
                <div className="flex flex-wrap items-center justify-end gap-2">
                  <Select
                    value={prefs.terminalThemeId || 'follow-ui'}
                    onValueChange={(v) =>
                      void updatePrefs({ terminalThemeId: v === 'follow-ui' ? '' : v })
                    }
                  >
                    <SelectTrigger className={SETTING_CONTROL_WIDTH.select}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="follow-ui">跟随当前壳体主题</SelectItem>
                      {allTerminalThemes.map((preset) => (
                        <SelectItem key={preset.id} value={preset.id}>
                          {preset.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <input
                    ref={itermFileInputRef}
                    type="file"
                    accept=".itermcolors,.xml"
                    className="hidden"
                    onChange={(ev) => void handleImportItermColors(ev)}
                  />
                  <Button
                    size="sm"
                    variant="secondary"
                    className="whitespace-nowrap"
                    onClick={() => itermFileInputRef.current?.click()}
                  >
                    <Upload className="size-3.5" />
                    <span>导入 .itermcolors</span>
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    className="whitespace-nowrap"
                    onClick={() => {
                      setOpen(false)
                      useUiStore.getState().setQuickThemeOpen(true)
                    }}
                  >
                    实时调色
                  </Button>
                </div>
              </div>
              <div
                className="grid grid-cols-8 gap-1.5 rounded-md border border-line-subtle p-2"
                style={{ backgroundColor: term.background }}
              >
                {swatches.map((hex, i) => (
                  <div
                    key={i}
                    title={hex}
                    className="h-6 rounded-sm ring-1 ring-inset ring-foreground/15"
                    style={{ backgroundColor: hex }}
                  />
                ))}
              </div>
            </div>
          )
        }
      },
      {
        id: 'terminal-logs-actions',
        subId: 'terminal-logs',
        groupId: 'terminal',
        title: '查看与打开会话日志',
        keywords: ['日志目录', '浏览日志', '搜索日志', 'logs'],
        render: (q) => (
          <SettingItemRow key="logs-actions" title="历史会话日志管理" query={q}>
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="secondary"
                onClick={() => void backendApi.openSessionLogsDir().catch(() => {})}
              >
                <FolderOpen className="size-3.5" />
                <span>打开日志目录</span>
              </Button>
              <Button
                size="sm"
                onClick={() => {
                  setOpen(false)
                  useUiStore.getState().setActiveView('logs')
                }}
              >
                <ScrollText className="size-3.5" />
                <span>浏览日志</span>
              </Button>
            </div>
          </SettingItemRow>
        )
      },
      {
        id: 'files-bridge-readonly',
        subId: 'files-tree',
        groupId: 'files',
        title: 'SSH Bridge 只读 SFTP 守护（防本地 IDE 误改）',
        keywords: ['bridge', '只读', 'ide', 'vscode', 'cursor', 'bridgeReadOnly'],
        isSwitch: true,
        render: (q, compact) => (
          <SettingItemRow key="bridge-ro" title="SSH Bridge 只读 SFTP 守护" query={q} compact={compact}>
            <Switch
              checked={Boolean(prefs.bridgeReadOnly)}
              onCheckedChange={(v) => {
                void updatePrefs({ bridgeReadOnly: v })
                void backendApi.sftpSetBridgeReadOnly(v).catch(() => {})
              }}
            />
          </SettingItemRow>
        )
      },
      {
        id: 'files-download-dir',
        subId: 'files-tree',
        groupId: 'files',
        title: '默认下载目录',
        keywords: ['下载目录', '保存路径', '保存对话框', 'sftp', 'download'],
        render: (q) => (
          <SettingItemRow key="files-dl" title="默认下载目录" query={q}>
            <PrefsTextInput
              value={prefs.defaultDownloadDir}
              placeholder="留空每次询问"
              mono
              onCommit={(v) => void updatePrefs({ defaultDownloadDir: v })}
            />
          </SettingItemRow>
        )
      },
      {
        id: 'hosts-columns',
        subId: 'hosts-list',
        groupId: 'hosts',
        title: '列表显示列',
        keywords: ['显示列', '列设置', '表头', '备注', '延迟', '地址', 'visibleColumns'],
        render: (q) => (
          <SettingItemRow key="hosts-cols" title="列表显示列" query={q}>
            <div className="flex flex-wrap items-center justify-end gap-3">
              {HOST_COLUMN_OPTIONS.map((col) => (
                <label key={col.id} className="inline-flex cursor-pointer items-center gap-1.5 text-sm text-foreground select-none">
                  <Checkbox
                    checked={prefs.visibleColumns.includes(col.id)}
                    onCheckedChange={(v) => toggleVisibleColumn(col.id, Boolean(v))}
                  />
                  <span>{col.label}</span>
                </label>
              ))}
            </div>
          </SettingItemRow>
        )
      },
      {
        id: 'terminal-highlight-enabled',
        subId: 'terminal-highlight',
        groupId: 'terminal',
        title: '终端输出语义高亮',
        keywords: ['语义高亮', '高亮', '着色', '日志高亮', '正则', 'error', 'warn', 'highlight', 'colorize'],
        render: (q) => (
          <SettingItemRow key="term-hl-toggle" title="终端输出语义高亮" query={q}>
            <div className="flex items-center gap-2">
              {q && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setSearchQuery('')
                    selectSub('terminal-highlight')
                  }}
                >
                  管理规则
                </Button>
              )}
              <Switch
                checked={prefs.terminalHighlightEnabled}
                onCheckedChange={(v) => void updatePrefs({ terminalHighlightEnabled: v })}
              />
            </div>
          </SettingItemRow>
        )
      },
      {
        id: 'ext-services-toggle',
        subId: 'ext-services',
        groupId: 'extensions',
        title: '启用服务监控',
        keywords: ['服务监控', '扩展', '巡检', 'showExtensions'],
        render: (q) => (
          <SettingItemRow key="ext-toggle" title="启用服务监控" query={q}>
            <Switch checked={prefs.showExtensions} onCheckedChange={handleToggleExtensions} />
          </SettingItemRow>
        )
      }
    ]

    const orderMap: Record<NavSubId, string[]> = {
      'general-appearance': ['appearance-language', 'appearance-theme-mode', 'appearance-theme-dark', 'appearance-theme-light', 'appearance-theme-eye-care', 'appearance-accent', 'appearance-ui-font', 'appearance-ui-size', 'appearance-density'],
      'general-behavior': ['behavior-close-to-tray', 'behavior-reconnect', 'behavior-paste-confirm', 'behavior-snippet-bar', 'behavior-auto-check-updates', 'behavior-explorer-menu', 'behavior-global-hotkey'],
      'general-layout': ['layout-vertical-tabs', 'layout-vertical-tabs-autohide', 'layout-vertical-tabs-groupbyhost', 'layout-vault-width', 'layout-focus-width', 'layout-sftp-width', 'layout-sftp-bottom-height', 'layout-monitor-width', 'layout-ai-width', 'layout-editor-right-width', 'layout-editor-bottom-term-height', 'layout-terminal-min-height'],
      'terminal-font': ['terminal-font-stack', 'terminal-font-weight', 'terminal-font-weight-bold', 'terminal-font-size', 'terminal-line-height', 'terminal-letter-spacing', 'terminal-scrollback'],
      'terminal-interaction': ['terminal-inline-ghost', 'terminal-input-compat', 'terminal-shell-integration', 'terminal-copy-on-select', 'terminal-cursor-blink', 'terminal-right-click', 'terminal-cursor-style'],
      'terminal-colors': ['terminal-color-scheme'],
      'terminal-logs': ['terminal-session-log', 'terminal-log-max-mb', 'terminal-log-retention', 'terminal-logs-actions'],
      'terminal-highlight': ['terminal-highlight-enabled'],
      'ssh-defaults': ['ssh-timeout', 'ssh-keepalive', 'ssh-keepalive-max', 'ssh-term-type', 'ssh-encoding', 'ssh-compression', 'ssh-follow-cwd', 'ssh-open-files', 'ssh-open-monitor'],
      'files-tree': ['files-show-hidden', 'files-packed-transfer', 'files-bridge-readonly', 'files-default-conflict', 'files-dock-mode', 'files-download-dir'],
      'files-editor': ['editor-open-mode', 'editor-split-layout', 'editor-word-wrap', 'editor-backup', 'editor-tab-size', 'editor-font-size', 'editor-max-size'],
      'hosts-list': ['hosts-metrics', 'hosts-privacy', 'hosts-columns'],
      'shortcuts-all': [],
      'security-applock': [],
      'security-known-hosts': [],
      'sync-cloud': [],
      'ext-mcp': [],
      'ext-pi': [],
      'ext-services': ['ext-services-toggle'],
      'about-version': [],
      'about-data': []
    }
    const orderIdx = new Map<string, number>()
    Object.values(orderMap).flat().forEach((id, i) => orderIdx.set(id, i))
    return [...customEntries, ...dataDrivenEntries].sort((a, b) => (orderIdx.get(a.id) ?? 999) - (orderIdx.get(b.id) ?? 999))
  }, [accentCustomInput, activeThemeDef, allTerminalThemes, darkThemes, effectiveTerminalTheme, explorerMenuBusy, explorerMenuEnabled, eyeCareThemes, handleImportItermColors, handleToggleExplorerMenu, handleToggleExtensions, lightThemes, prefs, selectSub, setOpen, toggleVisibleColumn, uiFontCustomMode, updatePrefs, windowsPlatform])

  const trimmedQuery = searchQuery.trim().toLowerCase()
  const isSearching = trimmedQuery.length > 0

  const searchResults = useMemo(() => {
    if (!trimmedQuery) return null
    const matchedEntries = searchableEntries.filter((entry) => {
      const meta = SUB_META[entry.subId]
      return [entry.title, meta.groupLabel, meta.subLabel, ...entry.keywords].join(' ').toLowerCase().includes(trimmedQuery)
    })

    const resolvedShortcuts = resolveKeybindings(prefs.keybindings)
    const matchedShortcutHit =
      '快捷键 keybinding 绑定 录制'.includes(trimmedQuery) ||
      SHORTCUT_DEFINITIONS.some((d) => {
        const binding = resolvedShortcuts[d.id] ?? ''
        const catLabel = CATEGORY_LABELS[d.category] ?? d.category
        return (
          d.label.toLowerCase().includes(trimmedQuery) ||
          catLabel.toLowerCase().includes(trimmedQuery) ||
          binding.toLowerCase().includes(trimmedQuery) ||
          formatShortcutDisplay(binding).toLowerCase().includes(trimmedQuery)
        )
      })

    const matchedMcp = 'mcp 接入 权限 审批 审计 http stdio token 桥接 规则 脱敏 假名'.includes(trimmedQuery)
    const matchedPi = 'agent cli 模型 思考深度 环境变量 ai skills 技能 隔离 acp 驱动 安装 codex claude gemini agy opencode qwen kiro'.includes(trimmedQuery)
    const matchedSecurity = '安全 应用锁 主密码 锁屏 空闲锁定 lock password'.includes(trimmedQuery)
    const matchedKnownHosts = 'knownhosts known_hosts 已知主机 指纹 公钥 信任主机 fingerprint'.includes(trimmedQuery)
    const matchedSync = '云同步 备份 快照 webdav s3 gist gitee github 回滚 二维码 sync backup'.includes(trimmedQuery)
    const matchedAboutVersion = '关于 版本 构建 平台 提交 version build about'.includes(trimmedQuery)
    const matchedAboutData = '数据目录 更新 检查更新 安装包 诊断 报告 update data diag'.includes(trimmedQuery)

    const groupedEntries = new Map<NavSubId, SearchableSettingEntry[]>()
    for (const item of matchedEntries) {
      const list = groupedEntries.get(item.subId) ?? []
      list.push(item)
      groupedEntries.set(item.subId, list)
    }

    const hitSubIds = new Set<NavSubId>(groupedEntries.keys())
    if (matchedShortcutHit) hitSubIds.add('shortcuts-all')
    if (matchedSecurity) hitSubIds.add('security-applock')
    if (matchedKnownHosts) hitSubIds.add('security-known-hosts')
    if (matchedSync) hitSubIds.add('sync-cloud')
    if (matchedMcp) hitSubIds.add('ext-mcp')
    if (matchedPi) hitSubIds.add('ext-pi')
    if (matchedAboutVersion) hitSubIds.add('about-version')
    if (matchedAboutData) hitSubIds.add('about-data')

    const hitGroupIds = new Set<NavGroupId>()
    for (const subId of hitSubIds) hitGroupIds.add(SUB_TO_GROUP[subId])

    return { groupedEntries, hitSubIds, hitGroupIds, matchedShortcutHit, matchedSecurity, matchedKnownHosts, matchedSync, matchedMcp, matchedPi, matchedAboutVersion, matchedAboutData }
  }, [searchableEntries, trimmedQuery, prefs.keybindings])

  const visibleNavGroups = useMemo(() => {
    if (!isSearching || !searchResults) return NAV_GROUPS
    return NAV_GROUPS.filter((g) => searchResults.hitGroupIds.has(g.id)).map((g) => ({
      ...g,
      children: g.children.filter((c) => searchResults.hitSubIds.has(c.id))
    }))
  }, [isSearching, searchResults])

  const renderSubEntries = (subId: NavSubId) => {
    const entries = searchableEntries.filter((e) => e.subId === subId)
    const nodes: ReactNode[] = []
    for (let i = 0; i < entries.length; i += 1) {
      const cur = entries[i]
      const next = entries[i + 1]
      if (cur.isSwitch && next?.isSwitch) {
        nodes.push(
          <div
            key={`${cur.id}__${next.id}`}
            className="grid grid-cols-1 divide-y divide-line-subtle sm:grid-cols-2 sm:divide-x sm:divide-y-0"
          >
            {cur.render('', true)}
            {next.render('', true)}
          </div>
        )
        i += 1
        continue
      }
      nodes.push(cur.render(''))
    }
    if (subId === 'general-layout') {
      return (
        <SectionCard
          title="各栏位宽度与终端高度"
          padding="none"
          action={
            <Button
              size="sm"
              variant="secondary"
              onClick={() =>
                void updatePrefs({
                  vaultSidebarWidth: DEFAULT_PREFS.vaultSidebarWidth,
                  focusSidebarWidth: DEFAULT_PREFS.focusSidebarWidth,
                  sftpSidebarWidth: DEFAULT_PREFS.sftpSidebarWidth,
                  sftpBottomHeight: DEFAULT_PREFS.sftpBottomHeight,
                  monitorSidebarWidth: DEFAULT_PREFS.monitorSidebarWidth,
                  aiDrawerWidth: DEFAULT_PREFS.aiDrawerWidth,
                  editorRightWidth: DEFAULT_PREFS.editorRightWidth,
                  editorBottomTerminalHeight: DEFAULT_PREFS.editorBottomTerminalHeight,
                  terminalMinHeight: DEFAULT_PREFS.terminalMinHeight
                })
                  .then(() => {
                    window.requestAnimationFrame(() => fitAllTerminals())
                    toast.success('已恢复各栏位与终端默认尺寸')
                  })
                  .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
              }
            >
              <RotateCcw className="size-3.5" />
              <span>恢复默认尺寸</span>
            </Button>
          }
        >
          {nodes}
        </SectionCard>
      )
    }
    return <SectionCard padding="none">{nodes}</SectionCard>
  }

  const navHeader = (
    <div className="relative">
      <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
      <Input
        value={searchQuery}
        onChange={(e) => setSearchQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && searchQuery) {
            e.preventDefault()
            e.stopPropagation()
            setSearchQuery('')
          }
        }}
        placeholder={isZh ? '搜索设置' : 'Search settings'}
        aria-label={isZh ? '搜索设置' : 'Search settings'}
        className="pr-7 pl-8"
      />
      {searchQuery && (
        <button
          type="button"
          aria-label={isZh ? '清除搜索' : 'Clear search'}
          onClick={() => setSearchQuery('')}
          className="absolute top-1/2 right-1.5 inline-flex size-5 -translate-y-1/2 items-center justify-center rounded-sm text-muted-foreground hover:bg-hover hover:text-foreground"
        >
          <X className="size-3" />
        </button>
      )}
    </div>
  )

  const navBtnCls = 'flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-base transition-[color,background-color,transform] duration-125 ease-[var(--ease-press)] active:scale-[0.985] outline-none focus-visible:ring-2 focus-visible:ring-brand/40'

  const navContent = (
    <div className="space-y-1">
      {visibleNavGroups.length === 0 ? (
        <div className="px-2 py-4 text-center text-sm text-muted-foreground">
          {isZh ? '无匹配分组' : 'No matches'}
        </div>
      ) : (
        visibleNavGroups.map((group) => {
          const Icon = group.icon
          const singleChild = group.children.length === 1
          const isGroupActive = SUB_TO_GROUP[activeSub] === group.id
          const isOpen = isSearching ? true : !(collapsedGroups[group.id] ?? false)
          const groupTitle = isZh ? group.label : group.labelEn

          if (singleChild) {
            const onlySub = group.children[0]
            const active = !isSearching && activeSub === onlySub.id
            return (
              <button
                key={group.id}
                type="button"
                onClick={() => { setSearchQuery(''); selectSub(onlySub.id) }}
                className={cn(navBtnCls, active ? 'bg-selected font-medium text-foreground' : 'text-muted-foreground hover:bg-hover hover:text-foreground')}
              >
                <Icon className="size-4 shrink-0" /><span className="truncate">{groupTitle}</span>
              </button>
            )
          }

          return (
            <div key={group.id} className="space-y-0.5">
              <button
                type="button"
                onClick={() => {
                  if (isSearching) { setSearchQuery(''); selectSub(group.children[0].id); return }
                  if (!isGroupActive) { setCollapsedGroups((prev) => ({ ...prev, [group.id]: false })); selectSub(group.children[0].id); return }
                  setCollapsedGroups((prev) => ({ ...prev, [group.id]: isOpen }))
                }}
                className={cn(navBtnCls, 'justify-between gap-1.5', isGroupActive ? 'text-foreground hover:bg-hover' : 'text-muted-foreground hover:bg-hover hover:text-foreground')}
              >
                <span className="flex min-w-0 items-center gap-2"><Icon className="size-4 shrink-0" /><span className="truncate font-medium">{groupTitle}</span></span>
                {isOpen ? <ChevronDown className="size-3 shrink-0 text-subtle-foreground" /> : <ChevronRight className="size-3 shrink-0 text-subtle-foreground" />}
              </button>

              {isOpen && (
                <div className="space-y-0.5 pl-3">
                  {group.children.map((child) => {
                    const active = !isSearching && activeSub === child.id
                    return (
                      <button
                        key={child.id}
                        type="button"
                        onClick={() => { setSearchQuery(''); selectSub(child.id) }}
                        className={cn(navBtnCls, 'px-2.5', active ? 'bg-selected font-medium text-foreground' : 'text-muted-foreground hover:bg-hover hover:text-foreground')}
                      >
                        <span className="truncate">{isZh ? child.label : child.labelEn}</span>
                      </button>
                    )
                  })}
                </div>
              )}
            </div>
          )
        })
      )}
    </div>
  )

  return (
    <TabbedModal
      open
      onOpenChange={setOpen}
      title={t('settings.title')}
      size="lg"
      navWidthClass="w-48"
      tabs={[]}
      activeTab={activeSub}
      onTabChange={selectSub}
      navHeader={navHeader}
      navContent={navContent}
      footerRight={
        <Button variant="secondary" size="lg" onClick={() => setOpen(false)}>
          {t('common.close')}
        </Button>
      }
    >
      {isSearching && searchResults ? (
        searchResults.hitSubIds.size === 0 ? (
          <div className="py-12 text-center text-base text-muted-foreground">没有匹配的设置</div>
        ) : (
          <div className="space-y-4">
            {Array.from(searchResults.groupedEntries.entries()).map(([subId, entries]) => {
              const meta = SUB_META[subId]
              return (
                <SectionCard key={subId} title={`${meta.groupLabel} / ${meta.subLabel}`} padding="none">
                  {entries.map((entry) => entry.render(searchQuery))}
                </SectionCard>
              )
            })}
            {searchResults.matchedShortcutHit && (
              <div className="space-y-2">
                <h3 className="px-0.5 text-base font-semibold text-foreground">快捷键</h3>
                <ShortcutsSettingsPane globalQuery={searchQuery} />
              </div>
            )}
            {[
              { hit: searchResults.matchedSecurity, title: '安全与应用锁', label: '主密码锁屏与空闲超时锁定', sub: 'security-applock' as const },
              { hit: searchResults.matchedKnownHosts, title: '安全与已知主机', label: '查看、搜索与移除 known_hosts 信任指纹', sub: 'security-known-hosts' as const },
              { hit: searchResults.matchedSync, title: '云同步与容灾', label: 'WebDAV / S3 / Gist 加密同步与快照回滚', sub: 'sync-cloud' as const },
              { hit: searchResults.matchedMcp, title: '扩展 / MCP', label: 'MCP 服务与权限管理', sub: 'ext-mcp' as const },
              { hit: searchResults.matchedPi, title: '扩展 / AI 与 ACP 驱动', label: 'Agent 自动探测、协助安装与 ACP 驱动配置', sub: 'ext-pi' as const }
            ]
              .filter((x) => x.hit)
              .map((x) => (
                <SectionCard key={x.sub} title={x.title} padding="none">
                  <SettingRow label={x.label}>
                    <Button size="sm" variant="secondary" onClick={() => { setSearchQuery(''); selectSub(x.sub) }}>
                      前往配置
                    </Button>
                  </SettingRow>
                </SectionCard>
              ))}
            {searchResults.matchedAboutVersion && <AboutSettingsPane section="about-version" query={searchQuery} />}
            {searchResults.matchedAboutData && <AboutSettingsPane section="about-data" query={searchQuery} />}
          </div>
        )
      ) : activeSub === 'terminal-highlight' ? (
        <TerminalHighlightSettingsPane />
      ) : activeSub === 'shortcuts-all' ? (
        <ShortcutsSettingsPane />
      ) : activeSub === 'security-applock' ? (
        <Suspense fallback={<div className="py-10 text-center text-sm text-muted-foreground">正在加载应用锁配置</div>}>
          <LazyAppLockSettingsCard />
        </Suspense>
      ) : activeSub === 'security-known-hosts' ? (
        <Suspense fallback={<div className="py-10 text-center text-sm text-muted-foreground">正在加载已知主机指纹管理</div>}>
          <LazyKnownHostsManager />
        </Suspense>
      ) : activeSub === 'sync-cloud' ? (
        <Suspense fallback={<div className="py-10 text-center text-sm text-muted-foreground">正在加载云同步面板</div>}>
          <LazyCloudSyncPanel />
        </Suspense>
      ) : activeSub === 'ext-mcp' ? (
        <Suspense fallback={<div className="py-10 text-center text-sm text-muted-foreground">正在加载配置</div>}>
          <LazyMcpSettingsPanel />
        </Suspense>
      ) : activeSub === 'ext-pi' ? (
        <PiExtensionSettingsPane />
      ) : activeSub === 'ext-services' ? (
        <SectionCard padding="none">
          {searchableEntries.filter((e) => e.subId === 'ext-services').map((item) => item.render(''))}
          {prefs.showExtensions && (
            <SettingRow label="服务台账与端口巡检">
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  setOpen(false)
                  useUiStore.getState().setActiveView('services')
                  useSessionsStore.getState().switchToServices()
                }}
              >
                打开服务监控
              </Button>
            </SettingRow>
          )}
        </SectionCard>
      ) : activeSub === 'about-version' || activeSub === 'about-data' ? (
        <AboutSettingsPane section={activeSub} query="" />
      ) : (
        renderSubEntries(activeSub)
      )}
    </TabbedModal>
  )
}

export function SettingsDialog() {
  const open = useUiStore((s) => s.settingsModalOpen)
  if (!open) return null
  return <SettingsDialogInner />
}

export default SettingsDialog
