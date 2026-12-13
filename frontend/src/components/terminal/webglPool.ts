import type { Terminal } from '@xterm/xterm'
import { WebglAddon } from '@xterm/addon-webgl'
import { isAndroidApp, isTouchDevice } from '@/lib/platform'

/**
 * 全局 WebGL 渲染上下文 LRU 池。
 * Chromium / WebView2 单页活跃 WebGL 上下文硬上限通常为 8~16 个；
 * 通过统一池化并按平台限额（桌面端 4 个，Android / 触控移动端 1 个）：
 * 1. 桌面多分屏（最多 4 屏）全部享受 GPU 加速，移动端严格限 1 槽避免中低端 GPU 黑屏闪退；
 * 2. 切走的热标签暂留池内实现 0ms 零闪烁切回；
 * 3. 超限时仅淘汰不可见且最久未用的实例，绝不抢占可见窗格；
 * 4. 捕获 onContextLoss 后自动清理标记，下次激活时自动重建，杜绝永久退化 DOM 渲染。
 */

export const MAX_WEBGL_CONTEXTS = 4
export const MOBILE_MAX_WEBGL_CONTEXTS = 1

export function getMaxWebglContexts(): number {
  return isTouchDevice() || isAndroidApp() ? MOBILE_MAX_WEBGL_CONTEXTS : MAX_WEBGL_CONTEXTS
}

interface PoolEntry {
  shellId: string
  term: Terminal
  addon: WebglAddon | null
  visible: boolean
  lastUsedAt: number
  contextLost: boolean
}

const pool = new Map<string, PoolEntry>()
let seqCounter = 0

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

function evictLeastRecentlyUsedHidden(excludeShellId: string): boolean {
  let victim: PoolEntry | null = null
  for (const entry of pool.values()) {
    if (entry.shellId === excludeShellId) continue
    if (entry.visible || !entry.addon) continue
    if (!victim || entry.lastUsedAt < victim.lastUsedAt) {
      victim = entry
    }
  }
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
      // 当前已有 >= maxContexts 个同样可见的窗格在占用上下文，本窗格优雅回退默认渲染器
      return false
    }
  }

  try {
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
    contextLost: false
  }
  pool.set(shellId, entry)
  return attachAddon(entry)
}

/**
 * 更新指定终端的可见状态；切回可见且上下文曾被淘汰/丢失时自动重建。
 */
export function setVisible(shellId: string, visible: boolean): void {
  if (!shellId) return
  const entry = pool.get(shellId)
  if (!entry) return

  entry.visible = visible
  entry.lastUsedAt = nextTick()

  if (visible && (!entry.addon || entry.contextLost)) {
    attachAddon(entry)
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
