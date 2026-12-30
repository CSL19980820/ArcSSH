// node frontend/benchmarks/editorReplace.mjs。只用合成文本，包含查找、替换、历史记录与重查。
import assert from 'node:assert/strict'
import { history, undo, redo } from '@codemirror/commands'
import { EditorState, EditorSelection } from '@codemirror/state'
import * as search from '../src/components/sftp/editorSearchEngine.ts'

const options = { query: 'alpha' }
function measure(label, source) {
  const selection = EditorSelection.create([EditorSelection.cursor(7), EditorSelection.range(35, 12)], 1)
  const initial = EditorState.create({ doc: source, selection, extensions: [
    EditorState.allowMultipleSelections.of(true), history(), search.editorSearchHighlightExtension()
  ] })
  const index = search.indexEditorText(source)
  const preview = search.findSearchMatches(index, options)
  const current = initial.update({ effects: search.setEditorSearchHighlightEffect.of({
    matches: preview.matches, activeIndex: 0
  }) }).state
  const expected = source.replaceAll('alpha', 'beta')
  const times = [[], []]
  const counts = []
  function run(compact) {
    let state = current
    const view = {
      get state() { return state },
      dispatch(spec) { state = spec.state ?? state.update(spec).state }
    }
    const start = performance.now()
    const result = search.replaceAllMatches(index, options, 'beta')
    const changes = compact ? search.groupEditorReplacements(result, state, []) : result.changes
    search.applyEditorViewChanges(view, changes)
    const next = state.doc.toString()
    const after = search.findSearchMatches(next, options)
    const applied = performance.now()
    const selected = state.selection.toJSON()
    const restored = undo(view)
    const undone = state.doc.toString()
    const undoneSelection = state.selection.toJSON()
    const redone = redo(view)
    const end = performance.now()
    assert.equal(next, expected)
    assert.equal(after.total, 0)
    assert.ok(restored && redone)
    assert.equal(undone, source)
    assert.deepEqual(undoneSelection, selection.toJSON())
    assert.equal(state.doc.toString(), expected)
    counts[Number(compact)] = changes.length
    return { calculate: applied - start, history: end - applied, selected, redone: state.selection.toJSON() }
  }
  for (let round = -2; round < 7; round++) {
    const pair = []
    for (const index of round % 2 ? [0, 1] : [1, 0]) {
      pair[index] = run(Boolean(index))
      if (round >= 0) times[index].push(pair[index])
    }
    assert.deepEqual(pair[0].selected, pair[1].selected)
    assert.deepEqual(pair[0].redone, pair[1].redone)
  }
  const median = field => times.map(group => group.map(row => row[field]).sort((a,b) => a-b)[3].toFixed(3)).join(' → ')
  console.log(label, '变更数', counts.join(' → '), '查找替换并重查', median('calculate'), '毫秒，撤销和重做', median('history'), '毫秒')
}

console.log(process.version, '第四版按匹配项提交 → 当前版密集替换合并提交')
measure('独立的一次替换', 'alpha ' + 'data '.repeat(20000))
measure('同一行两万处', 'alpha,'.repeat(20000))
measure('千行两万处', ('alpha,'.repeat(20) + '\n').repeat(1000))
measure('两万行两万处', 'alpha,\n'.repeat(20000))
measure('稀疏替换一千处', ('alpha' + ' data'.repeat(25) + '\n').repeat(1000))
