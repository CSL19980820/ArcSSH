import { Text } from '@codemirror/state'

export type FileEncoding = 'utf-8' | 'gbk'
export type LineEnding = 'LF' | 'CRLF'

export interface EditorSnapshot {
  doc: Text
  text: string
  encoding: FileEncoding
  lineEnding: LineEnding
}

export function readEditorSnapshot(text: string, encoding: FileEncoding): EditorSnapshot {
  return {
    doc: Text.of(text.split(/\r\n?|\n/)),
    text,
    encoding,
    lineEnding: text.includes('\r\n') ? 'CRLF' : 'LF'
  }
}

// CodeMirror 的文档不可变，保存期间继续输入不会改变本次请求的内容。
export function captureEditorSnapshot(doc: Text, encoding: FileEncoding, lineEnding: LineEnding): EditorSnapshot {
  return { doc, encoding, lineEnding, text: doc.sliceString(0, doc.length, lineEnding === 'LF' ? '\n' : '\r\n') }
}

export function hasEditorChanges(saved: EditorSnapshot, doc: Text, encoding: FileEncoding, lineEnding: LineEnding) {
  return saved.encoding !== encoding || saved.lineEnding !== lineEnding || !doc.eq(saved.doc)
}
