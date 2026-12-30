import type { HostSummary } from '@/types/arcssh'
import { indexPinyinFields } from './pinyin'

// 主机摘要由 hostsStore 整体替换。分组名和探测到的系统名独立变化，不存入主机索引。
const hostIndex = new WeakMap<HostSummary, string>()

export function createHostMatcher(query: string) {
  const parts = query.toLowerCase().trim().split(/\s+/)
  const extras = new Map<string, string>()
  return (host: HostSummary, extra?: string) => {
    let text = hostIndex.get(host)
    if (text === undefined) {
      text = indexPinyinFields([
        host.name, host.host, String(host.port), host.username, host.note, host.osHint, ...(host.tags ?? [])
      ])
      hostIndex.set(host, text)
    }
    for (const part of parts) {
      if (text.includes(part)) continue
      if (!extra) return false
      let extraText = extras.get(extra)
      if (extraText === undefined) {
        extraText = indexPinyinFields([extra])
        extras.set(extra, extraText)
      }
      if (!extraText.includes(part)) return false
    }
    return true
  }
}
