import { useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { useShallow } from 'zustand/react/shallow'
import {
  BookMarked,
  Check,
  Copy,
  FileText,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Trash2,
  Upload
} from '@/components/icons'
import { useI18n } from '@/lib/i18n'
import { copyTextCrossPlatform } from '@/lib/platform'
import { useResizableDimension } from '@/lib/useResizableDimension'
import { usePiStore } from '@/stores/piStore'
import type { PiSkillInfo } from '@/types/arcssh'
import { AppModal, ConfirmDialog } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'
import { SegmentedTabs } from '@/components/ui/segmented-tabs'
import { StatusBadge } from '@/components/ui/status-badge'
import { Switch } from '@/components/ui/switch'
import { AiMarkdownView } from '@/components/pi/AiMarkdownView'
import { cn } from '@/lib/utils'

export interface PiSkillsManagerModalProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

function unquoteYamlScalar(raw: string): string {
  const s = raw.trim()
  if (
    s.length >= 2 &&
    ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))
  ) {
    return s.slice(1, -1)
  }
  return s
}

function parseSkillDocument(raw: string): { meta: Array<{ key: string; value: string }>; body: string } {
  const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')
  let startIdx = 0
  while (startIdx < lines.length && lines[startIdx].trim() === '') startIdx++

  if (lines[startIdx]?.trim() !== '---') {
    return { meta: [], body: normalized }
  }

  let endIdx = -1
  for (let i = startIdx + 1; i < lines.length; i++) {
    const t = lines[i].trim()
    if (t === '---' || t === '...') {
      endIdx = i
      break
    }
  }
  if (endIdx < 0) {
    return { meta: [], body: normalized }
  }

  const meta: Array<{ key: string; value: string }> = []
  let current: { key: string; value: string } | null = null
  for (let i = startIdx + 1; i < endIdx; i++) {
    const ln = lines[i]
    if (!ln.trim() || ln.trim().startsWith('#')) continue
    if (/^\s+/.test(ln) && current) {
      current.value = `${current.value}${current.value ? ' ' : ''}${ln.trim()}`
      continue
    }
    const kv = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(ln)
    if (kv) {
      if (current && current.value.trim()) meta.push(current)
      let val = kv[2].trim()
      if (val === '|' || val === '>') val = ''
      else val = unquoteYamlScalar(val)
      current = { key: kv[1], value: val }
    }
  }
  if (current && current.value.trim()) meta.push(current)

  const body = lines.slice(endIdx + 1).join('\n').replace(/^\n+/, '')
  return { meta, body }
}

function getOriginLabel(origin: string | undefined, isZh: boolean): string {
  if (!origin) return ''
  switch (origin) {
    case 'arcssh':
      return 'ArcSSH'
    case 'custom':
      return isZh ? '自定义' : 'Custom'
    case 'pi':
      return 'Pi'
    case 'claude':
      return 'Claude'
    case 'codex':
      return 'Codex'
    case 'agents':
      return 'Agents'
    default:
      return origin
  }
}

export function PiSkillsManagerModal({ open, onOpenChange }: PiSkillsManagerModalProps) {
  const { t, isZh } = useI18n()
  const {
    skills,
    skillsLoading,
    loadSkills,
    setSkillEnabled,
    importSkillDialog,
    deleteCustomSkill,
    readSkillContent
  } = usePiStore(
    useShallow((s) => ({
      skills: s.skills,
      skillsLoading: s.skillsLoading,
      loadSkills: s.loadSkills,
      setSkillEnabled: s.setSkillEnabled,
      importSkillDialog: s.importSkillDialog,
      deleteCustomSkill: s.deleteCustomSkill,
      readSkillContent: s.readSkillContent
    }))
  )

  const [selectedId, setSelectedId] = useState<string>('')
  const [previewContent, setPreviewContent] = useState<string>('')
  const [previewLoading, setPreviewLoading] = useState(false)
  const [busyId, setBusyId] = useState<string>('')
  const [importing, setImporting] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<PiSkillInfo | null>(null)
  const [copiedPath, setCopiedPath] = useState(false)
  const [copiedContent, setCopiedContent] = useState(false)
  const [viewMode, setViewMode] = useState<'preview' | 'raw'>('preview')

  const listResize = useResizableDimension({
    axis: 'horizontal',
    edge: 'end',
    defaultValue: 296,
    min: 210,
    max: (vw) => Math.max(210, Math.min(460, vw - 420)),
    storageKey: 'arcssh:skills-sidebar-width',
    label: isZh ? '调整技能列表宽度' : 'Resize skills list'
  })

  useEffect(() => {
    if (!open) return
    setViewMode('preview')
    void loadSkills()
      .then((list) => {
        setSelectedId((prev) => {
          if (prev && list.some((s) => s.id === prev)) return prev
          return list[0]?.id ?? ''
        })
      })
      .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
  }, [open, loadSkills])

  const selectedSkill = useMemo(
    () => skills.find((s) => s.id === selectedId) ?? null,
    [skills, selectedId]
  )

  const parsedDoc = useMemo(() => parseSkillDocument(previewContent), [previewContent])
  const visibleMeta = useMemo(
    () => parsedDoc.meta.filter((item) => item.key.toLowerCase() !== 'name'),
    [parsedDoc.meta]
  )
  const descriptionMeta = useMemo(
    () => visibleMeta.find((item) => item.key.toLowerCase() === 'description') ?? null,
    [visibleMeta]
  )
  const extraMeta = useMemo(
    () => visibleMeta.filter((item) => item.key.toLowerCase() !== 'description'),
    [visibleMeta]
  )

  useEffect(() => {
    if (!open || !selectedId) {
      setPreviewContent('')
      return
    }
    let cancelled = false
    setPreviewLoading(true)
    void readSkillContent(selectedId)
      .then((text) => {
        if (!cancelled) {
          setPreviewContent(text)
          setPreviewLoading(false)
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setPreviewContent('')
          setPreviewLoading(false)
          toast.error(err instanceof Error ? err.message : String(err))
        }
      })
    return () => {
      cancelled = true
    }
  }, [open, selectedId, readSkillContent])

  const { builtinSkills, customSkills, systemSkills, enabledCount } = useMemo(() => {
    const builtin: PiSkillInfo[] = []
    const custom: PiSkillInfo[] = []
    const system: PiSkillInfo[] = []
    let active = 0
    for (const item of skills) {
      if (item.enabled) active++
      if (item.source === 'builtin') builtin.push(item)
      else if (item.source === 'custom') custom.push(item)
      else system.push(item)
    }
    return {
      builtinSkills: builtin,
      customSkills: custom,
      systemSkills: system,
      enabledCount: active
    }
  }, [skills])

  const handleToggle = async (skill: PiSkillInfo, nextEnabled: boolean) => {
    setBusyId(skill.id)
    try {
      await setSkillEnabled(skill.id, nextEnabled)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyId('')
    }
  }

  const handleImport = async () => {
    setImporting(true)
    try {
      const beforeIds = new Set(skills.map((s) => s.id))
      const updated = await importSkillDialog()
      const added = updated.find((s) => s.source === 'custom' && !beforeIds.has(s.id))
      if (added) {
        setSelectedId(added.id)
        toast.success(
          isZh
            ? `已导入技能「${added.name}」并默认启用`
            : `Imported skill "${added.name}" and enabled it`
        )
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setImporting(false)
    }
  }

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return
    const target = deleteTarget
    setBusyId(target.id)
    try {
      const updated = await deleteCustomSkill(target.id)
      setDeleteTarget(null)
      if (selectedId === target.id) {
        setSelectedId(updated[0]?.id ?? '')
      }
      toast.success(
        isZh ? `已删除自定义技能「${target.name}」` : `Deleted custom skill "${target.name}"`
      )
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyId('')
    }
  }

  const handleCopyPath = async () => {
    if (!selectedSkill?.path) return
    const ok = await copyTextCrossPlatform(selectedSkill.path)
    if (ok) {
      setCopiedPath(true)
      window.setTimeout(() => setCopiedPath(false), 1400)
    } else {
      toast.error(isZh ? '复制路径失败' : 'Failed to copy path')
    }
  }

  const handleCopyContent = async () => {
    if (!previewContent) return
    const ok = await copyTextCrossPlatform(previewContent)
    if (ok) {
      setCopiedContent(true)
      window.setTimeout(() => setCopiedContent(false), 1400)
    } else {
      toast.error(isZh ? '复制内容失败' : 'Failed to copy content')
    }
  }

  const renderSkillRow = (skill: PiSkillInfo) => {
    const active = selectedId === skill.id
    const originText = getOriginLabel(skill.origin, isZh)
    return (
      <div
        key={skill.id}
        className={cn(
          'group flex items-center justify-between gap-2 rounded-md px-2 py-1.5 transition-colors',
          active ? 'bg-selected text-foreground' : 'hover:bg-hover text-foreground'
        )}
      >
        <button
          type="button"
          onClick={() => setSelectedId(skill.id)}
          className="min-w-0 flex-1 rounded-sm px-0.5 py-0.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-brand/35"
        >
          <div className="flex items-center gap-1.5">
            <span className="truncate text-sm font-medium">{skill.name}</span>
            {skill.source === 'system' && originText && (
              <span className="shrink-0 whitespace-nowrap rounded-sm bg-surface-2 px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
                {originText}
              </span>
            )}
          </div>
          {skill.description && (
            <div className="mt-0.5 truncate text-xs text-muted-foreground">
              {skill.description}
            </div>
          )}
        </button>

        <div className="flex shrink-0 items-center gap-1.5">
          {skill.editable && (
            <Button
              variant="ghost"
              size="xs"
              disabled={busyId === skill.id}
              onClick={() => setDeleteTarget(skill)}
              title={isZh ? '删除自定义技能' : 'Delete custom skill'}
              aria-label={`${t('common.delete')} ${skill.name}`}
            >
              <Trash2 className="size-3.5" />
              <span>{t('common.delete')}</span>
            </Button>
          )}
          <Switch
            size="sm"
            checked={skill.enabled}
            disabled={busyId === skill.id}
            aria-label={isZh ? `切换技能 ${skill.name}` : `Toggle skill ${skill.name}`}
            onCheckedChange={(checked) => void handleToggle(skill, checked)}
          />
        </div>
      </div>
    )
  }

  return (
    <>
      <AppModal
        open={open}
        onOpenChange={onOpenChange}
        title={isZh ? 'AI 助手技能管理' : 'AI Skills Manager'}
        icon={<BookMarked className="size-4" />}
        size="xl"
        height="lg"
        bodyPadding="none"
        bodyScrollable={false}
        headerExtra={
          <div className="flex items-center gap-1.5">
            <StatusBadge tone="info">
              {isZh ? `已生效 ${enabledCount}` : `${enabledCount} Active`}
            </StatusBadge>
            <Button
              size="sm"
              variant="secondary"
              disabled={importing}
              onClick={() => void handleImport()}
            >
              {importing ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <Upload className="size-3.5" />
              )}
              <span>{isZh ? '导入技能' : t('common.import')}</span>
            </Button>
            <Button
              size="icon-sm"
              variant="ghost"
              disabled={skillsLoading}
              onClick={() => void loadSkills().catch(() => {})}
              title={isZh ? '重新扫描技能' : t('common.refresh')}
              aria-label={isZh ? '重新扫描技能' : 'Rescan skills'}
            >
              {skillsLoading ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <RefreshCw className="size-3.5" />
              )}
            </Button>
          </div>
        }
        footerLeft={
          <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
            <ShieldCheck className="size-3.5 shrink-0 text-success" />
            <span>
              {isZh
                ? '外部技能默认隔离，开启后生效'
                : 'External skills are isolated until enabled'}
            </span>
          </span>
        }
        footerRight={
          <Button variant="secondary" size="lg" onClick={() => onOpenChange(false)}>
            {t('common.close')}
          </Button>
        }
      >
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {/* 左侧三分组技能列表 */}
          <div
            style={{ width: `${listResize.size}px` }}
            className="flex shrink-0 flex-col bg-surface-1"
          >
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-3">
              {/* 分组一：内置技能 */}
              <section className="space-y-1">
                <div className="flex items-center justify-between px-2 py-1">
                  <span className="text-xs font-semibold text-foreground">
                    {isZh ? '内置技能' : 'Built-in Skills'}
                  </span>
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {builtinSkills.filter((s) => s.enabled).length}/{builtinSkills.length}
                  </span>
                </div>
                <div className="space-y-0.5">{builtinSkills.map(renderSkillRow)}</div>
              </section>

              {/* 分组二：自定义技能 */}
              <section className="space-y-1">
                <div className="flex items-center justify-between px-2 py-1">
                  <span className="text-xs font-semibold text-foreground">
                    {isZh ? '自定义技能' : 'Custom Skills'}
                  </span>
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {customSkills.length}
                  </span>
                </div>
                {customSkills.length === 0 ? (
                  <button
                    type="button"
                    disabled={importing}
                    onClick={() => void handleImport()}
                    className="flex w-full items-center justify-center gap-1.5 rounded-md border border-line-subtle bg-surface-2 px-3 py-2.5 text-xs text-muted-foreground transition-colors hover:bg-hover hover:text-foreground"
                  >
                    <Upload className="size-3.5 shrink-0" />
                    <span>
                      {isZh ? '导入 SKILL.md 或 .md 技能文件' : 'Import SKILL.md or .md file'}
                    </span>
                  </button>
                ) : (
                  <div className="space-y-0.5">{customSkills.map(renderSkillRow)}</div>
                )}
              </section>

              {/* 分组三：本机环境技能（默认全部隔离关闭） */}
              <section className="space-y-1">
                <div className="flex items-center justify-between px-2 py-1">
                  <span className="text-xs font-semibold text-foreground">
                    {isZh ? '本机环境技能' : 'Local Environment Skills'}
                  </span>
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {systemSkills.filter((s) => s.enabled).length}/{systemSkills.length}
                  </span>
                </div>
                {systemSkills.length === 0 ? (
                  <div className="rounded-md border border-line-subtle bg-surface-2 px-3 py-2.5 text-xs text-muted-foreground">
                    {isZh ? '未检测到本机外部 Skills' : 'No local external skills found'}
                  </div>
                ) : (
                  <div className="space-y-0.5">{systemSkills.map(renderSkillRow)}</div>
                )}
              </section>
            </div>
          </div>
          <div {...listResize.handleProps} className="arc-split-handle-v" />

          {/* 右侧只读预览区 */}
          <div className="flex min-w-0 flex-1 flex-col bg-popover">
            {selectedSkill ? (
              <>
                <div className="flex shrink-0 items-center justify-between gap-3 border-b border-line-subtle px-4 py-2.5">
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 items-center gap-2">
                      <FileText className="size-4 shrink-0 text-muted-foreground" />
                      <h3
                        className="truncate text-base font-semibold text-foreground"
                        title={selectedSkill.name}
                      >
                        {selectedSkill.name}
                      </h3>
                      <StatusBadge tone={selectedSkill.enabled ? 'success' : 'neutral'}>
                        {selectedSkill.enabled ? t('common.enabled') : t('common.disabled')}
                      </StatusBadge>
                      <span className="shrink-0 whitespace-nowrap rounded-sm bg-surface-2 px-1.5 py-0.5 text-xs text-muted-foreground">
                        {selectedSkill.source === 'builtin'
                          ? isZh
                            ? '内置'
                            : 'Built-in'
                          : selectedSkill.source === 'custom'
                            ? isZh
                              ? '自定义'
                              : 'Custom'
                            : getOriginLabel(selectedSkill.origin, isZh) ||
                              (isZh ? '本机' : 'Local')}
                      </span>
                    </div>
                    <div className="mt-1 flex items-center gap-1.5">
                      <span
                        className="truncate font-mono text-xs text-muted-foreground"
                        title={selectedSkill.path}
                      >
                        {selectedSkill.path}
                      </span>
                      <button
                        type="button"
                        onClick={() => void handleCopyPath()}
                        className="inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40"
                        title={t('sftp.copyPath')}
                        aria-label={t('sftp.copyPath')}
                      >
                        {copiedPath ? (
                          <Check className="size-3 text-success" />
                        ) : (
                          <Copy className="size-3" />
                        )}
                      </button>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <SegmentedTabs<'preview' | 'raw'>
                      size="xs"
                      value={viewMode}
                      onChange={setViewMode}
                      items={[
                        { value: 'preview', label: isZh ? '预览' : 'Preview' },
                        { value: 'raw', label: isZh ? '源码' : 'Raw' }
                      ]}
                    />
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      disabled={!previewContent}
                      onClick={() => void handleCopyContent()}
                      title={isZh ? '复制全文' : 'Copy full content'}
                      aria-label={isZh ? '复制全文' : 'Copy full content'}
                    >
                      {copiedContent ? (
                        <Check className="size-3.5 text-success" />
                      ) : (
                        <Copy className="size-3.5" />
                      )}
                    </Button>
                    <Switch
                      checked={selectedSkill.enabled}
                      disabled={busyId === selectedSkill.id}
                      aria-label={
                        isZh
                          ? `启用或停用 ${selectedSkill.name}`
                          : `Enable or disable ${selectedSkill.name}`
                      }
                      onCheckedChange={(checked) => void handleToggle(selectedSkill, checked)}
                    />
                  </div>
                </div>

                <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3.5">
                  {previewLoading ? (
                    <div className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground">
                      <Loader2 className="size-4 animate-spin" />
                      <span>{t('common.loading')}</span>
                    </div>
                  ) : !previewContent ? (
                    <div className="text-xs text-muted-foreground">
                      {isZh ? '（空文件）' : '(Empty file)'}
                    </div>
                  ) : viewMode === 'raw' ? (
                    <pre className="selectable font-mono text-xs leading-relaxed whitespace-pre-wrap break-words text-foreground">
                      {previewContent}
                    </pre>
                  ) : (
                    <div>
                      {visibleMeta.length > 0 && (
                        <div className="mb-4 space-y-1.5 rounded-lg border border-line-subtle bg-surface-1/75 px-3.5 py-2.5 text-xs">
                          {descriptionMeta && (
                            <p className="leading-relaxed text-foreground">
                              {descriptionMeta.value}
                            </p>
                          )}
                          {extraMeta.length > 0 && (
                            <div className="flex flex-wrap gap-x-4 gap-y-1 text-muted-foreground">
                              {extraMeta.map((item) => (
                                <span key={item.key} className="inline-flex items-baseline gap-1.5">
                                  <span className="font-mono text-[11px] text-subtle-foreground">
                                    {item.key}:
                                  </span>
                                  <span className="text-foreground">{item.value}</span>
                                </span>
                              ))}
                            </div>
                          )}
                        </div>
                      )}
                      {parsedDoc.body.trim() ? (
                        <AiMarkdownView text={parsedDoc.body} variant="document" />
                      ) : visibleMeta.length === 0 ? (
                        <pre className="selectable font-mono text-xs leading-relaxed whitespace-pre-wrap break-words text-foreground">
                          {previewContent}
                        </pre>
                      ) : null}
                    </div>
                  )}
                </div>
              </>
            ) : (
              <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
                {isZh ? '选择左侧技能查看内容' : 'Select a skill to preview'}
              </div>
            )}
          </div>
        </div>
      </AppModal>

      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={(next) => {
          if (!next) setDeleteTarget(null)
        }}
        title={isZh ? '删除自定义技能' : 'Delete Custom Skill'}
        description={
          deleteTarget
            ? isZh
              ? `删除后将从「${deleteTarget.name}」移除，不可恢复。`
              : `This will permanently remove "${deleteTarget.name}".`
            : undefined
        }
        tone="danger"
        confirmText={t('common.delete')}
        cancelText={t('common.cancel')}
        loading={Boolean(deleteTarget && busyId === deleteTarget.id)}
        onConfirm={handleConfirmDelete}
      />
    </>
  )
}

export default PiSkillsManagerModal
