/**
 * 模块级零重渲染终端实例注册表。
 * 供分屏切换、快捷键、多机广播与底部状态条直接调用，彻底替代全局 layoutTick 与跨组件回调。
 */

export interface TerminalHandle {
  /** 可选所属会话 ID，用于按会话维度批量触发尺寸适配 */
  sessionId?: string
  /** 适配容器尺寸（由实例内部做 rAF 合并与远端防抖） */
  fit: () => void
  /** 聚焦终端输入 */
  focus: () => void
  /** 向远端 PTY 发送输入文本 */
  sendInput: (data: string) => void
  /** 清空终端可视区与滚屏缓冲 */
  clear: () => void
  /** 打开或聚焦终端内查找栏 */
  openSearch: () => void
  /** 增大终端字号 */
  zoomIn: () => void
  /** 减小终端字号 */
  zoomOut: () => void
  /** 重置终端字号 */
  resetZoom: () => void
  /** 获取终端当前已知工作目录 */
  getCwd: () => string | null
  /** 获取当前终端选中文本 */
  getSelection?: () => string
  /** 仅在本地终端写入提示信息（如重连分割线），不发送到远端 */
  writeLocal?: (text: string) => void
}

const registry = new Map<string, TerminalHandle>()

/**
 * 注册终端实例句柄，返回注销清理函数。
 * 注销时会校验句柄引用一致性，防止重挂载竞态误删新句柄。
 */
export function registerTerminal(shellId: string, handle: TerminalHandle): () => void {
  if (!shellId) return () => {}
  registry.set(shellId, handle)
  return () => {
    unregisterTerminal(shellId, handle)
  }
}

/**
 * 注销终端实例句柄。若传入 handle，则仅当当前注册项为同一引用时移除。
 */
export function unregisterTerminal(shellId: string, handle?: TerminalHandle): void {
  if (!shellId) return
  if (handle && registry.get(shellId) !== handle) return
  registry.delete(shellId)
}

export function getTerminal(shellId: string): TerminalHandle | undefined {
  if (!shellId) return undefined
  return registry.get(shellId)
}

export function hasTerminal(shellId: string): boolean {
  return Boolean(shellId && registry.has(shellId))
}

export function listRegisteredShellIds(): string[] {
  return Array.from(registry.keys())
}

export function fitTerminal(shellId: string): boolean {
  const handle = registry.get(shellId)
  if (!handle) return false
  handle.fit()
  return true
}

export function fitTerminals(shellIds: Iterable<string>): number {
  let count = 0
  const seen = new Set<string>()
  for (const id of shellIds) {
    if (!id || seen.has(id)) continue
    seen.add(id)
    const handle = registry.get(id)
    if (handle) {
      handle.fit()
      count += 1
    }
  }
  return count
}

export function fitSessionTerminals(sessionId: string): number {
  if (!sessionId) return 0
  let count = 0
  for (const handle of registry.values()) {
    if (handle.sessionId === sessionId) {
      handle.fit()
      count += 1
    }
  }
  return count
}

export function fitAllTerminals(): number {
  let count = 0
  for (const handle of registry.values()) {
    handle.fit()
    count += 1
  }
  return count
}

export function focusTerminal(shellId: string): boolean {
  const handle = registry.get(shellId)
  if (!handle) return false
  handle.focus()
  return true
}

export function sendInputToTerminal(shellId: string, data: string): boolean {
  if (!shellId || !data) return false
  const handle = registry.get(shellId)
  if (!handle) return false
  handle.sendInput(data)
  return true
}

export function broadcastInputToTerminals(
  shellIds: Iterable<string>,
  data: string,
  excludeShellId?: string
): number {
  if (!data) return 0
  let sent = 0
  const seen = new Set<string>()
  for (const id of shellIds) {
    if (!id || id === excludeShellId || seen.has(id)) continue
    seen.add(id)
    const handle = registry.get(id)
    if (handle) {
      handle.sendInput(data)
      sent += 1
    }
  }
  return sent
}

export function clearTerminal(shellId: string): boolean {
  const handle = registry.get(shellId)
  if (!handle) return false
  handle.clear()
  return true
}

export function openTerminalSearch(shellId: string): boolean {
  const handle = registry.get(shellId)
  if (!handle) return false
  handle.openSearch()
  return true
}

export function zoomTerminal(shellId: string, action: 'in' | 'out' | 'reset'): boolean {
  const handle = registry.get(shellId)
  if (!handle) return false
  if (action === 'in') handle.zoomIn()
  else if (action === 'out') handle.zoomOut()
  else handle.resetZoom()
  return true
}

export function getTerminalCwd(shellId: string): string | null {
  const handle = registry.get(shellId)
  if (!handle) return null
  return handle.getCwd()
}

export function getTerminalSelection(shellId: string): string {
  const handle = registry.get(shellId)
  if (!handle?.getSelection) return ''
  return handle.getSelection()
}

export function writeLocalToTerminal(shellId: string, text: string): boolean {
  if (!shellId || !text) return false
  const handle = registry.get(shellId)
  if (!handle?.writeLocal) return false
  handle.writeLocal(text)
  return true
}
