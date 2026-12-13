import { useEffect, useMemo, useState } from 'react'
import { Columns2, Search, Server } from '@/components/icons'
import { cn } from '@/lib/utils'
import type { HostSummary } from '@/types/arcssh'
import { useHostProbesStore } from '@/stores/hostProbesStore'
import { AppModal } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { StatusBadge } from '@/components/ui/status-badge'

interface DualSplitPickerModalProps {
  sourceHost: HostSummary | null
  hosts: HostSummary[]
  busy?: boolean
  onClose: () => void
  onConfirm: (leftHost: HostSummary, rightHost: HostSummary) => void
}

export function DualSplitPickerModal({
  sourceHost,
  hosts,
  busy = false,
  onClose,
  onConfirm
}: DualSplitPickerModalProps) {
  const probes = useHostProbesStore((s) => s.probes)
  const [query, setQuery] = useState('')
  const [selectedId, setSelectedId] = useState('')

  const candidates = useMemo(() => {
    if (!sourceHost) return []
    const q = query.trim().toLowerCase()
    const others = hosts.filter((h) => h.id !== sourceHost.id)
    const ordered = [...others, sourceHost]
    if (!q) return ordered
    return ordered.filter((h) => {
      const hay = `${h.name} ${h.host} ${h.port} ${h.username} ${h.note ?? ''}`.toLowerCase()
      return hay.includes(q)
    })
  }, [hosts, sourceHost, query])

  useEffect(() => {
    if (!sourceHost) {
      setQuery('')
      setSelectedId('')
      return
    }
    setQuery('')
    const firstOther = hosts.find((h) => h.id !== sourceHost.id)
    setSelectedId(firstOther?.id ?? sourceHost.id)
  }, [sourceHost, hosts])

  const selectedHost = useMemo(
    () => candidates.find((h) => h.id === selectedId) ?? hosts.find((h) => h.id === selectedId) ?? null,
    [candidates, hosts, selectedId]
  )

  const handleSubmit = () => {
    if (!sourceHost || !selectedHost || busy) return
    onConfirm(sourceHost, selectedHost)
  }

  return (
    <AppModal
      open={sourceHost !== null}
      onOpenChange={(open) => {
        if (!open && !busy) onClose()
      }}
      icon={<Columns2 className="size-4" />}
      title="打开双栏工作区"
      size="md"
      height="md"
      bodyScrollable={false}
      footerRight={
        <>
          <Button variant="secondary" size="lg" disabled={busy} onClick={onClose}>
            取消
          </Button>
          <Button
            variant="default"
            size="lg"
            disabled={!selectedHost || busy}
            onClick={handleSubmit}
          >
            {busy ? '连接中...' : '打开双栏'}
          </Button>
        </>
      }
    >
      {sourceHost && (
        <div className="flex min-h-0 flex-1 flex-col gap-4">
          {/* 左栏已选主机 */}
          <div className="flex shrink-0 items-center justify-between gap-3 rounded-lg bg-group px-3.5 py-2.5">
            <div className="flex min-w-0 items-center gap-2.5">
              <span className="shrink-0 rounded-sm bg-selected px-1.5 py-0.5 text-xs font-medium text-foreground">
                左栏
              </span>
              <span className="truncate text-base font-medium text-foreground">
                {sourceHost.name}
              </span>
              {sourceHost.isProduction && <StatusBadge tone="danger">生产</StatusBadge>}
            </div>
            <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
              {sourceHost.host}:{sourceHost.port}
            </span>
          </div>

          {/* 右栏搜索与选择 */}
          <div className="flex min-h-0 flex-1 flex-col gap-2.5">
            <div className="flex shrink-0 items-center justify-between gap-3">
              <span className="text-sm font-medium text-foreground">选择右栏主机</span>
              <div className="relative w-56">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-subtle-foreground" />
                <Input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && selectedHost) {
                      e.preventDefault()
                      handleSubmit()
                    }
                  }}
                  placeholder="搜索主机名或地址"
                  className="pl-8"
                  autoFocus
                />
              </div>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto rounded-lg bg-group arc-group-divided">
              {candidates.length === 0 ? (
                <div className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground">
                  <Server className="size-4 text-subtle-foreground" />
                  <span>没有匹配的主机</span>
                </div>
              ) : (
                candidates.map((host) => {
                  const isSelected = host.id === selectedId
                  const isSame = host.id === sourceHost.id
                  const probe = probes[host.id]
                  const dotCls =
                    probe?.reachable === true
                      ? 'bg-success'
                      : probe?.reachable === false
                        ? 'bg-danger'
                        : 'bg-subtle-foreground'

                  return (
                    <button
                      key={host.id}
                      type="button"
                      disabled={busy}
                      onClick={() => setSelectedId(host.id)}
                      onDoubleClick={() => {
                        if (!busy) onConfirm(sourceHost, host)
                      }}
                      className={cn(
                        'flex w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left transition-colors',
                        isSelected
                          ? 'bg-selected text-foreground'
                          : 'text-foreground hover:bg-hover'
                      )}
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <span className={cn('size-1.5 shrink-0 rounded-full', dotCls)} />
                        <span className="truncate text-base font-medium">{host.name}</span>
                        {host.isProduction && <StatusBadge tone="danger">生产</StatusBadge>}
                        {isSame && <StatusBadge tone="neutral">同主机新会话</StatusBadge>}
                      </div>
                      <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
                        {host.host}:{host.port}
                      </span>
                    </button>
                  )
                })
              )}
            </div>
          </div>
        </div>
      )}
    </AppModal>
  )
}
