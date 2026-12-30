import { recordCommandHistoryBridge } from '@/components/terminal/terminalBackendBridge'

/**
 * 轻量客户端命令历史索引（基于 localStorage，上限 2000 条）。
 * - 内存缓存 + 500ms 防抖异步落盘，避免每次回车阻塞主线程
 * - 按“当前主机权重 + 全局频次/近因权重”排序
 * - 自动过滤密码、密钥、令牌等敏感命令以及以空格开头的私密命令
 * - 同步将有效命令异步持久化到后端命令历史库（RecordCommandHistory）
 */

export interface HostHistoryStat {
  count: number
  lastUsedAt: number
}

export interface CommandHistoryEntry {
  command: string
  count: number
  lastUsedAt: number
  hosts: Record<string, HostHistoryStat>
}

export interface HistoryQueryOptions {
  hostId?: string
  hostOnly?: boolean
  limit?: number
}

const STORAGE_KEY = 'arcssh.commandHistory.v1'
const MAX_ENTRIES = 2000
const MAX_COMMAND_LENGTH = 1000
const SAVE_DEBOUNCE_MS = 500

const SENSITIVE_PATTERNS: readonly RegExp[] = [
  /\b(?:password|passwd|passphrase)\b/i,
  /\b(?:token|access_token|refresh_token|auth_token|id_token)\b/i,
  /\b(?:secret|client_secret|app_secret|api_secret)\b/i,
  /\b(?:api[_-]?key|access[_-]?key|private[_-]?key|secret[_-]?key)\b/i,
  /\bexport\s+[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASS|PWD|CREDENTIAL)[A-Z0-9_]*\s*=/i,
  /\b[A-Z0-9_]*(?:PASSWORD|SECRET|TOKEN|API_KEY|ACCESS_KEY)\s*=\s*\S+/i,
  /\bsshpass\b/i,
  /\bchpasswd\b/i,
  /\bAuthorization\s*:\s*(?:Bearer|Basic)\b/i,
  /\bBearer\s+[A-Za-z0-9._~+/-]+=*/i,
  /--(?:password|passwd|token|secret|api-key|passphrase)(?:=|\s+\S+)/i,
  /\bmysql\b[^\n]*\s-p\S+/i,
  /\bredis-cli\b[^\n]*\s-a\s+\S+/i,
  /-----BEGIN\s+[A-Z0-9 ]*PRIVATE KEY-----/i
]

let loaded = false
let entriesCache: CommandHistoryEntry[] = []
let saveTimer: ReturnType<typeof setTimeout> | null = null
let unloadBound = false

function getStorage(): Storage | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null
    return window.localStorage
  } catch {
    return null
  }
}

function ensureLoaded(): void {
  if (loaded) return
  loaded = true
  const storage = getStorage()
  if (!storage) return
  if (!unloadBound) {
    unloadBound = true
    window.addEventListener('beforeunload', flushCommandHistory)
  }
  try {
    const raw = storage.getItem(STORAGE_KEY)
    if (!raw) return
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return
    const valid: CommandHistoryEntry[] = []
    for (const item of parsed) {
      if (
        item &&
        typeof item === 'object' &&
        typeof (item as CommandHistoryEntry).command === 'string' &&
        typeof (item as CommandHistoryEntry).count === 'number' &&
        typeof (item as CommandHistoryEntry).lastUsedAt === 'number'
      ) {
        const entry = item as CommandHistoryEntry
        if (entry.command.trim() && !isSensitiveCommand(entry.command)) {
          valid.push({
            command: entry.command,
            count: Math.max(1, entry.count),
            lastUsedAt: entry.lastUsedAt,
            hosts: entry.hosts && typeof entry.hosts === 'object' ? entry.hosts : {}
          })
        }
      }
    }
    entriesCache = valid.slice(0, MAX_ENTRIES)
  } catch {
    entriesCache = []
  }

}

export function flushCommandHistory(): void {
  if (saveTimer !== null) {
    clearTimeout(saveTimer)
    saveTimer = null
  }
  const storage = getStorage()
  if (!storage) return
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(entriesCache))
  } catch {
    // 存储配额不足时保留较新的一半记录后重试一次
    try {
      const recent = [...entriesCache]
        .sort((a, b) => b.lastUsedAt - a.lastUsedAt)
        .slice(0, Math.floor(MAX_ENTRIES / 2))
      storage.setItem(STORAGE_KEY, JSON.stringify(recent))
    } catch {
      // 忽略只读或受限存储环境错误
    }
  }
}

function scheduleSave(): void {
  if (saveTimer !== null) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    flushCommandHistory()
  }, SAVE_DEBOUNCE_MS)
}

/**
 * 判断命令是否包含密码、令牌、密钥等敏感信息或不应记录的私密模式。
 */
export function isSensitiveCommand(command: string): boolean {
  if (!command) return true
  // 遵循 Bash HISTCONTROL=ignorespace 约定：前导空格命令不记历史
  if (/^\s/.test(command)) return true
  const trimmed = command.trim()
  if (!trimmed || trimmed.length > MAX_COMMAND_LENGTH) return true
  // 含控制字符（如 ESC / Ctrl 序列）跳过
  if (/[\x00-\x08\x0b-\x1f\x7f]/.test(trimmed)) return true
  return SENSITIVE_PATTERNS.some((re) => re.test(trimmed))
}

function computeScore(entry: CommandHistoryEntry, hostId: string | undefined, now: number): number {
  const ageHoursGlobal = Math.max(0, (now - entry.lastUsedAt) / 3_600_000)
  const recencyGlobal = 1 / (1 + ageHoursGlobal / 24)
  let score = Math.log2(entry.count + 1) * 10 + recencyGlobal * 25

  if (hostId) {
    const hostStat = entry.hosts[hostId]
    if (hostStat) {
      const ageHoursHost = Math.max(0, (now - hostStat.lastUsedAt) / 3_600_000)
      const recencyHost = 1 / (1 + ageHoursHost / 24)
      // 同主机命令显著加权
      score += 40 + Math.log2(hostStat.count + 1) * 18 + recencyHost * 30
    }
  }
  return score
}

function pruneIfNeeded(now: number): void {
  if (entriesCache.length <= MAX_ENTRIES) return
  entriesCache.sort((a, b) => computeScore(b, undefined, now) - computeScore(a, undefined, now))
  entriesCache.length = MAX_ENTRIES
}

export interface RecordCommandOptions {
  syncBackend?: boolean
  scope?: 'host' | 'global'
}

/**
 * 记录一条已执行的命令。命中敏感过滤或无意义短命令时忽略并返回 false。
 * 默认在提供有效 hostId 时同步异步持久化到后端 RecordCommandHistory。
 */
export function recordCommand(
  rawCommand: string,
  hostId?: string,
  options: RecordCommandOptions = {}
): boolean {
  if (isSensitiveCommand(rawCommand)) return false
  const cmd = rawCommand.trim()
  if (cmd.length < 2) return false

  ensureLoaded()
  const now = Date.now()
  const existing = entriesCache.find((item) => item.command === cmd)

  if (existing) {
    existing.count += 1
    existing.lastUsedAt = now
    if (hostId) {
      const prev = existing.hosts[hostId]
      existing.hosts[hostId] = {
        count: (prev?.count ?? 0) + 1,
        lastUsedAt: now
      }
    }
  } else {
    const hosts: Record<string, HostHistoryStat> = {}
    if (hostId) {
      hosts[hostId] = { count: 1, lastUsedAt: now }
    }
    entriesCache.push({
      command: cmd,
      count: 1,
      lastUsedAt: now,
      hosts
    })
    pruneIfNeeded(now)
  }

  scheduleSave()
  if (options.syncBackend !== false && hostId) {
    void recordCommandHistoryBridge(hostId, cmd, options.scope ?? 'host')
  }
  return true
}

const normalizedCommands = new WeakMap<CommandHistoryEntry, string>()

// 每条候选只计算一次分数。只保留需要展示的前几项，同分维持原顺序。
function rankedHistory(query: string, options: HistoryQueryOptions, prefixOnly: boolean) {
  ensureLoaded()
  const limit = Math.max(1, options.limit ?? (prefixOnly ? 8 : 30))
  const now = Date.now()
  const terms = query && !prefixOnly ? query.split(/\s+/) : []
  const matches: CommandHistoryEntry[] = []
  const scores: number[] = []
  for (const entry of entriesCache) {
    if (options.hostOnly && (!options.hostId || !entry.hosts[options.hostId])) continue
    let bonus = 0
    if (query) {
      let lower = normalizedCommands.get(entry)
      if (lower === undefined) {
        lower = entry.command.toLowerCase()
        normalizedCommands.set(entry, lower)
      }
      if (prefixOnly) {
        if (!lower.startsWith(query) || lower === query) continue
      } else {
        if (!terms.every(term => lower.includes(term))) continue
        if (lower.startsWith(query)) bonus = 35
        else if (lower.startsWith(terms[0])) bonus = 15
      }
    }
    const score = computeScore(entry, options.hostId, now) + bonus
    if (scores.length === limit && score <= scores[limit - 1]) continue
    let left = 0, right = scores.length
    while (left < right) {
      const mid = (left + right) >>> 1
      if (scores[mid] >= score) left = mid + 1
      else right = mid
    }
    scores.splice(left, 0, score)
    matches.splice(left, 0, entry)
    if (scores.length > limit) {
      scores.pop()
      matches.pop()
    }
  }
  return matches
}

export function suggestPrefix(
  prefix: string,
  options: HistoryQueryOptions = {}
): CommandHistoryEntry[] {
  const normalized = prefix.trim().toLowerCase()
  if (!normalized) return []
  return rankedHistory(normalized, options, true)
}

/**
 * 模糊检索命令历史（支持空格分隔多词匹配，按前缀/子串相关度 + 主机/全局权重排序）。
 */
export function searchHistory(
  query: string,
  options: HistoryQueryOptions = {}
): CommandHistoryEntry[] {
  return rankedHistory(query.trim().toLowerCase(), options, false)
}

export function getRecentCommands(options: HistoryQueryOptions = {}): CommandHistoryEntry[] {
  ensureLoaded()
  const limit = Math.max(1, options.limit ?? 20)
  const list = options.hostId
    ? entriesCache.filter((item) => Boolean(item.hosts[options.hostId!]))
    : entriesCache

  return [...list]
    .sort((a, b) => {
      const ta = options.hostId ? (a.hosts[options.hostId]?.lastUsedAt ?? 0) : a.lastUsedAt
      const tb = options.hostId ? (b.hosts[options.hostId]?.lastUsedAt ?? 0) : b.lastUsedAt
      return tb - ta
    })
    .slice(0, limit)
}

function removeHostUsage(entry: CommandHistoryEntry, hostId: string) {
  const stat = entry.hosts[hostId]
  if (!stat) return false
  delete entry.hosts[hostId]
  entry.count -= stat.count
  const remaining = Object.values(entry.hosts)
  // 旧记录可以含有未关联主机的次数，它们没有单独的最近时间。
  if (remaining.length && remaining.reduce((sum, host) => sum + host.count, 0) === entry.count) {
    entry.lastUsedAt = Math.max(...remaining.map(host => host.lastUsedAt))
  }
  return true
}

export function removeHistoryCommand(command: string, hostId?: string): void {
  ensureLoaded()
  const entry = entriesCache.find(item => item.command === command)
  if (!entry || (hostId && !removeHostUsage(entry, hostId))) return
  if (!hostId || entry.count <= 0) entriesCache = entriesCache.filter(item => item.command !== command)
  scheduleSave()
}

export function clearCommandHistory(hostId?: string): void {
  ensureLoaded()
  entriesCache = hostId ? entriesCache.filter(entry => {
    removeHostUsage(entry, hostId)
    return entry.count > 0
  }) : []
  flushCommandHistory()
}
