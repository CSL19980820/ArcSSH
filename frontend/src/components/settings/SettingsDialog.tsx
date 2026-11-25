import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { Bot, Check, Palette, Plus, RefreshCw, Shield, Terminal, Trash2 } from 'lucide-react'
import { McpSettingsPanel } from '@/components/mcp/McpSettingsPanel'
import {
  ACCENT_PRESETS,
  ARC_THEMES,
  MONO_FONT_PRESETS,
  UI_FONT_PRESETS
} from '@/lib/themes'
import { cn } from '@/lib/utils'
import { useHostsStore } from '@/stores/hostsStore'
import { usePiStore } from '@/stores/piStore'
import { useUiStore, type SettingsTab } from '@/stores/uiStore'
import type { AppPrefs, PiEnvMutation } from '@/types/arcssh'
import { TabbedModal, type TabbedModalTab } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { SegmentedTabs } from '@/components/ui/segmented-tabs'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { StatusBadge } from '@/components/ui/status-badge'
import { FormField, SectionCard, SettingRow } from '@/components/ui/surface'
import { Switch } from '@/components/ui/switch'

interface DraftEnvRow {
  key: string
  hasValue: boolean
  dirtyValue: string
  cleared: boolean
}

const SETTINGS_TABS: TabbedModalTab<SettingsTab>[] = [
  { id: 'appearance', label: '外观与主题', icon: Palette },
  { id: 'terminal', label: '终端与编辑', icon: Terminal },
  { id: 'mcp', label: 'MCP 服务与安全', icon: Shield },
  { id: 'pi', label: 'Pi Agent', icon: Bot }
]

const DENSITY_OPTIONS: Array<{ value: AppPrefs['uiDensity']; label: string }> = [
  { value: 'compact', label: '紧凑' },
  { value: 'default', label: '标准' },
  { value: 'comfortable', label: '宽松' }
]

/**
 * 工作区、外观、MCP 与 Pi Agent 统一设置中心
 */
export function SettingsDialog() {
  const hostsStore = useHostsStore()
  const piStore = usePiStore()
  const open = useUiStore((s) => s.settingsModalOpen)
  const setOpen = useUiStore((s) => s.setSettingsModalOpen)
  const activeTab = useUiStore((s) => s.settingsTab)
  const setActiveTab = useUiStore((s) => s.setSettingsTab)

  const [themeDraft, setThemeDraft] = useState('obsidian')
  const [accentDraft, setAccentDraft] = useState('')
  const [uiFontFamilyDraft, setUiFontFamilyDraft] = useState(UI_FONT_PRESETS[0].value)
  const [uiFontSizeDraft, setUiFontSizeDraft] = useState(13)
  const [uiDensityDraft, setUiDensityDraft] = useState<AppPrefs['uiDensity']>('compact')

  const [fontSizeDraft, setFontSizeDraft] = useState(14)
  const [fontFamilyDraft, setFontFamilyDraft] = useState(MONO_FONT_PRESETS[0].value)
  const [lineHeightDraft, setLineHeightDraft] = useState(1.25)
  const [cursorStyleDraft, setCursorStyleDraft] =
    useState<AppPrefs['terminalCursorStyle']>('block')
  const [scrollbackDraft, setScrollbackDraft] = useState(3000)
  const [maxEditMBDraft, setMaxEditMBDraft] = useState(5)

  const [piCliPath, setPiCliPath] = useState('')
  const [piModel, setPiModel] = useState('default')
  const [piThinking, setPiThinking] = useState('medium')
  const [piAllowWrites, setPiAllowWrites] = useState(false)
  const [piEnvRows, setPiEnvRows] = useState<DraftEnvRow[]>([])
  const [newEnvKey, setNewEnvKey] = useState('')
  const [newEnvVal, setNewEnvVal] = useState('')
  const [savingPi, setSavingPi] = useState(false)

  useEffect(() => {
    if (!open) return
    const p = hostsStore.prefs
    setThemeDraft(p.theme || 'obsidian')
    setAccentDraft(p.accentColor || '')
    setUiFontFamilyDraft(p.uiFontFamily || UI_FONT_PRESETS[0].value)
    setUiFontSizeDraft(p.uiFontSize || 13)
    setUiDensityDraft(p.uiDensity || 'compact')
    setFontSizeDraft(p.fontSize || 14)
    setFontFamilyDraft(p.fontFamily || MONO_FONT_PRESETS[0].value)
    setLineHeightDraft(p.terminalLineHeight || 1.25)
    setCursorStyleDraft(p.terminalCursorStyle || 'block')
    setScrollbackDraft(p.scrollback || 3000)
    setMaxEditMBDraft(p.maxEditFileSizeMB || 5)

    void piStore
      .loadStatusAndConfig()
      .then(() => {
        const cfg = usePiStore.getState().config
        if (!cfg) return
        setPiCliPath(cfg.cliPath || '')
        setPiModel(cfg.model || 'default')
        setPiThinking(cfg.thinkingLevel || 'medium')
        setPiAllowWrites(Boolean(cfg.allowWrites))
        setPiEnvRows(
          (cfg.env ?? []).map((item) => ({
            key: item.key,
            hasValue: item.hasValue,
            dirtyValue: '',
            cleared: false
          }))
        )
      })
      .catch(() => {})
  }, [open])

  const saveAppearancePrefs = async (patch?: Partial<AppPrefs>, silent = false) => {
    const nextPatch: Partial<AppPrefs> = {
      theme: themeDraft,
      accentColor: accentDraft.trim(),
      uiFontFamily: uiFontFamilyDraft.trim() || UI_FONT_PRESETS[0].value,
      uiFontSize: Math.min(18, Math.max(11, uiFontSizeDraft || 13)),
      uiDensity: uiDensityDraft,
      ...patch
    }
    await hostsStore.updatePrefs(nextPatch)
    if (!silent) toast.success('外观与全局排版设置已保存')
  }

  const saveTerminalPrefs = async () => {
    await hostsStore.updatePrefs({
      fontSize: Math.min(24, Math.max(11, fontSizeDraft || 14)),
      fontFamily: fontFamilyDraft.trim() || MONO_FONT_PRESETS[0].value,
      terminalLineHeight: Math.min(1.8, Math.max(1.0, Number(lineHeightDraft) || 1.25)),
      terminalCursorStyle: cursorStyleDraft,
      scrollback: Math.min(50000, Math.max(500, scrollbackDraft || 3000)),
      maxEditFileSizeMB: Math.min(100, Math.max(1, maxEditMBDraft || 5))
    })
    toast.success('终端与编辑器设置已应用')
  }

  const addEnvRow = () => {
    const k = newEnvKey.trim()
    if (!k) {
      toast.warning('请输入环境变量名称，如 OPENAI_API_KEY')
      return
    }
    if (piEnvRows.some((r) => r.key.toUpperCase() === k.toUpperCase())) {
      toast.warning(`变量 ${k} 已存在，请直接修改其值`)
      return
    }
    setPiEnvRows([
      ...piEnvRows,
      { key: k, hasValue: false, dirtyValue: newEnvVal, cleared: false }
    ])
    setNewEnvKey('')
    setNewEnvVal('')
  }

  const savePiSettings = async () => {
    setSavingPi(true)
    try {
      const envMutations: PiEnvMutation[] = []
      for (const row of piEnvRows) {
        if (row.cleared) {
          envMutations.push({ key: row.key, action: 'clear' })
        } else if (row.dirtyValue !== '') {
          envMutations.push({ key: row.key, action: 'set', value: row.dirtyValue })
        } else if (row.hasValue) {
          envMutations.push({ key: row.key, action: 'keep' })
        }
      }
      if (newEnvKey.trim() && newEnvVal.trim()) {
        envMutations.push({
          key: newEnvKey.trim(),
          action: 'set',
          value: newEnvVal.trim()
        })
        setNewEnvKey('')
        setNewEnvVal('')
      }

      const saved = await piStore.saveConfig({
        cliPath: piCliPath.trim(),
        model: piModel.trim() || 'default',
        thinkingLevel: piThinking,
        allowWrites: piAllowWrites,
        env: envMutations
      })
      setPiEnvRows(
        (saved.env ?? []).map((item) => ({
          key: item.key,
          hasValue: item.hasValue,
          dirtyValue: '',
          cleared: false
        }))
      )
      toast.success('Pi Agent 配置已加密保存')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSavingPi(false)
    }
  }

  const footerLeft = (
    <span className="text-[11px] text-muted-foreground">
      {activeTab === 'appearance'
        ? '主题与字号点击预设即时生效，自定义栈请点击右侧保存'
        : activeTab === 'mcp'
          ? '权限与规则切换后即时落盘生效'
          : activeTab === 'pi'
            ? '密钥经 Windows DPAPI 本机加密存储'
            : '终端与编辑器限制保存后立即同步到会话'}
    </span>
  )

  const footerRight = (
    <>
      <Button variant="outline" onClick={() => setOpen(false)}>
        关闭
      </Button>
      {activeTab === 'appearance' && (
        <Button onClick={() => void saveAppearancePrefs()}>保存外观设置</Button>
      )}
      {activeTab === 'terminal' && (
        <Button onClick={() => void saveTerminalPrefs()}>保存终端与编辑设置</Button>
      )}
      {activeTab === 'pi' && (
        <Button disabled={savingPi} onClick={() => void savePiSettings()}>
          {savingPi ? '保存中...' : '保存 Pi 配置'}
        </Button>
      )}
    </>
  )

  return (
    <TabbedModal
      open={open}
      onOpenChange={setOpen}
      title="工作区、外观与安全设置"
      size="lg"
      tabs={SETTINGS_TABS}
      activeTab={activeTab}
      onTabChange={setActiveTab}
      footerLeft={footerLeft}
      footerRight={footerRight}
    >
      {activeTab === 'appearance' && (
        <div className="space-y-4 text-xs">
          <SectionCard
            title="配色主题"
            description="点击即可实时预览并保存，涵盖 8 套深色与 2 套浅色主题"
            padding="compact"
          >
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              {ARC_THEMES.map((theme) => {
                const active = themeDraft === theme.id
                return (
                  <button
                    key={theme.id}
                    type="button"
                    onClick={() => {
                      setThemeDraft(theme.id)
                      void saveAppearancePrefs({ theme: theme.id }, true)
                    }}
                    className={cn(
                      'flex items-center gap-2.5 rounded-lg border p-2 text-left transition-[color,background-color,border-color,box-shadow,transform] duration-150 outline-none focus-visible:ring-2 focus-visible:ring-ring/40 active:scale-[0.985]',
                      active
                        ? 'border-primary bg-primary/10 ring-1 ring-primary/30 shadow-xs'
                        : 'border-border/75 bg-background/55 hover:border-border hover:bg-accent/55'
                    )}
                  >
                    <div className="flex h-8 w-10 shrink-0 flex-col overflow-hidden rounded border border-border/80">
                      <div
                        className="h-3 w-full"
                        style={{ backgroundColor: theme.previewColors[0] }}
                      />
                      <div className="flex flex-1">
                        <div
                          className="flex-1"
                          style={{ backgroundColor: theme.previewColors[1] }}
                        />
                        <div
                          className="w-3"
                          style={{ backgroundColor: theme.previewColors[2] }}
                        />
                      </div>
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-1">
                        <span className="truncate font-medium text-foreground">
                          {theme.name}
                        </span>
                        {active && <Check className="size-3.5 shrink-0 text-primary" />}
                      </div>
                      <div className="truncate text-[10.5px] text-muted-foreground">
                        {theme.subtitle}
                      </div>
                    </div>
                  </button>
                )
              })}
            </div>
          </SectionCard>

          <SectionCard
            title="强调色覆盖"
            description="控制主按钮、选中焦点与终端光标颜色，自动计算可读前景文字"
            action={
              accentDraft ? (
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => {
                    setAccentDraft('')
                    void saveAppearancePrefs({ accentColor: '' }, true)
                  }}
                >
                  恢复主题默认
                </Button>
              ) : null
            }
            padding="compact"
          >
            <div className="flex flex-wrap items-center gap-2">
              {ACCENT_PRESETS.map((preset) => {
                const active = accentDraft.toLowerCase() === preset.color.toLowerCase()
                return (
                  <button
                    key={preset.label}
                    type="button"
                    onClick={() => {
                      setAccentDraft(preset.color)
                      void saveAppearancePrefs({ accentColor: preset.color }, true)
                    }}
                    className={cn(
                      'inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-xs transition-colors active:scale-[0.98]',
                      active
                        ? 'border-primary bg-primary/14 font-medium text-foreground shadow-xs'
                        : 'border-[var(--control-border)] bg-[var(--control-bg)] text-muted-foreground hover:text-foreground'
                    )}
                  >
                    {preset.color && (
                      <span
                        className="size-3 rounded-full border border-black/20"
                        style={{ backgroundColor: preset.color }}
                      />
                    )}
                    <span>{preset.label}</span>
                  </button>
                )
              })}
              <Input
                value={accentDraft}
                onChange={(e) => setAccentDraft(e.target.value)}
                placeholder="#22c55e"
                className="ml-auto h-7 w-24 font-mono text-xs"
              />
            </div>
          </SectionCard>

          <SectionCard title="全局排版与界面密度" divided>
            <SettingRow
              label="界面字体栈"
              description="选择系统预设或输入自定义无衬线字体家族"
              align="start"
            >
              <div className="w-full max-w-xs space-y-2">
                <Select
                  value={
                    UI_FONT_PRESETS.some((p) => p.value === uiFontFamilyDraft)
                      ? uiFontFamilyDraft
                      : '__custom'
                  }
                  onValueChange={(v) => {
                    if (v !== '__custom') setUiFontFamilyDraft(v)
                  }}
                >
                  <SelectTrigger className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {UI_FONT_PRESETS.map((p) => (
                      <SelectItem key={p.label} value={p.value}>
                        {p.label}
                      </SelectItem>
                    ))}
                    <SelectItem value="__custom">自定义字体栈</SelectItem>
                  </SelectContent>
                </Select>
                <Input
                  value={uiFontFamilyDraft}
                  onChange={(e) => setUiFontFamilyDraft(e.target.value)}
                  className="h-7 font-mono text-[11px]"
                />
              </div>
            </SettingRow>

            <SettingRow label="界面字号" description="基准缩放范围 11–18 px">
              <div className="flex items-center gap-1.5">
                {[12, 13, 14, 15].map((sz) => (
                  <Button
                    key={sz}
                    type="button"
                    size="xs"
                    variant={uiFontSizeDraft === sz ? 'default' : 'outline'}
                    onClick={() => {
                      setUiFontSizeDraft(sz)
                      void saveAppearancePrefs({ uiFontSize: sz }, true)
                    }}
                  >
                    {sz}px
                  </Button>
                ))}
                <Input
                  type="number"
                  min={11}
                  max={18}
                  value={uiFontSizeDraft}
                  onChange={(e) => setUiFontSizeDraft(Number(e.target.value) || 13)}
                  className="h-7 w-16 text-right tabular-nums"
                />
              </div>
            </SettingRow>

            <SettingRow label="列表行高密度" description="控制主机列表与文件树单行高度">
              <SegmentedTabs
                size="sm"
                items={DENSITY_OPTIONS}
                value={uiDensityDraft}
                onChange={(val) => {
                  setUiDensityDraft(val)
                  void saveAppearancePrefs({ uiDensity: val }, true)
                }}
              />
            </SettingRow>
          </SectionCard>
        </div>
      )}

      {activeTab === 'terminal' && (
        <div className="space-y-4 text-xs">
          <SectionCard title="终端字体与渲染" divided>
            <SettingRow
              label="等宽字体栈"
              description="同时应用于 SSH 交互终端与 CodeMirror 在线编辑器"
              align="start"
            >
              <div className="w-full max-w-xs space-y-2">
                <Select
                  value={
                    MONO_FONT_PRESETS.some((p) => p.value === fontFamilyDraft)
                      ? fontFamilyDraft
                      : '__custom'
                  }
                  onValueChange={(v) => {
                    if (v !== '__custom') setFontFamilyDraft(v)
                  }}
                >
                  <SelectTrigger className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {MONO_FONT_PRESETS.map((p) => (
                      <SelectItem key={p.label} value={p.value}>
                        {p.label}
                      </SelectItem>
                    ))}
                    <SelectItem value="__custom">自定义等宽字体</SelectItem>
                  </SelectContent>
                </Select>
                <Input
                  value={fontFamilyDraft}
                  onChange={(e) => setFontFamilyDraft(e.target.value)}
                  className="h-7 font-mono text-[11px]"
                />
              </div>
            </SettingRow>

            <SettingRow label="终端字体大小" description="默认 14 px，可调范围 11–24 px">
              <Input
                type="number"
                min={11}
                max={24}
                value={fontSizeDraft}
                onChange={(e) => setFontSizeDraft(Number(e.target.value) || 14)}
                className="w-28 text-right font-mono tabular-nums"
              />
            </SettingRow>

            <SettingRow label="终端行高" description="推荐 1.2–1.35，可调范围 1.0–1.8">
              <Input
                type="number"
                step={0.05}
                min={1}
                max={1.8}
                value={lineHeightDraft}
                onChange={(e) => setLineHeightDraft(Number(e.target.value) || 1.25)}
                className="w-28 text-right font-mono tabular-nums"
              />
            </SettingRow>

            <SettingRow label="光标样式">
              <Select
                value={cursorStyleDraft}
                onValueChange={(v) =>
                  setCursorStyleDraft(v as AppPrefs['terminalCursorStyle'])
                }
              >
                <SelectTrigger className="w-48">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="block">实心方块 (Block)</SelectItem>
                  <SelectItem value="bar">竖线 (Bar)</SelectItem>
                  <SelectItem value="underline">下划线 (Underline)</SelectItem>
                </SelectContent>
              </Select>
            </SettingRow>

            <SettingRow label="回滚缓冲区行数" description="建议 2000–5000 行以控制单终端内存">
              <Input
                type="number"
                min={500}
                max={50000}
                step={500}
                value={scrollbackDraft}
                onChange={(e) => setScrollbackDraft(Number(e.target.value) || 3000)}
                className="w-28 text-right font-mono tabular-nums"
              />
            </SettingRow>
          </SectionCard>

          <SectionCard title="SFTP 在线编辑器" divided>
            <SettingRow
              label="可编辑文件体积上限 (MB)"
              description="支持任意文本与配置文件在线高亮编辑；打开前校验大小以防误打开超大日志（默认 5 MB，范围 1–100 MB）"
              labelWidth="lg"
            >
              <Input
                type="number"
                min={1}
                max={100}
                value={maxEditMBDraft}
                onChange={(e) => setMaxEditMBDraft(Number(e.target.value) || 5)}
                className="w-24 text-right font-mono tabular-nums"
              />
            </SettingRow>
          </SectionCard>
        </div>
      )}

      {activeTab === 'mcp' && <McpSettingsPanel />}

      {activeTab === 'pi' && (
        <div className="space-y-4 text-xs">
          <SectionCard
            title="Pi CLI 运行时探测"
            action={
              <div className="flex items-center gap-2">
                <StatusBadge
                  dot
                  tone={piStore.status?.available ? 'success' : 'warning'}
                >
                  {piStore.status?.available
                    ? `可用 (${piStore.status.source} ${piStore.status.version})`
                    : '未找到可执行文件'}
                </StatusBadge>
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => void piStore.loadStatusAndConfig()}
                >
                  <RefreshCw className="size-3" />
                  <span>重新检测</span>
                </Button>
              </div>
            }
            padding="compact"
          >
            <div
              className="truncate rounded-md border border-border/70 bg-terminal px-2.5 py-1.5 font-mono text-[11px] text-muted-foreground"
              title={piStore.status?.resolvedPath || piStore.status?.error}
            >
              {piStore.status?.resolvedPath || piStore.status?.error || '等待检测'}
            </div>
          </SectionCard>

          <SectionCard title="执行模型与安全护栏" padding="compact">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <FormField
                label="自定义 Pi CLI 路径"
                hint="留空则优先使用内置运行时或系统 PATH"
                className="sm:col-span-2"
              >
                <Input
                  value={piCliPath}
                  onChange={(e) => setPiCliPath(e.target.value)}
                  placeholder="例如 C:\Users\...\pi.cmd 或 dist\cli.js"
                  className="font-mono"
                />
              </FormField>
              <FormField label="默认模型 ID">
                <Input
                  value={piModel}
                  onChange={(e) => setPiModel(e.target.value)}
                  placeholder="default"
                  className="font-mono"
                />
              </FormField>
              <FormField label="默认思考深度">
                <Select value={piThinking} onValueChange={setPiThinking}>
                  <SelectTrigger className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="off">off</SelectItem>
                    <SelectItem value="low">low</SelectItem>
                    <SelectItem value="medium">medium</SelectItem>
                    <SelectItem value="high">high</SelectItem>
                  </SelectContent>
                </Select>
              </FormField>
            </div>
            <label className="mt-3 flex cursor-pointer items-center justify-between gap-3 rounded-lg border border-border/70 bg-background/50 px-3 py-2.5">
              <div>
                <div className="font-medium text-foreground">允许 Pi 执行写操作与运维命令</div>
                <div className="mt-0.5 text-[11px] text-muted-foreground">
                  关闭时即使全局 MCP 策略允许写入，Pi 会话也将强制上限为只读（高危操作仍需桌面审核）
                </div>
              </div>
              <Switch checked={piAllowWrites} onCheckedChange={setPiAllowWrites} />
            </label>
          </SectionCard>

          <SectionCard
            title="模型与代理环境变量"
            description="使用 Windows DPAPI 本机加密存储，仅传给 Pi 进程，绝不透传给 arcssh-mcp.exe 或远端 SSH"
            padding="compact"
          >
            <div className="space-y-2.5">
              {piEnvRows.length > 0 && (
                <div className="space-y-1.5">
                  {piEnvRows.map((row, idx) => (
                    <div key={row.key} className="flex items-center gap-2">
                      <code className="w-44 shrink-0 truncate rounded border border-border/70 bg-muted/70 px-2 py-1 font-mono text-[11px]">
                        {row.key}
                      </code>
                      <Input
                        type="password"
                        value={row.cleared ? '' : row.dirtyValue}
                        placeholder={
                          row.cleared
                            ? '已标记清除（保存生效）'
                            : row.hasValue
                              ? '••••••••（留空保持不变）'
                              : '输入新值'
                        }
                        onChange={(e) => {
                          const val = e.target.value
                          setPiEnvRows((prev) =>
                            prev.map((r, i) =>
                              i === idx ? { ...r, dirtyValue: val, cleared: false } : r
                            )
                          )
                        }}
                        className="h-7 flex-1 font-mono"
                      />
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        className="text-destructive/80 hover:text-destructive"
                        title="清除变量"
                        onClick={() =>
                          setPiEnvRows((prev) =>
                            prev.map((r, i) =>
                              i === idx ? { ...r, dirtyValue: '', cleared: true } : r
                            )
                          )
                        }
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                    </div>
                  ))}
                </div>
              )}

              <div className="flex items-center gap-2">
                <Input
                  value={newEnvKey}
                  onChange={(e) => setNewEnvKey(e.target.value)}
                  placeholder="变量名，如 OPENAI_API_KEY"
                  className="h-7 w-44 font-mono"
                />
                <Input
                  type="password"
                  value={newEnvVal}
                  onChange={(e) => setNewEnvVal(e.target.value)}
                  placeholder="密钥或代理值"
                  className="h-7 flex-1 font-mono"
                />
                <Button size="sm" variant="secondary" className="h-7" onClick={addEnvRow}>
                  <Plus className="size-3.5" />
                  <span>添加</span>
                </Button>
              </div>
            </div>
          </SectionCard>
        </div>
      )}
    </TabbedModal>
  )
}
