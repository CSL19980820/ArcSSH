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
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'

interface DraftEnvRow {
  key: string
  hasValue: boolean
  dirtyValue: string
  cleared: boolean
}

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

  const tabs: Array<{ key: SettingsTab; label: string; icon: typeof Palette }> = [
    { key: 'appearance', label: '外观与主题', icon: Palette },
    { key: 'terminal', label: '终端与编辑', icon: Terminal },
    { key: 'mcp', label: 'MCP 服务与安全', icon: Shield },
    { key: 'pi', label: 'Pi Agent', icon: Bot }
  ]

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="sm:max-w-4xl max-h-[88vh] flex flex-col">
        <DialogHeader>
          <DialogTitle>工作区、外观与安全设置</DialogTitle>
        </DialogHeader>

        <div className="flex min-h-[440px] flex-1 gap-4 overflow-hidden pt-1">
          {/* Left Settings Nav */}
          <nav className="w-44 shrink-0 space-y-1 border-r pr-3">
            {tabs.map((tab) => {
              const Icon = tab.icon
              const active = activeTab === tab.key
              return (
                <button
                  key={tab.key}
                  type="button"
                  onClick={() => setActiveTab(tab.key)}
                  className={cn(
                    'flex w-full items-center gap-2 rounded-md px-3 py-2 text-xs transition-colors',
                    active
                      ? 'bg-primary/15 text-primary font-medium border border-primary/40'
                      : 'text-muted-foreground hover:bg-accent hover:text-foreground'
                  )}
                >
                  <Icon className="size-4" />
                  <span>{tab.label}</span>
                </button>
              )
            })}
          </nav>

          {/* Right Panel */}
          <div className="min-w-0 flex-1 overflow-y-auto pr-1">
            {activeTab === 'appearance' && (
              <div className="space-y-4 text-xs">
                {/* Theme Grid */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="font-medium text-foreground">配色主题（点击即时预览并保存）</span>
                    <span className="text-[11px] text-muted-foreground">8 套深色 · 2 套浅色</span>
                  </div>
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
                            'flex items-center gap-2.5 rounded-lg border p-2.5 text-left transition-all',
                            active
                              ? 'border-primary bg-primary/10 ring-1 ring-primary/40'
                              : 'border-border bg-card/60 hover:bg-accent/60'
                          )}
                        >
                          <div className="flex h-8 w-10 shrink-0 flex-col overflow-hidden rounded border">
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
                </div>

                {/* Custom Accent Color */}
                <div className="rounded-lg border bg-card/60 p-3.5 space-y-2.5">
                  <div className="flex items-center justify-between">
                    <div>
                      <div className="font-medium text-foreground">强调色覆盖</div>
                      <div className="text-[11px] text-muted-foreground">
                        控制主按钮、选中框与终端光标色；文字对比度自动适配
                      </div>
                    </div>
                    {accentDraft && (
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
                    )}
                  </div>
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
                            'inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-xs transition-colors',
                            active
                              ? 'border-primary bg-primary/15 font-medium text-foreground'
                              : 'border-border bg-background/60 text-muted-foreground hover:text-foreground'
                          )}
                        >
                          {preset.color ? (
                            <span
                              className="size-3 rounded-full border border-black/20"
                              style={{ backgroundColor: preset.color }}
                            />
                          ) : null}
                          <span>{preset.label}</span>
                        </button>
                      )
                    })}
                    <div className="flex items-center gap-1.5 ml-auto">
                      <Input
                        value={accentDraft}
                        onChange={(e) => setAccentDraft(e.target.value)}
                        placeholder="#22c55e"
                        className="h-7 w-24 font-mono text-xs"
                      />
                    </div>
                  </div>
                </div>

                {/* Global Typography & Density */}
                <div className="grid grid-cols-1 gap-3 rounded-lg border bg-card/60 p-3.5 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label>全局界面字体</Label>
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
                      <SelectTrigger className="h-8 text-xs">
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

                  <div className="space-y-3">
                    <div className="space-y-1.5">
                      <Label>全局界面字号（11 – 18 px）</Label>
                      <div className="flex items-center gap-2">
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
                          className="h-7 w-16 text-xs tabular-nums"
                        />
                      </div>
                    </div>

                    <div className="space-y-1.5">
                      <Label>布局信息密度</Label>
                      <div className="flex items-center gap-1.5">
                        {(
                          [
                            ['compact', '紧凑'],
                            ['default', '标准'],
                            ['comfortable', '宽松']
                          ] as const
                        ).map(([val, label]) => (
                          <Button
                            key={val}
                            type="button"
                            size="xs"
                            variant={uiDensityDraft === val ? 'default' : 'outline'}
                            onClick={() => {
                              setUiDensityDraft(val)
                              void saveAppearancePrefs({ uiDensity: val }, true)
                            }}
                          >
                            {label}
                          </Button>
                        ))}
                      </div>
                    </div>
                  </div>
                </div>

                <div className="flex justify-end">
                  <Button onClick={() => void saveAppearancePrefs()}>应用并保存外观设置</Button>
                </div>
              </div>
            )}

            {activeTab === 'terminal' && (
              <div className="space-y-4 text-xs">
                <div className="grid grid-cols-2 gap-3 rounded-lg border bg-card/60 p-4">
                  <div className="col-span-2 space-y-1.5">
                    <Label>终端 / 代码编辑器等宽字体</Label>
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
                      <SelectTrigger className="h-8 text-xs">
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
                      className="font-mono text-xs"
                    />
                  </div>

                  <div className="space-y-1.5">
                    <Label>终端字体大小 (px)</Label>
                    <Input
                      type="number"
                      min={11}
                      max={24}
                      value={fontSizeDraft}
                      onChange={(e) => setFontSizeDraft(Number(e.target.value) || 14)}
                    />
                  </div>

                  <div className="space-y-1.5">
                    <Label>终端行高 (1.0 – 1.8)</Label>
                    <Input
                      type="number"
                      step={0.05}
                      min={1}
                      max={1.8}
                      value={lineHeightDraft}
                      onChange={(e) => setLineHeightDraft(Number(e.target.value) || 1.25)}
                    />
                  </div>

                  <div className="space-y-1.5">
                    <Label>终端光标样式</Label>
                    <Select
                      value={cursorStyleDraft}
                      onValueChange={(v) =>
                        setCursorStyleDraft(v as AppPrefs['terminalCursorStyle'])
                      }
                    >
                      <SelectTrigger className="h-8 text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="block">实心方块 (Block)</SelectItem>
                        <SelectItem value="bar">竖线 (Bar)</SelectItem>
                        <SelectItem value="underline">下划线 (Underline)</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="space-y-1.5">
                    <Label>回滚缓冲区行数（建议 2000 – 5000 控内存）</Label>
                    <Input
                      type="number"
                      min={500}
                      max={50000}
                      step={500}
                      value={scrollbackDraft}
                      onChange={(e) => setScrollbackDraft(Number(e.target.value) || 3000)}
                    />
                  </div>
                </div>

                <div className="rounded-lg border bg-card/60 p-4 space-y-2">
                  <div className="flex items-center justify-between gap-4">
                    <div>
                      <div className="font-medium text-foreground">
                        SFTP 在线编辑器最大文件上限 (MB)
                      </div>
                      <div className="text-[11px] text-muted-foreground mt-0.5">
                        支持任意后缀文本与配置文件在线高亮编辑；打开前校验远端体积，防止误点大日志导致内存飙升（默认 5 MB，范围 1–100 MB）
                      </div>
                    </div>
                    <Input
                      type="number"
                      min={1}
                      max={100}
                      value={maxEditMBDraft}
                      onChange={(e) => setMaxEditMBDraft(Number(e.target.value) || 5)}
                      className="w-24 text-right font-mono tabular-nums"
                    />
                  </div>
                </div>

                <div className="flex justify-end">
                  <Button onClick={() => void saveTerminalPrefs()}>保存终端与编辑设置</Button>
                </div>
              </div>
            )}

            {activeTab === 'mcp' && <McpSettingsPanel />}

            {activeTab === 'pi' && (
              <div className="space-y-3 text-xs">
                {/* Status Banner */}
                <div className="flex items-center justify-between gap-2 rounded-md border bg-card/50 p-3">
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex items-center gap-2 font-medium">
                      <span>Pi CLI 运行时探测</span>
                      <Badge
                        variant="outline"
                        className={
                          piStore.status?.available
                            ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                            : 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                        }
                      >
                        {piStore.status?.available
                          ? `可用 (${piStore.status.source} ${piStore.status.version})`
                          : '未找到可执行文件'}
                      </Badge>
                    </div>
                    <div
                      className="truncate font-mono text-[10.5px] text-muted-foreground"
                      title={piStore.status?.resolvedPath || piStore.status?.error}
                    >
                      {piStore.status?.resolvedPath || piStore.status?.error || '等待检测'}
                    </div>
                  </div>
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => void piStore.loadStatusAndConfig()}
                  >
                    <RefreshCw className="size-3" />
                    <span>重新检测</span>
                  </Button>
                </div>

                {/* Config Form */}
                <div className="grid grid-cols-2 gap-3 rounded-md border bg-card/50 p-3">
                  <div className="col-span-2 space-y-1.5">
                    <Label>自定义 Pi CLI 路径（留空则优先使用内置运行时或系统 PATH）</Label>
                    <Input
                      value={piCliPath}
                      onChange={(e) => setPiCliPath(e.target.value)}
                      placeholder="例如 C:\\Users\\...\\pi.cmd 或 dist\\cli.js"
                      className="font-mono text-xs"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label>默认模型 ID（provider/model-id 或 default）</Label>
                    <Input
                      value={piModel}
                      onChange={(e) => setPiModel(e.target.value)}
                      placeholder="default"
                      className="font-mono text-xs"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label>默认思考深度</Label>
                    <Select value={piThinking} onValueChange={setPiThinking}>
                      <SelectTrigger className="h-8 text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="off">off</SelectItem>
                        <SelectItem value="low">low</SelectItem>
                        <SelectItem value="medium">medium</SelectItem>
                        <SelectItem value="high">high</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <label className="col-span-2 flex items-center justify-between gap-2 rounded border bg-background/60 px-3 py-2 cursor-pointer">
                    <div>
                      <div className="font-medium">允许 Pi 执行写操作与运维命令</div>
                      <div className="text-[10.5px] text-muted-foreground">
                        关闭时即使全局 MCP 策略允许写入，Pi 会话也将强制上限为只读（高危仍需弹窗审核）
                      </div>
                    </div>
                    <Switch checked={piAllowWrites} onCheckedChange={setPiAllowWrites} />
                  </label>
                </div>

                {/* DPAPI Env Vars */}
                <div className="rounded-md border bg-card/50 p-3 space-y-2.5">
                  <div>
                    <div className="font-medium">模型与代理环境变量（Windows DPAPI 加密存储）</div>
                    <div className="text-[11px] text-muted-foreground">
                      仅传递给 Pi 进程，绝不透传给 `arcssh-mcp.exe` 或 SSH 远端；已保存的值不回显明文
                    </div>
                  </div>

                  {piEnvRows.length > 0 && (
                    <div className="space-y-1.5">
                      {piEnvRows.map((row, idx) => (
                        <div key={row.key} className="flex items-center gap-2">
                          <code className="w-44 shrink-0 rounded bg-secondary px-2 py-1 font-mono text-[11px]">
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
                            className="h-7 flex-1 font-mono text-xs"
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
                      className="w-44 h-7 font-mono text-xs"
                    />
                    <Input
                      type="password"
                      value={newEnvVal}
                      onChange={(e) => setNewEnvVal(e.target.value)}
                      placeholder="密钥或代理值"
                      className="flex-1 h-7 font-mono text-xs"
                    />
                    <Button size="xs" variant="secondary" onClick={addEnvRow}>
                      <Plus className="size-3.5" />
                      <span>添加</span>
                    </Button>
                  </div>
                </div>

                <div className="flex justify-end">
                  <Button disabled={savingPi} onClick={() => void savePiSettings()}>
                    {savingPi ? '保存中' : '保存 Pi 配置'}
                  </Button>
                </div>
              </div>
            )}
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => setOpen(false)}>
            关闭
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
