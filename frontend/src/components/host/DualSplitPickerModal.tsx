import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { Check, Columns2, Search, Server } from '@/components/icons'
import { formatHostAddress } from '@/lib/hostAddress'
import { createHostMatcher } from '@/lib/hostSearch'
import { useI18n } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import type { HostSummary } from '@/types/arcssh'
import { useHostProbesStore } from '@/stores/hostProbesStore'
import { useHostsStore } from '@/stores/hostsStore'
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

function HostStatus({ id }: { id: string }) {
  const reachable = useHostProbesStore(s => s.probes[id]?.reachable)
  const { isZh } = useI18n()
  const label = reachable === undefined
    ? isZh ? '等待探测' : 'Not checked'
    : reachable ? isZh ? '在线' : 'Online' : isZh ? '离线' : 'Offline'
  return (
    <span
      title={label}
      role="img"
      aria-label={label}
      className={cn(
        'size-1.5 shrink-0 rounded-full',
        reachable === undefined ? 'bg-subtle-foreground' : reachable ? 'bg-success' : 'bg-danger'
      )}
    />
  )
}

export function DualSplitPickerModal({
  sourceHost,
  hosts,
  busy = false,
  onClose,
  onConfirm
}: DualSplitPickerModalProps) {
  const { isZh, t } = useI18n()
  const privacyMask = useHostsStore(s => s.prefs.privacyMask)
  const [query, setQuery] = useState('')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const [list, setList] = useState<HTMLDivElement | null>(null)

  useEffect(() => {
    setQuery('')
    setSelectedId(null)
  }, [sourceHost?.id])

  const left = useMemo(
    () => sourceHost && hosts.find(host => host.id === sourceHost.id),
    [hosts, sourceHost]
  )
  const candidates = useMemo(() => {
    if (!left) return []
    const matches = query.trim() ? createHostMatcher(query) : null
    const others = hosts.filter(host => host.id !== left.id && (!matches || matches(host)))
    if (!matches || matches(left)) others.push(left)
    return others
  }, [hosts, left, query])

  const selectedIndex = selectedId === null
    ? 0
    : Math.max(0, candidates.findIndex(host => host.id === selectedId))
  const selectedHost = candidates[selectedIndex]
  const virtual = candidates.length > 60
  const rows = useVirtualizer({
    enabled: virtual,
    count: candidates.length,
    getScrollElement: () => list,
    estimateSize: () => 40,
    overscan: 5
  })

  useLayoutEffect(() => {
    if (!list || !selectedHost) return
    if (virtual) rows.scrollToIndex(selectedIndex, { align: 'auto' })
    else list.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [list, selectedIndex, selectedHost?.id, query, virtual, rows])

  const handleSubmit = () => {
    if (left && selectedHost && !busy) onConfirm(left, selectedHost)
  }

  const production = isZh ? '生产' : 'PROD'
  const addressClass = 'truncate font-mono text-sm text-muted-foreground tabular-nums max-sm:leading-4 sm:max-w-[48%]'
  const renderHost = (host: HostSummary, index: number, offset?: number) => {
    const selected = index === selectedIndex
    return (
      <button
        key={host.id}
        type="button"
        aria-pressed={selected}
        title={host.name}
        tabIndex={selected ? 0 : -1}
        disabled={busy}
        onClick={() => setSelectedId(host.id)}
        onDoubleClick={handleSubmit}
        style={offset === undefined ? undefined : { transform: `translateY(${offset}px)` }}
        className={cn(
          'flex h-10 w-full items-center justify-between gap-3 px-3.5 text-left text-foreground transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand/50 max-sm:flex-col max-sm:items-stretch max-sm:justify-center max-sm:gap-0',
          offset !== undefined && 'absolute top-0 left-0',
          selected ? 'bg-selected' : 'hover:bg-hover'
        )}
      >
        <span className="flex min-w-0 items-center gap-2">
          <HostStatus id={host.id} />
          <span className="truncate text-base font-medium max-sm:leading-5">{host.name}</span>
          {host.isProduction && <StatusBadge tone="danger">{production}</StatusBadge>}
          {host.id === left?.id && (
            <StatusBadge tone="neutral">{isZh ? '同主机新会话' : 'New session'}</StatusBadge>
          )}
          {selected && <Check className="size-3.5 shrink-0 text-brand" />}
        </span>
        <span className={addressClass}>{formatHostAddress(host.host, host.port, privacyMask)}</span>
      </button>
    )
  }

  return (
    <AppModal
      open={sourceHost !== null}
      onOpenChange={(open) => {
        if (!open && !busy) onClose()
      }}
      icon={<Columns2 className="size-4" />}
      title={isZh ? '打开双栏工作区' : 'Open split workspace'}
      size="md"
      height="md"
      bodyScrollable={false}
      footerRight={
        <>
          <Button variant="secondary" size="lg" disabled={busy} onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button size="lg" disabled={!selectedHost || busy} onClick={handleSubmit}>
            {busy ? isZh ? '连接中…' : 'Connecting…' : isZh ? '打开双栏' : 'Open split'}
          </Button>
        </>
      }
    >
      {sourceHost && (
        <div className="flex min-h-0 flex-1 flex-col gap-4">
          <div className="flex shrink-0 items-center justify-between gap-3 rounded-lg bg-group px-3.5 py-2.5 max-sm:flex-col max-sm:items-stretch max-sm:gap-1">
            <div className="flex min-w-0 items-center gap-2.5">
              <span className="shrink-0 rounded-sm bg-selected px-1.5 py-0.5 text-sm font-medium text-foreground">
                {isZh ? '左栏' : 'Left'}
              </span>
              <span className="truncate text-base font-medium text-foreground">
                {left ? left.name : isZh ? '主机已不可用' : 'Host unavailable'}
              </span>
              {left?.isProduction && <StatusBadge tone="danger">{production}</StatusBadge>}
            </div>
            {left && (
              <span className={addressClass}>{formatHostAddress(left.host, left.port, privacyMask)}</span>
            )}
          </div>

          <div
            className="flex min-h-0 flex-1 flex-col gap-2.5"
            onKeyDown={(e) => {
              if (busy || e.nativeEvent.isComposing || !selectedHost) return
              if (e.key === 'Enter') {
                e.preventDefault()
                handleSubmit()
              } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault()
                const next = selectedIndex + (e.key === 'ArrowDown' ? 1 : -1)
                setSelectedId(candidates[(next + candidates.length) % candidates.length].id)
                inputRef.current?.focus({ preventScroll: true })
              }
            }}
          >
            <div className="flex shrink-0 items-center justify-between gap-3">
              <span className="shrink-0 text-sm font-medium text-foreground">
                {isZh ? '选择右栏主机' : 'Right host'}
              </span>
              <div className="relative min-w-0 flex-1">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-subtle-foreground" />
                <Input
                  ref={inputRef}
                  value={query}
                  onChange={(e) => {
                    setQuery(e.target.value)
                    setSelectedId(null)
                  }}
                  disabled={busy}
                  placeholder={t('hosts.searchPlaceholder')}
                  aria-label={isZh ? '搜索右栏主机' : 'Search right host'}
                  className="pl-8"
                  autoFocus
                />
              </div>
            </div>

            <div ref={setList} className="min-h-0 flex-1 overflow-y-auto rounded-lg bg-group">
              {candidates.length === 0 ? (
                <div className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground">
                  <Server className="size-4 text-subtle-foreground" />
                  <span>{t('ai.noMatchingHosts')}</span>
                </div>
              ) : virtual ? (
                <div className="relative arc-group-divided" style={{ height: rows.getTotalSize() }}>
                  {rows.getVirtualItems().map(row => renderHost(candidates[row.index], row.index, row.start))}
                </div>
              ) : (
                <div className="arc-group-divided">
                  {candidates.map((host, index) => renderHost(host, index))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </AppModal>
  )
}
