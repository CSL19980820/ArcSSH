// 从仓库根目录执行 node frontend/benchmarks/localFiles.mjs。只测本机栏实际使用的筛选和选择计算。
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { localListing } from '../src/components/sftp/localFiles.ts'

function compare(label, old, current) {
  const actual = current()
  assert.deepStrictEqual(actual, old())
  const times = [[], []]
  for (let i = -2; i < 13; i++) {
    for (const j of i % 2 ? [1, 0] : [0, 1]) {
      const start = performance.now()
      const value = (j ? current : old)()
      const elapsed = performance.now() - start
      assert.deepStrictEqual(value, actual)
      if (i >= 0) times[j].push(elapsed)
    }
  }
  console.log(label, times.map(values => values.sort((a, b) => a - b)[6].toFixed(4)).join(' → '), '毫秒')
}

console.log(process.version, '预热 2 轮，交替 13 轮中位数')
for (const length of [200, 50000]) {
  const rows = Array.from({ length }, (_, n) => {
    const name = (n % 12 ? 'Build-' : '中文构建-') + String(n).padStart(6, '0') + '.LoG'
    return { name, path: '/work/' + name, isDir: false }
  })
  const original = (paths, text) => {
    const query = text.trim().toLowerCase()
    const matches = query ? rows.filter(row => row.name.toLowerCase().includes(query)) : rows
    return [matches.length, matches.filter(row => paths.has(row.path)).map(row => row.path)]
  }
  const actions = Array.from({ length: 40 }, (_, i) => {
    const focus = (i * 1919 + 17) % length
    return { focus, paths: new Set([rows[focus].path]) }
  })
  const first = actions[0]
  const empty = new Set()
  const paths = new Set(actions.map(item => rows[item.focus].path))
  console.log(length, '项')
  compare('首次单选', () => original(first.paths, ''), () => {
    const view = localListing(rows)
    return [view.filter('').length, view.selected(first.paths, '', first.focus).map(row => row.path)]
  })
  compare('连续切换 40 次', () => actions.map(item => original(item.paths, '')), () => {
    const view = localListing(rows)
    return actions.map(item => [view.filter('').length, view.selected(item.paths, '', item.focus).map(row => row.path)])
  })
  for (const selected of [empty, paths]) {
    const queries = ['B', 'Bu', 'Build-0', 'Build-01', 'Build-012', 'Build-01', '中文', '中文构建-0', '']
    compare('连续输入和退格，已选 ' + selected.size, () => queries.map(q => original(selected, q)), () => {
      const view = localListing(rows)
      return queries.map(q => [view.filter(q).length, view.selected(selected, q).map(row => row.path)])
    })
  }
}
