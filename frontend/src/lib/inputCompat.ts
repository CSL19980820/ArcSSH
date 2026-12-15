import type { Terminal } from '@xterm/xterm'
import type { SessionInfo } from '@/types/arcssh'

export interface InputCompatIssue {
  index: number
  original: string
  replacement: string
  codePoint: number
  codePointHex: string
  labelZh: string
  labelEn: string
}

export interface InputCompatScanResult {
  hasIssues: boolean
  rawText: string
  fixedText: string
  issues: InputCompatIssue[]
}

interface SuspiciousCharRule {
  replacement: string
  labelZh: string
  labelEn: string
}

const SUSPICIOUS_CHAR_MAP: Record<string, SuspiciousCharRule> = {
  '\u3000': {
    replacement: ' ',
    labelZh: '全角空格',
    labelEn: 'Fullwidth Space'
  },
  '\u00a0': {
    replacement: ' ',
    labelZh: '不间断空格',
    labelEn: 'Non-breaking Space'
  },
  '\u2010': {
    replacement: '-',
    labelZh: 'Unicode 连字符',
    labelEn: 'Unicode Hyphen'
  },
  '\u2011': {
    replacement: '-',
    labelZh: '不换行连字符',
    labelEn: 'Non-breaking Hyphen'
  },
  '\u2012': {
    replacement: '-',
    labelZh: '数字短横线',
    labelEn: 'Figure Dash'
  },
  '\u2013': {
    replacement: '-',
    labelZh: '短破折号',
    labelEn: 'En Dash'
  },
  '\u2014': {
    replacement: '-',
    labelZh: '中文破折号',
    labelEn: 'Em Dash'
  },
  '\u2212': {
    replacement: '-',
    labelZh: '数学减号',
    labelEn: 'Minus Sign'
  },
  '\ufe63': {
    replacement: '-',
    labelZh: '小型连字符',
    labelEn: 'Small Hyphen-Minus'
  },
  '\uff0d': {
    replacement: '-',
    labelZh: '全角减号',
    labelEn: 'Fullwidth Hyphen-Minus'
  },
  '\u201c': {
    replacement: '"',
    labelZh: '中文左双引号',
    labelEn: 'Left Double Quote'
  },
  '\u201d': {
    replacement: '"',
    labelZh: '中文右双引号',
    labelEn: 'Right Double Quote'
  },
  '\uff02': {
    replacement: '"',
    labelZh: '全角双引号',
    labelEn: 'Fullwidth Quotation Mark'
  },
  '\u2018': {
    replacement: "'",
    labelZh: '中文左单引号',
    labelEn: 'Left Single Quote'
  },
  '\u2019': {
    replacement: "'",
    labelZh: '中文右单引号',
    labelEn: 'Right Single Quote'
  },
  '\uff07': {
    replacement: "'",
    labelZh: '全角单引号',
    labelEn: 'Fullwidth Apostrophe'
  }
}

interface ShellQuoteState {
  inSingleQuote: boolean
  inDoubleQuote: boolean
  inComment: boolean
  escaped: boolean
}

function advanceShellQuoteState(state: ShellQuoteState, ch: string, prevChar: string): boolean {
  if (ch === '\r' || ch === '\n') {
    state.inComment = false
    state.escaped = false
    return false
  }

  if (state.inComment) {
    return true
  }

  if (state.inSingleQuote) {
    if (ch === "'") {
      state.inSingleQuote = false
      return false
    }
    return true
  }

  if (state.escaped) {
    state.escaped = false
    return true
  }

  if (ch === '\\') {
    state.escaped = true
    return false
  }

  if (state.inDoubleQuote) {
    if (ch === '"') {
      state.inDoubleQuote = false
      return false
    }
    return true
  }

  if (ch === "'") {
    state.inSingleQuote = true
    return false
  }

  if (ch === '"') {
    state.inDoubleQuote = true
    return false
  }

  if (ch === '#' && (!prevChar || /\s|[;|&(]/.test(prevChar))) {
    state.inComment = true
    return true
  }

  return false
}

function computeInitialQuoteState(prefixBeforeCursor: string): ShellQuoteState {
  const state: ShellQuoteState = {
    inSingleQuote: false,
    inDoubleQuote: false,
    inComment: false,
    escaped: false
  }
  if (!prefixBeforeCursor) return state
  let prev = ''
  for (let i = 0; i < prefixBeforeCursor.length; i += 1) {
    const ch = prefixBeforeCursor[i]
    advanceShellQuoteState(state, ch, prev)
    prev = ch
  }
  return state
}

function formatCodePointHex(codePoint: number): string {
  return `U+${codePoint.toString(16).toUpperCase().padStart(4, '0')}`
}

/**
 * 检测常规命令输入或粘贴内容中未加引号/未转义的全角误触符号（全角空格、破折号、智能引号）。
 * 引号、反斜杠转义及注释内部的正常中文文案会直接放行。
 */
export function detectInputCompatIssues(
  rawText: string,
  prefixBeforeCursor = ''
): InputCompatScanResult {
  if (!rawText) {
    return { hasIssues: false, rawText, fixedText: rawText, issues: [] }
  }

  const state = computeInitialQuoteState(prefixBeforeCursor)
  const issues: InputCompatIssue[] = []
  let fixed = ''
  let prevChar = prefixBeforeCursor ? prefixBeforeCursor[prefixBeforeCursor.length - 1] : ''

  for (let i = 0; i < rawText.length; i += 1) {
    const ch = rawText[i]
    const rule = SUSPICIOUS_CHAR_MAP[ch]
    const insideProtectedText = advanceShellQuoteState(state, ch, prevChar)
    prevChar = ch

    if (rule && !insideProtectedText) {
      const codePoint = ch.codePointAt(0) ?? ch.charCodeAt(0)
      issues.push({
        index: i,
        original: ch,
        replacement: rule.replacement,
        codePoint,
        codePointHex: formatCodePointHex(codePoint),
        labelZh: rule.labelZh,
        labelEn: rule.labelEn
      })
      fixed += rule.replacement
    } else {
      fixed += ch
    }
  }

  return {
    hasIssues: issues.length > 0,
    rawText,
    fixedText: fixed,
    issues
  }
}

/**
 * 判断字符是否属于常规可扫描的文本输入（排除 Esc 序列、功能键、纯控制字节）。
 */
export function isPlainScannableInput(data: string): boolean {
  if (!data) return false
  if (data.includes('\x1b')) return false
  for (let i = 0; i < data.length; i += 1) {
    const code = data.charCodeAt(i)
    if (code < 0x20 && code !== 0x09) {
      return false
    }
    if (code === 0x7f) return false
  }
  return true
}

/**
 * 读取终端当前光标所在的完整逻辑行文本（拼接因列宽折行的前序/后继行）。
 */
export function getCursorLogicalLine(term: Terminal): {
  text: string
  cursorOffset: number
} {
  try {
    const buf = term.buffer.active
    const absY = buf.baseY + buf.cursorY
    let startY = absY
    while (startY > 0) {
      const line = buf.getLine(startY)
      if (!line?.isWrapped) break
      startY -= 1
    }

    let endY = absY
    while (endY + 1 < buf.length) {
      const nextLine = buf.getLine(endY + 1)
      if (!nextLine?.isWrapped) break
      endY += 1
    }

    let text = ''
    let cursorOffset = 0
    for (let y = startY; y <= endY; y += 1) {
      const line = buf.getLine(y)
      if (!line) continue
      const isLast = y === endY
      const seg = line.translateToString(isLast)
      if (y === absY) {
        const upToCursor = line.translateToString(true, 0, buf.cursorX)
        cursorOffset = text.length + upToCursor.length
      }
      text += seg
    }
    return { text: text.replace(/\s+$/g, ''), cursorOffset }
  } catch {
    return { text: '', cursorOffset: 0 }
  }
}

const SUBPROGRAM_OR_PAGER_RE =
  /(?:^|\s)(?:mysql|mariadb|sqlite\d*|psql|postgres(?:=#|-#|-\>)|>>>|\.\.\.|In \[\d+\]:|\(gdb\)|\(pdb\)|\(lldb\)|redis-cli|mongo(?:sh)?|python\d*|ipython|node>|irb|ftp>|sftp>|telnet>|--\s*More\s*--|\(END\)|lines\s+\d+-\d+)(?:[>#:\]]*\s*)$/i

const PASSWORD_OR_AUTH_PROMPT_RE =
  /(?:password|passphrase|pin\s*code|verification\s*code|otp|sudo\]:|enter\s+.*key.*:|口令|密码)\s*:?\s*$/i

// 常见 shell 空提示符特征：末尾为 $ / # / % / ❯ / ➜ / »，或 Windows PowerShell / CMD 盘符提示符
const SHELL_IDLE_PROMPT_END_RE =
  /(?:[$#%❯➜»>]\s*$|^(?:PS\s+)?[A-Za-z]:\\[^>]*>\s*$)/

export function isSubprogramOrPagerPrompt(lineText: string): boolean {
  const trimmed = lineText.trimEnd()
  if (!trimmed) return false
  if (PASSWORD_OR_AUTH_PROMPT_RE.test(trimmed)) return true
  if (SUBPROGRAM_OR_PAGER_RE.test(trimmed)) return true
  return false
}

/**
 * 严格判定当前终端是否处于普通（非备用）屏幕、空闲主 Shell 提示符且行尾无未提交输入。
 * 用于保护目录同步（cdInTerminal）和一键启用 UTF-8 等自动化注入操作。
 */
export function inspectIdleShellPrompt(
  term: Terminal | null | undefined,
  trackedInputLine: string,
  isPasswordPrompt: boolean
): { ok: boolean; reasonZh: string; reasonEn: string } {
  if (!term) {
    return { ok: false, reasonZh: '终端实例尚未就绪', reasonEn: 'Terminal is not ready' }
  }
  if (term.buffer.active.type !== 'normal') {
    return {
      ok: false,
      reasonZh: '当前正处于全屏/备用屏应用（如 vim、less、top），已跳过发送',
      reasonEn: 'Terminal is in alternate screen mode'
    }
  }
  if (isPasswordPrompt) {
    return {
      ok: false,
      reasonZh: '当前正处于密码或鉴权输入提示，已跳过发送',
      reasonEn: 'Terminal is waiting for password input'
    }
  }
  if (trackedInputLine.trim().length > 0) {
    return {
      ok: false,
      reasonZh: '当前命令行尚有未提交输入，已跳过以免打断',
      reasonEn: 'Uncommitted input exists on the command line'
    }
  }

  const { text, cursorOffset } = getCursorLogicalLine(term)
  const trimmed = text.trimEnd()
  if (!trimmed) {
    return {
      ok: false,
      reasonZh: '未检测到空闲命令行提示符（可能正在执行前台进程）',
      reasonEn: 'No idle shell prompt detected'
    }
  }
  if (isSubprogramOrPagerPrompt(trimmed)) {
    return {
      ok: false,
      reasonZh: '当前处于交互式子程序或分页器中，已跳过发送',
      reasonEn: 'Active subprogram or pager prompt detected'
    }
  }
  if (!SHELL_IDLE_PROMPT_END_RE.test(trimmed)) {
    return {
      ok: false,
      reasonZh: '当前行不是空闲 Shell 提示符，已跳过发送',
      reasonEn: 'Current line is not an idle shell prompt'
    }
  }
  // 如果光标前面已经出现提示符分隔符，但行尾之后还有非空白字符，说明命令行上留有未提交输入
  if (cursorOffset < trimmed.length) {
    return {
      ok: false,
      reasonZh: '当前命令行光标后仍有未提交字符，已跳过发送',
      reasonEn: 'Uncommitted trailing characters after cursor'
    }
  }

  return { ok: true, reasonZh: '', reasonEn: '' }
}

/**
 * 回车提交时校验终端屏幕当前行是否真实回显了用户敲下的命令。
 * - 若未打开回显（如密码框 sudo / sshpass / read -s），屏幕上不会包含该命令，自然跳过；
 * - 若当前处于子程序交互提示符（mysql>、>>>、(gdb)、-- More --），同样过滤。
 */
export function verifyTerminalCommandEcho(
  term: Terminal | null | undefined,
  typedCommand: string,
  hadPasswordPrompt: boolean
): boolean {
  const cleanCmd = typedCommand.trim()
  if (!term || hadPasswordPrompt || cleanCmd.length < 2) return false
  if (term.buffer.active.type !== 'normal') return false

  const { text } = getCursorLogicalLine(term)
  const line = text.trimEnd()
  if (!line) return false

  // 从行文本末尾反向截取命令，检查前面的提示符是否属于子程序/分页器
  const idx = line.lastIndexOf(cleanCmd)
  if (idx < 0) {
    return false
  }
  const beforeCmd = line.slice(0, idx).trimEnd()
  if (beforeCmd && isSubprogramOrPagerPrompt(beforeCmd)) {
    return false
  }
  // 确认命令确实位于本行有效末尾（允许后面紧跟提示性虚拟文字前无多余提交前字符）
  const afterCmd = line.slice(idx + cleanCmd.length).trim()
  if (afterCmd.length > 0) {
    return false
  }
  return true
}

/**
 * 从当前终端逻辑行提取光标前正在输入的命令前缀（尽量剥离提示符部分）。
 */
export function extractTypedPrefixFromPrompt(lineText: string, fallbackTyped: string): string {
  const trimmed = lineText.trimEnd()
  if (fallbackTyped && trimmed.endsWith(fallbackTyped)) {
    return fallbackTyped
  }
  const match = /^.*?[$#%❯➜»>]\s+([^\n]*)$/.exec(lineText)
  if (match && typeof match[1] === 'string') {
    return match[1]
  }
  return fallbackTyped
}

/**
 * 识别当前会话是否为本地 WSL 会话，并解析目标发行版名称。
 */
export function resolveWslDistroFromSession(session: SessionInfo | null | undefined): {
  isWsl: boolean
  distro: string
} {
  if (!session?.isLocal) return { isWsl: false, distro: '' }
  const hostId = session.hostId || ''
  const shellName = session.localShell || ''
  const hostName = session.hostName || ''

  const fromShell = /^wsl(?::|\s*[-:]\s*)\s*(.+)$/i.exec(shellName.trim())
  if (fromShell?.[1]) {
    return { isWsl: true, distro: fromShell[1].trim() }
  }
  const fromHostName = /^wsl(?::|\s*[-:]\s*)\s*(.+)$/i.exec(hostName.trim())
  if (fromHostName?.[1]) {
    return { isWsl: true, distro: fromHostName[1].trim() }
  }
  if (hostId.toLowerCase().startsWith('local:wsl:')) {
    const slug = hostId.slice('local:wsl:'.length).trim()
    return { isWsl: true, distro: slug }
  }
  if (/\bwsl\b/i.test(shellName) || /\bwsl\b/i.test(hostName)) {
    return { isWsl: true, distro: '' }
  }
  return { isWsl: false, distro: '' }
}

/**
 * 判断字符编码字符串是否是非 UTF-8 的老旧交互编码。
 */
export function isLegacyNonUtf8Encoding(encoding?: string | null): boolean {
  const norm = (encoding || '').trim().toLowerCase()
  if (!norm) return false
  return norm !== 'utf-8' && norm !== 'utf8'
}

type IdleProbeFn = () => { ok: boolean; reasonZh: string; reasonEn: string }
const terminalIdleProbeRegistry = new Map<string, IdleProbeFn>()

export function registerTerminalIdleProbe(shellId: string, fn: IdleProbeFn): () => void {
  if (!shellId) return () => {}
  terminalIdleProbeRegistry.set(shellId, fn)
  return () => {
    if (terminalIdleProbeRegistry.get(shellId) === fn) {
      terminalIdleProbeRegistry.delete(shellId)
    }
  }
}

export function probeTerminalIdleState(
  shellId: string
): { ok: boolean; reasonZh: string; reasonEn: string } {
  const fn = shellId ? terminalIdleProbeRegistry.get(shellId) : undefined
  if (!fn) {
    return {
      ok: false,
      reasonZh: '当前终端实例尚未就绪',
      reasonEn: 'Terminal instance is not ready'
    }
  }
  return fn()
}

