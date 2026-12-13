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
import { usePiStore } from '@/stores/piStore'
import type { PiSkillInfo } from '@/types/arcssh'
import { AppModal, ConfirmDialog } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'
import { StatusBadge } from '@/components/ui/status-badge'
import { Switch } from '@/components/ui/switch'
import { cn } from '@/lib/utils'

export interface PiSkillsManagerModalProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

const ORIGIN_LABEL: Record<string, string> = {
  arcssh: 'ArcSSH',
  custom: '自定义',
  pi: 'Pi',
  claude: 'Claude',
  codex: 'Codex',
  agents: 'Agents'
}

export function PiSkillsManagerModal({ open, onOpenChange }: PiSkillsManagerModalProps) {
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

  useEffect(() => {
    if (!open) return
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
        toast.success(`已导入技能「${added.name}」并默认启用`)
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
      toast.success(`已删除自定义技能「${target.name}」`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyId('')
    }
  }

  const handleCopyPath = async () => {
    if (!selectedSkill?.path) return
    try {
      await navigator.clipboard.writeText(selectedSkill.path)
      setCopiedPath(true)
      window.setTimeout(() => setCopiedPath(false), 1400)
    } catch {
      toast.error('复制路径失败')
    }
  }

  const renderSkillRow = (skill: PiSkillInfo) => {
    const active = selectedId === skill.id
    const originText = skill.origin ? ORIGIN_LABEL[skill.origin] ?? skill.origin : ''
    return (
      <div
        key={skill.id}
        role="button"
        tabIndex={0}
        onClick={() => setSelectedId(skill.id)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            setSelectedId(skill.id)
          }
        }}
        className={cn(
          'group flex cursor-pointer items-center justify-between gap-2 rounded-md px-2.5 py-2 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-brand/35',
          active ? 'bg-selected text-foreground' : 'hover:bg-hover text-foreground'
        )}
      >
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-sm font-medium">{skill.name}</span>
            {skill.source === 'system' && originText && (
              <span className="shrink-0 rounded-sm bg-surface-2 px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
                {originText}
              </span>
            )}
          </div>
          {skill.description && (
            <div className="mt-0.5 truncate text-xs text-muted-foreground">
              {skill.description}
            </div>
          )}
        </div>

        <div
          className="flex shrink-0 items-center gap-1.5"
          onClick={(e) => e.stopPropagation()}
        >
          {skill.editable && (
            <Button
              variant="ghost"
              size="icon-sm"
              className="opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 text-muted-foreground hover:text-danger"
              disabled={busyId === skill.id}
              onClick={() => setDeleteTarget(skill)}
              title="删除自定义技能"
              aria-label={`删除 ${skill.name}`}
            >
              <Trash2 className="size-3.5" />
            </Button>
          )}
          <Switch
            size="sm"
            checked={skill.enabled}
            disabled={busyId === skill.id}
            aria-label={`切换技能 ${skill.name}`}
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
        title="AI 助手 Skills 管理"
        icon={<BookMarked className="size-4" />}
        size="xl"
        height="lg"
        bodyPadding="none"
        bodyScrollable={false}
        headerExtra={
          <div className="flex items-center gap-1.5">
            <StatusBadge tone="info">已生效 {enabledCount}</StatusBadge>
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
              <span>导入技能</span>
            </Button>
            <Button
              size="icon-sm"
              variant="ghost"
              disabled={skillsLoading}
              onClick={() => void loadSkills().catch(() => {})}
              title="重新扫描 Skills"
              aria-label="重新扫描 Skills"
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
            <ShieldCheck className="size-3.5 text-success" />
            <span>本机外部 Skills 默认严格隔离，仅勾选后通过显式白名单挂载</span>
          </span>
        }
        footerRight={
          <Button variant="secondary" size="md" onClick={() => onOpenChange(false)}>
            完成
          </Button>
        }
      >
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {/* 左侧三分组技能列表 */}
          <div className="flex w-[340px] shrink-0 flex-col border-r border-line-subtle bg-surface-1">
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-3">
              {/* 分组一：内置技能 */}
              <section className="space-y-1">
                <div className="flex items-center justify-between px-2 py-1">
                  <span className="text-xs font-semibold text-foreground">内置技能</span>
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {builtinSkills.filter((s) => s.enabled).length}/{builtinSkills.length}
                  </span>
                </div>
                <div className="space-y-0.5">{builtinSkills.map(renderSkillRow)}</div>
              </section>

              {/* 分组二：自定义技能 */}
              <section className="space-y-1">
                <div className="flex items-center justify-between px-2 py-1">
                  <span className="text-xs font-semibold text-foreground">自定义技能</span>
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {customSkills.length}
                  </span>
                </div>
                {customSkills.length === 0 ? (
                  <button
                    type="button"
                    disabled={importing}
                    onClick={() => void handleImport()}
                    className="flex w-full items-center justify-center gap-1.5 rounded-md bg-surface-2 px-3 py-2.5 text-xs text-muted-foreground transition-colors hover:bg-hover hover:text-foreground"
                  >
                    <Upload className="size-3.5" />
                    <span>导入 SKILL.md 或 .md 技能文件</span>
                  </button>
                ) : (
                  <div className="space-y-0.5">{customSkills.map(renderSkillRow)}</div>
                )}
              </section>

              {/* 分组三：本机环境技能（默认全部隔离关闭） */}
              <section className="space-y-1">
                <div className="flex items-center justify-between px-2 py-1">
                  <span className="text-xs font-semibold text-foreground">本机环境技能</span>
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {systemSkills.filter((s) => s.enabled).length}/{systemSkills.length}
                  </span>
                </div>
                {systemSkills.length === 0 ? (
                  <div className="rounded-md bg-surface-2 px-3 py-2.5 text-xs text-muted-foreground">
                    未检测到本机外部 Skills
                  </div>
                ) : (
                  <div className="space-y-0.5">{systemSkills.map(renderSkillRow)}</div>
                )}
              </section>
            </div>
          </div>

          {/* 右侧只读预览区 */}
          <div className="flex min-w-0 flex-1 flex-col bg-popover">
            {selectedSkill ? (
              <>
                <div className="flex shrink-0 items-center justify-between gap-3 border-b border-line-subtle px-5 py-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <FileText className="size-4 shrink-0 text-muted-foreground" />
                      <h3 className="truncate text-base font-semibold text-foreground">
                        {selectedSkill.name}
                      </h3>
                      <StatusBadge tone={selectedSkill.enabled ? 'success' : 'neutral'}>
                        {selectedSkill.enabled ? '已启用' : '未启用'}
                      </StatusBadge>
                      <span className="rounded-sm bg-surface-2 px-1.5 py-0.5 text-xs text-muted-foreground">
                        {selectedSkill.source === 'builtin'
                          ? '内置'
                          : selectedSkill.source === 'custom'
                            ? '自定义'
                            : ORIGIN_LABEL[selectedSkill.origin || ''] || '本机'}
                      </span>
                    </div>
                    <div className="mt-1 flex items-center gap-1.5">
                      <span className="truncate font-mono text-xs text-muted-foreground">
                        {selectedSkill.path}
                      </span>
                      <button
                        type="button"
                        onClick={() => void handleCopyPath()}
                        className="inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-hover hover:text-foreground"
                        title="复制文件路径"
                      >
                        {copiedPath ? (
                          <Check className="size-3 text-success" />
                        ) : (
                          <Copy className="size-3" />
                        )}
                      </button>
                    </div>
                  </div>
                  <Switch
                    checked={selectedSkill.enabled}
                    disabled={busyId === selectedSkill.id}
                    aria-label={`启用或停用 ${selectedSkill.name}`}
                    onCheckedChange={(checked) => void handleToggle(selectedSkill, checked)}
                  />
                </div>

                <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
                  {previewLoading ? (
                    <div className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground">
                      <Loader2 className="size-4 animate-spin" />
                      <span>加载技能内容…</span>
                    </div>
                  ) : (
                    <pre className="selectable font-mono text-xs leading-relaxed whitespace-pre-wrap break-words text-foreground">
                      {previewContent || '（空文件）'}
                    </pre>
                  )}
                </div>
              </>
            ) : (
              <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
                选择左侧任意 Skill 查看只读内容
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
        title="删除自定义技能"
        description={
          deleteTarget
            ? `确定删除「${deleteTarget.name}」吗？删除后将从 ArcSSH 自定义技能目录移除。`
            : undefined
        }
        tone="danger"
        confirmText="删除技能"
        loading={Boolean(deleteTarget && busyId === deleteTarget.id)}
        onConfirm={handleConfirmDelete}
      />
    </>
  )
}

export default PiSkillsManagerModal
