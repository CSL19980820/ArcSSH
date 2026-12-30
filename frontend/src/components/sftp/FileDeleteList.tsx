import { useRef } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import type { LocalFsEntry, SftpEntry } from '@/types/arcssh'
import { renderEntryIcon } from './SftpEntryRow'
import { formatFileSize } from './sftpCache'

export function FileDeleteList({ entries, remote = false }: { entries: (LocalFsEntry | SftpEntry)[]; remote?: boolean }) {
  const list = useRef<HTMLDivElement>(null)
  const rows = useVirtualizer({
    count: entries.length,
    getScrollElement: () => list.current,
    estimateSize: () => remote ? 48 : 32,
    overscan: 3
  })
  return (
    <div ref={list} tabIndex={0} className="max-h-[min(12rem,40dvh)] overflow-y-auto rounded-md border border-line-subtle">
      <div role="list" aria-label={remote ? '待删除的远端项目' : '待删除的本机项目'} className="relative" style={{ height: rows.getTotalSize() }}>
        {rows.getVirtualItems().map(({ index, start }) => {
          const entry = entries[index]
          return (
            <div
              key={entry.path}
              role="listitem"
              aria-posinset={index + 1}
              aria-setsize={entries.length}
              style={{ transform: `translateY(${start}px)` }}
              className={'absolute inset-x-0 top-0 flex items-center gap-2 px-3 text-sm even:bg-surface-3 ' + (remote ? 'h-12' : 'h-8')}
            >
              {renderEntryIcon(entry)}
              <div className="min-w-0" title={entry.path}>
                <div className="truncate whitespace-pre">
                  {entry.name.trim() === entry.name ? entry.name : '「' + entry.name + '」'}
                </div>
                {remote && <div dir="rtl" className="truncate text-left font-mono text-xs text-muted-foreground"><bdi dir="ltr">{entry.path}</bdi></div>}
              </div>
              <span className="ml-auto shrink-0 text-xs text-muted-foreground">
                {entry.isSymlink ? '链接' : entry.isDir ? '文件夹' : formatFileSize(entry.size)}
              </span>
            </div>
          )
        })}
      </div>
    </div>
  )
}
