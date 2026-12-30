import { describe, expect, it } from 'vitest'
import { buildUnsavedLineDiff } from '@/components/sftp/editorLineDiff'

describe('编辑器全文差异', () => {
  const rows = Array.from({ length: 30000 }, (_, i) => '行' + (i + 1))
  const original = rows.join('\n')

  it('第 3 万行的唯一改动不能被预览上限吞掉', () => {
    const result = buildUnsavedLineDiff(original, [...rows.slice(0, -1), '新内容'].join('\n'))
    expect(result).toMatchObject({ added: 1, removed: 1, approximate: false, truncated: true })
    expect(result.lines).toMatchObject([
      { type: 'gap', hiddenCount: 29997 },
      { type: 'same', oldLineNo: 29998, newLineNo: 29998 },
      { type: 'same', oldLineNo: 29999, newLineNo: 29999 },
      { type: 'remove', oldLineNo: 30000, text: '行30000' },
      { type: 'add', newLineNo: 30000, text: '新内容' }
    ])
  })

  it('跨窗口的插入、删除与长段插入不会令之后各行错位', () => {
    const inserted = [...rows.slice(0, 1999), '首处', ...rows.slice(1999, 29292), '末处', ...rows.slice(29292)].join('\n')
    const result = buildUnsavedLineDiff(original, inserted)
    expect(result).toMatchObject({ added: 2, removed: 0, approximate: false })
    expect(result.lines.filter((row) => row.type === 'add').map((row) => row.newLineNo)).toEqual([2000, 29294])
    expect(result.lines.filter((row) => row.type === 'same').map((row) => row.oldLineNo)).toEqual([
      1998, 1999, 2000, 2001, 29291, 29292, 29293, 29294
    ])
    expect(result.lines.reduce((sum, row) => sum + (row.hiddenCount ?? 1), 0)).toBe(30002)
    expect(buildUnsavedLineDiff(inserted, original)).toMatchObject({ added: 0, removed: 2 })
    const long = buildUnsavedLineDiff(original, '新增\n'.repeat(5000) + original)
    expect(long).toMatchObject({ added: 5000, removed: 0, truncated: true })
  })

  it('整篇被改写时限制对齐开销，统计覆盖全文并标出省略的行', () => {
    const result = buildUnsavedLineDiff(original, rows.map((s) => '改' + s).join('\n'))
    expect(result).toMatchObject({ added: 30000, removed: 30000, truncated: true, approximate: true })
    expect(result.lines.length).toBeLessThanOrEqual(601)
    expect(result.lines.reduce((sum, line) => sum + (line.hiddenCount ?? 1), 0)).toBe(60000)
  })

  it('正文比较忽略换行格式，但保留末尾空行和中间空行', () => {
    expect(buildUnsavedLineDiff('甲\r\n乙\r\n', '甲\n乙\n')).toMatchObject({ lines: [], added: 0, removed: 0 })
    const result = buildUnsavedLineDiff('甲\r乙', '甲\n\n乙\n')
    expect(result).toMatchObject({ added: 2, removed: 0, truncated: false })
    expect(result.lines.map((row) => row.type)).toEqual(['same', 'add', 'same', 'add'])
  })
})
