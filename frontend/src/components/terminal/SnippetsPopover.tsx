import { useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { BookMarked, Pencil, Play, Plus, Send, Trash2 } from 'lucide-react'
import { useSnippetsStore } from '@/stores/snippetsStore'
import type { Snippet } from '@/types/arcssh'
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
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'

interface SnippetsPopoverProps {
  onSendCommand: (command: string, execute: boolean) => void
}

export function SnippetsPopover({ onSendCommand }: SnippetsPopoverProps) {
  const { snippets, loadSnippets, saveSnippet, deleteSnippet } = useSnippetsStore()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [selectedTag, setSelectedTag] = useState('全部')

  const [editOpen, setEditOpen] = useState(false)
  const [draftId, setDraftId] = useState('')
  const [draftName, setDraftName] = useState('')
  const [draftShell, setDraftShell] = useState<'linux' | 'powershell'>('linux')
  const [draftTags, setDraftTags] = useState('')
  const [draftBody, setDraftBody] = useState('')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (open) {
      void loadSnippets().catch((err) =>
        toast.error(err instanceof Error ? err.message : String(err))
      )
    }
  }, [open])

  const allTags = useMemo(() => {
    const set = new Set<string>(['全部'])
    for (const s of snippets) {
      for (const t of s.tags ?? []) {
        if (t.trim()) set.add(t.trim())
      }
    }
    return Array.from(set)
  }, [snippets])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return snippets.filter((item) => {
      if (selectedTag !== '全部' && !(item.tags ?? []).includes(selectedTag)) return false
      if (!q) return true
      return (
        item.name.toLowerCase().includes(q) ||
        item.body.toLowerCase().includes(q) ||
        (item.tags ?? []).some((t) => t.toLowerCase().includes(q))
      )
    })
  }, [snippets, query, selectedTag])

  const openEditor = (item?: Snippet) => {
    setDraftId(item?.id ?? '')
    setDraftName(item?.name ?? '')
    setDraftShell(item?.shell ?? 'linux')
    setDraftTags((item?.tags ?? []).join(', '))
    setDraftBody(item?.body ?? '')
    setEditOpen(true)
  }

  const handleSave = async () => {
    if (!draftName.trim() || !draftBody.trim()) {
      toast.warning('请填写片段名称和命令内容')
      return
    }
    setSaving(true)
    try {
      await saveSnippet({
        id: draftId,
        name: draftName.trim(),
        body: draftBody,
        shell: draftShell,
        tags: draftTags
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean),
        createdAt: 0,
        updatedAt: 0
      })
      setEditOpen(false)
      toast.success(draftId ? '片段已更新' : '片段已保存')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = async (item: Snippet) => {
    try {
      await deleteSnippet(item.id)
      toast.success(`已删除「${item.name}」`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <Tooltip>
          <TooltipTrigger asChild>
            <PopoverTrigger asChild>
              <Button variant="ghost" size="xs" className="h-6 gap-1 px-2 text-[11px]">
                <BookMarked className="size-3.5" />
                <span>命令片段</span>
              </Button>
            </PopoverTrigger>
          </TooltipTrigger>
          <TooltipContent>运维常用命令片段</TooltipContent>
        </Tooltip>

        <PopoverContent align="end" className="w-96 p-0">
          <div className="flex items-center justify-between border-b px-3 py-2">
            <span className="text-xs font-medium">运维命令片段</span>
            <Button size="xs" variant="secondary" onClick={() => openEditor()}>
              <Plus className="size-3.5" />
              <span>新增片段</span>
            </Button>
          </div>

          <div className="space-y-2 border-b p-2.5">
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索 Java、Nacos、DM8、Redis、端口..."
              className="h-7 text-xs"
            />
            <div className="flex flex-wrap gap-1">
              {allTags.map((tag) => (
                <button
                  key={tag}
                  type="button"
                  onClick={() => setSelectedTag(tag)}
                  className={cn(
                    'rounded px-2 py-0.5 text-[11px] transition-colors',
                    selectedTag === tag
                      ? 'bg-primary/20 text-primary font-medium'
                      : 'bg-secondary/70 text-muted-foreground hover:text-foreground'
                  )}
                >
                  {tag}
                </button>
              ))}
            </div>
          </div>

          <div className="max-h-72 overflow-y-auto divide-y divide-border/50">
            {filtered.length === 0 ? (
              <div className="py-8 text-center text-xs text-muted-foreground">暂无匹配片段</div>
            ) : (
              filtered.map((item) => (
                <div key={item.id} className="group space-y-1.5 p-2.5 hover:bg-accent/40">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate text-xs font-medium">{item.name}</span>
                      <Badge variant="outline" className="h-4 px-1 text-[10px]">
                        {item.shell === 'powershell' ? 'PowerShell' : 'Linux'}
                      </Badge>
                    </div>
                    <div className="flex shrink-0 items-center gap-0.5">
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            onClick={() => {
                              onSendCommand(item.body, false)
                              setOpen(false)
                            }}
                          >
                            <Send className="size-3" />
                          </Button>
                        </TooltipTrigger>
                        <TooltipContent>填入终端（不自动回车）</TooltipContent>
                      </Tooltip>

                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            className="text-emerald-600 hover:text-emerald-700 dark:text-emerald-400 dark:hover:text-emerald-300"
                            onClick={() => {
                              onSendCommand(item.body, true)
                              setOpen(false)
                            }}
                          >
                            <Play className="size-3" />
                          </Button>
                        </TooltipTrigger>
                        <TooltipContent>立即在终端执行</TooltipContent>
                      </Tooltip>

                      <Button
                        variant="ghost"
                        size="icon-xs"
                        onClick={() => openEditor(item)}
                        title="编辑片段"
                      >
                        <Pencil className="size-3" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        className="text-destructive/80 hover:text-destructive"
                        onClick={() => void handleDelete(item)}
                        title="删除片段"
                      >
                        <Trash2 className="size-3" />
                      </Button>
                    </div>
                  </div>
                  <pre className="max-h-14 overflow-hidden rounded border bg-terminal px-2 py-1 font-mono text-[11px] text-foreground/80 whitespace-pre-wrap break-all">
                    {item.body}
                  </pre>
                </div>
              ))
            )}
          </div>
        </PopoverContent>
      </Popover>

      <Dialog open={editOpen} onOpenChange={setEditOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{draftId ? '编辑命令片段' : '新增命令片段'}</DialogTitle>
          </DialogHeader>
          <div className="space-y-3 py-1">
            <div className="grid grid-cols-3 gap-3">
              <div className="col-span-2 space-y-1.5">
                <Label>名称</Label>
                <Input
                  value={draftName}
                  onChange={(e) => setDraftName(e.target.value)}
                  placeholder="例如：查看 Java 服务端口与 JVM 内存"
                />
              </div>
              <div className="space-y-1.5">
                <Label>目标环境</Label>
                <Select
                  value={draftShell}
                  onValueChange={(v) => setDraftShell(v as 'linux' | 'powershell')}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="linux">Linux Shell</SelectItem>
                    <SelectItem value="powershell">PowerShell</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>
            <div className="space-y-1.5">
              <Label>标签（逗号分隔）</Label>
              <Input
                value={draftTags}
                onChange={(e) => setDraftTags(e.target.value)}
                placeholder="Java, 端口, 排查"
              />
            </div>
            <div className="space-y-1.5">
              <Label>命令内容</Label>
              <Textarea
                rows={4}
                className="font-mono text-xs"
                value={draftBody}
                onChange={(e) => setDraftBody(e.target.value)}
                placeholder="ss -tlpn | head -n 40"
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditOpen(false)}>
              取消
            </Button>
            <Button disabled={saving} onClick={() => void handleSave()}>
              {saving ? '保存中' : '保存片段'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
