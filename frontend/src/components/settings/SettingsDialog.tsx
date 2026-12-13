import { Suspense, lazy, useCallback, useEffect, useMemo, useState, type ComponentType, type ReactNode } from 'react'
import { toast } from 'sonner'
import {
  AlertTriangle, BookMarked, Check, CheckCircle2, ChevronDown, ChevronRight, Download,
  ExternalLink, FolderOpen, Info, Keyboard, Loader2, Network, Palette, Pencil,
  Plus, Puzzle, RefreshCw, RotateCcw, Search, Server, Terminal, Trash2, X
} from '@/components/icons'
import { useShallow } from 'zustand/react/shallow'
import { backendApi } from '@/api/backend'
import {
  SHORTCUT_DEFINITIONS, detectKeybindingConflicts, findShortcutConflict, formatShortcutDisplay,
  formatShortcutFromEvent, getDefaultKeybindings, resolveKeybindings, type ShortcutCategory, type ShortcutId
} from '@/lib/keybindings'
import { BUILTIN_HIGHLIGHT_SPECS, HIGHLIGHT_COLOR_PALETTE, validateHighlightPattern, type HighlightColorKey } from '@/lib/terminalHighlighter'
import { ACCENT_PRESETS, ARC_THEMES, UI_FONT_PRESETS, getThemeDefinition, isDefaultUiFont } from '@/lib/themes'
import { cn } from '@/lib/utils'
import { useHostsStore } from '@/stores/hostsStore'
import { usePiStore } from '@/stores/piStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useUiStore, type SettingsTab } from '@/stores/uiStore'
import type { AppPrefs, BuildInfo, EditorOpenMode, EditorSplitLayout, EditorTabSize, PiEnvMutation, RightClickAction, SftpDockMode, TerminalFontWeight, UpdateCheckResult } from '@/types/arcssh'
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

type NavGroupId =
  | 'general'
  | 'terminal'
  | 'ssh'
  | 'files'
  | 'hosts'
  | 'shortcuts'
  | 'extensions'
  | 'about'

type NavSubId =
  | 'general-appearance'
  | 'general-behavior'
  | 'terminal-font'
  | 'terminal-interaction'
  | 'terminal-colors'
  | 'terminal-highlight'
  | 'ssh-defaults'
  | 'files-tree'
  | 'files-editor'
  | 'hosts-list'
  | 'shortcuts-all'
  | 'ext-mcp'
  | 'ext-pi'
  | 'ext-services'
  | 'about-version'
  | 'about-data'

interface NavGroupDef {
  id: NavGroupId
  label: string
  icon: ComponentType<{ className?: string }>
  children: Array<{ id: NavSubId; label: string }>
}

const NAV_GROUPS: NavGroupDef[] = [
  { id: 'general', label: '通用', icon: Palette, children: [{ id: 'general-appearance', label: '外观' }, { id: 'general-behavior', label: '启动与行为' }] },
  { id: 'terminal', label: '终端', icon: Terminal, children: [{ id: 'terminal-font', label: '字体' }, { id: 'terminal-interaction', label: '交互' }, { id: 'terminal-colors', label: '配色' }, { id: 'terminal-highlight', label: '语义高亮' }] },
  { id: 'ssh', label: 'SSH 连接', icon: Network, children: [{ id: 'ssh-defaults', label: '新建主机默认值' }] },
  { id: 'files', label: '文件与编辑器', icon: FolderOpen, children: [{ id: 'files-tree', label: '文件树' }, { id: 'files-editor', label: '编辑器' }] },
  { id: 'hosts', label: '主机列表', icon: Server, children: [{ id: 'hosts-list', label: '显示与监控' }] },
  { id: 'shortcuts', label: '快捷键', icon: Keyboard, children: [{ id: 'shortcuts-all', label: '全部快捷键' }] },
  { id: 'extensions', label: '扩展', icon: Puzzle, children: [{ id: 'ext-mcp', label: 'MCP' }, { id: 'ext-pi', label: 'Pi 助手' }, { id: 'ext-services', label: '服务监控' }] },
  { id: 'about', label: '关于', icon: Info, children: [{ id: 'about-version', label: '版本信息' }, { id: 'about-data', label: '数据目录与更新' }] }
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
  children
}: {
  title: string
  query: string
  align?: 'center' | 'start'
  children: ReactNode
}) {
  return (
    <div
      className={cn(
        'flex min-h-11 justify-between gap-6 px-4 py-2',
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

  useEffect(() => {
    let alive = true
    setLoadingInfo(true)
    void backendApi
      .getAppBuildInfo()
      .then((info) => alive && setBuildInfo(info))
      .catch(() => {})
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
      toast.error(msg)
    } finally {
      setCheckingUpdate(false)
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
    <div className="space-y-6">
      <SectionCard
        title="本地数据目录"
        padding="none"
        action={
          <Button size="sm" variant="secondary" onClick={() => void handleOpenDataDir()}>
            <FolderOpen className="size-3.5" />
            <span>打开目录</span>
          </Button>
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

      <SectionCard title="软件更新" padding="none">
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
          description={updateResult?.publishedAt ? `发布于 ${updateResult.publishedAt}` : undefined}
        >
          <div className="flex items-center gap-2">
            {updateResult && !updateResult.hasUpdate && <CheckCircle2 className="size-4 text-success" />}
            <Button size="md" variant="secondary" disabled={checkingUpdate} onClick={() => void handleCheckUpdate()}>
              {checkingUpdate ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
              <span>{checkingUpdate ? '检查中' : '检查更新'}</span>
            </Button>
          </div>
        </SettingRow>

        {updateError && <div className="px-4 py-3 text-sm text-danger">{updateError}</div>}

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
                    onClick={() =>
                      window.open(updateResult.downloadUrl || updateResult.releaseUrl, '_blank', 'noopener,noreferrer')
                    }
                  >
                    <Download className="size-3.5" />
                    <span>下载安装包</span>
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
                <div key={def.id} className="flex min-h-11 items-center justify-between gap-4 px-4 py-2">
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
  { value: 'red', label: '红' },
  { value: 'purple', label: '紫' }
]

const HIGHLIGHT_PREVIEW_LINES = [
  '2026-12-13 22:40:07 [OK] 172.16.23.200:8080 HTTP/1.1 200 active (running) v2.4.1',
  'WARN timeout reading /etc/nginx/conf.d/gateway.conf HTTP/1.1 404',
  'ERROR Connection refused on 10.0.8.12:3306 /var/log/app/error.log HTTP/1.1 502'
]

const BUILTIN_SAMPLE_MAP: Record<string, string> = {
  'builtin-datetime': '2026-12-13 22:40:07',
  'builtin-ip': '172.16.23.200:8080',
  'builtin-path': '/etc/nginx/gateway.conf',
  'builtin-error': 'ERROR / refused',
  'builtin-warn': 'WARN / timeout',
  'builtin-success': 'OK / active (running)',
  'builtin-version-http': 'v2.4.1 / HTTP 502'
}

function resolveHighlightCssColor(
  colorKey: string,
  themeDef: ReturnType<typeof getThemeDefinition>
): string {
  const key = colorKey.trim().toLowerCase()
  const term = themeDef.terminal
  const map: Record<string, string | undefined> = {
    cyan: term.cyan ?? '#67d4e0',
    blue: term.blue ?? '#6eb2f5',
    green: term.green ?? '#66cc8e',
    yellow: term.yellow ?? '#e6c876',
    amber: term.yellow ?? '#e6c876',
    red: term.red ?? '#ec767e',
    purple: term.magenta ?? '#ba98f2'
  }
  if (map[key]) return map[key]!
  if (/^#[0-9a-f]{6}$/i.test(key)) return key
  const fallback = HIGHLIGHT_COLOR_PALETTE.blue[themeDef.mode]
  return `rgb(${fallback[0]}, ${fallback[1]}, ${fallback[2]})`
}

interface PreviewRuleItem {
  regex: RegExp
  priority: number
  color: string
  isDraft?: boolean
}

function renderPreviewSegments(
  line: string,
  rules: PreviewRuleItem[]
): { nodes: ReactNode[]; draftHits: number } {
  if (rules.length === 0) return { nodes: [line], draftHits: 0 }
  const spans: Array<{ start: number; end: number; priority: number; color: string; isDraft?: boolean }> = []

  for (const r of rules) {
    r.regex.lastIndex = 0
    let m: RegExpExecArray | null
    let guard = 0
    while ((m = r.regex.exec(line)) !== null) {
      if (++guard > 200) break
      if (!m[0]) {
        r.regex.lastIndex += 1
        continue
      }
      spans.push({ start: m.index, end: m.index + m[0].length, priority: r.priority, color: r.color, isDraft: r.isDraft })
      if (!r.regex.global) break
    }
  }

  if (spans.length === 0) return { nodes: [line], draftHits: 0 }
  spans.sort((a, b) => a.start - b.start || b.priority - a.priority || b.end - b.start - (a.end - a.start))

  const nodes: ReactNode[] = []
  let pos = 0
  let draftHits = 0
  for (let i = 0; i < spans.length; i++) {
    const s = spans[i]
    if (s.start < pos) continue
    if (s.start > pos) nodes.push(line.slice(pos, s.start))
    if (s.isDraft) draftHits += 1
    nodes.push(
      <span
        key={`${i}-${s.start}`}
        style={{ color: s.color }}
        className={s.isDraft ? 'rounded-sm bg-hover px-0.5 underline decoration-dotted underline-offset-2' : undefined}
      >
        {line.slice(s.start, s.end)}
      </span>
    )
    pos = s.end
  }
  if (pos < line.length) nodes.push(line.slice(pos))
  return { nodes, draftHits }
}

function TerminalHighlightSettingsPane() {
  const prefs = useHostsStore((s) => s.prefs)
  const updatePrefs = useHostsStore((s) => s.updatePrefs)
  const themeDef = useMemo(() => getThemeDefinition(prefs.theme), [prefs.theme])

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

  const patternValidation = useMemo(() => {
    if (!rulePattern.trim()) return { valid: false, empty: true, error: '' }
    const res = validateHighlightPattern(rulePattern)
    return { valid: res.valid, empty: false, error: res.error ?? '' }
  }, [rulePattern])

  const previewData = useMemo(() => {
    if (!prefs.terminalHighlightEnabled) {
      return {
        lines: HIGHLIGHT_PREVIEW_LINES.map((line) => ({ nodes: [line] as ReactNode[], draftHits: 0 })),
        totalDraftHits: 0
      }
    }
    const compiled: PreviewRuleItem[] = []
    if (patternValidation.valid) {
      try {
        compiled.push({
          regex: new RegExp(rulePattern.trim(), 'g'),
          priority: 120,
          color: resolveHighlightCssColor(ruleColor, themeDef),
          isDraft: true
        })
      } catch {
        // 已拦截非法正则
      }
    }
    let customPrio = 88
    for (const r of customRules) {
      if (!r.enabled || !r.pattern.trim() || r.id === editingId) continue
      try {
        compiled.push({
          regex: new RegExp(r.pattern, 'g'),
          priority: customPrio,
          color: resolveHighlightCssColor(r.color, themeDef)
        })
        customPrio = Math.max(60, customPrio - 0.1)
      } catch {
        // 忽略非法正则
      }
    }
    for (const spec of BUILTIN_HIGHLIGHT_SPECS) {
      if (disabledBuiltinIds.has(spec.id)) continue
      compiled.push({
        regex: new RegExp(spec.pattern, spec.flags),
        priority: spec.priority,
        color: resolveHighlightCssColor(spec.color, themeDef)
      })
    }
    let totalDraftHits = 0
    const lines = HIGHLIGHT_PREVIEW_LINES.map((line) => {
      const rendered = renderPreviewSegments(line, compiled)
      totalDraftHits += rendered.draftHits
      return rendered
    })
    return { lines, totalDraftHits }
  }, [prefs.terminalHighlightEnabled, patternValidation.valid, rulePattern, ruleColor, themeDef, customRules, editingId, disabledBuiltinIds])

  const toggleBuiltinRule = (specId: string, enabled: boolean) => {
    const spec = BUILTIN_HIGHLIGHT_SPECS.find((s) => s.id === specId)
    if (!spec) return
    const next = rules.filter((r) => r.id !== specId)
    if (!enabled) {
      next.push({ id: spec.id, name: spec.name, pattern: spec.pattern, color: spec.color, enabled: false, builtin: true })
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

  return (
    <div className="space-y-6">
      <SectionCard padding="none">
        <SettingRow label="终端输出语义高亮">
          <Switch
            checked={prefs.terminalHighlightEnabled}
            onCheckedChange={(v) => void updatePrefs({ terminalHighlightEnabled: v })}
          />
        </SettingRow>
        <div className="px-4 py-3">
          <div
            className="space-y-1 overflow-x-auto rounded-md bg-terminal px-3.5 py-2.5 font-mono text-sm leading-relaxed text-foreground"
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

      <SectionCard
        title="内置规则"
        padding="none"
        action={
          disabledBuiltinIds.size > 0 ? (
            <Button size="sm" variant="ghost" onClick={() => void updatePrefs({ terminalHighlightRules: rules.filter((r) => !r.builtin) })}>
              全部开启
            </Button>
          ) : null
        }
      >
        {BUILTIN_HIGHLIGHT_SPECS.map((spec) => {
          const enabled = !disabledBuiltinIds.has(spec.id)
          const swatch = resolveHighlightCssColor(spec.color, themeDef)
          const sample = BUILTIN_SAMPLE_MAP[spec.id]
          return (
            <div key={spec.id} className="flex min-h-10 items-center justify-between gap-4 px-4 py-1.5">
              <div className="flex min-w-0 flex-1 items-center gap-2.5">
                <span className="size-2.5 shrink-0 rounded-full" style={{ backgroundColor: swatch }} />
                <span className="truncate text-base font-medium text-foreground">{spec.name}</span>
                {sample && (
                  <code className="hidden truncate font-mono text-xs sm:inline" style={{ color: enabled ? swatch : undefined }}>
                    {sample}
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
                  return (
                    <Tooltip key={opt.value}>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          aria-label={`高亮色：${opt.label}`}
                          onClick={() => setRuleColor(opt.value)}
                          className={cn(
                            'inline-flex size-5 shrink-0 items-center justify-center rounded-full transition-transform duration-125 outline-none hover:scale-110 active:scale-95 focus-visible:ring-2 focus-visible:ring-brand/45 focus-visible:ring-offset-2 focus-visible:ring-offset-popover',
                            active && 'ring-2 ring-foreground/85 ring-offset-2 ring-offset-popover'
                          )}
                          style={{ backgroundColor: resolveHighlightCssColor(opt.value, themeDef) }}
                        >
                          {active && <Check className="size-3 text-surface-0" />}
                        </button>
                      </TooltipTrigger>
                      <TooltipContent>{opt.label}</TooltipContent>
                    </Tooltip>
                  )
                })}
              </div>
              {patternValidation.valid && (
                <span className="text-xs text-muted-foreground tabular-nums">
                  {previewData.totalDraftHits > 0 ? `预览命中 ${previewData.totalDraftHits} 处` : '预览样本未命中'}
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
              <span className="size-2.5 shrink-0 rounded-full" style={{ backgroundColor: resolveHighlightCssColor(rule.color, themeDef) }} />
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

/* ---------- Pi 助手扩展页 ---------- */
function PiExtensionSettingsPane() {
  const { status, loadStatusAndConfig, saveConfig } = usePiStore(
    useShallow((s) => ({ status: s.status, loadStatusAndConfig: s.loadStatusAndConfig, saveConfig: s.saveConfig }))
  )
  const [piCliPath, setPiCliPath] = useState('')
  const [piModel, setPiModel] = useState('default')
  const [piThinking, setPiThinking] = useState('medium')
  const [piAllowWrites, setPiAllowWrites] = useState(false)
  const [piEnvRows, setPiEnvRows] = useState<DraftEnvRow[]>([])
  const [newEnvKey, setNewEnvKey] = useState('')
  const [newEnvVal, setNewEnvVal] = useState('')
  const [savingPi, setSavingPi] = useState(false)
  const [skillsModalOpen, setSkillsModalOpen] = useState(false)
  const [enabledSkillsCount, setEnabledSkillsCount] = useState<number | null>(null)

  const refreshSkillsCount = useCallback(() => {
    void backendApi
      .listPiSkills()
      .then((list) => setEnabledSkillsCount(list.filter((item) => item.enabled).length))
      .catch(() => {})
  }, [])

  useEffect(() => {
    refreshSkillsCount()
    void loadStatusAndConfig()
      .then(() => {
        const cfg = usePiStore.getState().config
        if (!cfg) return
        setPiCliPath(cfg.cliPath || '')
        setPiModel(cfg.model || 'default')
        setPiThinking(cfg.thinkingLevel || 'medium')
        setPiAllowWrites(Boolean(cfg.allowWrites))
        setPiEnvRows((cfg.env ?? []).map((item) => ({ key: item.key, hasValue: item.hasValue, dirtyValue: '', cleared: false })))
      })
      .catch(() => {})
  }, [loadStatusAndConfig, refreshSkillsCount])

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
      const saved = await saveConfig({
        cliPath: piCliPath.trim(),
        model: piModel.trim() || 'default',
        thinkingLevel: piThinking,
        allowWrites: piAllowWrites,
        env: envMutations
      })
      setPiEnvRows((saved.env ?? []).map((item) => ({ key: item.key, hasValue: item.hasValue, dirtyValue: '', cleared: false })))
      toast.success('已保存 Pi 助手配置')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSavingPi(false)
    }
  }

  return (
    <div className="space-y-6">
      <SectionCard
        title="Pi CLI 运行环境"
        padding="none"
        action={
          <Button size="sm" variant="secondary" onClick={() => void loadStatusAndConfig()}>
            <RefreshCw className="size-3.5" />
            <span>检测环境</span>
          </Button>
        }
      >
        <KeyValueGrid
          bare
          columns={2}
          items={[
            {
              label: '运行状态',
              value: (
                <StatusBadge dot tone={status?.available ? 'success' : 'warning'}>
                  {status?.available ? `${status.source} ${status.version}` : '未检测到'}
                </StatusBadge>
              )
            },
            { label: '可执行路径', value: status?.resolvedPath || status?.error || '等待检测', mono: true, copyValue: status?.resolvedPath || undefined }
          ]}
        />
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
        title="模型与安全"
        padding="none"
        action={
          <Button size="sm" disabled={savingPi} onClick={() => void savePiSettings()}>
            {savingPi ? '保存中' : '保存配置'}
          </Button>
        }
      >
        <SettingRow label="程序路径">
          <Input value={piCliPath} onChange={(e) => setPiCliPath(e.target.value)} placeholder="留空自动探测" className={cn(SETTING_CONTROL_WIDTH.text, 'font-mono')} />
        </SettingRow>
        <SettingRow label="默认模型">
          <Input value={piModel} onChange={(e) => setPiModel(e.target.value)} placeholder="default" className={cn(SETTING_CONTROL_WIDTH.text, 'font-mono')} />
        </SettingRow>
        <SettingRow label="思考深度">
          <Select value={piThinking} onValueChange={setPiThinking}>
            <SelectTrigger className={SETTING_CONTROL_WIDTH.select}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="off">关闭</SelectItem>
              <SelectItem value="low">低</SelectItem>
              <SelectItem value="medium">中</SelectItem>
              <SelectItem value="high">高</SelectItem>
            </SelectContent>
          </Select>
        </SettingRow>
        <SettingRow label="允许写入运维命令">
          <Switch checked={piAllowWrites} onCheckedChange={setPiAllowWrites} />
        </SettingRow>
        <SettingRow label="环境变量" wide>
          <div className="space-y-2">
            {piEnvRows.map((row, idx) => (
              <div key={row.key} className="flex items-center gap-2">
                <code className="flex h-7 w-40 shrink-0 items-center truncate rounded-md bg-surface-1 px-2 font-mono text-sm text-foreground">
                  {row.key}
                </code>
                <Input
                  type="password"
                  value={row.cleared ? '' : row.dirtyValue}
                  placeholder={row.cleared ? '待清除' : row.hasValue ? '••••••••（留空不变）' : '输入变量值'}
                  onChange={(e) => {
                    const val = e.target.value
                    setPiEnvRows((prev) => prev.map((r, i) => (i === idx ? { ...r, dirtyValue: val, cleared: false } : r)))
                  }}
                  className="flex-1 font-mono"
                />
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
              </div>
            ))}
            <div className="flex items-center gap-2">
              <Input value={newEnvKey} onChange={(e) => setNewEnvKey(e.target.value)} placeholder="变量名" className="w-40 font-mono" />
              <Input type="password" value={newEnvVal} onChange={(e) => setNewEnvVal(e.target.value)} placeholder="变量值" className="flex-1 font-mono" />
              <Button size="md" variant="secondary" onClick={addEnvRow}>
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
  render: (highlightQuery: string) => ReactNode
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
  sw('terminal-inline-ghost', 'terminal-interaction', 'terminalInlineGhost', '输入时显示历史联想', ['行内联想', '命令联想', '历史联想', '自动补全', '幽灵提示', 'ghost', 'autocomplete']),
  sw('terminal-copy-on-select', 'terminal-interaction', 'copyOnSelect', '选中即复制', ['选中复制', '复制', '划词', 'copy']),
  sw('terminal-cursor-blink', 'terminal-interaction', 'terminalCursorBlink', '光标闪烁', ['光标闪烁', '闪烁', 'blink']),
  sw('ssh-compression', 'ssh-defaults', 'defaultHostCompression', '默认启用 SSH 压缩', ['压缩', '传输压缩', '低带宽', 'compression', 'ssh']),
  sw('ssh-follow-cwd', 'ssh-defaults', 'defaultHostFollowCwd', '文件树跟随终端目录', ['跟随目录', 'cwd', '同步目录', 'cd']),
  sw('ssh-open-files', 'ssh-defaults', 'defaultHostOpenFiles', '连接后默认打开文件栏', ['文件栏', 'sftp', '默认打开', 'openFiles']),
  sw('ssh-open-monitor', 'ssh-defaults', 'defaultHostOpenMonitor', '连接后默认打开监控栏', ['监控栏', '系统监控', '默认打开', 'openMonitor']),
  sw('files-show-hidden', 'files-tree', 'sftpShowHidden', '显示隐藏文件', ['隐藏文件', '点文件', 'dotfiles', '.env', '.bashrc', 'sftpShowHidden']),
  sw('editor-word-wrap', 'files-editor', 'editorWordWrap', '自动换行', ['自动换行', '折行', 'wordWrap', '编辑器']),
  sw('editor-backup', 'files-editor', 'editorBackupBeforeSave', '保存前备份为 .bak', ['备份', 'bak', '副本', '安全保存', 'backup']),
  sw('hosts-metrics', 'hosts-list', 'showHostMetrics', '实时采集主机资源', ['实时资源', 'cpu', '内存', '监控', '采集', 'showHostMetrics']),
  sw('hosts-privacy', 'hosts-list', 'privacyMask', '隐藏主机地址与端口', ['隐私打码', '打码', '隐藏ip', '录屏', '演示', 'privacyMask'])
]

const NUMBER_SPECS: NumberSpec[] = [
  num('terminal-font-size', 'terminal-font', 'fontSize', '字号', 11, 24, ['终端字号', '字号', '字体大小', 'fontSize'], { unit: 'px' }),
  num('terminal-line-height', 'terminal-font', 'terminalLineHeight', '行高', 1, 2, ['行高', '行距', '间距', '行间距', '倍率', 'lineHeight'], { step: 0.05, decimals: 2, unit: '倍' }),
  num('terminal-letter-spacing', 'terminal-font', 'terminalLetterSpacing', '字间距', -2, 6, ['字间距', '字距', '字符间距', 'letterSpacing'], { unit: 'px' }),
  num('terminal-scrollback', 'terminal-font', 'scrollback', '保存行数', 500, 50000, ['保存行数', '回滚', '缓冲区', '历史行数', 'scrollback'], { step: 500, unit: '行' }),
  num('ssh-timeout', 'ssh-defaults', 'defaultHostTimeoutMs', '默认连接超时', 1000, 120000, ['超时', '连接超时', '毫秒', 'ssh', 'timeout'], { step: 1000, unit: 'ms' }),
  num('ssh-keepalive', 'ssh-defaults', 'defaultHostKeepaliveMs', '默认心跳间隔', 0, 300000, ['心跳', '保活', '关闭心跳', 'keepalive', 'ssh'], { step: 1000, unit: 'ms', placeholder: '0 关闭' }),
  num('ssh-keepalive-max', 'ssh-defaults', 'defaultHostKeepaliveMaxCount', '心跳失联断开次数', 1, 30, ['心跳次数', '超时次数', '无响应', 'keepaliveMaxCount'], { unit: '次' }),
  num('files-sidebar-width', 'files-tree', 'sftpSidebarWidth', '左侧文件树默认宽度', 200, 480, ['文件树宽度', '宽度', '侧栏宽度', 'sftpSidebarWidth'], { step: 10, unit: 'px' }),
  num('editor-font-size', 'files-editor', 'editorFontSize', '编辑器字号', 11, 20, ['编辑器字号', '代码字号', 'editorFontSize'], { unit: 'px' }),
  num('editor-max-size', 'files-editor', 'maxEditFileSizeMB', '在线编辑体积上限', 1, 100, ['体积上限', '文件大小', '上限', 'maxEditFileSizeMB'], { unit: 'MB' })
]

const SELECT_SPECS: SelectSpec[] = [
  { id: 'terminal-font-weight', subId: 'terminal-font', groupId: 'terminal', key: 'terminalFontWeight', title: '普通字重', keywords: ['字重', '普通字重', '字体粗细', '非粗体', 'fontWeight'], options: NORMAL_WEIGHT_OPTIONS },
  { id: 'terminal-font-weight-bold', subId: 'terminal-font', groupId: 'terminal', key: 'terminalFontWeightBold', title: '粗体字重', keywords: ['粗体字重', '加粗', '字体粗细', 'fontWeightBold', 'bold'], options: BOLD_WEIGHT_OPTIONS },
  { id: 'terminal-right-click', subId: 'terminal-interaction', groupId: 'terminal', key: 'rightClickAction', title: '右键行为', keywords: ['右键', '粘贴', '菜单', 'rightClick'], options: [{ value: 'menu', label: '弹出右键菜单' }, { value: 'smart', label: '有选区复制，无选区粘贴' }, { value: 'paste', label: '直接粘贴' }] },
  { id: 'terminal-cursor-style', subId: 'terminal-interaction', groupId: 'terminal', key: 'terminalCursorStyle', title: '光标样式', keywords: ['光标', '方块', '竖线', '下划线', 'cursor'], options: [{ value: 'block', label: '实心方块' }, { value: 'bar', label: '竖线' }, { value: 'underline', label: '下划线' }] },
  { id: 'ssh-term-type', subId: 'ssh-defaults', groupId: 'ssh', key: 'defaultHostTermType', title: '默认终端类型', mono: true, keywords: ['term', 'xterm', '终端类型', '环境变量'], options: ['xterm-256color', 'xterm', 'screen-256color', 'tmux-256color', 'vt100'].map((v) => ({ value: v, label: v })) },
  { id: 'ssh-encoding', subId: 'ssh-defaults', groupId: 'ssh', key: 'defaultHostEncoding', title: '默认字符编码', keywords: ['编码', '字符集', 'utf8', 'gbk', '乱码', 'encoding'], options: [{ value: 'utf-8', label: 'UTF-8' }, { value: 'gbk', label: 'GBK' }, { value: 'gb18030', label: 'GB18030' }] }
]

const SEGMENT_SPECS: SegmentSpec[] = [
  { id: 'appearance-density', subId: 'general-appearance', groupId: 'general', key: 'uiDensity', title: '列表行高密度', keywords: ['密度', '行高', '紧凑', '标准', '宽松', 'density'], items: [{ value: 'compact', label: '紧凑' }, { value: 'default', label: '标准' }, { value: 'comfortable', label: '宽松' }] },
  { id: 'files-dock-mode', subId: 'files-tree', groupId: 'files', key: 'sftpDockMode', title: '文件栏停靠位置', keywords: ['停靠位置', '侧边栏', '底部宽表', 'sftpDockMode'], items: [{ value: 'left', label: '左侧边栏' }, { value: 'bottom', label: '底部宽表' }] },
  { id: 'editor-open-mode', subId: 'files-editor', groupId: 'files', key: 'editorOpenMode', title: '文件打开方式', keywords: ['打开方式', '分栏', '弹窗', '在线编辑', 'editorOpenMode'], items: [{ value: 'split', label: '终端分栏' }, { value: 'modal', label: '独立弹窗' }] },
  { id: 'editor-split-layout', subId: 'files-editor', groupId: 'files', key: 'editorSplitLayout', title: '分栏布局位置', keywords: ['分栏位置', '上下分屏', '左右分屏', '布局', 'editorSplitLayout'], items: [{ value: 'top', label: '终端上方' }, { value: 'right', label: '右侧分栏' }] },
  { id: 'editor-tab-size', subId: 'files-editor', groupId: 'files', key: 'editorTabSize', title: '缩进宽度', isNumeric: true, keywords: ['tab', '缩进', '空格', '制表符', 'tabSize'], items: [{ value: '2', label: '2 空格' }, { value: '4', label: '4 空格' }, { value: '8', label: '8 空格' }] }
]

function SettingsDialogInner() {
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

  useEffect(() => {
    setAccentCustomInput(prefs.accentColor)
  }, [prefs.accentColor])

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

  const darkThemes = useMemo(() => ARC_THEMES.filter((t) => t.mode === 'dark'), [])
  const lightThemes = useMemo(() => ARC_THEMES.filter((t) => t.mode === 'light'), [])
  const activeThemeDef = useMemo(() => getThemeDefinition(prefs.theme), [prefs.theme])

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
            const active = prefs.theme === theme.id
            return (
              <button
                key={theme.id}
                type="button"
                onClick={() => void updatePrefs({ theme: theme.id })}
                className={cn(
                  'flex h-9 items-center gap-2 rounded-md px-2.5 text-left transition-[color,background-color,box-shadow,transform] duration-125 ease-[var(--ease-press)] active:scale-[0.985] outline-none focus-visible:ring-2 focus-visible:ring-brand/40',
                  active
                    ? 'bg-selected text-foreground ring-1 ring-brand/65'
                    : 'bg-popover/70 text-muted-foreground hover:bg-hover hover:text-foreground'
                )}
              >
                <span className="flex size-4 shrink-0 overflow-hidden rounded-sm">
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

    const makeEntry = (sp: { id: string; subId: NavSubId; groupId: NavGroupId; title: string; keywords: string[] }, render: SearchableSettingEntry['render']): SearchableSettingEntry => ({
      id: sp.id, subId: sp.subId, groupId: sp.groupId, title: sp.title, keywords: sp.keywords, render
    })

    const dataDrivenEntries: SearchableSettingEntry[] = [
      ...SWITCH_SPECS.map((sp) => makeEntry(sp, (q) => (
        <SettingItemRow key={sp.id} title={sp.title} query={q}>
          <Switch checked={Boolean(prefs[sp.key])} onCheckedChange={(v) => void updatePrefs({ [sp.key]: v } as Partial<AppPrefs>)} />
        </SettingItemRow>
      ))),
      ...NUMBER_SPECS.map((sp) => makeEntry(sp, (q) => (
        <SettingItemRow key={sp.id} title={sp.title} query={q}>
          <PrefsNumberInput value={Number(prefs[sp.key])} min={sp.min} max={sp.max} step={sp.step} decimals={sp.decimals} unit={sp.unit} placeholder={sp.placeholder} onCommit={(v) => void updatePrefs({ [sp.key]: v } as Partial<AppPrefs>)} />
        </SettingItemRow>
      ))),
      ...SELECT_SPECS.map((sp) => makeEntry(sp, (q) => (
        <SettingItemRow key={sp.id} title={sp.title} query={q}>
          <Select value={String(prefs[sp.key])} onValueChange={(v) => void updatePrefs({ [sp.key]: v } as Partial<AppPrefs>)}>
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
        id: 'appearance-accent',
        subId: 'general-appearance',
        groupId: 'general',
        title: '强调色',
        keywords: ['强调色', '品牌色', '主色', '颜色', 'accent', 'color'],
        render: (q) => (
          <div key="accent" className="flex min-h-11 items-center justify-between gap-4 px-4 py-2">
            <div className="w-24 shrink-0 text-base font-medium text-foreground">
              <HighlightText text="强调色" query={q} />
            </div>
            <div className="flex flex-nowrap items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => void updatePrefs({ accentColor: '' })}
                className={cn(
                  'inline-flex h-7 shrink-0 items-center rounded-md px-2.5 text-sm transition-[color,background-color,transform] duration-125 active:scale-[0.985] outline-none focus-visible:ring-2 focus-visible:ring-brand/40',
                  prefs.accentColor === ''
                    ? 'bg-selected font-medium text-foreground ring-1 ring-brand/65'
                    : 'bg-popover/70 text-muted-foreground hover:bg-hover hover:text-foreground'
                )}
              >
                跟随主题
              </button>
              <div className="flex shrink-0 items-center gap-1.5 px-0.5">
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
                            'inline-flex size-5 shrink-0 items-center justify-center rounded-full transition-transform duration-125 outline-none hover:scale-110 active:scale-95 focus-visible:ring-2 focus-visible:ring-brand/45 focus-visible:ring-offset-2 focus-visible:ring-offset-surface-2',
                            active && 'ring-2 ring-foreground/85 ring-offset-2 ring-offset-surface-2'
                          )}
                          style={{ backgroundColor: preset.color }}
                        >
                          {active && <Check className="size-3 text-brand-foreground" />}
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
            <div className="flex shrink-0 items-center gap-2">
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
                onCommit={(v) => void updatePrefs({ uiFontSize: v })}
                className="w-16 text-center"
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
              className="truncate rounded-md bg-terminal px-3 py-2 text-foreground"
              style={{
                fontFamily: prefs.fontFamily,
                fontSize: `${prefs.fontSize}px`,
                fontWeight: prefs.terminalFontWeight,
                lineHeight: prefs.terminalLineHeight,
                letterSpacing: `${prefs.terminalLetterSpacing}px`
              }}
            >
              <span className="text-success" style={{ fontWeight: prefs.terminalFontWeightBold }}>
                ops@prod-01
              </span>
              <span className="text-muted-foreground">:</span>
              <span className="text-info" style={{ fontWeight: prefs.terminalFontWeightBold }}>
                /etc/nginx
              </span>
              <span>$ nginx -t &amp;&amp; echo &quot;0O1lI != ===&quot;</span>
            </div>
          </div>
        )
      },
      {
        id: 'terminal-color-scheme',
        subId: 'terminal-colors',
        groupId: 'terminal',
        title: '终端 ANSI 配色方案',
        keywords: ['终端配色', 'ansi', '调色板', '背景色', '颜色'],
        render: (q) => {
          const term = activeThemeDef.terminal
          const swatches = [
            term.black, term.red, term.green, term.yellow,
            term.blue, term.magenta, term.cyan, term.white,
            term.brightBlack, term.brightRed, term.brightGreen, term.brightYellow,
            term.brightBlue, term.brightMagenta, term.brightCyan, term.brightWhite
          ]
          return (
            <div key="term-colors" className="space-y-3 px-4 py-3">
              <div className="flex items-center justify-between gap-4">
                <div className="flex min-w-0 items-center gap-2">
                  <div className="text-base font-medium text-foreground">
                    <HighlightText text="终端配色" query={q} />
                  </div>
                  <StatusBadge tone="neutral">{activeThemeDef.name}</StatusBadge>
                </div>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    setSearchQuery('')
                    selectSub('general-appearance')
                  }}
                >
                  更换主题
                </Button>
              </div>
              <div className="grid grid-cols-8 gap-1.5 rounded-md bg-terminal p-2">
                {swatches.map((hex, i) => (
                  <div key={i} title={hex} className="h-6 rounded-sm" style={{ backgroundColor: hex }} />
                ))}
              </div>
            </div>
          )
        }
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
      'general-appearance': ['appearance-theme-dark', 'appearance-theme-light', 'appearance-accent', 'appearance-ui-font', 'appearance-ui-size', 'appearance-density'],
      'general-behavior': ['behavior-close-to-tray', 'behavior-reconnect', 'behavior-paste-confirm', 'behavior-snippet-bar'],
      'terminal-font': ['terminal-font-stack', 'terminal-font-weight', 'terminal-font-weight-bold', 'terminal-font-size', 'terminal-line-height', 'terminal-letter-spacing', 'terminal-scrollback'],
      'terminal-interaction': ['terminal-inline-ghost', 'terminal-copy-on-select', 'terminal-right-click', 'terminal-cursor-style', 'terminal-cursor-blink'],
      'terminal-colors': ['terminal-color-scheme'],
      'terminal-highlight': ['terminal-highlight-enabled'],
      'ssh-defaults': ['ssh-timeout', 'ssh-keepalive', 'ssh-keepalive-max', 'ssh-term-type', 'ssh-encoding', 'ssh-compression', 'ssh-follow-cwd', 'ssh-open-files', 'ssh-open-monitor'],
      'files-tree': ['files-show-hidden', 'files-dock-mode', 'files-sidebar-width', 'files-download-dir'],
      'files-editor': ['editor-open-mode', 'editor-split-layout', 'editor-word-wrap', 'editor-tab-size', 'editor-font-size', 'editor-backup', 'editor-max-size'],
      'hosts-list': ['hosts-metrics', 'hosts-privacy', 'hosts-columns'],
      'shortcuts-all': [],
      'ext-mcp': [],
      'ext-pi': [],
      'ext-services': ['ext-services-toggle'],
      'about-version': [],
      'about-data': []
    }
    const orderIdx = new Map<string, number>()
    Object.values(orderMap).flat().forEach((id, i) => orderIdx.set(id, i))
    return [...customEntries, ...dataDrivenEntries].sort((a, b) => (orderIdx.get(a.id) ?? 999) - (orderIdx.get(b.id) ?? 999))
  }, [accentCustomInput, activeThemeDef, darkThemes, handleToggleExtensions, lightThemes, prefs, selectSub, toggleVisibleColumn, uiFontCustomMode, updatePrefs])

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

    const matchedMcp = 'mcp 接入 权限 审批 审计 http stdio token 桥接 规则'.includes(trimmedQuery)
    const matchedPi = 'pi 助手 cli 模型 思考深度 环境变量 ai skills 技能 隔离 手册'.includes(trimmedQuery)
    const matchedAboutVersion = '关于 版本 构建 平台 提交 version build about'.includes(trimmedQuery)
    const matchedAboutData = '数据目录 更新 检查更新 安装包 update data'.includes(trimmedQuery)

    const groupedEntries = new Map<NavSubId, SearchableSettingEntry[]>()
    for (const item of matchedEntries) {
      const list = groupedEntries.get(item.subId) ?? []
      list.push(item)
      groupedEntries.set(item.subId, list)
    }

    const hitSubIds = new Set<NavSubId>(groupedEntries.keys())
    if (matchedShortcutHit) hitSubIds.add('shortcuts-all')
    if (matchedMcp) hitSubIds.add('ext-mcp')
    if (matchedPi) hitSubIds.add('ext-pi')
    if (matchedAboutVersion) hitSubIds.add('about-version')
    if (matchedAboutData) hitSubIds.add('about-data')

    const hitGroupIds = new Set<NavGroupId>()
    for (const subId of hitSubIds) hitGroupIds.add(SUB_TO_GROUP[subId])

    return { groupedEntries, hitSubIds, hitGroupIds, matchedShortcutHit, matchedMcp, matchedPi, matchedAboutVersion, matchedAboutData }
  }, [searchableEntries, trimmedQuery, prefs.keybindings])

  const visibleNavGroups = useMemo(() => {
    if (!isSearching || !searchResults) return NAV_GROUPS
    return NAV_GROUPS.filter((g) => searchResults.hitGroupIds.has(g.id)).map((g) => ({
      ...g,
      children: g.children.filter((c) => searchResults.hitSubIds.has(c.id))
    }))
  }, [isSearching, searchResults])

  const renderSubEntries = (subId: NavSubId) => (
    <SectionCard padding="none">
      {searchableEntries.filter((e) => e.subId === subId).map((item) => item.render(''))}
    </SectionCard>
  )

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
        placeholder="搜索设置"
        aria-label="搜索设置"
        className="pr-7 pl-8"
      />
      {searchQuery && (
        <button
          type="button"
          aria-label="清除搜索"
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
        <div className="px-2 py-4 text-center text-sm text-muted-foreground">无匹配分组</div>
      ) : (
        visibleNavGroups.map((group) => {
          const Icon = group.icon
          const singleChild = group.children.length === 1
          const isGroupActive = SUB_TO_GROUP[activeSub] === group.id
          const isOpen = isSearching ? true : !(collapsedGroups[group.id] ?? false)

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
                <Icon className="size-4 shrink-0" /><span className="truncate">{group.label}</span>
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
                <span className="flex min-w-0 items-center gap-2"><Icon className="size-4 shrink-0" /><span className="truncate font-medium">{group.label}</span></span>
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
                        <span className="truncate">{child.label}</span>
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
      title="应用设置"
      size="lg"
      tabs={[]}
      activeTab={activeSub}
      onTabChange={selectSub}
      navHeader={navHeader}
      navContent={navContent}
      contentClassName={!isSearching && activeSub === 'ext-mcp' ? 'max-w-none' : undefined}
      footerRight={
        <Button variant="secondary" size="lg" onClick={() => setOpen(false)}>
          关闭窗口
        </Button>
      }
    >
      {isSearching && searchResults ? (
        searchResults.hitSubIds.size === 0 ? (
          <div className="py-12 text-center text-base text-muted-foreground">没有匹配的设置</div>
        ) : (
          <div className="space-y-6">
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
              { hit: searchResults.matchedMcp, title: '扩展 / MCP', label: 'MCP 服务与权限管理', sub: 'ext-mcp' as const },
              { hit: searchResults.matchedPi, title: '扩展 / Pi 助手', label: 'Pi CLI、模型与环境变量', sub: 'ext-pi' as const }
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
