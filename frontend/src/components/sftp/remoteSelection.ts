import type { SftpEntry } from '@/types/arcssh'
import type { SftpDisplayRow } from './SftpEntryRow'

// 树形过滤会留下用于导航的目录。全选和范围选择只能包含文件名命中的项。
export function createRemoteSelection(rows: SftpDisplayRow[], query: string) {
  let positions: Map<string, number> | undefined

  function indexOf(path: string, hint = -1) {
    const candidate = rows[hint]
    if (candidate?.kind === 'entry' && candidate.entry.path === path) return hint
    if (!positions) {
      positions = new Map()
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i]
        if (row.kind === 'entry') positions.set(row.entry.path, i)
      }
    }
    return positions.get(path) ?? -1
  }

  function selectable(row: SftpDisplayRow) {
    return row.kind === 'entry' && (!query || !row.entry.isDir || row.entry.name.toLowerCase().includes(query))
  }

  function range(start: number, end: number, previous?: ReadonlySet<string>) {
    const selection = new Set(previous)
    for (let i = Math.min(start, end), last = Math.max(start, end); i <= last; i++) {
      const row = rows[i]
      if (row?.kind === 'entry' && selectable(row)) selection.add(row.entry.path)
    }
    return selection
  }

  function move(key: string, from: number) {
    const direction = key === 'ArrowUp' || key === 'End' ? -1 : 1
    let i = key === 'End' ? rows.length - 1 : key === 'Home' || from < 0 ? 0 : from + direction
    while (i >= 0 && i < rows.length) {
      if (selectable(rows[i])) return i
      i += direction
    }
    return -1
  }

  function entries(selected: ReadonlySet<string>, hint: number) {
    const result: SftpEntry[] = []
    for (const path of selected) {
      const row = rows[indexOf(path, hint)]
      if (row?.kind === 'entry') result.push(row.entry)
    }
    return result
  }

  return { indexOf, range, move, entries }
}
