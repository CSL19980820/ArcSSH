// 从仓库根目录执行 node frontend/benchmarks/terminalReconnect.mjs，须有基线提交 3937c09。
// 全部会话均断线，每次状态变化都查询每个已挂载窗格。只测重连负责窗格的判断。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'

const baseline = (path) => execFileSync('git', ['show', '3937c09:frontend/src/' + path], { encoding: 'utf8' })
const terminal = baseline('components/terminal/TerminalShellInstance.tsx')
const previous = terminal.match(/const isPrimaryReconnectPane = useSessionsStore\(\(s\) => \{([\s\S]*?)\n  \}\)/)
assert.ok(previous)

// 直接提取两个版本的纯函数，避免计入工作区启动、网络和界面绘制。
async function load(source, selector = '') {
  const functions = source.slice(source.indexOf('export function collectLeafPanes'), source.indexOf('export function countLeafPanes'))
  const code = stripTypeScriptTypes(functions + selector)
  const module = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'))
  return module.isReconnectOwner
}
const old = await load(baseline('stores/sessionsStore.ts'), 'export function isReconnectOwner(s, sessionId, paneId){' + previous[1] + '}')
const current = await load(readFileSync(new URL('../src/stores/sessionsStore.ts', import.meta.url), 'utf8'))

function measure(count, focusPane) {
  const tabs = Array.from({ length: count }, (_, i) => ({
    tabId: 'tab-' + i, focusedPaneId: i + '-1',
    root: {
      type: 'split', children: [0, 1].map((side) => ({
        type: 'leaf', sessionId: 'session-' + i, paneId: i + '-' + side
      }))
    }
  }))
  const panes = tabs.flatMap((tab) => tab.root.children)
  const updates = 30
  const samples = new Map([[old, []], [current, []]])
  for (let round = -2; round < 7; round++) {
    const observed = []
    for (const select of round % 2 ? [current, old] : [old, current]) {
      let layout = tabs
      const output = new Uint8Array(updates * panes.length)
      const start = performance.now()
      for (let step = 0; step < updates; step++) {
        const active = step % count
        if (focusPane) {
          layout = layout.map((tab, i) => i === active
            ? { ...tab, focusedPaneId: i + '-' + (tab.focusedPaneId.endsWith('-1') ? 0 : 1) }
            : tab)
        }
        const state = { tabs: layout, activeTabId: layout[active].tabId }
        for (const [i, pane] of panes.entries()) {
          output[step * panes.length + i] = Number(select(state, pane.sessionId, pane.paneId))
        }
      }
      const elapsed = performance.now() - start
      if (round >= 0) samples.get(select).push(elapsed)
      observed.push(output)
    }
    assert.deepEqual(observed[0], observed[1])
    assert.equal(observed[0].reduce((a, b) => a + b), count * updates)
  }
  const medians = [...samples.values()].map((values) => values.sort((a, b) => a - b)[3])
  console.log(count, '标签，' + (focusPane ? '切换分屏焦点' : '切换标签'), updates, '次',
    medians.map((n) => n.toFixed(3)).join(' → '), '毫秒，' + (medians[0] / medians[1]).toFixed(1) + ' 倍')
}

console.log(process.version, '3937c09 → 工作区，双分屏，预热 2 轮后交替计时取 7 轮中位数')
for (const count of [1, 20, 100, 200]) {
  measure(count, false)
  measure(count, true)
}
