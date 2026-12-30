import type { LocalFsEntry } from '@/types/arcssh'
import { filterSftpEntries } from './sftpCache.ts'

function localSeparator(path: string) {
  return !path.startsWith('/') && path.includes('\\') ? '\\' : '/'
}

export function localParentDir(path: string): string {
  const sep = localSeparator(path)
  const clean = path.endsWith(sep) ? path.slice(0, -1) : path
  if (sep === '\\' && /^\\\\[^\\]+\\[^\\]+$/.test(clean)) return path
  const idx = clean.lastIndexOf(sep)
  if (idx < 0) return path
  if (idx === 0) return sep
  const parent = clean.slice(0, idx)
  return /^[A-Za-z]:$/.test(parent) ? parent + sep : parent
}

export function localBaseName(path: string): string {
  const sep = localSeparator(path)
  const clean = path.endsWith(sep) ? path.slice(0, -1) : path
  return clean.slice(clean.lastIndexOf(sep) + 1) || path
}

export function joinLocal(dir: string, name: string): string {
  const sep = localSeparator(dir)
  return dir.endsWith(sep) ? dir + name : dir + sep + name
}

// 本机目录已经排好序。延长关键词时只筛上次命中项，退格仍从完整列表查找。
export function localListing(entries: LocalFsEntry[]) {
  let previous = ''
  let matches = entries
  let positions: Map<string, number> | undefined

  function filter(text: string) {
    const query = text.trim().toLowerCase()
    if (previous === query) return matches
    const source = previous && query.includes(previous) ? matches : entries
    matches = query ? filterSftpEntries(source, query, false) : entries
    previous = query
    return matches
  }

  function selected(paths: ReadonlySet<string>, text: string, focus = -1) {
    if (paths.size === 0) return []
    const visible = filter(text)
    // 单选时利用当前可见行，首次点击大目录不需要先建立全量路径表。
    const focused = visible[focus]
    if (paths.size === 1 && focused && paths.has(focused.path)) return [focused]
    if (paths.size >= visible.length) return visible.filter(entry => paths.has(entry.path))
    if (!positions) {
      positions = new Map()
      for (let i = 0; i < entries.length; i++) positions.set(entries[i].path, i)
    }
    const query = previous
    const indices: number[] = []
    for (const path of paths) {
      const index = positions.get(path)
      if (index !== undefined && (!query || entries[index].name.toLowerCase().includes(query))) {
        indices.push(index)
      }
    }
    indices.sort((a, b) => a - b)
    return indices.map(index => entries[index])
  }

  return { filter, selected }
}
