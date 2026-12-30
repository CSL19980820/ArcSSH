// 在仓库根目录执行 node frontend/benchmarks/editorSearch.mjs。只用生成的内存文档。
// 按两轮预热、七轮中位数计时，不含浏览器渲染、文件读写或网络。
import assert from 'node:assert/strict'
import { EditorState, StateField } from '@codemirror/state'
import { buildUnsavedLineDiff } from '../src/components/sftp/editorLineDiff.ts'
import {
  editorSearchHighlightField,
  findSearchMatches,
  indexEditorText,
  replaceAllMatches,
  setEditorSearchHighlightEffect
} from '../src/components/sftp/editorSearchEngine.ts'

function compare(label, expected, ...runs) {
  const samples = runs.map(() => [])
  for (let round = -2; round < 7; round++) {
    const order = [...runs.keys()]
    if (round % 2) order.reverse()
    for (const i of order) {
      const start = performance.now()
      const result = runs[i]()
      const elapsed = performance.now() - start
      assert.deepEqual(result, expected)
      if (round >= 0) samples[i].push(elapsed)
    }
  }
  const medians = samples.map((values) => values.sort((a, b) => a - b)[3].toFixed(4))
  console.log(label, medians.join(' → '), '毫秒')
}

console.log(process.version, '内存操作，8a7b703 → 当前版本。全文对比仅报告当前版本。')
const text = '中文测试AbcD'.repeat(131072)
assert.equal(Buffer.byteLength(text), 2 * 1024 * 1024)
const indexed = indexEditorText(text)
function search(doc) {
  return ['a', 'ab', 'abc', 'abcd'].map((query) => findSearchMatches(doc, { query }).total)
}
// 原字符串路径每次转小写。索引在同一文档的后续查询中复用，不含首次转小写。
compare('2 MiB 文档继续输入四次查询', [5000, 5000, 5000, 5000], () => search(text), () => search(indexed))

const source = 'a,'.repeat(20000)
const options = { query: 'a' }
const matches = findSearchMatches(source, options).matches
const { changes, replacedCount } = replaceAllMatches(source, options, 'bc')
assert.equal(replacedCount, 20000)
assert.equal(matches.length, 5000)
const current = EditorState.create({ doc: source, extensions: [editorSearchHighlightField] })
  .update({ effects: setEditorSearchHighlightEffect.of({ matches, activeIndex: 0 }) }).state

// 复用真实高亮集合，保留 8a7b703 中 editorSearchHighlightField 处理文档修改的分支。
const oldField = StateField.define({
  create: () => current.field(editorSearchHighlightField),
  update(value, tr) {
    const mapped = value.decorations.map(tr.changes)
    const mappedMatches = []
    let nextActiveIndex = -1
    for (let i = 0; i < value.matches.length; i++) {
      const m = value.matches[i]
      const from = tr.changes.mapPos(m.from, 1)
      const to = tr.changes.mapPos(m.to, -1)
      if (to > from) {
        if (i === value.activeIndex) nextActiveIndex = mappedMatches.length
        mappedMatches.push({ from, to })
      }
    }
    return { matches: mappedMatches, activeIndex: nextActiveIndex, decorations: mapped }
  }
})
const old = EditorState.create({ doc: source, extensions: [oldField] })
const batch = current.changes(changes)
function applyAndSearch(state) {
  const changed = state.update({ changes: batch }).state
  const result = findSearchMatches(changed.doc.toString(), options)
  return [changed.doc.length, result.total]
}
// 两版使用同一批预先生成的变更，包含应用文档变更、高亮更新和重新查找。
compare('2 万处替换并重查，原有 5000 处高亮', [60000, 0], () => applyAndSearch(old), () => applyAndSearch(current))

const lines = Array.from({ length: 30000 }, (_, i) => 'line-' + i)
const original = lines.join('\n')
const tail = [...lines.slice(0, -1), '修改'].join('\n')
const all = lines.map((v) => 'new-' + v).join('\n')
function summarize(updated) {
  const result = buildUnsavedLineDiff(original, updated)
  return [result.added, result.removed, result.lines.length, result.approximate]
}
compare('3 万行只改末行，含前两行上下文', [1, 1, 5, false], () => summarize(tail))
compare('3 万行全部改写，预览限制为 600 行和省略标记', [30000, 30000, 601, true], () => summarize(all))
