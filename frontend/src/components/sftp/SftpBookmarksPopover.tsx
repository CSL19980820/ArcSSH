import { useCallback, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { Globe, Pencil, Plus, Server, Star, Terminal, Trash2 } from '@/components/icons'
import { cn } from '@/lib/utils'
import { useHostsStore } from '@/stores/hostsStore'
import type { GlobalBookmark } from '@/types/arcssh'
import { normalizeRemotePath } from '@/components/sftp/sftpCache'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { SegmentedTabs } from '@/components/ui/segmented-tabs'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'

const EMPTY_GLOBAL_BOOKMARKS: GlobalBookmark[] = []
const EMPTY_LEGACY_BOOKMARKS: string[] = []

interface ResolvedBookmarkItem {
  id: string
  name: string
  path: string
  scope: 'host' | 'global'
  legacy?: boolean
}

function defaultBookmarkName(path: string): string {
  const clean = path.replace(/\/+$/, '')
  if (!clean || clean === '/') return '根目录'
  return clean.split('/').pop() || clean
}

function makeBookmarkId(): string {
  return `bm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
}

export interface SftpBookmarksPopoverProps {
  hostId: string
  hostLegacyBookmarks?: string[]
  currentDir: string
  isBottom: boolean
  onNavigate: (dirPath: string) => void
  onCdTerminal: (dirPath: string) => void
}

export function SftpBookmarksPopover({
  hostId,
  hostLegacyBookmarks,
  currentDir,
  isBottom,
  onNavigate,
  onCdTerminal
}: SftpBookmarksPopoverProps) {
  const prefBookmarks = useHostsStore((s) => s.prefs.bookmarks ?? EMPTY_GLOBAL_BOOKMARKS)
  const [localBookmarks, setLocalBookmarks] = useState<string[]>([])
  const legacyBookmarks = hostId ? (hostLegacyBookmarks ?? EMPTY_LEGACY_BOOKMARKS) : localBookmarks

  const [open, setOpen] = useState(false)
  const [scopeTab, setScopeTab] = useState<'host' | 'global'>(() => (hostId ? 'host' : 'global'))
  const [formOpen, setFormOpen] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editingLegacyPath, setEditingLegacyPath] = useState<string | null>(null)
  const [nameInput, setNameInput] = useState('')
  const [pathInput, setPathInput] = useState('')
  const [scopeInput, setScopeInput] = useState<'host' | 'global'>(() => (hostId ? 'host' : 'global'))

  const hostBookmarkItems = useMemo<ResolvedBookmarkItem[]>(() => {
    const list: ResolvedBookmarkItem[] = []
    const seen = new Set<string>()
    if (hostId) {
      for (const bm of prefBookmarks) {
        if (bm.hostId !== hostId) continue
        const norm = normalizeRemotePath(bm.path)
        seen.add(norm)
        list.push({
          id: bm.id,
          name: bm.name?.trim() || defaultBookmarkName(norm),
          path: norm,
          scope: 'host'
        })
      }
    }
    for (const raw of legacyBookmarks) {
      const norm = normalizeRemotePath(raw)
      if (seen.has(norm)) continue
      seen.add(norm)
      list.push({
        id: `legacy:${norm}`,
        name: defaultBookmarkName(norm),
        path: norm,
        scope: 'host',
        legacy: true
      })
    }
    return list
  }, [hostId, prefBookmarks, legacyBookmarks])

  const globalBookmarkItems = useMemo<ResolvedBookmarkItem[]>(() => {
    const list: ResolvedBookmarkItem[] = []
    for (const bm of prefBookmarks) {
      if (bm.hostId) continue
      const norm = normalizeRemotePath(bm.path)
      list.push({
        id: bm.id,
        name: bm.name?.trim() || defaultBookmarkName(norm),
        path: norm,
        scope: 'global'
      })
    }
    return list
  }, [prefBookmarks])

  const normCurrent = normalizeRemotePath(currentDir)
  const isCurrentBookmarked =
    hostBookmarkItems.some((b) => b.path === normCurrent) ||
    globalBookmarkItems.some((b) => b.path === normCurrent)

  const activeList = scopeTab === 'host' ? hostBookmarkItems : globalBookmarkItems

  const resetForm = () => {
    setFormOpen(false)
    setEditingId(null)
    setEditingLegacyPath(null)
  }

  const openNewForm = useCallback(
    (initialScope?: 'host' | 'global') => {
      const targetScope = initialScope ?? (hostId ? scopeTab : 'global')
      setEditingId(null)
      setEditingLegacyPath(null)
      setNameInput(defaultBookmarkName(currentDir))
      setPathInput(currentDir)
      setScopeInput(hostId ? targetScope : 'global')
      setFormOpen(true)
    },
    [hostId, scopeTab, currentDir]
  )

  const openEditForm = useCallback(
    (item: ResolvedBookmarkItem) => {
      setEditingId(item.legacy ? null : item.id)
      setEditingLegacyPath(item.legacy ? item.path : null)
      setNameInput(item.name)
      setPathInput(item.path)
      setScopeInput(hostId ? item.scope : 'global')
      setFormOpen(true)
    },
    [hostId]
  )

  const handleSave = useCallback(async () => {
    const rawPath = pathInput.trim()
    if (!rawPath) {
      toast.warning('路径不能为空')
      return
    }
    const normPath = normalizeRemotePath(rawPath)
    const name = nameInput.trim() || defaultBookmarkName(normPath)
    const scope: 'host' | 'global' = hostId ? scopeInput : 'global'
    const targetHostId = scope === 'host' && hostId ? hostId : undefined

    const currentList = useHostsStore.getState().prefs.bookmarks ?? []
    let nextList: GlobalBookmark[]

    if (editingId) {
      nextList = currentList.map((item) =>
        item.id === editingId ? { ...item, name, path: normPath, hostId: targetHostId } : item
      )
    } else {
      const dupIdx = currentList.findIndex(
        (item) =>
          normalizeRemotePath(item.path) === normPath &&
          (item.hostId || '') === (targetHostId || '')
      )
      if (dupIdx >= 0) {
        nextList = currentList.map((item, i) =>
          i === dupIdx ? { ...item, name, path: normPath, hostId: targetHostId } : item
        )
      } else {
        nextList = [
          { id: makeBookmarkId(), name, path: normPath, hostId: targetHostId },
          ...currentList
        ]
      }
    }

    try {
      await useHostsStore.getState().updatePrefs({ bookmarks: nextList })
      if (editingLegacyPath) {
        const remaining = legacyBookmarks.filter(
          (p) => normalizeRemotePath(p) !== normalizeRemotePath(editingLegacyPath)
        )
        if (hostId) await useHostsStore.getState().updateHostBookmarks(hostId, remaining)
        else setLocalBookmarks(remaining)
      }
      resetForm()
      setScopeTab(scope)
      toast.success(editingId || editingLegacyPath ? '已更新书签' : '已添加书签')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }, [pathInput, nameInput, scopeInput, hostId, editingId, editingLegacyPath, legacyBookmarks])

  const handleDelete = useCallback(
    async (item: ResolvedBookmarkItem) => {
      try {
        if (item.legacy) {
          const nextLegacy = legacyBookmarks.filter((p) => normalizeRemotePath(p) !== item.path)
          if (hostId) await useHostsStore.getState().updateHostBookmarks(hostId, nextLegacy)
          else setLocalBookmarks(nextLegacy)
        } else {
          const currentList = useHostsStore.getState().prefs.bookmarks ?? []
          await useHostsStore
            .getState()
            .updatePrefs({ bookmarks: currentList.filter((bm) => bm.id !== item.id) })
        }
        toast.success('已删除书签')
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err))
      }
    },
    [hostId, legacyBookmarks]
  )

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen)
        if (!nextOpen) resetForm()
      }}
    >
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <button
              type="button"
              onClick={(e) => e.stopPropagation()}
              className={cn(
                'inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-[background-color,color] duration-150 hover:bg-hover hover:text-foreground',
                isCurrentBookmarked && 'text-warning hover:text-warning'
              )}
              aria-label="目录书签"
            >
              <Star className={cn('size-3.5', isCurrentBookmarked && 'fill-current')} />
            </button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent>目录书签</TooltipContent>
      </Tooltip>

      <PopoverContent
        align={isBottom ? 'end' : 'start'}
        sideOffset={6}
        collisionPadding={12}
        className="flex h-[min(420px,64vh)] w-[390px] max-w-[92vw] flex-col overflow-hidden rounded-xl border border-line bg-popover p-2.5 shadow-[var(--shadow-popover)]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex shrink-0 items-center justify-between gap-2">
          <SegmentedTabs<'host' | 'global'>
            size="xs"
            value={scopeTab}
            onChange={setScopeTab}
            items={[
              { value: 'host', label: '当前主机', icon: Server, count: hostBookmarkItems.length },
              { value: 'global', label: '全局共享', icon: Globe, count: globalBookmarkItems.length }
            ]}
          />
          <Button
            variant={formOpen ? 'secondary' : 'ghost'}
            size="xs"
            className="shrink-0 whitespace-nowrap"
            onClick={() => (formOpen ? resetForm() : openNewForm())}
          >
            {!formOpen && <Plus className="size-3.5" />}
            <span>{formOpen ? '收起' : '添加书签'}</span>
          </Button>
        </div>

        {formOpen && (
          <div className="mt-2 shrink-0 space-y-2 rounded-lg bg-group p-2">
            <div className="flex items-center gap-1.5">
              <Input
                value={nameInput}
                onChange={(e) => setNameInput(e.target.value)}
                placeholder="名称"
                aria-label="书签名称"
                className="h-7 w-[38%] shrink-0 text-sm"
                autoFocus
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    void handleSave()
                  } else if (e.key === 'Escape') {
                    e.stopPropagation()
                    resetForm()
                  }
                }}
              />
              <Input
                value={pathInput}
                onChange={(e) => setPathInput(e.target.value)}
                placeholder="/etc/nginx"
                aria-label="远端路径"
                className="h-7 min-w-0 flex-1 font-mono text-sm"
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    void handleSave()
                  } else if (e.key === 'Escape') {
                    e.stopPropagation()
                    resetForm()
                  }
                }}
              />
            </div>

            <div className="flex items-center justify-between gap-2">
              <SegmentedTabs<'host' | 'global'>
                size="xs"
                value={hostId ? scopeInput : 'global'}
                onChange={setScopeInput}
                items={[
                  { value: 'host', label: '当前主机', disabled: !hostId },
                  { value: 'global', label: '全局共享' }
                ]}
              />
              <div className="flex shrink-0 items-center gap-1">
                <Button variant="ghost" size="xs" onClick={resetForm}>
                  取消
                </Button>
                <Button size="xs" onClick={() => void handleSave()}>
                  保存书签
                </Button>
              </div>
            </div>
          </div>
        )}

        <div className="mt-2 min-h-0 flex-1 space-y-0.5 overflow-y-auto">
          {activeList.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-2.5 text-sm text-muted-foreground">
              <span>{scopeTab === 'host' ? '暂无主机书签' : '暂无全局书签'}</span>
              {!formOpen && (
                <Button variant="secondary" size="xs" onClick={() => openNewForm(scopeTab)}>
                  <Plus className="size-3.5" />
                  <span>收藏当前目录</span>
                </Button>
              )}
            </div>
          ) : (
            activeList.map((item) => {
              const isCurrent = item.path === normCurrent
              return (
                <div
                  key={item.id}
                  className={cn(
                    'group flex h-8 items-center justify-between gap-2 rounded-md px-2 transition-colors duration-150 hover:bg-hover',
                    isCurrent && 'bg-selected'
                  )}
                >
                  <button
                    type="button"
                    title={`${item.name} — ${item.path}`}
                    className="flex min-w-0 flex-1 items-baseline gap-2 text-left"
                    onClick={() => {
                      setOpen(false)
                      onNavigate(item.path)
                    }}
                  >
                    <span
                      className={cn(
                        'shrink-0 max-w-[44%] truncate text-sm text-foreground',
                        isCurrent && 'font-medium'
                      )}
                    >
                      {item.name}
                    </span>
                    <span className="min-w-0 flex-1 truncate font-mono text-xs text-subtle-foreground">
                      {item.path}
                    </span>
                  </button>

                  <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100">
                    <button
                      type="button"
                      title="终端进入"
                      aria-label={`终端进入 ${item.name}`}
                      className="inline-flex size-6 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-selected hover:text-foreground"
                      onClick={(e) => {
                        e.stopPropagation()
                        setOpen(false)
                        onCdTerminal(item.path)
                      }}
                    >
                      <Terminal className="size-3.5" />
                    </button>
                    <button
                      type="button"
                      title="编辑"
                      aria-label={`编辑 ${item.name}`}
                      className="inline-flex size-6 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-selected hover:text-foreground"
                      onClick={(e) => {
                        e.stopPropagation()
                        openEditForm(item)
                      }}
                    >
                      <Pencil className="size-3.5" />
                    </button>
                    <button
                      type="button"
                      title="删除"
                      aria-label={`删除 ${item.name}`}
                      className="inline-flex size-6 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-[var(--status-danger-bg)] hover:text-danger"
                      onClick={(e) => {
                        e.stopPropagation()
                        void handleDelete(item)
                      }}
                    >
                      <Trash2 className="size-3.5" />
                    </button>
                  </div>
                </div>
              )
            })
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}
