// 安装前端依赖后，在仓库根目录用支持直接加载 TypeScript 的 Node.js 运行
// node frontend/benchmarks/editorSnapshot.mjs
// 仅测编辑后的未保存判断。文档创建、编辑、撤销、界面绘制和文件读写均不计时。
import assert from 'node:assert/strict'
import { history, undo } from '@codemirror/commands'
import { EditorState } from '@codemirror/state'
import { hasEditorChanges, readEditorSnapshot } from '../src/components/sftp/editorSnapshot.ts'

const content = ('0123456789'.repeat(6) + 'AB\r\n').repeat(32768)
assert.equal(Buffer.byteLength(content), 2 * 1024 * 1024)
const saved = readEditorSnapshot(content, 'utf-8')
const state = EditorState.create({ doc: saved.doc, extensions: [history()] })
const from = state.doc.line(16384).from
const replacements = []
const insertions = []
const undos = []
for (const insert of 'abcdefghij') {
  const edit = state.update({ changes: { from, to: from + 1, insert } })
  replacements.push(edit)
  insertions.push(state.update({ changes: { from, insert } }))
  assert.ok(undo({ state: edit.state, dispatch: (update) => undos.push(update) }))
  assert.ok(undos.at(-1).state.doc.eq(saved.doc))
}

// 154d8a6 的 CodeMirrorDocument.tsx 第 104、2764–2784 行。保留原判断，移除界面状态写入。
const UNDO_CLEAN_CHECK_MAX_CHARS = 256 * 1024
const savedTextRef = { current: content }
const savedLineEndingRef = { current: saved.lineEnding }
const lineEndingRef = { current: 'CRLF' }
function before(update) {
  const eolChanged = lineEndingRef.current !== savedLineEndingRef.current
  if (eolChanged) return true
  const savedDocLf = savedTextRef.current.replace(/\r\n/g, '\n')
  if (
    update.state.doc.length === savedDocLf.length &&
    update.state.doc.length <= UNDO_CLEAN_CHECK_MAX_CHARS &&
    update.state.doc.toString() === savedDocLf
  ) return false
  return true
}

function after(update) {
  return hasEditorChanges(saved, update.state.doc, 'utf-8', lineEndingRef.current)
}

function compare(label, updates, expected) {
  const samples = [[], []]
  // 两版耗时相差较大，新版每组多跑几次以降低计时误差。交替顺序，预热两组后取七组中位数。
  for (let round = -2; round < 7; round++) {
    for (const i of round % 2 ? [0, 1] : [1, 0]) {
      const check = i ? after : before
      const count = i ? 10000 : 10
      let dirty = 0
      const start = performance.now()
      for (let n = 0; n < count; n++) dirty += check(updates[n % updates.length])
      const elapsed = performance.now() - start
      assert.equal(dirty, expected[i] ? count : 0, label)
      if (round >= 0) samples[i].push(elapsed * 1000 / count)
    }
  }
  const medians = samples.map((seq) => seq.sort((a, b) => a - b)[3].toFixed(4))
  const results = expected.map((dirty) => dirty ? '未保存' : '已保存')
  console.log(label, medians.join(' → '), '微秒/次', results.join(' → '))
}

console.log(process.version, '2 MiB，UTF-8，CRLF，文件中部编辑，仅测未保存判断，154d8a6 → 当前版本')
compare('等长替换', replacements, [true, true])
compare('插入一字', insertions, [true, true])
// 旧版超过 262144 个字符便跳过全文对比，撤销还原后仍误报未保存。
compare('撤销替换', undos, [true, false])
