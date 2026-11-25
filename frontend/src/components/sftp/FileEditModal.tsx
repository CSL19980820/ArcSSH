import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { Save } from 'lucide-react'
import { backendApi } from '@/api/backend'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Textarea } from '@/components/ui/textarea'

interface FileEditModalProps {
  open: boolean
  sessionId: string
  remotePath: string
  onOpenChange: (open: boolean) => void
  onSaved: () => void
}

export function FileEditModal({
  open,
  sessionId,
  remotePath,
  onOpenChange,
  onSaved
}: FileEditModalProps) {
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [content, setContent] = useState('')
  const [original, setOriginal] = useState('')

  const dirty = content !== original
  const fileName = remotePath.split('/').pop() || remotePath

  useEffect(() => {
    if (!open || !remotePath) return
    setLoading(true)
    setContent('')
    setOriginal('')
    void backendApi
      .sftpReadText(sessionId, remotePath)
      .then((text) => {
        setContent(text)
        setOriginal(text)
      })
      .catch((err) => {
        toast.error(err instanceof Error ? err.message : String(err))
        onOpenChange(false)
      })
      .finally(() => setLoading(false))
  }, [open, sessionId, remotePath])

  const handleSave = async () => {
    if (saving) return
    setSaving(true)
    try {
      await backendApi.sftpWriteText(sessionId, remotePath, content)
      setOriginal(content)
      toast.success(`已保存 ${fileName}`)
      onSaved()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[780px] p-0 gap-0 overflow-hidden">
        <DialogHeader className="border-b px-5 py-3">
          <DialogTitle className="text-sm font-medium">
            {fileName}
            {dirty ? ' *' : ''}
          </DialogTitle>
        </DialogHeader>

        <div className="p-4 space-y-2">
          <div className="selectable font-mono text-[11.5px] text-muted-foreground">
            {remotePath}
          </div>
          <Textarea
            rows={20}
            disabled={loading}
            value={content}
            onChange={(e) => setContent(e.target.value)}
            placeholder="正在加载文件内容..."
            className="min-h-[380px] font-mono text-xs leading-relaxed"
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
                e.preventDefault()
                void handleSave()
              }
            }}
          />
        </div>

        <DialogFooter className="border-t px-5 py-2.5 flex items-center justify-between sm:justify-between">
          <span className="text-xs text-muted-foreground">
            Ctrl+S 保存 · 仅支持 2MB 以内文本文件
          </span>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
              关闭
            </Button>
            <Button
              size="sm"
              disabled={loading || saving || !dirty}
              onClick={() => void handleSave()}
            >
              <Save className="size-3.5" />
              <span>{saving ? '保存中...' : '保存'}</span>
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
