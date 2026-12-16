import { useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { useShallow } from 'zustand/react/shallow'
import {
  Check,
  Loader2,
  Plug,
  Plus,
  RefreshCw,
  Save,
  Sparkles,
  Trash2
} from '@/components/icons'
import { useI18n } from '@/lib/i18n'
import { useResizableDimension } from '@/lib/useResizableDimension'
import { cn } from '@/lib/utils'
import { usePiStore } from '@/stores/piStore'
import type { AgentDetectedTool, AgentDriverConfig } from '@/types/arcssh'
import { AppModal, ConfirmDialog } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { StatusBadge } from '@/components/ui/status-badge'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'

export interface AgentDriverModalProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** 可选：打开时预填的探测工具，用于从引导卡片一键添加 ACP 驱动 */
  initialTool?: AgentDetectedTool | null
  /** 可选：打开时直接选中编辑的驱动 ID */
  initialDriverId?: string | null
}

interface EnvRow {
  id: string
  key: string
  value: string
  masked: boolean
}

function toEnvRows(env?: Record<string, string>): EnvRow[] {
  if (!env) return []
  return Object.entries(env)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value], idx) => {
      const masked = value === '***'
      return {
        id: `env-${idx}-${key}`,
        key,
        value: masked ? '' : value,
        masked
      }
    })
}

function defaultLaunchForTool(tool: AgentDetectedTool): { command: string; args: string[]; adapterKind?: string } {
  if (tool.acpCommand) {
    return {
      command: tool.acpCommand,
      args: [...(tool.acpArgs ?? [])],
      adapterKind: tool.adapterKind
    }
  }
  switch (tool.id) {
    case 'agy':
      return { command: tool.resolvedPath || 'agy', args: ['acp', '--stdio'], adapterKind: 'native' }
    case 'opencode':
      return { command: tool.resolvedPath || 'opencode', args: ['acp'], adapterKind: 'native' }
    case 'gemini':
      return { command: tool.resolvedPath || 'gemini', args: ['--acp'], adapterKind: 'native' }
    case 'kiro':
      return { command: tool.resolvedPath || 'kiro-cli', args: ['acp'], adapterKind: 'native' }
    case 'qwen':
      return { command: tool.resolvedPath || 'qwen', args: ['--acp'], adapterKind: 'native' }
    case 'codex':
      return { command: 'npx', args: ['-y', '@zed-industries/codex-acp'], adapterKind: 'npx' }
    case 'claude':
      return { command: 'npx', args: ['-y', '@zed-industries/claude-code-acp'], adapterKind: 'npx' }
    default:
      return { command: tool.resolvedPath || tool.command || '', args: [] }
  }
}

export function AgentDriverModal({
  open,
  onOpenChange,
  initialTool = null,
  initialDriverId = null
}: AgentDriverModalProps) {
  const { isZh, t } = useI18n()
  const {
    drivers,
    activeDriverId,
    envCheck,
    envLoading,
    autoDetecting,
    loadStatusAndConfig,
    detectEnvironment,
    autoDetectDrivers,
    loadModels,
    saveDriver,
    deleteDriver,
    setActiveDriver
  } = usePiStore(
    useShallow((s) => ({
      drivers: s.drivers,
      activeDriverId: s.activeDriverId,
      envCheck: s.envCheck,
      envLoading: s.envLoading,
      autoDetecting: s.autoDetecting,
      loadStatusAndConfig: s.loadStatusAndConfig,
      detectEnvironment: s.detectEnvironment,
      autoDetectDrivers: s.autoDetectDrivers,
      loadModels: s.loadModels,
      saveDriver: s.saveDriver,
      deleteDriver: s.deleteDriver,
      setActiveDriver: s.setActiveDriver
    }))
  )

  const [selectedId, setSelectedId] = useState<string>('')
  const [isNew, setIsNew] = useState(false)
  const [driverId, setDriverId] = useState('')
  const [name, setName] = useState('')
  const [command, setCommand] = useState('')
  const [argsText, setArgsText] = useState('')
  const [workDir, setWorkDir] = useState('')
  const [modelName, setModelName] = useState('')
  const [thinkingLevel, setThinkingLevel] = useState('default')
  const [adapterKind, setAdapterKind] = useState<string>('custom')
  const [enabled, setEnabled] = useState(true)
  const [setAsDefault, setSetAsDefault] = useState(false)
  const [envRows, setEnvRows] = useState<EnvRow[]>([])
  const [saving, setSaving] = useState(false)
  const [probingModels, setProbingModels] = useState(false)
  const [suggestedModels, setSuggestedModels] = useState<string[]>([])
  const [deleteTarget, setDeleteTarget] = useState<AgentDriverConfig | null>(null)

  const {
    size: leftPaneWidth,
    handleProps: leftResizeHandle
  } = useResizableDimension({
    axis: 'horizontal',
    edge: 'end',
    defaultValue: 260,
    min: 200,
    max: 420,
    storageKey: 'arcssh:driver-modal-left-width',
    label: isZh ? '调整驱动列表宽度' : 'Resize drivers sidebar'
  })

  const populateFromDriver = (d: AgentDriverConfig) => {
    setIsNew(false)
    setSelectedId(d.id)
    setDriverId(d.id)
    setName(d.name)
    setCommand(d.command || '')
    setArgsText((d.args ?? []).join('\n'))
    setWorkDir(d.workDir || '')
    setModelName(d.model || '')
    setThinkingLevel(d.thinkingLevel || 'default')
    setAdapterKind(d.adapterKind || 'custom')
    setEnabled(Boolean(d.enabled))
    setSetAsDefault(d.id === activeDriverId)
    setEnvRows(toEnvRows(d.env))
    setSuggestedModels([])
  }

  const populateNewFromTool = (tool?: AgentDetectedTool | null) => {
    setIsNew(true)
    setSelectedId('__new__')
    if (tool) {
      const slug =
        tool.id.toLowerCase().replace(/[^a-z0-9_-]/g, '') || `acp-${Date.now().toString(36)}`
      const exists = drivers.some((d) => d.id === slug)
      const launch = defaultLaunchForTool(tool)
      setDriverId(exists ? `${slug}-${Date.now().toString(36).slice(-4)}` : slug)
      setName(tool.name)
      setCommand(launch.command)
      setArgsText(launch.args.join('\n'))
      setAdapterKind(launch.adapterKind || 'custom')
      setSuggestedModels([])
    } else {
      setDriverId('')
      setName('')
      setCommand('')
      setArgsText('')
      setAdapterKind('custom')
      setSuggestedModels([])
    }
    setWorkDir('')
    setModelName('')
    setThinkingLevel('default')
    setEnabled(true)
    setSetAsDefault(true)
    setEnvRows([])
  }

  useEffect(() => {
    if (!open) return
    if (usePiStore.getState().drivers.length === 0) {
      void loadStatusAndConfig().catch(() => {})
    }
    if (!envCheck) {
      void detectEnvironment().catch(() => {})
    }
  }, [open, envCheck, loadStatusAndConfig, detectEnvironment])

  useEffect(() => {
    if (!open) return
    if (initialTool) {
      const existing = drivers.find((d) => d.id === initialTool.id)
      if (existing) {
        populateFromDriver(existing)
      } else {
        populateNewFromTool(initialTool)
      }
      return
    }
    if (initialDriverId) {
      const target = drivers.find((d) => d.id === initialDriverId)
      if (target) {
        populateFromDriver(target)
        return
      }
    }
    const current = drivers.find((d) => d.id === activeDriverId) ?? drivers[0]
    if (current) {
      populateFromDriver(current)
    } else {
      populateNewFromTool(null)
    }
    // 仅在弹窗打开或外部入参变化时初始化表单
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialTool, initialDriverId])

  const selectedDriver = useMemo(
    () => (isNew ? null : drivers.find((d) => d.id === selectedId) ?? null),
    [isNew, drivers, selectedId]
  )

  const quickTools = useMemo(() => envCheck?.detectedTools ?? [], [envCheck])

  const handleAddEnvRow = () => {
    setEnvRows((prev) => [
      ...prev,
      { id: `env-${Date.now()}-${prev.length}`, key: '', value: '', masked: false }
    ])
  }

  const handleAutoDetect = async () => {
    try {
      const res = await autoDetectDrivers()
      const nextList = res.config.drivers ?? []
      const target =
        nextList.find((d) => d.id === res.config.activeDriverId) ?? nextList[0] ?? null
      if (target) {
        populateFromDriver(target)
      }
      const changed = res.added.length + res.updated.length
      if (changed > 0) {
        toast.success(
          isZh
            ? `已自动识别并接入 ${res.added.length} 个、修复 ${res.updated.length} 个 CLI`
            : `Added ${res.added.length}, updated ${res.updated.length} CLIs`
        )
      } else {
        toast.info(
          nextList.length > 0
            ? isZh
              ? '已完成扫描，现有 ACP 驱动均已是最新配置'
              : 'All detected CLIs are already configured'
            : isZh
              ? '未在本机检测到已安装的 CLI 工具'
              : 'No supported CLI tools detected'
        )
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleProbeModels = async () => {
    if (isNew) {
      toast.info(isZh ? '请先保存驱动后再实时探测可用模型' : 'Save the driver before probing models')
      return
    }
    setProbingModels(true)
    try {
      const result = await loadModels(selectedId, true)
      const isLive = result.source === 'acp-live' || result.source === 'cached'
      const ids = isLive ? result.models.map((m) => m.id) : []
      setSuggestedModels(ids)
      if (ids.length > 0) {
        if (!modelName && result.currentModel) {
          setModelName(result.currentModel)
        }
        toast.success(
          isZh ? `已获取 ${ids.length} 个实时可选模型` : `Loaded ${ids.length} live models`
        )
      } else if (result.authRequired) {
        toast.warning(isZh ? '该 CLI 尚未登录，无法探测模型列表' : 'CLI sign-in required')
      } else if (result.warning) {
        toast.warning(result.warning)
      } else {
        toast.info(isZh ? '该驱动未上报固定模型清单，可手动填写模型 ID' : 'No model list returned')
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setProbingModels(false)
    }
  }

  const handleSave = async () => {
    const cleanName = name.trim()
    const cleanCmd = command.trim()
    if (!cleanName) {
      toast.warning(isZh ? '请填写驱动名称' : 'Driver name is required')
      return
    }
    if (!cleanCmd) {
      toast.warning(isZh ? '请填写可执行命令或完整路径' : 'Command path is required')
      return
    }

    const args = argsText
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean)

    const envMap: Record<string, string> = {}
    for (const row of envRows) {
      const k = row.key.trim()
      if (!k) continue
      envMap[k] = row.masked && row.value === '' ? '***' : row.value
    }

    const cleanModel = modelName.trim()
    const payload: AgentDriverConfig = {
      id: isNew ? driverId.trim() : selectedId,
      name: cleanName,
      protocol: 'acp-stdio',
      command: cleanCmd,
      args,
      env: Object.keys(envMap).length > 0 ? envMap : undefined,
      workDir: workDir.trim() || undefined,
      model: cleanModel && cleanModel !== 'default' ? cleanModel : undefined,
      thinkingLevel: thinkingLevel !== 'default' ? thinkingLevel : undefined,
      adapterKind: adapterKind || 'custom',
      enabled,
      isDefault: setAsDefault
    }

    setSaving(true)
    try {
      const saved = await saveDriver(payload)
      const savedList = saved.drivers ?? []
      const target =
        savedList.find((d) => d.id === payload.id) ??
        savedList.find((d) => d.name === cleanName) ??
        savedList[savedList.length - 1]
      if (target) {
        if (setAsDefault && target.enabled && saved.activeDriverId !== target.id) {
          await setActiveDriver(target.id)
        }
        populateFromDriver(target)
      }
      toast.success(isZh ? `已保存驱动「${cleanName}」` : `Saved driver "${cleanName}"`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return
    setSaving(true)
    try {
      const saved = await deleteDriver(deleteTarget.id)
      toast.success(isZh ? `已删除驱动「${deleteTarget.name}」` : `Deleted "${deleteTarget.name}"`)
      setDeleteTarget(null)
      const fallback = (saved.drivers ?? [])[0]
      if (fallback) populateFromDriver(fallback)
      else populateNewFromTool(null)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <>
      <AppModal
        open={open}
        onOpenChange={onOpenChange}
        title={isZh ? 'ACP 代理驱动管理' : 'ACP Agent Drivers'}
        icon={<Plug className="size-4" />}
        size="xl"
        height="lg"
        bodyPadding="none"
        bodyScrollable={false}
        headerExtra={
          <div className="flex items-center gap-1.5">
            <Button
              size="sm"
              variant="secondary"
              disabled={autoDetecting}
              onClick={() => void handleAutoDetect()}
            >
              {autoDetecting ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <Sparkles className="size-3.5" />
              )}
              <span>{t('ai.rescanTools')}</span>
            </Button>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => populateNewFromTool(null)}
            >
              <Plus className="size-3.5" />
              <span>{t('ai.addDriver')}</span>
            </Button>
            <Button
              size="icon-sm"
              variant="ghost"
              disabled={envLoading}
              onClick={() =>
                void detectEnvironment()
                  .then(() => toast.success(isZh ? '已完成本机工具扫描' : 'Scan completed'))
                  .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
              }
              title={isZh ? '刷新环境探测' : 'Refresh scan'}
              aria-label={isZh ? '刷新环境探测' : 'Refresh scan'}
            >
              {envLoading ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <RefreshCw className="size-3.5" />
              )}
            </Button>
          </div>
        }
        footerLeft={
          !isNew && selectedDriver ? (
            <Button
              type="button"
              size="lg"
              variant="destructive-outline"
              disabled={saving}
              onClick={() => setDeleteTarget(selectedDriver)}
            >
              <Trash2 className="size-3.5" />
              <span>{isZh ? '删除驱动' : 'Delete Driver'}</span>
            </Button>
          ) : (
            <span className="text-xs text-muted-foreground">
              {isZh ? '基于标准 ACP (stdio) 协议接入本机 CLI' : 'Connect local CLIs over ACP stdio'}
            </span>
          )
        }
        footerRight={
          <>
            <Button type="button" size="lg" variant="secondary" onClick={() => onOpenChange(false)}>
              {t('common.close')}
            </Button>
            <Button type="button" size="lg" disabled={saving} onClick={() => void handleSave()}>
              {saving ? <Loader2 className="size-3.5 animate-spin" /> : <Save className="size-3.5" />}
              <span>{isZh ? '保存驱动' : 'Save Driver'}</span>
            </Button>
          </>
        }
      >
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {/* 左侧：已配置驱动 + 主流 CLI 模板（支持拖动宽度） */}
          <div
            style={{ width: `${leftPaneWidth}px` }}
            className="flex shrink-0 flex-col bg-surface-1"
          >
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-3">
              <section className="space-y-1">
                <div className="flex items-center justify-between px-2 py-1 text-xs font-semibold text-foreground">
                  <span>{isZh ? '已配置驱动' : 'Configured'}</span>
                  <span className="text-muted-foreground tabular-nums">{drivers.length}</span>
                </div>
                {drivers.length === 0 && !isNew ? (
                  <div className="rounded-md bg-surface-2 px-2.5 py-2 text-xs text-muted-foreground">
                    {isZh ? '暂无驱动，点击上方「一键识别」或下方模板添加' : 'No drivers yet'}
                  </div>
                ) : (
                  <div className="space-y-0.5">
                    {drivers.map((d) => {
                      const selected = !isNew && selectedId === d.id
                      const active = activeDriverId === d.id
                      return (
                        <button
                          key={d.id}
                          type="button"
                          onClick={() => populateFromDriver(d)}
                          className={cn(
                            'flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-2 text-left transition-colors',
                            selected ? 'bg-selected text-foreground' : 'text-foreground hover:bg-hover'
                          )}
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <span className="truncate text-sm font-medium">{d.name}</span>
                            </div>
                            <div className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
                              {d.model ? `${d.model}` : d.command}
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1">
                            {active && <Check className="size-3.5 text-success" />}
                            {!d.enabled && (
                              <StatusBadge tone="neutral">{isZh ? '停用' : 'Off'}</StatusBadge>
                            )}
                          </div>
                        </button>
                      )
                    })}
                    {isNew && (
                      <div className="rounded-md bg-selected px-2.5 py-2 text-sm font-medium text-brand">
                        {name.trim() || (isZh ? '新建 ACP 驱动…' : 'New ACP Driver…')}
                      </div>
                    )}
                  </div>
                )}
              </section>

              {quickTools.length > 0 && (
                <section className="space-y-1">
                  <div className="px-2 py-1 text-xs font-semibold text-foreground">
                    {t('ai.detectedTools')}
                  </div>
                  <div className="space-y-1">
                    {quickTools.map((tool) => (
                      <button
                        key={tool.id}
                        type="button"
                        onClick={() => {
                          const existing = drivers.find((d) => d.id === tool.id)
                          if (existing) populateFromDriver(existing)
                          else populateNewFromTool(tool)
                        }}
                        className="flex w-full items-center justify-between gap-2 rounded-md border border-line-subtle bg-surface-2 px-2.5 py-1.5 text-left transition-colors hover:bg-hover"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-xs font-medium text-foreground">{tool.name}</div>
                          <div className="truncate font-mono text-[11px] text-muted-foreground">
                            {tool.installed ? tool.version || tool.command : tool.command}
                          </div>
                        </div>
                        <StatusBadge
                          tone={
                            tool.installed && tool.acpReady
                              ? 'success'
                              : tool.installed
                                ? 'warning'
                                : 'neutral'
                          }
                        >
                          {tool.installed
                            ? tool.acpReady
                              ? t('ai.installed')
                              : isZh
                                ? '缺 Node'
                                : 'No Node'
                            : t('ai.notInstalled')}
                        </StatusBadge>
                      </button>
                    ))}
                  </div>
                </section>
              )}
            </div>
          </div>

          <div {...leftResizeHandle} className="arc-split-handle-v" />

          {/* 右侧：驱动详细表单 */}
          <div className="min-w-0 flex-1 overflow-y-auto bg-popover p-4">
            <div className="space-y-4">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <label className="text-xs font-medium text-muted-foreground">
                    {isZh ? '驱动名称' : 'Name'}
                  </label>
                  <Input
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="OpenAI Codex CLI / Antigravity CLI / Claude Code"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-xs font-medium text-muted-foreground">
                    {isZh ? '通信协议' : 'Protocol'}
                  </label>
                  <Input
                    readOnly
                    value={t('ai.protocolAcpStdio')}
                    className="bg-surface-1 font-mono text-xs text-muted-foreground"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <label className="text-xs font-medium text-muted-foreground">
                    {isZh ? '可执行命令或路径' : 'Executable Command / Path'}
                  </label>
                  <Input
                    value={command}
                    onChange={(e) => setCommand(e.target.value)}
                    placeholder={isZh ? 'agy / npx / claude-agent-acp / 完整路径' : 'agy / npx / full path'}
                    className="font-mono"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-xs font-medium text-muted-foreground">
                    {isZh ? '工作目录（可选）' : 'Working Directory (Optional)'}
                  </label>
                  <Input
                    value={workDir}
                    onChange={(e) => setWorkDir(e.target.value)}
                    placeholder={isZh ? '留空使用临时安全目录' : 'Leave blank for temp dir'}
                    className="font-mono"
                  />
                </div>
              </div>

              <div className="space-y-1">
                <label className="text-xs font-medium text-muted-foreground">
                  {isZh ? '启动参数（每行一个，如 acp / --stdio / -y）' : 'Launch Arguments (one per line)'}
                </label>
                <Textarea
                  rows={3}
                  value={argsText}
                  onChange={(e) => setArgsText(e.target.value)}
                  placeholder={'acp\n--stdio'}
                  className="min-h-16 font-mono text-xs"
                />
              </div>

              {/* 默认模型与推理强度 */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <div className="flex items-center justify-between">
                    <label className="text-xs font-medium text-muted-foreground">
                      {isZh ? '默认模型（留空跟随 CLI 默认）' : 'Default Model'}
                    </label>
                    {!isNew && (
                      <button
                        type="button"
                        disabled={probingModels}
                        onClick={() => void handleProbeModels()}
                        className="inline-flex items-center gap-1 text-xs text-brand hover:underline disabled:opacity-50"
                      >
                        {probingModels && <Loader2 className="size-3 animate-spin" />}
                        <span>{isZh ? '探测模型' : 'Probe'}</span>
                      </button>
                    )}
                  </div>
                  <Input
                    value={modelName}
                    onChange={(e) => setModelName(e.target.value)}
                    placeholder={isZh ? '例如 gpt-5.4 / gemini-2.5-pro' : 'e.g. gpt-5.4'}
                    className="font-mono text-xs"
                  />
                  {suggestedModels.length > 0 && (
                    <div className="flex flex-wrap gap-1 pt-1">
                      {suggestedModels.slice(0, 6).map((mId) => (
                        <button
                          key={mId}
                          type="button"
                          onClick={() => setModelName(mId)}
                          className={cn(
                            'rounded border px-1.5 py-0.5 font-mono text-[11px] transition-colors',
                            modelName === mId
                              ? 'border-brand/60 bg-selected text-foreground'
                              : 'border-line-subtle bg-surface-1 text-muted-foreground hover:bg-hover hover:text-foreground'
                          )}
                        >
                          {mId}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <div className="space-y-1">
                  <label className="text-xs font-medium text-muted-foreground">
                    {isZh ? '思考强度' : 'Reasoning Effort'}
                  </label>
                  <Select value={thinkingLevel} onValueChange={setThinkingLevel}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="default">{isZh ? '跟随 CLI 默认' : 'CLI Default'}</SelectItem>
                      <SelectItem value="off">{isZh ? '关闭' : 'Off'}</SelectItem>
                      <SelectItem value="low">{isZh ? '低强度' : 'Low'}</SelectItem>
                      <SelectItem value="medium">{isZh ? '中强度' : 'Medium'}</SelectItem>
                      <SelectItem value="high">{isZh ? '高强度' : 'High'}</SelectItem>
                      <SelectItem value="xhigh">{isZh ? '极高强度' : 'Extra High'}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>

              {/* 环境变量 */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-medium text-muted-foreground">
                    {isZh
                      ? '环境变量（已保存的敏感项留空不变，输入新值覆盖）'
                      : 'Environment Variables (leave saved secret blank to keep)'}
                  </label>
                  <Button type="button" size="sm" variant="ghost" onClick={handleAddEnvRow}>
                    <Plus className="size-3.5" />
                    <span>{isZh ? '添加变量' : 'Add Variable'}</span>
                  </Button>
                </div>
                {envRows.length === 0 ? (
                  <div className="rounded-md border border-line-subtle bg-surface-1 px-3 py-2 text-xs text-muted-foreground">
                    {isZh ? '无额外环境变量，默认继承系统环境与代理设置' : 'Inherits system environment'}
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    {envRows.map((row) => (
                      <div key={row.id} className="flex items-center gap-2">
                        <Input
                          value={row.key}
                          onChange={(e) =>
                            setEnvRows((prev) =>
                              prev.map((r) => (r.id === row.id ? { ...r, key: e.target.value } : r))
                            )
                          }
                          placeholder="OPENAI_API_KEY"
                          className="w-40 shrink-0 font-mono text-xs"
                        />
                        <Input
                          type="password"
                          value={row.value}
                          onChange={(e) =>
                            setEnvRows((prev) =>
                              prev.map((r) =>
                                r.id === row.id
                                  ? { ...r, value: e.target.value }
                                  : r
                              )
                            )
                          }
                          placeholder={
                            row.masked
                              ? isZh
                                ? '已保存，留空不变或输入新值覆盖'
                                : 'Saved; leave blank to keep or type to replace'
                              : isZh
                                ? '输入变量值'
                                : 'Enter value'
                          }
                          className="min-w-0 flex-1 font-mono text-xs"
                        />
                        <Button
                          type="button"
                          size="icon-sm"
                          variant="ghost"
                          title={t('common.delete')}
                          aria-label={t('common.delete')}
                          className="text-muted-foreground hover:text-danger"
                          onClick={() => setEnvRows((prev) => prev.filter((r) => r.id !== row.id))}
                        >
                          <Trash2 className="size-3.5" />
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* 启用与默认切换 */}
              <div className="flex flex-wrap items-center justify-between gap-4 rounded-md border border-line-subtle bg-surface-1 px-3.5 py-2.5">
                <label className="inline-flex items-center gap-2 text-sm text-foreground">
                  <Switch size="sm" checked={enabled} onCheckedChange={setEnabled} />
                  <span>{isZh ? '启用此驱动' : 'Enabled'}</span>
                </label>
                <label className="inline-flex items-center gap-2 text-sm text-foreground">
                  <Switch
                    size="sm"
                    checked={setAsDefault}
                    disabled={!enabled}
                    onCheckedChange={setSetAsDefault}
                  />
                  <span>{isZh ? '设为当前活跃驱动' : 'Set as active driver'}</span>
                </label>
              </div>
            </div>
          </div>
        </div>
      </AppModal>

      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={(next) => {
          if (!next) setDeleteTarget(null)
        }}
        title={isZh ? '删除 ACP 驱动' : 'Delete Driver'}
        description={
          deleteTarget
            ? isZh
              ? `确定删除驱动「${deleteTarget.name}」吗？`
              : `Delete driver "${deleteTarget.name}"?`
            : undefined
        }
        tone="danger"
        confirmText={t('common.delete')}
        loading={saving}
        onConfirm={handleConfirmDelete}
      />
    </>
  )
}

export default AgentDriverModal
