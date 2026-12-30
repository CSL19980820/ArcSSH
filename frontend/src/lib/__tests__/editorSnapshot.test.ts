import { EditorState, Text } from '@codemirror/state'
import { describe, expect, it, vi } from 'vitest'
import {
  captureEditorSnapshot,
  hasEditorChanges,
  readEditorSnapshot
} from '@/components/sftp/editorSnapshot'

describe('编辑器保存版本', () => {
  it('回执只确认发送时的内容，后续输入仍需保存', () => {
    const initial = readEditorSnapshot('原文\r\n', 'utf-8')
    const draft = initial.doc.append(Text.of(['A']))
    const sent = captureEditorSnapshot(draft, 'utf-8', 'CRLF')
    const current = draft.append(Text.of(['B']))

    expect(sent.text).toBe('原文\r\nA')
    expect(hasEditorChanges(sent, current, 'utf-8', 'CRLF')).toBe(true)
    expect(hasEditorChanges(sent, initial.doc, 'utf-8', 'CRLF')).toBe(true)
    const next = captureEditorSnapshot(current, 'utf-8', 'CRLF')
    expect(next.text).toBe('原文\r\nAB')
    expect(hasEditorChanges(next, current, 'utf-8', 'CRLF')).toBe(false)
  })

  it('单独变更编码或换行仍属未保存，备份保留原始文本', () => {
    const saved = readEditorSnapshot('甲\r\n乙\n', 'gbk')
    expect(saved.text).toBe('甲\r\n乙\n')
    expect(saved.doc.lines).toBe(3)
    expect(hasEditorChanges(saved, saved.doc, 'utf-8', 'CRLF')).toBe(true)
    expect(hasEditorChanges(saved, saved.doc, 'gbk', 'LF')).toBe(true)
    expect(hasEditorChanges(saved, saved.doc, 'gbk', 'CRLF')).toBe(false)
    expect(captureEditorSnapshot(saved.doc, 'utf-8', 'LF').text).toBe('甲\n乙\n')
    expect(captureEditorSnapshot(Text.empty, 'gbk', 'CRLF').text).toBe('')
  })

  it('大文件等长替换和撤销可精确判断，无需拼接全文', () => {
    const saved = readEditorSnapshot('0123456789abcdef\r\n'.repeat(20_000), 'utf-8')
    const state = EditorState.create({ doc: saved.doc })
    const from = state.doc.line(10_000).from
    const edit = state.update({ changes: { from, to: from + 1, insert: 'x' } })
    const undo = edit.state.update({ changes: edit.changes.invert(state.doc) })
    const render = vi.spyOn(edit.state.doc, 'toString')
    try {
      expect(hasEditorChanges(saved, edit.state.doc, 'utf-8', 'CRLF')).toBe(true)
      expect(hasEditorChanges(saved, undo.state.doc, 'utf-8', 'CRLF')).toBe(false)
      expect(render).not.toHaveBeenCalled()
    } finally {
      render.mockRestore()
    }
  })
})
