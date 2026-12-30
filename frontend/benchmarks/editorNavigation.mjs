// node frontend/benchmarks/editorNavigation.mjs。仅计编辑器内存状态，不含绘制。
import assert from 'node:assert/strict'
import { EditorSelection, EditorState } from '@codemirror/state'
import { execFileSync } from 'node:child_process'
import { stripTypeScriptTypes } from 'node:module'
import * as currentEngine from '../src/components/sftp/editorSearchEngine.ts'

// 从本地第五版提交加载查找和高亮，使用同一套编辑器依赖。
const source = execFileSync('git', ['show', '644a43d:frontend/src/components/sftp/editorSearchEngine.ts'], { encoding: 'utf8' })
const script = stripTypeScriptTypes(source).replace(/from '(@codemirror\/\w+)'/g, (_, name) => 'from ' + JSON.stringify(import.meta.resolve(name)))
const previousEngine = await import('data:text/javascript;base64,' + Buffer.from(script).toString('base64'))

function compare(label, before, after) {
  const runs = [[], []]
  for (let r = -2; r < 7; r++) {
    for (const id of r % 2 ? [1, 0] : [0, 1]) {
      const start = performance.now()
      const value = (id ? after : before)()
      if (r >= 0) runs[id].push(performance.now() - start)
      assert.ok(value)
    }
  }
  console.log(label, runs.map(values => values.sort((a,b) => a-b)[3].toFixed(3)).join(' → '), '毫秒')
}

const text = 'target line\n'.repeat(20000)
const doc = currentEngine.indexEditorText(text)
const options = { query: 'target' }
const original = previousEngine.findSearchMatches(previousEngine.indexEditorText(text), options)
const nav = currentEngine.createSearchNavigation(doc, options)
assert.equal(original.matches.length, 5000)
assert.equal(nav.total, 20000)
const states = [previousEngine, currentEngine].map(engine => EditorState.create({doc: text, extensions: engine.editorSearchHighlightExtension()}))
function steps(indexed) {
  let current = states[Number(indexed)]
  const { setEditorSearchHighlightEffect } = indexed ? currentEngine : previousEngine
  for (let n = 0; n < 100; n++) {
    const match = indexed ? nav.at(n) : original.matches[n]
    const effects = setEditorSearchHighlightEffect.of(indexed
      ? { navigation: nav, matches: [], activeIndex: n }
      : { matches: original.matches, activeIndex: n })
    current = current.update({ effects, selection: EditorSelection.range(match.from, match.to) }).state
  }
  assert.equal(current.selection.main.from, original.matches[99].from)
  return current
}
console.log(process.version, '第五版 → 第六版，预热两轮，七轮中位数')
compare('连续移动 100 次活动高亮和选区', () => steps(false), () => steps(true))
for (const [label, source, query] of [
  ['普通查找', text, 'line'],
  ['查无结果', 'target line\n'.repeat(300000), 'empty'],
  ['密集单字符', 'a'.repeat(4 * 1024 * 1024), 'a']
]) {
  const input = currentEngine.indexEditorText(source)
  const oldInput = previousEngine.indexEditorText(source)
  const opts = { query }
  const count = currentEngine.createSearchNavigation(input, opts).total
  compare(label + '，原收集上限 5000，新计数 ' + count,
    () => previousEngine.findSearchMatches(oldInput, opts), () => currentEngine.createSearchNavigation(input, opts))
}
