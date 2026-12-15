import { useCallback, useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { Copy, KeyRound, RefreshCw, Search, ShieldCheck, Trash2 } from '@/components/icons'
import { backendApi } from '@/api/backend'
import { useI18n } from '@/lib/i18n'
import { copyTextCrossPlatform } from '@/lib/platform'
import type { KnownHostEntry } from '@/types/arcssh'
import { ConfirmDialog } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { StatusBadge } from '@/components/ui/status-badge'
import { SectionCard } from '@/components/ui/surface'

export function KnownHostsManager() {
  const { isZh } = useI18n()
  const [entries, setEntries] = useState<KnownHostEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [query, setQuery] = useState('')
  const [deleteTarget, setDeleteTarget] = useState<KnownHostEntry | null>(null)
  const [deleting, setDeleting] = useState(false)

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const list = (await backendApi.listKnownHosts()) ?? []
      setEntries(list)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return entries
    return entries.filter((item) =>
      [item.host, item.keyType, item.fingerprint, item.marker, item.comment]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
        .includes(q)
    )
  }, [entries, query])

  const handleConfirmDelete = async () => {
    if (!deleteTarget || deleting) return
    setDeleting(true)
    try {
      await backendApi.deleteKnownHost(deleteTarget.id)
      setEntries((prev) => prev.filter((item) => item.id !== deleteTarget.id))
      setDeleteTarget(null)
      toast.success(isZh ? '已移除已知主机指纹' : 'Known host entry removed')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
      void refresh()
    } finally {
      setDeleting(false)
    }
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={isZh ? '搜索主机、端口、密钥类型或指纹…' : 'Search host, key type or fingerprint…'}
            className="pl-8 text-sm"
          />
        </div>
        <Button size="md" variant="secondary" disabled={loading} onClick={() => void refresh()}>
          <RefreshCw className={`size-3.5 ${loading ? 'animate-spin' : ''}`} />
          <span>{isZh ? '刷新' : 'Refresh'}</span>
        </Button>
      </div>

      <SectionCard
        title={isZh ? `受信任主机密钥 (${filtered.length})` : `Trusted Host Keys (${filtered.length})`}
        padding="none"
      >
        {loading && entries.length === 0 ? (
          <div className="px-4 py-8 text-center text-sm text-muted-foreground">
            {isZh ? '正在读取 known_hosts…' : 'Loading known_hosts…'}
          </div>
        ) : filtered.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 px-4 py-8 text-sm text-muted-foreground">
            <ShieldCheck className="size-6 opacity-40" />
            <span>
              {query.trim()
                ? isZh
                  ? '没有匹配的主机指纹记录'
                  : 'No matching entries'
                : isZh
                  ? '当前 known_hosts 为空'
                  : 'No known_hosts entries'}
            </span>
          </div>
        ) : (
          <div className="max-h-96 divide-y divide-line-subtle overflow-y-auto">
            {filtered.map((item) => {
              const displayHost =
                item.port && item.port !== 22 ? `[${item.host}]:${item.port}` : item.host
              return (
                <div
                  key={item.id}
                  className="flex items-center justify-between gap-3 px-4 py-2.5 text-sm hover:bg-hover/60"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <KeyRound className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="truncate font-mono font-medium text-foreground">
                        {item.hashed ? (isZh ? `${displayHost} (已散列)` : `${displayHost} (hashed)`) : displayHost}
                      </span>
                      <StatusBadge tone="neutral" mono>
                        {item.keyType}
                      </StatusBadge>
                      {item.marker && (
                        <StatusBadge tone={item.marker === 'revoked' ? 'danger' : 'info'} mono>
                          @{item.marker}
                        </StatusBadge>
                      )}
                      {item.lineNumber ? (
                        <span className="font-mono text-xs text-subtle-foreground">
                          #{item.lineNumber}
                        </span>
                      ) : null}
                    </div>
                    <div className="flex items-center gap-2 font-mono text-xs text-muted-foreground">
                      <span className="truncate">{item.fingerprint}</span>
                      <button
                        type="button"
                        title={isZh ? '复制指纹' : 'Copy fingerprint'}
                        onClick={() => {
                          void copyTextCrossPlatform(item.fingerprint)
                          toast.success(isZh ? '已复制指纹' : 'Fingerprint copied')
                        }}
                        className="inline-flex size-5 shrink-0 items-center justify-center rounded-sm hover:bg-hover hover:text-foreground"
                      >
                        <Copy className="size-3" />
                      </button>
                    </div>
                  </div>
                  <Button
                    size="icon-sm"
                    variant="destructive-ghost"
                    aria-label={isZh ? `删除 ${displayHost}` : `Delete ${displayHost}`}
                    onClick={() => setDeleteTarget(item)}
                  >
                    <Trash2 className="size-3.5" />
                  </Button>
                </div>
              )
            })}
          </div>
        )}
      </SectionCard>

      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open && !deleting) setDeleteTarget(null)
        }}
        tone="danger"
        title={isZh ? '删除已知主机指纹' : 'Delete Known Host Entry'}
        description={
          deleteTarget
            ? isZh
              ? `确认移除 ${deleteTarget.host} (${deleteTarget.keyType}) 的信任指纹？下次连接将重新提示核验。`
              : `Remove trusted fingerprint for ${deleteTarget.host} (${deleteTarget.keyType})?`
            : ''
        }
        confirmText={deleting ? (isZh ? '删除中…' : 'Deleting…') : isZh ? '确认删除' : 'Delete'}
        onConfirm={() => void handleConfirmDelete()}
      />
    </div>
  )
}

export default KnownHostsManager
