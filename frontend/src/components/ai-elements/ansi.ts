export interface AnsiStyle {
  fg?: string
  bg?: string
  bold?: boolean
  dim?: boolean
  italic?: boolean
  underline?: boolean
  inverse?: boolean
}

export interface AnsiSegment {
  text: string
  style?: AnsiStyle
}

// 经典高对比深色终端 16 色调色板（兼容 Dracula / Tokyo Night 等暗色终端背景）
const ANSI_16_COLORS: readonly string[] = [
  '#45475a', // 0: black (dark slate)
  '#f38ba8', // 1: red
  '#a6e3a1', // 2: green
  '#f9e2af', // 3: yellow
  '#89b4fa', // 4: blue
  '#cba6f7', // 5: magenta
  '#94e2d5', // 6: cyan
  '#cdd6f4', // 7: white
  '#6c7086', // 8: bright black
  '#ff9bb3', // 9: bright red
  '#b8f0b3', // 10: bright green
  '#fce9bd', // 11: bright yellow
  '#9ec5ff', // 12: bright blue
  '#dcbefe', // 13: bright magenta
  '#aae8dd', // 14: bright cyan
  '#ffffff' // 15: bright white
]

function ansi256ToHex(index: number): string | undefined {
  if (!Number.isFinite(index) || index < 0 || index > 255) return undefined
  if (index < 16) return ANSI_16_COLORS[index]
  if (index >= 232) {
    const gray = 8 + (index - 232) * 10
    const hex = gray.toString(16).padStart(2, '0')
    return `#${hex}${hex}${hex}`
  }
  const offset = index - 16
  const b = offset % 6
  const g = Math.floor(offset / 6) % 6
  const r = Math.floor(offset / 36) % 6
  const toChannel = (v: number) => (v === 0 ? 0 : 55 + v * 40)
  const hex = (n: number) => toChannel(n).toString(16).padStart(2, '0')
  return `#${hex(r)}${hex(g)}${hex(b)}`
}

function rgbToHex(r: number, g: number, b: number): string {
  const clamp = (n: number) => Math.max(0, Math.min(255, Math.round(n || 0)))
  return `#${clamp(r).toString(16).padStart(2, '0')}${clamp(g).toString(16).padStart(2, '0')}${clamp(b).toString(16).padStart(2, '0')}`
}

function applySgrParams(state: AnsiStyle, rawParams: string): void {
  const parts = rawParams === '' ? [0] : rawParams.split(';').map((p) => (p === '' ? 0 : Number(p)))
  for (let i = 0; i < parts.length; i += 1) {
    const code = parts[i]
    if (!Number.isFinite(code)) continue

    if (code === 0) {
      delete state.fg
      delete state.bg
      delete state.bold
      delete state.dim
      delete state.italic
      delete state.underline
      delete state.inverse
    } else if (code === 1) {
      state.bold = true
    } else if (code === 2) {
      state.dim = true
    } else if (code === 3) {
      state.italic = true
    } else if (code === 4) {
      state.underline = true
    } else if (code === 7) {
      state.inverse = true
    } else if (code === 21 || code === 22) {
      delete state.bold
      delete state.dim
    } else if (code === 23) {
      delete state.italic
    } else if (code === 24) {
      delete state.underline
    } else if (code === 27) {
      delete state.inverse
    } else if (code >= 30 && code <= 37) {
      state.fg = ANSI_16_COLORS[code - 30]
    } else if (code === 39) {
      delete state.fg
    } else if (code >= 40 && code <= 47) {
      state.bg = ANSI_16_COLORS[code - 40]
    } else if (code === 49) {
      delete state.bg
    } else if (code >= 90 && code <= 97) {
      state.fg = ANSI_16_COLORS[code - 90 + 8]
    } else if (code >= 100 && code <= 107) {
      state.bg = ANSI_16_COLORS[code - 100 + 8]
    } else if (code === 38 || code === 48) {
      const isFg = code === 38
      const mode = parts[i + 1]
      if (mode === 5 && i + 2 < parts.length) {
        const hex = ansi256ToHex(parts[i + 2])
        if (hex) {
          if (isFg) state.fg = hex
          else state.bg = hex
        }
        i += 2
      } else if (mode === 2 && i + 4 < parts.length) {
        const hex = rgbToHex(parts[i + 2], parts[i + 3], parts[i + 4])
        if (isFg) state.fg = hex
        else state.bg = hex
        i += 4
      }
    }
  }
}

function normalizeResolvedStyle(src: AnsiStyle): AnsiStyle | undefined {
  let fg = src.fg
  let bg = src.bg
  if (src.inverse) {
    const oldFg = fg ?? '#e4e4e7'
    const oldBg = bg ?? '#111216'
    fg = oldBg
    bg = oldFg
  }
  const hasAny =
    Boolean(fg) ||
    Boolean(bg) ||
    Boolean(src.bold) ||
    Boolean(src.dim) ||
    Boolean(src.italic) ||
    Boolean(src.underline)
  if (!hasAny) return undefined
  const out: AnsiStyle = {}
  if (fg) out.fg = fg
  if (bg) out.bg = bg
  if (src.bold) out.bold = true
  if (src.dim) out.dim = true
  if (src.italic) out.italic = true
  if (src.underline) out.underline = true
  return out
}

function sameStyle(a?: AnsiStyle, b?: AnsiStyle): boolean {
  if (!a && !b) return true
  if (!a || !b) return false
  return (
    a.fg === b.fg &&
    a.bg === b.bg &&
    Boolean(a.bold) === Boolean(b.bold) &&
    Boolean(a.dim) === Boolean(b.dim) &&
    Boolean(a.italic) === Boolean(b.italic) &&
    Boolean(a.underline) === Boolean(b.underline)
  )
}

interface LineCell {
  ch: string
  style?: AnsiStyle
}

const ANSI_STRIP_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[()#][^\n]?|.)/g

/**
 * 将原始终端输出解析为按行切分、携带颜色与文本修饰的片段二维数组。
 * 支持 SGR 16色/256色/TrueColor、\r 行内覆盖刷新、\b 退格及非颜色 CSI/OSC 序列剥离。
 * 针对无控制序列的普通纯文本走零对象风暴极速路径，显著降低长日志解析与 GC 压力。
 */
export function parseAnsiSegments(raw: string): AnsiSegment[][] {
  if (!raw) return []

  // 快路径：不含 ESC(\x1b)、独立 CR(\r 非 \r\n) 或退格(\b) 时，直接按行切分
  let needsFullParse = false
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    if (code === 0x1b || code === 0x08 || (code < 0x20 && code !== 0x0a && code !== 0x09 && !(code === 0x0d && raw.charCodeAt(i + 1) === 0x0a))) {
      needsFullParse = true
      break
    }
  }
  if (!needsFullParse) {
    const rawLines = raw.includes('\r\n') ? raw.split('\r\n') : raw.split('\n')
    const out: AnsiSegment[][] = new Array(rawLines.length)
    for (let i = 0; i < rawLines.length; i += 1) {
      const ln = rawLines[i]
      out[i] = ln.length > 0 ? [{ text: ln }] : []
    }
    return out
  }

  const styleState: AnsiStyle = {}
  let resolvedStyle: AnsiStyle | undefined
  const lines: LineCell[][] = [[]]
  let col = 0

  const currentLine = () => lines[lines.length - 1]
  const writeChar = (ch: string) => {
    const line = currentLine()
    while (line.length < col) {
      line.push({ ch: ' ' })
    }
    line[col] = { ch, style: resolvedStyle }
    col += 1
  }

  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)

    // ESC 序列处理
    if (code === 0x1b && i + 1 < raw.length) {
      const next = raw[i + 1]
      if (next === '[') {
        let j = i + 2
        while (j < raw.length) {
          const c = raw.charCodeAt(j)
          if (c >= 0x40 && c <= 0x7e) {
            if (raw[j] === 'm') {
              applySgrParams(styleState, raw.slice(i + 2, j))
              resolvedStyle = normalizeResolvedStyle(styleState)
            }
            i = j
            break
          }
          j += 1
        }
        if (j >= raw.length) i = raw.length - 1
        continue
      }
      if (next === ']') {
        // OSC 序列：直到 BEL (\x07) 或 ST (\x1b\\)
        let j = i + 2
        while (j < raw.length) {
          if (raw.charCodeAt(j) === 0x07) {
            i = j
            break
          }
          if (raw.charCodeAt(j) === 0x1b && raw[j + 1] === '\\') {
            i = j + 1
            break
          }
          j += 1
        }
        if (j >= raw.length) i = raw.length - 1
        continue
      }
      if ((next === '(' || next === ')' || next === '#') && i + 2 < raw.length) {
        i += 2
        continue
      }
      i += 1
      continue
    }

    if (code === 0x0d) {
      if (raw.charCodeAt(i + 1) === 0x0a) {
        continue
      }
      col = 0
      continue
    }

    if (code === 0x0a) {
      lines.push([])
      col = 0
      continue
    }

    if (code === 0x08) {
      if (col > 0) col -= 1
      continue
    }

    if (code < 0x20 && code !== 0x09) {
      continue
    }

    writeChar(raw[i])
  }

  return lines.map((cells) => {
    if (cells.length === 0) return []
    const segments: AnsiSegment[] = []
    let buf = cells[0].ch
    let activeStyle = cells[0].style
    for (let k = 1; k < cells.length; k += 1) {
      const cell = cells[k]
      if (sameStyle(activeStyle, cell.style)) {
        buf += cell.ch
      } else {
        segments.push(activeStyle ? { text: buf, style: activeStyle } : { text: buf })
        buf = cell.ch
        activeStyle = cell.style
      }
    }
    if (buf.length > 0) {
      segments.push(activeStyle ? { text: buf, style: activeStyle } : { text: buf })
    }
    return segments
  })
}

export function stripAnsi(raw: string): string {
  if (!raw) return ''
  // 若无独立 \r / \b，直接用轻量正则剥离 ESC 序列即可，避免逐字符构建二维网格
  let hasEditControl = false
  for (let i = 0; i < raw.length; i += 1) {
    const c = raw.charCodeAt(i)
    if (c === 0x08 || (c === 0x0d && raw.charCodeAt(i + 1) !== 0x0a)) {
      hasEditControl = true
      break
    }
  }
  if (!hasEditControl) {
    const cleaned = raw.includes('\x1b') ? raw.replace(ANSI_STRIP_RE, '') : raw
    return cleaned.includes('\r\n') ? cleaned.replace(/\r\n/g, '\n') : cleaned
  }
  return parseAnsiSegments(raw)
    .map((line) => line.map((seg) => seg.text).join(''))
    .join('\n')
}
