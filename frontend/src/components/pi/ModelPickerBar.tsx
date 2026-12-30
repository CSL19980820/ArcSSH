import { memo, useMemo, useState } from 'react'
import {
  Check,
  ChevronDown,
  Cpu,
  KeyRound,
  Loader2,
  RefreshCw
} from '@/components/icons'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useI18n, type I18nKey } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import type { AgentModelListResult, PiModelInfo } from '@/types/arcssh'

interface ModelPickerBarProps {
  models: PiModelInfo[]
  modelResult: AgentModelListResult | null
  modelsLoading: boolean
  selectedModel: string
  selectedThinking: string
  activeDriverReady: boolean
  running: boolean
  driverName?: string
  onSelectModel: (modelId: string) => void | Promise<void>
  onSelectThinking: (level: string) => void | Promise<void>
  onRefreshModels: () => void | Promise<void>
  onRunInLocalTerminal: (cmd: string, titleLabel: string) => void | Promise<void>
}

function formatThinkingLabel(lvl: string, t: (key: I18nKey) => string): string {
  switch (lvl.toLowerCase()) {
    case 'off':
    case 'none':
      return t('ai.thinkingOff')
    case 'minimal':
      return t('ai.thinkingMinimal')
    case 'low':
      return t('ai.thinkingLow')
    case 'medium':
      return t('ai.thinkingMedium')
    case 'high':
      return t('ai.thinkingHigh')
    case 'xhigh':
      return t('ai.thinkingXHigh')
    case 'max':
      return t('ai.thinkingMax')
    default:
      return lvl
  }
}

export const ModelPickerBar = memo(function ModelPickerBar({
  models,
  modelResult,
  modelsLoading,
  selectedModel,
  selectedThinking,
  activeDriverReady,
  running,
  driverName,
  onSelectModel,
  onSelectThinking,
  onRefreshModels,
  onRunInLocalTerminal
}: ModelPickerBarProps) {
  const { t, isZh } = useI18n()
  const [open, setOpen] = useState(false)
  const [customInput, setCustomInput] = useState('')

  const handleChooseModel = (modelId: string) => {
    setOpen(false)
    setCustomInput('')
    void onSelectModel(modelId)
  }

  const isCustomActive = Boolean(
    selectedModel &&
      selectedModel !== 'default' &&
      !models.some((m) => m.id === selectedModel)
  )

  const filteredModels = useMemo(() => {
    if (!open) return []
    const q = customInput.trim().toLowerCase()
    if (!q) return models
    return models.filter(
      (m) =>
        m.id.toLowerCase().includes(q) ||
        m.displayName.toLowerCase().includes(q) ||
        (m.description && m.description.toLowerCase().includes(q)) ||
        (m.group && m.group.toLowerCase().includes(q))
    )
  }, [open, models, customInput])

  const groupedSections = useMemo(() => {
    if (!open) return []
    const groupNames = new Set(filteredModels.map((m) => (m.group || '').trim()).filter(Boolean))
    if (groupNames.size < 2) {
      return [{ label: '', items: filteredModels }]
    }
    const buckets = new Map<string, PiModelInfo[]>()
    for (const m of filteredModels) {
      const key = (m.group || '').trim() || t('ai.otherGroup')
      const arr = buckets.get(key)
      if (arr) arr.push(m)
      else buckets.set(key, [m])
    }
    return Array.from(buckets.entries()).map(([label, items]) => ({ label, items }))
  }, [open, filteredModels, t])

  const activeModelDisplay = useMemo(() => {
    if (!selectedModel || selectedModel === 'default') {
      return t('ai.followCliDefault')
    }
    const found = models.find((m) => m.id === selectedModel)
    return found?.displayName || selectedModel
  }, [selectedModel, models, t])

  const thinkingOptions = useMemo(() => {
    const fromModel = models.find((m) => m.id === selectedModel)?.thinkingLevels
    if (fromModel && fromModel.length > 0) return fromModel
    if (modelResult?.thinkingLevels && modelResult.thinkingLevels.length > 0) {
      return modelResult.thinkingLevels
    }
    return ['off', 'low', 'medium', 'high']
  }, [models, selectedModel, modelResult?.thinkingLevels])

  const source = modelResult?.source
  const showSourceBadge = (source === 'acp-live' || source === 'cached') && models.length > 0

  return (
    <div className="flex items-center gap-1">
      <Popover
        open={open}
        onOpenChange={(next) => {
          setOpen(next)
          if (!next) setCustomInput('')
        }}
      >
        <PopoverTrigger asChild>
          <Button
            type="button"
            size="md"
            variant="ghost"
            disabled={!activeDriverReady || running}
            className="group min-w-0 flex-1 justify-between bg-surface-2/75 px-2 font-normal text-foreground hover:bg-hover"
            title={selectedModel && selectedModel !== 'default' ? selectedModel : activeModelDisplay}
          >
            <span className="flex min-w-0 items-center gap-1.5">
              <Cpu className="size-4 text-muted-foreground" aria-hidden="true" />
              <span className="truncate text-sm">{activeModelDisplay}</span>
            </span>
            <ChevronDown aria-hidden="true" className="size-3.5 text-muted-foreground transition-transform group-data-[state=open]:rotate-180 motion-reduce:transition-none" />
          </Button>
        </PopoverTrigger>

        <PopoverContent align="start" sideOffset={6} className="w-72 space-y-2 p-2">
          <div className="flex items-center gap-1.5">
            <Input
              value={customInput}
              onChange={(e) => setCustomInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && customInput.trim()) {
                  e.preventDefault()
                  handleChooseModel(customInput.trim())
                }
              }}
              placeholder={t('ai.modelSearchPlaceholder')}
              className="h-7 min-w-0 flex-1 font-mono text-sm"
            />
            {customInput.trim() && (
              <Button onClick={() => handleChooseModel(customInput.trim())}>
                <Check aria-hidden="true" />
                {t('ai.apply')}
              </Button>
            )}
          </div>

          {showSourceBadge && (
            <div className="flex items-center justify-between px-1 text-[11px] text-subtle-foreground">
              <span>{t('ai.liveModels')}</span>
              <span className="font-mono tabular-nums">{models.length}</span>
            </div>
          )}

          {modelResult?.authRequired && (
            <div className="flex items-center justify-between gap-2 rounded-md border border-warning/40 bg-[var(--status-warning-bg)] px-2 py-1.5 text-[11px]">
              <span className="min-w-0 flex-1 font-medium text-warning">
                {t('ai.notSignedIn', { name: driverName || 'CLI' })}
              </span>
              {modelResult.loginCmd && (
                <Button
                  type="button"
                  size="xs"
                  onClick={() =>
                    void onRunInLocalTerminal(
                      modelResult.loginCmd!,
                      isZh ? `登录 ${driverName || 'CLI'}` : 'CLI Login'
                    )
                  }
                >
                  <KeyRound aria-hidden="true" />
                  <span>{t('ai.loginTerminal')}</span>
                </Button>
              )}
            </div>
          )}

          {!modelResult?.authRequired && modelResult?.warning && (
            <div className="rounded bg-surface-2 px-2 py-1.5 text-[11px] leading-relaxed text-warning">
              {modelResult.warning}
            </div>
          )}

          <div className="max-h-60 space-y-1 overflow-y-auto pr-0.5">
            <button
              type="button"
              aria-pressed={!selectedModel || selectedModel === 'default'}
              onClick={() => handleChooseModel('default')}
              className={cn(
                'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors',
                !selectedModel || selectedModel === 'default'
                  ? 'bg-selected font-medium text-foreground'
                  : 'text-foreground hover:bg-hover'
              )}
            >
              <Check aria-hidden="true" className={cn('size-3.5 shrink-0 text-brand', selectedModel && selectedModel !== 'default' && 'invisible')} />
              <span>{t('ai.followCliDefaultFull')}</span>
            </button>

            {isCustomActive && !customInput.trim() && (
              <button
                type="button"
                aria-pressed
                onClick={() => handleChooseModel(selectedModel)}
                className="flex w-full items-center justify-between gap-2 rounded-md bg-selected px-2 py-1.5 text-left font-medium text-foreground"
              >
                <Check aria-hidden="true" className="size-3.5 shrink-0 text-brand" />
                <div className="min-w-0 flex-1">
                  <div className="truncate font-mono text-sm">{selectedModel}</div>
                  <div className="text-[10px] text-muted-foreground">
                    {t('ai.customModelCurrent')}
                  </div>
                </div>
              </button>
            )}

            {groupedSections.map((sec) => (
              <div key={sec.label || '__all__'} className="space-y-0.5">
                {sec.label && (
                  <div className="px-2 pt-1 text-[10px] font-medium tracking-wide text-subtle-foreground uppercase">
                    {sec.label}
                  </div>
                )}
                {sec.items.map((m) => {
                  const active = selectedModel === m.id
                  return (
                    <button
                      key={m.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => handleChooseModel(m.id)}
                      className={cn(
                        'flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left transition-colors',
                        active
                          ? 'bg-selected font-medium text-foreground'
                          : 'text-foreground hover:bg-hover'
                      )}
                    >
                      <Check aria-hidden="true" className={cn('size-3.5 shrink-0 text-brand', !active && 'invisible')} />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-sm">{m.displayName || m.id}</div>
                        {m.displayName && m.displayName !== m.id && (
                          <div className="truncate font-mono text-[10px] text-muted-foreground">
                            {m.id}
                          </div>
                        )}
                        {m.description && (
                          <div className="truncate text-[10px] text-subtle-foreground">
                            {m.description}
                          </div>
                        )}
                      </div>
                    </button>
                  )
                })}
              </div>
            ))}
          </div>
        </PopoverContent>
      </Popover>

      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            size="icon"
            variant="ghost"
            disabled={modelsLoading || !activeDriverReady || running}
            aria-label={t('ai.refreshModels')}
            onClick={() => void onRefreshModels()}
          >
            {modelsLoading ? (
              <Loader2 aria-hidden="true" className="motion-safe:animate-spin" />
            ) : (
              <RefreshCw aria-hidden="true" />
            )}
          </Button>
        </TooltipTrigger>
        <TooltipContent>{t('ai.refreshModels')}</TooltipContent>
      </Tooltip>

      <Select
        value={selectedThinking || 'medium'}
        disabled={!activeDriverReady || running}
        onValueChange={(v) => void onSelectThinking(v)}
      >
        <SelectTrigger
          size="sm"
          aria-label={t('ai.thinkingDepthAria')}
          className="w-auto min-w-[74px] shrink-0 border-none bg-surface-2/75 px-2 text-sm shadow-none hover:bg-hover"
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {thinkingOptions.map((lvl) => (
            <SelectItem key={lvl} value={lvl} className="pr-2 pl-7 text-sm [&_[data-slot=select-item-indicator]]:right-auto [&_[data-slot=select-item-indicator]]:left-2">
              {formatThinkingLabel(lvl, t)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  )
})
