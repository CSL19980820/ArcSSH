import { useMemo, useRef, useState, type ChangeEvent } from 'react'
import { toast } from 'sonner'
import { useShallow } from 'zustand/react/shallow'
import {
  Check,
  Minus,
  Palette,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  Trash2,
  Upload
} from '@/components/icons'
import { useI18n } from '@/lib/i18n'
import {
  BUILTIN_TERMINAL_THEMES,
  isValidHexColor,
  listAllTerminalThemes,
  normalizeHexColor,
  parseItermColorsXml,
  TERMINAL_COLOR_SLOT_META,
  toCustomTerminalThemeRecord,
  validateAndNormalizeTerminalColors,
  type TerminalThemeColors,
  type TerminalThemePreset
} from '@/lib/terminalThemes'
import {
  ACCENT_PRESETS,
  ARC_THEMES,
  buildShellThemeSelectionPatch,
  useEffectiveShellTheme,
  useSystemColorScheme,
  type ArcThemeDefinition
} from '@/lib/themes'
import { cn } from '@/lib/utils'
import { useHostsStore } from '@/stores/hostsStore'
import { useUiStore } from '@/stores/uiStore'
import type { ThemeMode } from '@/types/arcssh'
import { AppModal } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'

type TermFilter = 'all' | 'dark' | 'light' | 'custom'

const ACCENT_LABEL_EN: Record<string, string> = {
  '': 'Auto',
  '#10b981': 'Emerald',
  '#3b82f6': 'Cobalt',
  '#6366f1': 'Indigo',
  '#14b8a6': 'Teal',
  '#f59e0b': 'Amber',
  '#ef4444': 'Crimson',
  '#a855f7': 'Violet'
}

export function QuickThemePopover() {
  const open = useUiStore((s) => s.quickThemeOpen)
  if (!open) return null
  return <QuickThemePopoverInner />
}

function QuickThemePopoverInner() {
  const { t, isZh } = useI18n()
  const setQuickThemeOpen = useUiStore((s) => s.setQuickThemeOpen)
  const { prefs, updatePrefs } = useHostsStore(
    useShallow((s) => ({
      prefs: s.prefs,
      updatePrefs: s.updatePrefs
    }))
  )

  const [tab, setTab] = useState<'presets' | 'editor'>('presets')
  const [termFilter, setTermFilter] = useState<TermFilter>('all')
  const [termQuery, setTermQuery] = useState('')
  const [editorName, setEditorName] = useState('My Custom Terminal')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [draftColors, setDraftColors] = useState<TerminalThemeColors>(
    () => BUILTIN_TERMINAL_THEMES[0].colors
  )
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  const systemMode = useSystemColorScheme()
  const effectiveShell = useEffectiveShellTheme(prefs)
  const allTermThemes = useMemo(
    () => listAllTerminalThemes(prefs.customTerminalThemes),
    [prefs.customTerminalThemes]
  )

  const filteredTermThemes = useMemo(() => {
    const q = termQuery.trim().toLowerCase()
    return allTermThemes.filter((item) => {
      if (termFilter === 'dark' && item.mode !== 'dark') return false
      if (termFilter === 'light' && item.mode !== 'light') return false
      if (termFilter === 'custom' && item.category !== 'custom') return false
      if (q && !item.name.toLowerCase().includes(q) && !item.id.toLowerCase().includes(q)) {
        return false
      }
      return true
    })
  }, [allTermThemes, termFilter, termQuery])

  const activeTermId = prefs.terminalThemeId?.trim() || ''
  const themeMode: ThemeMode = prefs.themeMode || 'dark'

  const regularThemes = useMemo(() => ARC_THEMES.filter((item) => !item.eyeCare), [])
  const eyeCareThemes = useMemo(() => ARC_THEMES.filter((item) => Boolean(item.eyeCare)), [])

  const handleSelectMode = (mode: ThemeMode) => {
    if (mode === 'system') {
      const targetTheme =
        systemMode === 'light'
          ? prefs.lightTheme || 'paper-light'
          : prefs.darkTheme || 'obsidian'
      void updatePrefs({ themeMode: 'system', theme: targetTheme })
      return
    }
    if (mode === 'eye-care') {
      const targetEyeCare = prefs.eyeCareTheme || 'eye-care-green'
      void updatePrefs({ themeMode: 'eye-care', theme: targetEyeCare, eyeCareTheme: targetEyeCare })
      return
    }
    const targetTheme =
      mode === 'light'
        ? prefs.lightTheme || 'paper-light'
        : prefs.darkTheme || 'obsidian'
    void updatePrefs({ themeMode: mode, theme: targetTheme })
  }

  const handleSelectShellTheme = (theme: ArcThemeDefinition) => {
    void updatePrefs(buildShellThemeSelectionPatch(prefs, theme, systemMode))
  }

  const handleSelectTerminalTheme = (id: string) => {
    void updatePrefs({ terminalThemeId: id })
  }

  const handleImportItermFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    try {
      const text = await file.text()
      const parsed = parseItermColorsXml(text, file.name)
      const id = `iterm-${Date.now().toString(36)}`
      const rec = toCustomTerminalThemeRecord(id, parsed.name, parsed.colors, parsed.mode)
      const nextList = [rec, ...(prefs.customTerminalThemes || [])]
      await updatePrefs({
        customTerminalThemes: nextList,
        terminalThemeId: id
      })
      toast.success(isZh ? `已导入并应用配色：${parsed.name}` : `Imported theme: ${parsed.name}`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const openEditorFromPreset = (preset?: TerminalThemePreset) => {
    if (preset && preset.category === 'custom') {
      setEditingId(preset.id)
      setEditorName(preset.name)
      setDraftColors({ ...preset.colors })
    } else if (preset) {
      setEditingId(null)
      setEditorName(`${preset.name} Copy`)
      setDraftColors({ ...preset.colors })
    } else {
      const current = allTermThemes.find((x) => x.id === activeTermId) || BUILTIN_TERMINAL_THEMES[0]
      setEditingId(null)
      setEditorName(isZh ? '自定义终端配色' : 'Custom Terminal Theme')
      setDraftColors({ ...current.colors })
    }
    setTab('editor')
  }

  const handleSaveCustomTheme = async () => {
    const cleanName = editorName.trim() || (isZh ? '自定义配色' : 'Custom Theme')
    const id = editingId || `custom-${Date.now().toString(36)}`
    const norm = validateAndNormalizeTerminalColors(draftColors)
    const rec = toCustomTerminalThemeRecord(id, cleanName, norm)
    const prevList = prefs.customTerminalThemes || []
    const nextList = editingId
      ? prevList.map((item) => (item.id === editingId ? rec : item))
      : [rec, ...prevList]
    await updatePrefs({
      customTerminalThemes: nextList,
      terminalThemeId: id
    })
    setEditingId(id)
    setTab('presets')
    toast.success(isZh ? `已保存终端配色「${cleanName}」` : `Saved theme "${cleanName}"`)
  }

  const handleDeleteCustomTheme = async (id: string) => {
    const nextList = (prefs.customTerminalThemes || []).filter((item) => item.id !== id)
    await updatePrefs({
      customTerminalThemes: nextList,
      ...(activeTermId === id ? { terminalThemeId: '' } : {})
    })
    toast.success(isZh ? '已删除自定义终端配色' : 'Deleted custom terminal theme')
  }

  const currentFontSize = prefs.fontSize || 14
  const currentLineHeight = Number((prefs.terminalLineHeight || 1.25).toFixed(2))

  const adjustFontSize = (delta: number) => {
    const next = Math.min(24, Math.max(10, currentFontSize + delta))
    if (next === currentFontSize) return
    void updatePrefs({ fontSize: next })
  }

  const adjustLineHeight = (delta: number) => {
    const next = Number(Math.min(1.8, Math.max(1.0, currentLineHeight + delta)).toFixed(2))
    if (next === currentLineHeight) return
    void updatePrefs({ terminalLineHeight: next })
  }

  return (
    <AppModal
      open
      onOpenChange={(next) => {
        if (!next) setQuickThemeOpen(false)
      }}
      title={t('nav.quickTheme')}
      icon={<Palette className="size-4 text-brand" />}
      size="xl"
      bodyPadding="none"
      bodyScrollable={false}
      className="h-[min(620px,86vh)]"
      headerExtra={
        <>
          <input
            ref={fileInputRef}
            type="file"
            accept=".itermcolors,.xml,.plist"
            className="hidden"
            onChange={handleImportItermFile}
          />
          <Button
            variant="secondary"
            size="sm"
            onClick={() => fileInputRef.current?.click()}
            title={t('settings.importItermColors')}
            className="h-7 gap-1 px-2 text-xs whitespace-nowrap"
          >
            <Upload className="size-3.5" />
            <span>{isZh ? '导入配色' : 'Import'}</span>
          </Button>
        </>
      }
    >
      <div
        data-section="quick-theme-modal"
        className="grid min-h-0 flex-1 grid-cols-1 overflow-y-auto lg:grid-cols-[310px_1fr] lg:overflow-hidden"
      >
        {/* 左栏：外观模式、强调色、壳体主题与护眼配色、字号行高 */}
        <div className="space-y-4 border-b border-line-subtle bg-surface-1/40 p-4 lg:overflow-y-auto lg:border-r lg:border-b-0">
          {/* 1. 外观模式四态（深色 / 浅色 / 护眼 / 跟随系统） */}
          <section className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-muted-foreground">
                {t('settings.themeMode')}
              </span>
              {themeMode === 'system' && (
                <span className="truncate text-xs text-subtle-foreground">
                  {isZh
                    ? `当前：${systemMode === 'light' ? '浅色' : '深色'}`
                    : `System: ${systemMode === 'light' ? 'Light' : 'Dark'}`}
                </span>
              )}
            </div>
            <div className="grid grid-cols-4 gap-1 rounded-lg border border-line-subtle bg-hover p-1">
              {(
                [
                  { id: 'dark', label: t('settings.themeDark') },
                  { id: 'light', label: t('settings.themeLight') },
                  { id: 'eye-care', label: t('settings.themeEyeCare') },
                  { id: 'system', label: t('settings.themeSystem') }
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  aria-pressed={themeMode === opt.id}
                  onClick={() => handleSelectMode(opt.id)}
                  className={cn(
                    'rounded-md px-1 py-1 text-xs font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-brand/40',
                    themeMode === opt.id
                      ? 'bg-[var(--segment-active)] text-foreground ring-1 ring-line shadow-[var(--btn-secondary-shadow)]'
                      : 'text-muted-foreground hover:text-foreground'
                  )}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </section>

          {/* 2. 强调色快速切换 */}
          <section className="space-y-1.5">
            <div className="text-xs font-medium text-muted-foreground">
              {isZh ? '品牌强调色' : 'Accent Color'}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {ACCENT_PRESETS.map((preset) => {
                const active = (prefs.accentColor || '') === preset.color
                const accentLabel = isZh ? preset.label : ACCENT_LABEL_EN[preset.color] ?? preset.label
                return (
                  <button
                    key={preset.label}
                    type="button"
                    title={accentLabel}
                    aria-pressed={active}
                    onClick={() => void updatePrefs({ accentColor: preset.color })}
                    className={cn(
                      'inline-flex h-6 items-center gap-1 rounded-full border px-2 text-xs whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-brand/40',
                      active
                        ? 'border-brand bg-selected font-medium text-foreground'
                        : 'border-line-subtle bg-surface-2 text-muted-foreground hover:border-line hover:text-foreground'
                    )}
                  >
                    {preset.color ? (
                      <span
                        className="size-2.5 shrink-0 rounded-full"
                        style={{ backgroundColor: preset.color }}
                      />
                    ) : (
                      <RotateCcw className="size-3 shrink-0" />
                    )}
                    <span>{accentLabel}</span>
                  </button>
                )
              })}
            </div>
          </section>

          {/* 3. 应用壳体主题与护眼配色 */}
          {[
            {
              key: 'regular',
              title: t('settings.shellTheme'),
              activeName: !effectiveShell.eyeCare ? effectiveShell.name : '',
              list: regularThemes
            },
            {
              key: 'eye-care',
              title: t('settings.eyeCareTheme'),
              activeName: effectiveShell.eyeCare ? effectiveShell.name : '',
              list: eyeCareThemes
            }
          ].map((group) => (
            <section key={group.key} className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-muted-foreground">{group.title}</span>
                {group.activeName && (
                  <span className="truncate text-xs text-subtle-foreground">{group.activeName}</span>
                )}
              </div>
              <div className="grid grid-cols-2 gap-1.5">
                {group.list.map((theme) => {
                  const active = effectiveShell.id === theme.id
                  return (
                    <button
                      key={theme.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => handleSelectShellTheme(theme)}
                      className={cn(
                        'flex items-center gap-2 rounded-lg border px-2 py-1.5 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-brand/40',
                        active
                          ? 'border-brand bg-selected text-foreground'
                          : 'border-line-subtle bg-surface-2 text-muted-foreground hover:border-line hover:text-foreground'
                      )}
                    >
                      <span className="flex h-4 w-6 shrink-0 overflow-hidden rounded-sm border border-line">
                        <span className="flex-1" style={{ backgroundColor: theme.previewColors[0] }} />
                        <span className="flex-1" style={{ backgroundColor: theme.previewColors[2] }} />
                      </span>
                      <span className="min-w-0 flex-1 truncate text-xs font-medium">{theme.name}</span>
                      {active && <Check className="size-3.5 shrink-0 text-brand" />}
                    </button>
                  )
                })}
              </div>
            </section>
          ))}

          {/* 4. 终端字号与行高同行左右排布 */}
          <section className="space-y-1.5">
            <div className="text-xs font-medium text-muted-foreground">
              {isZh ? '终端字号与行高' : 'Terminal Typography'}
            </div>
            <div className="grid grid-cols-2 divide-x divide-line-subtle rounded-lg border border-line-subtle bg-surface-2">
              <div className="flex items-center justify-between gap-1 px-2 py-1.5">
                <span className="shrink-0 text-xs text-muted-foreground whitespace-nowrap">
                  {isZh ? '字号' : 'Size'}
                </span>
                <div className="flex shrink-0 items-center gap-0.5">
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    disabled={currentFontSize <= 10}
                    aria-label={isZh ? '减小终端字号' : 'Decrease terminal font size'}
                    onClick={() => adjustFontSize(-1)}
                  >
                    <Minus className="size-3" />
                  </Button>
                  <span className="w-9 text-center font-mono text-xs tabular-nums text-foreground">
                    {currentFontSize}px
                  </span>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    disabled={currentFontSize >= 24}
                    aria-label={isZh ? '增大终端字号' : 'Increase terminal font size'}
                    onClick={() => adjustFontSize(1)}
                  >
                    <Plus className="size-3" />
                  </Button>
                </div>
              </div>
              <div className="flex items-center justify-between gap-1 px-2 py-1.5">
                <span className="shrink-0 text-xs text-muted-foreground whitespace-nowrap">
                  {isZh ? '行高' : 'Line'}
                </span>
                <div className="flex shrink-0 items-center gap-0.5">
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    disabled={currentLineHeight <= 1.0}
                    aria-label={isZh ? '减小终端行高' : 'Decrease terminal line height'}
                    onClick={() => adjustLineHeight(-0.05)}
                  >
                    <Minus className="size-3" />
                  </Button>
                  <span className="w-9 text-center font-mono text-xs tabular-nums text-foreground">
                    {currentLineHeight.toFixed(2)}
                  </span>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    disabled={currentLineHeight >= 1.8}
                    aria-label={isZh ? '增大终端行高' : 'Increase terminal line height'}
                    onClick={() => adjustLineHeight(0.05)}
                  >
                    <Plus className="size-3" />
                  </Button>
                </div>
              </div>
            </div>
          </section>
        </div>

        {/* 右栏：终端配色列表 / 21 色槽编辑切换 */}
        <div className="flex min-h-0 flex-col overflow-hidden bg-popover">
          <div
            role="tablist"
            aria-label={isZh ? '终端配色视图切换' : 'Terminal theme view tabs'}
            className="flex shrink-0 items-center justify-between gap-2 border-b border-line-subtle px-4 py-2"
          >
            <div className="inline-flex items-center gap-1 rounded-lg border border-line-subtle bg-hover p-0.5">
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'presets'}
                onClick={() => setTab('presets')}
                className={cn(
                  'rounded-md px-3 py-1 text-xs font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-brand/40',
                  tab === 'presets'
                    ? 'bg-[var(--segment-active)] text-foreground ring-1 ring-line shadow-[var(--btn-secondary-shadow)]'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                {isZh ? '终端配色列表' : 'Terminal Themes'}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'editor'}
                onClick={() => {
                  if (tab !== 'editor') {
                    openEditorFromPreset()
                  }
                }}
                className={cn(
                  'rounded-md px-3 py-1 text-xs font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-brand/40',
                  tab === 'editor'
                    ? 'bg-[var(--segment-active)] text-foreground ring-1 ring-line shadow-[var(--btn-secondary-shadow)]'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                {isZh ? '21 色槽编辑' : '21-Slot Editor'}
              </button>
            </div>

            {tab === 'presets' && (
              <div className="flex items-center gap-2">
                <span className="text-xs text-subtle-foreground tabular-nums">
                  {filteredTermThemes.length} / {allTermThemes.length}
                </span>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => openEditorFromPreset()}
                >
                  <Plus className="size-3.5" />
                  <span>{isZh ? '新建配色' : 'New Theme'}</span>
                </Button>
              </div>
            )}
          </div>

          {tab === 'presets' ? (
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line-subtle px-4 py-2.5">
                <div className="relative min-w-44 flex-1">
                  <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-subtle-foreground" />
                  <Input
                    value={termQuery}
                    onChange={(e) => setTermQuery(e.target.value)}
                    placeholder={isZh ? '筛选终端配色...' : 'Filter terminal themes...'}
                    className="h-7 pl-8 text-xs"
                  />
                </div>
                <div className="flex shrink-0 items-center gap-1 rounded-lg border border-line-subtle bg-hover p-0.5">
                  {(
                    [
                      { id: 'all', label: t('common.all') },
                      { id: 'dark', label: t('settings.themeDark') },
                      { id: 'light', label: t('settings.themeLight') },
                      { id: 'custom', label: t('common.custom') }
                    ] as const
                  ).map((f) => (
                    <button
                      key={f.id}
                      type="button"
                      aria-pressed={termFilter === f.id}
                      onClick={() => setTermFilter(f.id)}
                      className={cn(
                        'rounded-md px-2 py-0.5 text-xs whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-brand/40',
                        termFilter === f.id
                          ? 'bg-[var(--segment-active)] font-medium text-foreground ring-1 ring-line shadow-[var(--btn-secondary-shadow)]'
                          : 'text-muted-foreground hover:text-foreground'
                      )}
                    >
                      {f.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-4">
                <button
                  type="button"
                  aria-pressed={!activeTermId}
                  onClick={() => handleSelectTerminalTheme('')}
                  className={cn(
                    'flex w-full items-center justify-between rounded-lg border px-3 py-2 text-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-brand/40',
                    !activeTermId
                      ? 'border-brand bg-selected font-medium text-foreground'
                      : 'border-line-subtle bg-surface-2 text-muted-foreground hover:border-line hover:text-foreground'
                  )}
                >
                  <span>{isZh ? '跟随应用壳体主题' : 'Follow App Shell Theme'}</span>
                  {!activeTermId && <Check className="size-3.5 shrink-0 text-brand" />}
                </button>

                {filteredTermThemes.length === 0 ? (
                  <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-line bg-surface-2/60 px-3 py-8 text-center">
                    <span className="text-xs text-muted-foreground">
                      {termFilter === 'custom' && !termQuery.trim()
                        ? isZh
                          ? '暂无自定义终端配色'
                          : 'No custom terminal themes yet'
                        : isZh
                          ? '没有匹配的终端配色'
                          : 'No matching terminal themes'}
                    </span>
                    <div className="flex items-center gap-1.5">
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => openEditorFromPreset()}
                      >
                        <Plus className="size-3.5" />
                        <span>{isZh ? '新建配色' : 'New Theme'}</span>
                      </Button>
                      {termQuery.trim() && (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => setTermQuery('')}
                        >
                          {t('common.reset')}
                        </Button>
                      )}
                    </div>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                    {filteredTermThemes.map((preset) => {
                      const active = activeTermId === preset.id
                      return (
                        <div
                          key={preset.id}
                          className={cn(
                            'flex items-center gap-2 rounded-lg border px-2.5 py-1.5 transition-colors',
                            active
                              ? 'border-brand bg-selected'
                              : 'border-line-subtle bg-surface-2 hover:border-line'
                          )}
                        >
                          <button
                            type="button"
                            onClick={() => handleSelectTerminalTheme(preset.id)}
                            className="flex min-w-0 flex-1 items-center gap-2 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-brand/40"
                          >
                            <span
                              className="flex h-6 w-9 shrink-0 items-center justify-center gap-0.5 rounded-sm border border-line px-1"
                              style={{ backgroundColor: preset.colors.background }}
                            >
                              <span
                                className="size-1.5 rounded-full"
                                style={{ backgroundColor: preset.colors.red }}
                              />
                              <span
                                className="size-1.5 rounded-full"
                                style={{ backgroundColor: preset.colors.green }}
                              />
                              <span
                                className="size-1.5 rounded-full"
                                style={{ backgroundColor: preset.colors.blue }}
                              />
                            </span>
                            <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
                              {preset.name}
                            </span>
                          </button>
                          <div className="flex shrink-0 items-center gap-1">
                            {preset.category === 'custom' && (
                              <Button
                                variant="ghost"
                                size="xs"
                                onClick={() => void handleDeleteCustomTheme(preset.id)}
                                title={t('common.delete')}
                                className="px-1.5 text-xs"
                              >
                                <Trash2 className="size-3.5" />
                                <span>{t('common.delete')}</span>
                              </Button>
                            )}
                            <Button
                              variant="ghost"
                              size="xs"
                              onClick={() => openEditorFromPreset(preset)}
                              title={isZh ? '基于此配色编辑' : 'Edit copy'}
                              className="px-1.5 text-xs"
                            >
                              <Pencil className="size-3.5" />
                              <span>{t('common.edit')}</span>
                            </Button>
                          </div>
                          {active && <Check className="size-3.5 shrink-0 text-brand" />}
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
            </div>
          ) : (
            /* 21 色槽可视化编辑器 */
            <div className="flex min-h-0 flex-1 flex-col">
              <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
                {/* 实时微型终端预览窗 */}
                <div
                  className="rounded-lg border border-line-subtle p-2.5 font-mono text-xs leading-relaxed"
                  style={{
                    backgroundColor: draftColors.background,
                    color: draftColors.foreground
                  }}
                >
                  <div>
                    <span style={{ color: draftColors.green }}>root@prod-01</span>
                    <span style={{ color: draftColors.white }}>:</span>
                    <span style={{ color: draftColors.blue }}>~/app</span>
                    <span style={{ color: draftColors.foreground }}>$ git status </span>
                    <span
                      className="inline-block h-3.5 w-1.5 align-middle"
                      style={{ backgroundColor: draftColors.cursor }}
                    />
                  </div>
                  <div className="mt-1 flex flex-wrap gap-2 text-[11px]">
                    <span style={{ color: draftColors.red }}>ERR</span>
                    <span style={{ color: draftColors.yellow }}>WARN</span>
                    <span style={{ color: draftColors.cyan }}>INFO</span>
                    <span style={{ color: draftColors.magenta }}>DEBUG</span>
                    <span
                      className="rounded-xs px-1"
                      style={{ backgroundColor: draftColors.selectionBackground }}
                    >
                      selected
                    </span>
                  </div>
                </div>

                {/* 配色名称同行左右结构 */}
                <div className="flex items-center gap-3">
                  <Label
                    htmlFor="quick-theme-editor-name"
                    className="w-20 shrink-0 text-sm font-medium text-muted-foreground"
                  >
                    {isZh ? '配色名称' : 'Theme Name'}
                  </Label>
                  <Input
                    id="quick-theme-editor-name"
                    value={editorName}
                    onChange={(e) => setEditorName(e.target.value)}
                    className="h-8 min-w-0 flex-1 text-sm"
                  />
                </div>

                {(['core', 'ansi', 'bright'] as const).map((group) => (
                  <div key={group} className="space-y-1.5">
                    <div className="text-xs font-medium text-muted-foreground">
                      {group === 'core'
                        ? isZh
                          ? '基础色槽 (5)'
                          : 'Core Slots (5)'
                        : group === 'ansi'
                          ? isZh
                            ? '标准 ANSI 8 色'
                            : 'ANSI Normal (8)'
                          : isZh
                            ? '高亮 ANSI 8 色'
                            : 'ANSI Bright (8)'}
                    </div>
                    <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
                      {TERMINAL_COLOR_SLOT_META.filter((m) => m.group === group).map((slot) => {
                        const currentVal = draftColors[slot.key] ?? ''
                        const validHex = isValidHexColor(currentVal)
                        const pickerHex = normalizeHexColor(currentVal, '#000000').slice(0, 7)
                        return (
                          <div
                            key={slot.key}
                            className={cn(
                              'flex items-center gap-1.5 rounded-md border bg-surface-2 px-1.5 py-1 transition-colors',
                              validHex ? 'border-line-subtle' : 'border-danger/60'
                            )}
                          >
                            <input
                              type="color"
                              value={pickerHex}
                              aria-label={isZh ? slot.label : slot.labelEn}
                              onChange={(e) =>
                                setDraftColors((prev) => ({ ...prev, [slot.key]: e.target.value }))
                              }
                              className="size-5 shrink-0 cursor-pointer rounded-xs border border-line bg-transparent p-0"
                            />
                            <div className="min-w-0 flex-1">
                              <div className="truncate text-[11px] text-muted-foreground">
                                {isZh ? slot.label : slot.labelEn}
                              </div>
                              <input
                                type="text"
                                value={currentVal}
                                aria-invalid={!validHex}
                                onChange={(e) =>
                                  setDraftColors((prev) => ({ ...prev, [slot.key]: e.target.value }))
                                }
                                className={cn(
                                  'w-full bg-transparent font-mono text-[11px] outline-none',
                                  validHex ? 'text-foreground' : 'text-danger'
                                )}
                              />
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  </div>
                ))}
              </div>

              <div className="flex shrink-0 items-center justify-end gap-2 border-t border-line-subtle px-4 py-2.5">
                <Button variant="secondary" size="sm" onClick={() => setTab('presets')}>
                  {t('common.cancel')}
                </Button>
                <Button variant="default" size="sm" onClick={() => void handleSaveCustomTheme()}>
                  {isZh ? '保存配色' : 'Save Theme'}
                </Button>
              </div>
            </div>
          )}
        </div>
      </div>
    </AppModal>
  )
}

export default QuickThemePopover
