export interface DiffLineItem {
  type: 'same' | 'remove' | 'add' | 'gap'
  lineNo?: string
  oldLineNo?: number
  newLineNo?: number
  text?: string
  hiddenCount?: number
}

// 最多保留两侧各 500 行，最长公共子序列累计比较不超过 100 万格。
const WINDOW_LINES = 500
const MAX_COMPARISONS = 1_000_000
const PREVIEW_LINES = 600

function* readLines(text: string, end: number, start = 0) {
  if (end < 0) return
  for (let i = start; i < end; i++) {
    const ch = text.charCodeAt(i)
    if (ch !== 10 && ch !== 13) continue
    yield text.slice(start, i)
    if (ch === 13 && text.charCodeAt(i + 1) === 10) i++
    start = i + 1
  }
  yield text.slice(start, end)
}

function lineStart(text: string, end: number) {
  let i = end
  while (i > 0 && text[i - 1] !== '\n' && text[i - 1] !== '\r') i--
  return i
}

function previousLineEnd(text: string, start: number) {
  return start - (text[start - 1] === '\n' && text[start - 2] === '\r' ? 2 : 1)
}

function fillWindow(window: string[], source: Iterator<string>) {
  while (window.length < WINDOW_LINES) {
    const next = source.next()
    if (next.done) return
    window.push(next.value)
  }
}

function commonSubsequences(a: string[], b: string[]) {
  // 长行常常仅末尾不同，先按行编号，避免在表中反复扫描相同的长前缀。
  const ids = new Map<string, number>()
  const numberLine = (line: string) => {
    const known = ids.get(line)
    if (known !== undefined) return known
    const id = ids.size
    ids.set(line, id)
    return id
  }
  const oldIds = a.map(numberLine)
  const newIds = b.map(numberLine)
  const stride = b.length + 1
  const table = new Uint16Array((a.length + 1) * stride)
  for (let i = a.length - 1; i >= 0; i--) {
    const row = i * stride
    for (let j = b.length - 1; j >= 0; j--) {
      table[row + j] = oldIds[i] === newIds[j]
        ? table[row + stride + j + 1] + 1
        : Math.max(table[row + stride + j], table[row + j + 1])
    }
  }
  return table
}

export function buildUnsavedLineDiff(savedText: string, currentText: string) {
  const full: DiffLineItem[] = []
  const preview: DiffLineItem[] = []
  const withContext: DiffLineItem[] = []
  const before: DiffLineItem[] = []
  let after = 0
  let contextSkipped = 0
  let skipped = 0
  let total = 0
  let added = 0
  let removed = 0
  let oldNo = 0
  let newNo = 0
  let approximate = false
  let budget = MAX_COMPARISONS

  function emit(type: 'same' | 'add' | 'remove', text: string) {
    if (type !== 'add') oldNo++
    if (type !== 'remove') newNo++
    if (type === 'add') added++
    if (type === 'remove') removed++
    total++
    // 短文档保留全文。超长预览优先保留变更，并明确标出省略行，统计始终覆盖全文。
    if (total > PREVIEW_LINES && withContext.length > PREVIEW_LINES && (type === 'same' || preview.length >= PREVIEW_LINES)) {
      skipped++
      return
    }
    const row: DiffLineItem = {
      type, text,
      oldLineNo: type === 'add' ? undefined : oldNo,
      newLineNo: type === 'remove' ? undefined : newNo,
      lineNo: type === 'add' ? '本' + newNo : type === 'remove' ? '远' + oldNo : String(oldNo)
    }
    if (total <= PREVIEW_LINES) full.push(row)
    // 稀疏改动保留前后各两行。上下文挤占变更预览时回退到只显示变更。
    if (withContext.length <= PREVIEW_LINES) {
      if (type === 'same' && after === 0) {
        if (before.length === 2) {
          before.shift()
          contextSkipped++
        }
        before.push(row)
      } else {
        if (contextSkipped) withContext.push({ type: 'gap', hiddenCount: contextSkipped })
        withContext.push(...before, row)
        before.length = 0
        contextSkipped = 0
        after = type === 'same' ? after - 1 : 2
      }
    }
    if (type === 'same' || preview.length + (skipped ? 2 : 1) > PREVIEW_LINES) {
      skipped++
    } else {
      if (skipped) preview.push({ type: 'gap', hiddenCount: skipped })
      skipped = 0
      preview.push(row)
    }
  }

  if (savedText === currentText) return { lines: [], added, removed, approximate, truncated: false }
  // 先去掉共同尾部。即使插入整段超过对齐窗口，也不会将之后数万行错算为改动。
  let oldEnd = savedText.length
  let newEnd = currentText.length
  let tailStart = -1
  let tailLength = 0
  while (oldEnd >= 0 && newEnd >= 0) {
    const oldStart = lineStart(savedText, oldEnd)
    const newStart = lineStart(currentText, newEnd)
    if (savedText.slice(oldStart, oldEnd) !== currentText.slice(newStart, newEnd)) break
    tailStart = newStart
    tailLength++
    oldEnd = previousLineEnd(savedText, oldStart)
    newEnd = previousLineEnd(currentText, newStart)
  }
  // 跳过超长的相同前缀，只把紧邻首处变化的两行送进预览。
  let first = 0
  let previous = 0
  let next = 0
  let prefix = 0
  const end = Math.min(oldEnd, newEnd)
  for (let i = 0; i < end && savedText[i] === currentText[i]; i++) {
    if (savedText[i] !== '\n' && savedText[i] !== '\r') continue
    if (savedText[i] === '\r' && (savedText[i + 1] === '\n' || currentText[i + 1] === '\n')) continue
    first = previous
    previous = next
    next = i + 1
    prefix++
  }
  if (prefix > PREVIEW_LINES) {
    oldNo = newNo = total = skipped = contextSkipped = prefix - 2
  } else {
    first = 0
  }
  const oldSource = readLines(savedText, oldEnd, first)
  const newSource = readLines(currentText, newEnd, first)
  const a: string[] = []
  const b: string[] = []
  for (;;) {
    fillWindow(a, oldSource)
    fillWindow(b, newSource)
    if (!a.length || !b.length) {
      for (const text of a) emit('remove', text)
      for (const text of b) emit('add', text)
      for (const text of oldSource) emit('remove', text)
      for (const text of newSource) emit('add', text)
      break
    }
    let i = 0
    let j = 0
    while (i < a.length && j < b.length && a[i] === b[j]) {
      emit('same', a[i++])
      j++
    }
    if (!i) {
      const cost = a.length * b.length
      const table = cost <= budget ? commonSubsequences(a, b) : null
      if (table) budget -= cost
      else approximate = true
      const stride = b.length + 1
      while (i < a.length && j < b.length) {
        if (a[i] === b[j]) {
          emit('same', a[i++])
          j++
        } else if (!table || table[i * stride + j] === 0) {
          if (table?.[0] && (a.length === WINDOW_LINES || b.length === WINDOW_LINES)) break
          if (a.length === WINDOW_LINES || b.length === WINDOW_LINES) approximate = true
          emit('remove', a[i++])
          emit('add', b[j++])
        } else if (table[(i + 1) * stride + j] >= table[i * stride + j + 1]) {
          emit('remove', a[i++])
        } else {
          emit('add', b[j++])
        }
      }
    }
    // 插入或删除会令两侧窗口错位。保留未消费的尾部参与下一轮对齐。
    a.splice(0, i)
    b.splice(0, j)
  }
  const truncated = total + tailLength > PREVIEW_LINES
  if (tailStart >= 0) {
    for (const text of readLines(currentText, currentText.length, tailStart)) {
      if (truncated && (!after || withContext.length > PREVIEW_LINES)) break
      emit('same', text)
      tailLength--
    }
  }
  skipped += tailLength
  contextSkipped += tailLength + before.length
  if (skipped && truncated) preview.push({ type: 'gap', hiddenCount: skipped })
  if (contextSkipped && truncated) withContext.push({ type: 'gap', hiddenCount: contextSkipped })
  const compact = withContext.length <= PREVIEW_LINES ? withContext : preview
  const lines = !added && !removed ? [] : truncated ? compact : full
  return { lines, added, removed, truncated: truncated && lines.length > 0, approximate }
}
