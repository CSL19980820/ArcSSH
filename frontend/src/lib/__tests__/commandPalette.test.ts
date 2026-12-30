import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CommandPalette } from '@/components/chrome/CommandPalette'
import { useHostsStore } from '@/stores/hostsStore'
import { useUiStore } from '@/stores/uiStore'
import type { HostSummary } from '@/types/arcssh'

// 在无浏览器的测试环境中展开弹窗，保留真实的候选生成、排序与键盘处理。
vi.mock('@/components/ui/dialog', () => {
  const content = ({ children }: { children: ReactNode }) => children
  return { Dialog: content, DialogContent: content, DialogTitle: content }
})

let keyDown: (event: {
  key: string
  nativeEvent: { isComposing: boolean }
  preventDefault: () => void
}) => void
vi.mock('@/components/ui/input', () => ({
  Input: ({ onKeyDown }: { onKeyDown: typeof keyDown }) => {
    keyDown = onKeyDown
    return null
  }
}))

// 服务端渲染只读取初始快照。
const ui = useUiStore.getInitialState()
const state = useHostsStore.getInitialState()
const initialHosts = state.hosts
const initialOpen = ui.commandPaletteOpen

afterEach(() => {
  state.hosts = initialHosts
  ui.commandPaletteOpen = initialOpen
  vi.unstubAllGlobals()
})

describe('命令面板', () => {
  it('保留两个置顶项和原顺序的前 24 台主机，收满后停止访问', () => {
    let reads = 0
    state.hosts = new Proxy(Array.from({ length: 10_000 }, (_, i) => ({
      id: String(i), name: `节点-${i}`, host: `host-${i}.example`, port: 22, username: 'admin'
    } as HostSummary)), {
      get(target, key, receiver) {
        if (typeof key === 'string' && /^\d+$/.test(key)) reads++
        return Reflect.get(target, key, receiver)
      }
    })
    ui.commandPaletteOpen = true
    const html = renderToStaticMarkup(createElement(CommandPalette))
    expect(html.match(/role="option"/g)).toHaveLength(26)
    expect(html.match(/节点-\d+/g)).toEqual(Array.from({ length: 24 }, (_, i) => `节点-${i}`))
    expect(reads).toBe(24)
  })

  it('输入法选词时不接管方向键与回车，组字结束后回车仍执行首项', () => {
    ui.commandPaletteOpen = true
    const frame = vi.fn()
    vi.stubGlobal('requestAnimationFrame', frame)
    renderToStaticMarkup(createElement(CommandPalette))
    const preventDefault = vi.fn()
    for (const key of ['ArrowDown', 'ArrowUp', 'Enter']) {
      keyDown({ key, nativeEvent: { isComposing: true }, preventDefault })
    }
    expect(preventDefault).not.toHaveBeenCalled()
    expect(frame).not.toHaveBeenCalled()
    keyDown({ key: 'Enter', nativeEvent: { isComposing: false }, preventDefault })
    expect(preventDefault).toHaveBeenCalledOnce()
    expect(frame).toHaveBeenCalledOnce()
  })
})
