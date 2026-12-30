import { history, redo, undo } from '@codemirror/commands'
import { EditorSelection, EditorState, StateEffect, type Transaction, type TransactionSpec } from '@codemirror/state'
import { describe, expect, it } from 'vitest'
import {
  applyEditorViewChanges,
  createSearchNavigation,
  findNextMatchIndex,
  editorSearchHighlightExtension,
  editorSearchHighlightField,
  findSearchMatches,
  getEditorSearchSelection,
  groupEditorReplacements,
  indexEditorText,
  replaceAllMatches,
  setEditorSearchHighlightEffect,
  setEditorSearchSelection,
  type SearchTextRange
} from '@/components/sftp/editorSearchEngine'

function scopedEditor(doc: string, ranges: SearchTextRange[]) {
  let state = EditorState.create({ doc, extensions: [history(), editorSearchHighlightExtension()] })
  const commands = {
    get state() { return state },
    dispatch(tr: Transaction) { state = tr.state }
  }
  const editor = {
    get state() { return state },
    get text() { return state.doc.toString() },
    get scope() { return getEditorSearchSelection(state) },
    dispatch(spec: TransactionSpec) { state = state.update(spec).state },
    undo: () => undo(commands),
    redo: () => redo(commands)
  }
  setEditorSearchSelection(editor, ranges)
  return editor
}

describe('文档查找和替换', () => {
  it('删除选区前的同名词再撤销，替换仍只作用于选中的后一个词', () => {
    const editor = scopedEditor('foo foo', [{ from: 4, to: 7 }])
    editor.dispatch({ changes: { from: 0, to: 4 }, userEvent: 'delete.backward' })
    expect(editor.scope).toEqual([{ from: 0, to: 3 }])
    expect(editor.undo()).toBe(true)
    expect(editor.scope).toEqual([{ from: 4, to: 7 }])
    const options = { query: 'foo', inSelectionOnly: true }
    expect(replaceAllMatches(editor.text, options, 'xxx', editor.scope).text).toBe('foo xxx')
    expect(editor.redo()).toBe(true)
    expect(editor.scope).toEqual([{ from: 0, to: 3 }])
  })

  it('原选区两端输入的同名内容不并入范围，撤销和重做也不扩张', () => {
    const editor = scopedEditor('a', [{ from: 0, to: 1 }])
    editor.dispatch({ changes: { from: 0, insert: 'a' }, userEvent: 'input.type' })
    editor.dispatch({ changes: { from: 2, insert: 'a' }, userEvent: 'input.type' })
    expect(editor.text).toBe('aaa')
    expect(editor.scope).toEqual([{ from: 1, to: 2 }])
    editor.undo()
    editor.undo()
    expect(editor.scope).toEqual([{ from: 0, to: 1 }])
    editor.redo()
    editor.redo()
    expect(replaceAllMatches(editor.text, { query: 'a', inSelectionOnly: true }, 'b', editor.scope).text).toBe('aba')
  })

  it('先删两端再限定中间的词，撤销旧编辑不会把恢复的两端纳入新选区', () => {
    const editor = scopedEditor('foo foo foo', [])
    setEditorSearchSelection(editor, null)
    editor.dispatch({ changes: [{ from: 0, to: 4 }, { from: 7, to: 11 }], userEvent: 'delete.selection' })
    expect(editor.text).toBe('foo')
    setEditorSearchSelection(editor, [{ from: 0, to: 3 }])
    expect(editor.undo()).toBe(true)
    expect(editor.scope).toEqual([{ from: 4, to: 7 }])
    const result = replaceAllMatches(editor.text, { query: 'foo', inSelectionOnly: true }, 'x', editor.scope)
    expect(result.text).toBe('foo x foo')
    expect(editor.redo()).toBe(true)
    expect(editor.scope).toEqual([{ from: 0, to: 3 }])
  })

  it('连续退格删空选区后撤销，原范围与周围同名内容仍分开', () => {
    const editor = scopedEditor('aa aa', [{ from: 3, to: 5 }])
    editor.dispatch({ changes: { from: 4, to: 5 }, userEvent: 'delete.backward' })
    editor.dispatch({ changes: { from: 3, to: 4 }, userEvent: 'delete.backward' })
    expect(editor.scope).toEqual([{ from: 3, to: 3 }])
    expect(editor.undo()).toBe(true)
    expect(editor.text).toBe('aa aa')
    expect(editor.scope).toEqual([{ from: 3, to: 5 }])
    expect(editor.redo()).toBe(true)
    expect(editor.scope).toEqual([{ from: 3, to: 3 }])
  })

  it('查找栏替换边界零宽匹配时范围保留新增内容，清空后可撤销和重做', () => {
    const editor = scopedEditor('foo\nfoo', [{ from: 4, to: 7 }])
    const options = { query: '^|$', isRegex: true, inSelectionOnly: true }
    applyEditorViewChanges(editor, replaceAllMatches(editor.text, options, 'x', editor.scope).changes)
    expect(editor.text).toBe('foo\nxfoox')
    expect(editor.scope).toEqual([{ from: 4, to: 9 }])
    applyEditorViewChanges(editor, replaceAllMatches(editor.text, { ...options, query: 'xfoox' }, '', editor.scope).changes)
    expect(editor.scope).toEqual([{ from: 4, to: 4 }])
    editor.undo()
    expect(editor.scope).toEqual([{ from: 4, to: 9 }])
    editor.undo()
    expect(editor.scope).toEqual([{ from: 4, to: 7 }])
    editor.redo()
    editor.redo()
    expect(editor.scope).toEqual([{ from: 4, to: 4 }])
  })

  it('关闭或重新限定选区后，历史记录不能覆盖新范围', () => {
    const editor = scopedEditor('foo foo', [{ from: 4, to: 7 }])
    applyEditorViewChanges(editor, [{ from: 4, to: 7, insert: 'x' }])
    setEditorSearchSelection(editor, [{ from: 0, to: 3 }])
    editor.undo()
    expect(editor.text).toBe('foo foo')
    expect(editor.scope).toEqual([{ from: 0, to: 3 }])
    setEditorSearchSelection(editor, null)
    editor.redo()
    expect(editor.text).toBe('foo x')
    expect(editor.scope).toBeNull()
  })

  it('同一文档复用大小写转换，正则、全词和选区仍使用原文坐标', () => {
    const text = '😀 Arc arc ARC arcssh\n文档 Arc'
    const index = indexEditorText(text)
    for (const options of [
      { query: 'arc' }, { query: 'Arc', caseSensitive: true }, { query: 'arC', wholeWord: true },
      { query: '(?<word>Arc)', isRegex: true }, { query: 'AR', inSelectionOnly: true }
    ]) {
      const scope = { selection: { from: 3, to: 10 } }
      expect(findSearchMatches(index, options, scope)).toEqual(findSearchMatches(text, options, scope))
    }
    const unicode = indexEditorText('İ😀 ARC')
    expect(findSearchMatches(unicode, { query: 'arc' }).matches).toEqual([{ from: 4, to: 7 }])
    expect(replaceAllMatches(unicode, { query: 'arc' }, 'SSH').text).toBe('İ😀 SSH')
  })

  it('中文、数字和表情查找无需转换全文，含大小写的补充字符仍能定位', () => {
    let conversions = 0
    const input = {
      text: 'İ 服务🙂 123 服务🙂',
      get lowerText() {
        conversions++
        return this.text.toLowerCase()
      }
    }
    for (const query of ['服务', '123', '🙂', '服务🙂']) {
      const expected = findSearchMatches(input.text, { query, caseSensitive: true }).matches
      const nav = createSearchNavigation(input, { query })
      expect(Array.from({ length: nav.total }, (_, i) => nav.at(i))).toEqual(expected)
    }
    expect(replaceAllMatches(input, { query: '🙂' }, '!').text).toBe('İ 服务! 123 服务!')
    expect(conversions).toBe(0)
    expect(findSearchMatches('𐐀', { query: '𐐨' }).matches).toEqual([{ from: 0, to: 2 }])
    expect(findSearchMatches('𐐀', { query: '\udc28' }).matches).toEqual([{ from: 1, to: 2 }])
  })

  it('全词沿用英文、数字和下划线边界，选区外相邻字符仍参与判断', () => {
    const doc = 'INFO-中文info🙂_info 1Info iNFO9 Info_ INFO'
    for (const isRegex of [false, true]) {
      const opts = { query: 'info', wholeWord: true, isRegex }
      const expected = [0, 7, doc.length - 4].map(from => ({ from, to: from + 4 }))
      expect(findSearchMatches(doc, opts).matches).toEqual(expected)
      const from = doc.indexOf('iNFO')
      expect(createSearchNavigation(doc, { ...opts, inSelectionOnly: true }, { from, to: from + 4 }).total).toBe(0)
    }
  })

  it('预览 5000 处时仍替换全部实际匹配，保留正则捕获组', () => {
    const input = indexEditorText('a1 '.repeat(5200))
    const options = { query: '(a)(1)', isRegex: true }
    expect(findSearchMatches(input, options)).toMatchObject({ total: 5000, truncated: true })
    const result = replaceAllMatches(input, options, '$2$1')
    expect(result.replacedCount).toBe(5200)
    expect(result.text).toBe('1a '.repeat(5200))
  })

  it('超过 50 万处整批拒绝写入，不留下部分修改', () => {
    const text = 'a'.repeat(500001)
    const result = replaceAllMatches(text, { query: 'a' }, 'b')
    expect(result.error).toContain('未替换')
    expect(result.replacedCount).toBe(0)
    expect(result.changes).toEqual([])
    expect(result.text).toBe(text)
  })

  it('多段选区变长后仅再次替换原选区，撤销还原各自的位置和内容', () => {
    const options = { query: 'a', inSelectionOnly: true }
    const original = 'a xx a'
    const ranges = [{ from: 0, to: 1 }, { from: 5, to: 6 }]
    const result = replaceAllMatches(original, options, 'xx', ranges)
    const editor = scopedEditor(original, ranges)
    editor.dispatch({
      effects: setEditorSearchHighlightEffect.of({ matches: ranges, activeIndex: 0 })
    })
    applyEditorViewChanges(editor, result.changes)
    expect(editor.text).toBe('xx xx xx')
    expect(editor.scope).toEqual([{ from: 0, to: 2 }, { from: 6, to: 8 }])
    expect(editor.state.field(editorSearchHighlightField).matches).toEqual([])
    expect(replaceAllMatches(editor.text, { ...options, query: 'xx' }, 'x', editor.scope).text).toBe('x xx x')
    expect(editor.undo()).toBe(true)
    expect(editor.scope).toEqual(ranges)
    expect(editor.text).toBe(original)
    expect(editor.redo()).toBe(true)
    expect(editor.scope).toEqual([{ from: 0, to: 2 }, { from: 6, to: 8 }])
  })
})

describe('批量替换提交', () => {
  it.each([
    ['普通匹配', 'a', 'BB', false],
    ['捕获组和换行', '(a)([,😀])', '$2\n$1', true],
    ['零宽插入', '(?=a)|$', 'x', true],
    ['原位删除', 'a', '', false],
    ['相邻删除', '[ab,]', '', true],
    ['回车换行', 'a', '\r\n', false]
  ] as const)('%s不改变光标、选区和撤销历史', (_label, query, replacement, isRegex) => {
    const text = 'a,a,a,ab\na😀a,a,ab\n'.repeat(6)
    const ranges = [{ from: 0, to: 42 }, { from: 51, to: 95 }]
    const args = { query, isRegex, inSelectionOnly: true }
    for (let cursor = 0; cursor <= 30; cursor++) {
      const build = () => {
        const editor = scopedEditor(text, ranges)
        editor.dispatch({
          effects: StateEffect.appendConfig.of(EditorState.allowMultipleSelections.of(true)),
          selection: EditorSelection.create([EditorSelection.cursor(cursor), EditorSelection.range(78, 66)], 1)
        })
        return editor
      }
      const reference = build()
      const actual = build()
      const result = replaceAllMatches(text, args, replacement, ranges)
      const grouped = groupEditorReplacements(result, actual.state, [])
      applyEditorViewChanges(actual, grouped)
      applyEditorViewChanges(reference, result.changes)
      const compare = () => {
        expect(actual.text).toBe(reference.text)
        expect(actual.scope).toEqual(reference.scope)
        expect(actual.state.selection.toJSON()).toEqual(reference.state.selection.toJSON())
      }
      compare()
      expect(actual.undo()).toBe(true)
      expect(reference.undo()).toBe(true)
      compare()
      expect(actual.redo()).toBe(true)
      expect(reference.redo()).toBe(true)
      compare()
    }
  })

  it('视口和光标相距数千行，仍保留每个可见行的滚动位置', () => {
    const doc = 'x other text\n'.repeat(10000)
    const { state } = scopedEditor(doc, [])
    const visible = Array.from({ length: 40 }, (_, i) => state.doc.line(5000 + i))
    const result = replaceAllMatches(doc, { query: 'x' }, 'yz')
    const groups = groupEditorReplacements(result, state, visible)
    const reference = state.changes(result.changes)
    const grouped = state.changes(groups)
    for (const line of visible) {
      expect(grouped.mapPos(line.from, -1)).toBe(reference.mapPos(line.from, -1))
    }
    expect(groups.length).toBeLessThan(100)
  })

  it('匹配本身含换行符时不合并未改动的整行', () => {
    const doc = 'header\na\nuntouched\na\nend\n'
    const { state } = scopedEditor(doc, [])
    const result = replaceAllMatches(doc, { query: 'a\n', isRegex: true }, 'b\n')
    expect(groupEditorReplacements(result, state, [])).toEqual(result.changes)
  })

  it('全部匹配相距较远时复用原始变更清单', () => {
    const doc = ('x' + ' '.repeat(65)).repeat(1000)
    const { state } = scopedEditor(doc, [])
    const result = replaceAllMatches(doc, { query: 'x' }, 'y')
    expect(groupEditorReplacements(result, state, [])).toBe(result.changes)
  })

  it('上万处连续匹配仅提交密集片段，不吞掉两处修改之间的独立行', () => {
    const text = 'a,'.repeat(10000) + '\nuntouched\n' + 'a,'.repeat(10000)
    const editor = scopedEditor(text, [])
    const result = replaceAllMatches(text, { query: 'a' }, 'bc')
    const groups = groupEditorReplacements(result, editor.state, [])
    expect(groups).toHaveLength(3)
    expect(groups.every(group => !group.insert.includes('untouched'))).toBe(true)
    applyEditorViewChanges(editor, groups)
    expect(editor.text).toBe(result.text)
    expect(result.replacedCount).toBe(20000)
    expect(editor.undo()).toBe(true)
    expect(editor.text).toBe(text)
  })
})

describe('全文查找定位', () => {
  it.each([
    { query: 'ab' },
    { query: 'abc', wholeWord: true },
    { query: '(?<letters>ab)([cd])', isRegex: true },
    { query: '(?<=ab)(?=c)', isRegex: true },
    { query: '^|$', isRegex: true },
    { query: '(?=.)', isRegex: true },
    { query: 'AB', inSelectionOnly: true }
  ])('根据原文上下文恢复跨页结果 $query', options => {
    const doc = 'İ abc abd 🙂 ABc 下文\n'.repeat(2801)
    const ranges = [{ from: 2, to: 17543 }, { from: 19995, to: doc.length }]
    const all = findSearchMatches(doc, options, { selection: ranges, maxMatches: Infinity })
    const nav = createSearchNavigation(indexEditorText(doc), options, ranges)
    expect(nav.total).toBe(all.total)
    expect(nav.total).toBeGreaterThan(5000)
    for (const index of [0, 511, 512, 513, 1023, 1024, 4999, 5000, nav.total - 1]) {
      const match = nav.at(index)
      expect(match).toEqual(all.matches[index])
      for (const position of [match.from, match.to, match.from - 1, match.from + 1]) {
        for (const direction of ['next', 'prev'] as const) {
          expect(nav.locate(position, position, direction)).toBe(findNextMatchIndex(all.matches, position, position, direction).index)
          expect(nav.locate(match.from, match.to, direction)).toBe(findNextMatchIndex(all.matches, match.from, match.to, direction).index)
        }
      }
      const start = match.from - 2
      const end = match.to + 7
      expect(nav.visible(start, end)).toEqual(all.matches.filter(m => m.from < end && m.to > start && m.to !== m.from))
    }
  })

  it('单字符连续和间断命中跨过多个选区和分页', () => {
    const text = ' a AA'.repeat(171) + 'a'.repeat(7020) + ' A'
    const options = { query: 'a', inSelectionOnly: true }
    const ranges = [{ from: 1, to: 801 }, { from: 840, to: text.length - 7 }]
    const all = findSearchMatches(text, options, { selection: ranges, maxMatches: Infinity })
    const nav = createSearchNavigation(text, options, ranges)
    expect(nav.total).toBe(all.total)
    for (const i of [0, 1, 511, 512, 513, 1023, 1024, 5000, nav.total - 1, 0]) {
      expect(nav.at(i)).toEqual(all.matches[i])
    }
  })

  it('首次查找保留光标所在的零宽结果，继续查找才前进', () => {
    const nav = createSearchNavigation('a\n'.repeat(1025), { query: '^', isRegex: true })
    expect(nav.locate(0, 0, 'initial')).toBe(0)
    expect(nav.locate(1024, 1024, 'initial')).toBe(512)
    expect(nav.locate(1024, 1024, 'next')).toBe(513)
  })

  it('紧邻下一页时首次定位保留当前选中的词，继续查找才翻页', () => {
    const nav = createSearchNavigation('中'.repeat(1200), { query: '中' })
    for (const [from, to] of [[511, 512], [512, 511], [1023, 1024]]) {
      const index = Math.min(from, to)
      expect(nav.locate(from, to, 'initial')).toBe(index)
      expect(nav.locate(from, to, 'next')).toBe(index + 1)
      expect(nav.locate(from, to, 'prev')).toBe(index - 1)
    }
    expect(nav.locate(100, 1024, 'initial')).toBe(1024)
  })

  it('多个零散选区跳过未命中的间隔，保留前后断言和选区末尾的零宽匹配', () => {
    const doc = '0xx_中文🙂abxx_中文🙂abxx_中文🙂ab'
    const scopes = [{ from: 0, to: 2 }, { from: 4, to: 7 }, { from: 12, to: 19 }, { from: 21, to: doc.length }]
    const opts = { isRegex: true, inSelectionOnly: true }
    for (const query of ['(?<=🙂)(?<tag>ab)(?=xx|$)', '(?<=b)(?=xx|$)', 'abxx|b', '中文', 'missing']) {
      const options = { ...opts, query }
      const expected = scopes.flatMap(selection => findSearchMatches(doc, options, { selection }).matches)
      const nav = createSearchNavigation(doc, options, scopes)
      expect(nav.total).toBe(expected.length)
      expect(Array.from({ length: nav.total }, (_, i) => nav.at(i))).toEqual(expected)
    }
  })

  it('跨页时保留非重叠匹配顺序，末尾回到第一处', () => {
    const nav = createSearchNavigation('a'.repeat(20001), { query: 'aa' })
    expect(nav.total).toBe(10000)
    expect(nav.at(9999)).toEqual({ from: 19998, to: 20000 })
    expect(nav.locate(19998, 20000, 'next')).toBe(0)
    expect(nav.locate(0, 0, 'prev')).toBe(9999)
    expect(nav.locate(1023, 1023, 'next')).toBe(512)
    expect(nav.locate(1023, 1023, 'prev')).toBe(510)
  })

  it.each([
    ['aaaaaaa', 'aaa'],
    ['A,', 'a'],
    ['ababa-', 'aba'],
    ['01301', '01'],
    ['中文🙂A', '文🙂a'],
    ['aa\n11a.', 'a.'],
    ['Aa' + ' '.repeat(30), 'aa'],
    ['Aa' + ' '.repeat(31), 'aa']
  ])('密集长行中断、越过选区和末尾残段仍逐项对得上，%s 查找 %s', (unit, query) => {
    const prefix = unit.repeat(1025)
    // 中间缺一项、插入额外一项或只改变间隔。仅根据命中间距推断会多计或漏计。
    const text = prefix + '!!' + query + query + prefix + query.slice(1) + prefix
    const options = { query, inSelectionOnly: true }
    const ranges = [{ from: 2, to: prefix.length + 2 + query.length * 2 + 13 },
      { from: prefix.length + unit.length * 25 + 3, to: text.length - 2 }]
    const expected = findSearchMatches(text, options, { selection: ranges, maxMatches: Infinity }).matches
    const nav = createSearchNavigation(indexEditorText(text), options, ranges)
    expect(nav.total).toBe(expected.length)
    expect(Array.from({ length: nav.total }, (_, i) => nav.at(i))).toEqual(expected)
    for (const i of [0, 511, 512, 1023, 1024, nav.total - 1]) {
      const { from, to } = expected[i]
      expect(nav.locate(from, to, 'next')).toBe((i + 1) % expected.length)
      expect(nav.locate(from, to, 'prev')).toBe((i + expected.length - 1) % expected.length)
      expect(nav.visible(from, to)).toEqual([expected[i]])
    }
  })

  it('固定种子的断续重复段、变长大小写和随机窗口与逐项查找一致', () => {
    let seed = 0x610e4b2
    const draw = (limit: number) => {
      seed ^= seed << 13
      seed ^= seed >>> 17
      seed ^= seed << 5
      return (seed >>> 0) % limit
    }
    const lengths = [127, 128, 129, 511, 512, 513, 1023, 1024, 1025]
    const gaps = ['', 'A', 'ab', ' ', '\n', '🙂', '中文', '..']
    for (const query of ['aB', 'aba', 'AA', '中文x', '🙂Z', 'İ', 'ẞ']) {
      const unit = () => (draw(2) ? query : query.toUpperCase()) + gaps[draw(gaps.length)]
      const text = Array.from({ length: 5 }, () =>
        unit().repeat(lengths[draw(lengths.length)]) + Array.from({ length: 31 }, unit).join('')
      ).join('')
      const options = { query }
      // 不限数量的预览按项扫描，独立于精确计数的重复段优化。
      const expected = findSearchMatches(text, options, { maxMatches: Infinity }).matches
      const nav = createSearchNavigation(indexEditorText(text), options)
      expect(nav.total).toBe(expected.length)
      expect(Array.from({ length: nav.total }, (_, i) => nav.at(i))).toEqual(expected)
      for (let i = 0; i < 24; i++) {
        const from = draw(text.length)
        const to = Math.min(text.length, from + 1 + draw(60))
        expect(nav.visible(from, to)).toEqual(expected.filter(m => m.from < to && m.to > from))
        for (const dir of ['next', 'prev'] as const) {
          expect(nav.locate(from, to, dir)).toBe(findNextMatchIndex(expected, from, to, dir).index)
        }
      }
    }
  })

  it('超长单行的精确数量、末尾残段和回绕不受前 5000 项预览上限影响', () => {
    const text = 'Ab,'.repeat(1_000_000) + 'abA'
    const nav = createSearchNavigation(indexEditorText(text), { query: 'ab' })
    expect(nav.total).toBe(1_000_001)
    expect(nav.locate(text.length, text.length, 'prev')).toBe(1_000_000)
    expect(nav.at(1_000_000)).toEqual({ from: 3_000_000, to: 3_000_002 })
    expect(nav.locate(3_000_000, 3_000_002, 'next')).toBe(0)
    expect(nav.visible(2_999_998, text.length)).toEqual([
      { from: 2_999_997, to: 2_999_999 },
      { from: 3_000_000, to: 3_000_002 }
    ])
  })

  it('空范围和无效正则不会产生导航目标', () => {
    const nav = createSearchNavigation('abc', { query: '[', isRegex: true })
    expect(nav.error).toBeTruthy()
    expect(nav.total).toBe(0)
    expect(nav.locate(0, 0, 'prev')).toBe(-1)
    expect(createSearchNavigation('abc', { query: 'a', inSelectionOnly: true }).total).toBe(0)
  })
})
