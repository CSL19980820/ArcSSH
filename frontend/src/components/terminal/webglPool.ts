import type { Terminal } from '@xterm/xterm'
import { WebglAddon } from '@xterm/addon-webgl'
import { isAndroidApp, isTouchDevice } from '@/lib/platform'

/**
 * 全局 WebGL 渲染上下文池（桌面 8 槽 / 移动 1 槽 + 3s/15s 双时间窗闲置回收 + DPR 切换清图集防花屏）。
 * 1. 桌面端 8 槽可覆盖满编 6 分屏 + 2 个热切标签，移动端严格限 1 槽保护中低端 GPU；
 * 2. 双时间窗策略：切到后台 3 秒内绝不回收保证快切 0 闪烁；隐藏满 15 秒后仅保留 1 个最近热后台，释放其余 GPU 显存；
 * 3. 监听窗口 DPR 变化（如笔记本外接高低分屏切换）并自动调用 clearTextureAtlas() 杜绝字形图集花屏；
 * 4. 捕获 onContextLoss 后自动标记，下次激活时自动重建。
 */

export const MAX_WEBGL_CONTEXTS = 8
export const MOBILE_MAX_WEBGL_CONTEXTS = 1
const HIDDEN_GRACE_MS = 3_000
const HIDDEN_RECLAIM_MS = 15_000
const MAX_WARM_HIDDEN_SLOTS = 1

export function getMaxWebglContexts(): number {
  return isTouchDevice() || isAndroidApp() ? MOBILE_MAX_WEBGL_CONTEXTS : MAX_WEBGL_CONTEXTS
}

interface PoolEntry {
  shellId: string
  term: Terminal
  addon: WebglAddon | null
  visible: boolean
  lastUsedAt: number
  hiddenAt: number | null
  contextLost: boolean
}

const pool = new Map<string, PoolEntry>()
let seqCounter = 0
let reclaimTimer: ReturnType<typeof setTimeout> | null = null
let dprWatcherCleanup: (() => void) | null = null

function nextTick(): number {
  seqCounter += 1
  return seqCounter
}

function countActiveAddons(): number {
  let count = 0
  for (const entry of pool.values()) {
    if (entry.addon) count += 1
  }
  return count
}

function disposeEntryAddon(entry: PoolEntry): void {
  const addon = entry.addon
  entry.addon = null
  if (!addon) return
  try {
    addon.dispose()
  } catch {
    // 忽略底层上下文已被浏览器提前回收时的清理异常
  }
}

/**
 * 清空全部活跃 WebGL 终端字形图集，修复外接显示器 DPR 切换或缩放变化导致的偶发花屏。
 */
export function clearAllWebglTextureAtlases(): void {
  for (const entry of pool.values()) {
    if (!entry.addon || entry.contextLost) continue
    try {
      entry.addon.clearTextureAtlas()
    } catch {
      // 忽略已失效上下文
    }
  }
}

function ensureDprWatcher(): void {
  if (dprWatcherCleanup || typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return
  }

  let currentMql: MediaQueryList | null = null

  const bindNext = () => {
    if (currentMql) {
      currentMql.removeEventListener('change', onDprChange)
      currentMql = null
    }
    const dpr = window.devicePixelRatio || 1
    currentMql = window.matchMedia(`(resolution: ${dpr}dppx)`)
    currentMql.addEventListener('change', onDprChange)
  }

  const onDprChange = () => {
    clearAllWebglTextureAtlases()
    bindNext()
  }

  bindNext()
  dprWatcherCleanup = () => {
    if (currentMql) {
      currentMql.removeEventListener('change', onDprChange)
      currentMql = null
    }
    dprWatcherCleanup = null
  }
}

function teardownDprWatcherIfEmpty(): void {
  if (pool.size === 0 && dprWatcherCleanup) {
    dprWatcherCleanup()
  }
}

function runIdleReclaim(): void {
  reclaimTimer = null
  const now = Date.now()

  const hiddenActive: PoolEntry[] = []
  for (const entry of pool.values()) {
    if (!entry.visible && entry.addon && entry.hiddenAt !== null) {
      hiddenActive.push(entry)
    }
  }
  if (hiddenActive.length <= MAX_WARM_HIDDEN_SLOTS) {
    return
  }

  // 按最近使用时间降序，保留最热的 MAX_WARM_HIDDEN_SLOTS 个后台标签
  hiddenActive.sort((a, b) => b.lastUsedAt - a.lastUsedAt)
  let nextWakeDelay = Number.POSITIVE_INFINITY

  for (let i = MAX_WARM_HIDDEN_SLOTS; i < hiddenActive.length; i += 1) {
    const candidate = hiddenActive[i]
    const hiddenFor = now - (candidate.hiddenAt ?? now)
    if (hiddenFor >= HIDDEN_RECLAIM_MS) {
      disposeEntryAddon(candidate)
    } else {
      nextWakeDelay = Math.min(nextWakeDelay, HIDDEN_RECLAIM_MS - hiddenFor)
    }
  }

  if (Number.isFinite(nextWakeDelay) && nextWakeDelay > 0) {
    reclaimTimer = setTimeout(runIdleReclaim, Math.max(250, nextWakeDelay + 50))
  }
}

function scheduleIdleReclaim(): void {
  if (reclaimTimer !== null) return
  reclaimTimer = setTimeout(runIdleReclaim, HIDDEN_RECLAIM_MS + 50)
}

function evictLeastRecentlyUsedHidden(excludeShellId: string): boolean {
  const now = Date.now()
  let fallbackVictim: PoolEntry | null = null
  let graceExpiredVictim: PoolEntry | null = null

  for (const entry of pool.values()) {
    if (entry.shellId === excludeShellId) continue
    if (entry.visible || !entry.addon) continue

    const hiddenFor = entry.hiddenAt !== null ? now - entry.hiddenAt : HIDDEN_GRACE_MS
    if (hiddenFor >= HIDDEN_GRACE_MS) {
      if (!graceExpiredVictim || entry.lastUsedAt < graceExpiredVictim.lastUsedAt) {
        graceExpiredVictim = entry
      }
    }
    if (!fallbackVictim || entry.lastUsedAt < fallbackVictim.lastUsedAt) {
      fallbackVictim = entry
    }
  }

  const victim = graceExpiredVictim ?? fallbackVictim
  if (!victim) return false
  disposeEntryAddon(victim)
  return true
}

function attachAddon(entry: PoolEntry): boolean {
  if (entry.addon && !entry.contextLost) {
    return true
  }

  const maxContexts = getMaxWebglContexts()
  while (countActiveAddons() >= maxContexts) {
    if (!evictLeastRecentlyUsedHidden(entry.shellId)) {
      return false
    }
  }

  try {
    ensureDprWatcher()
    const addon = new WebglAddon()
    addon.onContextLoss(() => {
      if (entry.addon === addon) {
        entry.contextLost = true
        disposeEntryAddon(entry)
      } else {
        try {
          addon.dispose()
        } catch {
          // 忽略重复清理
        }
      }
    })
    entry.term.loadAddon(addon)
    entry.addon = addon
    entry.contextLost = false
    entry.lastUsedAt = nextTick()
    return true
  } catch {
    entry.addon = null
    return false
  }
}

/**
 * 为指定终端申请或复用 WebGL 加速渲染上下文。
 */
export function acquireWebgl(shellId: string, term: Terminal): boolean {
  if (!shellId) return false
  const existing = pool.get(shellId)

  if (existing) {
    if (existing.term !== term) {
      disposeEntryAddon(existing)
      existing.term = term
      existing.contextLost = false
    }
    existing.visible = true
    existing.hiddenAt = null
    existing.lastUsedAt = nextTick()
    if (existing.addon && !existing.contextLost) {
      return true
    }
    return attachAddon(existing)
  }

  const entry: PoolEntry = {
    shellId,
    term,
    addon: null,
    visible: true,
    lastUsedAt: nextTick(),
    hiddenAt: null,
    contextLost: false
  }
  pool.set(shellId, entry)
  return attachAddon(entry)
}

/**
 * 更新指定终端的可见状态；切回可见且上下文曾被淘汰/丢失时自动重建；隐藏时触发双时间窗回收。
 */
export function setVisible(shellId: string, visible: boolean): void {
  if (!shellId) return
  const entry = pool.get(shellId)
  if (!entry) return

  entry.visible = visible
  entry.lastUsedAt = nextTick()

  if (visible) {
    entry.hiddenAt = null
    if (!entry.addon || entry.contextLost) {
      attachAddon(entry)
    }
  } else {
    if (entry.hiddenAt === null) {
      entry.hiddenAt = Date.now()
    }
    scheduleIdleReclaim()
  }
}

/**
 * 终端彻底销毁时释放其 WebGL 上下文与池槽位。
 */
export function releaseWebgl(shellId: string): void {
  if (!shellId) return
  const entry = pool.get(shellId)
  if (!entry) return
  pool.delete(shellId)
  disposeEntryAddon(entry)
  teardownDprWatcherIfEmpty()
}

/**
 * 查询指定终端当前是否持有活跃 WebGL 加速。
 */
export function hasActiveWebgl(shellId: string): boolean {
  const entry = pool.get(shellId)
  return Boolean(entry?.addon && !entry.contextLost)
}

/**
 * 获取当前活跃 WebGL 上下文数量（供诊断与测试使用）。
 */
export function getActiveWebglCount(): number {
  return countActiveAddons()
}
