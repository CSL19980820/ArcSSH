import { LINE_MASK } from '../palette'
import type { BuiltinRuleSpec, HighlightColorKey, HighlightStyledSegment } from '../types'

// ============================================================================
// 词首三字母位图（精准 O(1) 剪枝文件系统与守护进程词表，零穿透、零多重 includes）
// ============================================================================

const TRI_FS = 1 << 0
const TRI_PSYS = 1 << 1
const TRI_PDB = 1 << 2
const TRI_BITMAP = new Uint8Array(32768)

function registerTriPrefixes(prefixes: readonly string[], bit: number): void {
  for (let i = 0; i < prefixes.length; i += 1) {
    const p = prefixes[i]
    const idx = ((p.charCodeAt(0) - 97) << 10) | ((p.charCodeAt(1) - 97) << 5) | (p.charCodeAt(2) - 97)
    TRI_BITMAP[idx] |= bit
  }
}

registerTriPrefixes(
  ['ove', 'tmp', 'dev', 'ext', 'xfs', 'btr', 'zfs', 'nfs', 'cif', 'smb', 'vfa', 'fat', 'ntf', 'fus', 'squ', 'pro', 'sys', 'cgr', 'shm', 'aut'],
  TRI_FS
)
registerTriPrefixes(
  ['bas', 'zsh', 'fis', 'ssh', 'sys', 'ngi', 'htt', 'apa', 'cad', 'hap', 'env', 'tra', 'doc', 'con', 'kub', 'sup', 'cro', 'rsy', 'jou', 'php', 'pyt', 'nod'],
  TRI_PSYS
)
registerTriPrefixes(
  ['jav', 'red', 'mys', 'mar', 'pos', 'mon', 'etc', 'kaf', 'zoo', 'ela', 'mei', 'nac', 'dms', 'kin', 'obp', 'obs', 'tid', 'tik', 'pro', 'gra', 'cli', 'min', 'rab', 'gun', 'uvi'],
  TRI_PDB
)

const F_SIZE_RATE = 1 << 0
const F_HW_METRIC = 1 << 1
const F_CMD_PREFIX = 1 << 2
const F_KV_CAND = 1 << 3
const F_PERM_CAND = 1 << 4
const F_TRI_FS = 1 << 5
const F_TRI_PSYS = 1 << 6
const F_TRI_PDB = 1 << 7

let cachedShellLine = ''
let cachedShellFlags = 0

/**
 * 单趟 O(N) 计算当前行运维深度特征与词首三字母位图命中标志（仅在已通过引擎 LINE_MASK 后按需执行）
 */
function getShellLineFlags(line: string): number {
  if (line === cachedShellLine) return cachedShellFlags

  let flags = 0
  const len = line.length
  let prev = 0
  let dashCount = 0

  for (let i = 0; i < len; i += 1) {
    const code = line.charCodeAt(i)
    const isDigit = code >= 48 && code <= 57
    const isLower = code >= 97 && code <= 122

    if (isDigit && i + 1 < len) {
      let nextIdx = i + 1
      if (line.charCodeAt(nextIdx) === 32 && nextIdx + 1 < len) nextIdx += 1
      const u = line.charCodeAt(nextIdx)
      const isMs = u === 109 && nextIdx + 1 < len && line.charCodeAt(nextIdx + 1) === 115
      if (!isMs) {
        if (
          u === 66 || u === 69 || u === 71 || u === 75 || u === 77 || u === 80 ||
          u === 84 || u === 98 || u === 103 || u === 107 || u === 109 || u === 116
        ) {
          flags |= F_SIZE_RATE
        }
        if (
          u === 176 || u === 67 || u === 70 || u === 71 || u === 72 || u === 73 ||
          u === 77 || u === 81 || u === 82 || u === 84 || u === 87 || u === 107 || u === 109
        ) {
          flags |= F_HW_METRIC
        }
      }
    }

    // 词边界三字母位图查表（同步识别 fs / proc-sys / proc-db）
    if (isLower && i + 2 < len) {
      const prevIsWord =
        (prev >= 97 && prev <= 122) ||
        (prev >= 65 && prev <= 90) ||
        (prev >= 48 && prev <= 57) ||
        prev === 95
      if (!prevIsWord) {
        const c1 = line.charCodeAt(i + 1)
        const c2 = line.charCodeAt(i + 2)
        if (c1 >= 97 && c1 <= 122 && c2 >= 97 && c2 <= 122) {
          const hit = TRI_BITMAP[((code - 97) << 10) | ((c1 - 97) << 5) | (c2 - 97)]
          if (hit !== 0) {
            if ((hit & TRI_FS) !== 0) flags |= F_TRI_FS
            if ((hit & TRI_PSYS) !== 0) flags |= F_TRI_PSYS
            if ((hit & TRI_PDB) !== 0) flags |= F_TRI_PDB
          }
        }
      }
    }

    if (code === 45) dashCount += 1

    if (
      (code === 35 || code === 36 || code === 37 || code === 38 || code === 59 || code === 62 || code === 124) &&
      i + 2 < len
    ) {
      const sp = line.charCodeAt(i + 1)
      const ch = line.charCodeAt(i + 2)
      if ((sp === 32 || sp === 9) && ch >= 97 && ch <= 122) {
        flags |= F_CMD_PREFIX
      }
    }

    if (code === 61 && i > 1 && i + 1 < len) {
      const next = line.charCodeAt(i + 1)
      if (prev !== 32 && prev !== 61 && next !== 32 && next !== 61) {
        flags |= F_KV_CAND
      }
    } else if (code === 58 && i > 0 && i + 1 < len && line.charCodeAt(i + 1) === 32) {
      if ((prev >= 65 && prev <= 90) || (prev >= 97 && prev <= 122) || prev === 41) {
        flags |= F_KV_CAND
      }
    }

    if (
      len >= 10 &&
      ((prev === 114 && (code === 45 || code === 119)) ||
        (prev === 119 && (code === 120 || code === 115 || code === 116)))
    ) {
      flags |= F_PERM_CAND
    }

    prev = code
  }

  if (len >= 10 && dashCount >= 6) flags |= F_PERM_CAND
  if ((flags & F_CMD_PREFIX) === 0 && line.includes('sudo ')) flags |= F_CMD_PREFIX
  if ((flags & F_KV_CAND) === 0 && line.includes(':')) {
    if (line.includes('Mem :') || line.includes('Swap:') || line.includes('Tasks:') || line.includes('Active:')) {
      flags |= F_KV_CAND
    }
  }

  cachedShellLine = line
  cachedShellFlags = flags
  return flags
}

function hasCliFlagCandidate(line: string): boolean {
  let pos = line.indexOf(' -')
  while (pos >= 0) {
    if (pos + 2 < line.length) {
      const ch = line.charCodeAt(pos + 2)
      if (ch === 45 || (ch >= 48 && ch <= 57) || (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122)) {
        return true
      }
    }
    pos = line.indexOf(' -', pos + 2)
  }
  return false
}

function hasPwshVerbCandidate(line: string): boolean {
  let pos = line.indexOf('-')
  while (pos >= 0) {
    if (pos + 1 < line.length) {
      const next = line.charCodeAt(pos + 1)
      if (next >= 65 && next <= 90) return true
    }
    pos = line.indexOf('-', pos + 1)
  }
  return false
}

function hasWinCliFlagContext(line: string): boolean {
  if (!line.includes(' /') || line.includes('://')) return false
  return (
    line.includes(':\\') ||
    line.includes('ipconfig') ||
    line.includes('task') ||
    line.includes('netstat') ||
    line.includes('dir ') ||
    line.includes('robocopy') ||
    line.includes('chkdsk') ||
    line.includes('dism') ||
    line.includes('findstr') ||
    line.includes('systeminfo') ||
    line.includes('xcopy') ||
    line.includes('tracert') ||
    line.includes('shutdown') ||
    line.includes('ping ') ||
    line.includes('sfc ')
  )
}

function hasErrnoCandidate(line: string): boolean {
  for (let i = 0; i < line.length - 2; i += 1) {
    if (line.charCodeAt(i) !== 69) continue
    if (i > 0) {
      const prev = line.charCodeAt(i - 1)
      if ((prev >= 65 && prev <= 90) || (prev >= 97 && prev <= 122)) continue
    }
    const next = line.charCodeAt(i + 1)
    if ((next >= 65 && next <= 90) || next === 50) return true
  }
  return false
}

function hasCrontabCandidate(line: string): boolean {
  let i = 0
  const len = line.length
  while (i < len && (line.charCodeAt(i) === 32 || line.charCodeAt(i) === 9)) i += 1
  if (i >= len) return false
  const c = line.charCodeAt(i)
  if (c === 64) return true
  if (c !== 42 && (c < 48 || c > 57)) return false
  const head = line.slice(i, Math.min(len, i + 64))
  return head.includes('*') || head.includes('/')
}

const BARE_CMD_SET_1 = new Set([
  'systemctl',
  'journalctl',
  'supervisorctl',
  'kubectl',
  'helm',
  'crictl',
  'docker',
  'docker-compose',
  'podman',
  'terraform',
  'ansible',
  'ansible-playbook',
  'nginx',
  'mysqldump',
  'redis-cli',
  'mongosh',
  'disql',
  'ksql',
  'tcpdump',
  'iptables',
  'nft',
  'firewall-cmd',
  'lsblk',
  'lscpu',
  'nvidia-smi',
  'top'
])

const BARE_CMD_SET_2 = new Set([
  'iostat',
  'vmstat',
  'ethtool',
  'ifconfig',
  'netstat',
  'chmod',
  'chown',
  'mkdir',
  'grep',
  'egrep',
  'rg',
  'awk',
  'sed',
  'xargs',
  'rsync',
  'ssh',
  'scp',
  'sftp',
  'curl',
  'wget',
  'git',
  'yum',
  'dnf',
  'apt-get',
  'dpkg',
  'pnpm',
  'yarn',
  'cargo',
  'rustc',
  'pytest',
  'vitest',
  'cmake',
  'ninja'
])

function startsWithBareCmd(line: string, set: Set<string>): boolean {
  const c = line.charCodeAt(0)
  if (c < 97 || c > 122) return false
  const sp = line.indexOf(' ')
  if (sp < 2 || sp > 18) return false
  return set.has(line.slice(0, sp))
}

function buildPosixPromptSegments(
  lead: string,
  venv: string | undefined,
  user: string,
  host: string,
  sep: string,
  dir: string,
  branch: string | undefined,
  sym: string,
  bracketed: boolean
): HighlightStyledSegment[] {
  const segs: HighlightStyledSegment[] = []
  if (lead) segs.push({ text: lead })
  if (venv) {
    segs.push(
      { text: '(', tone: 'muted' },
      { text: venv, tone: 'muted' },
      { text: ') ', tone: 'muted' }
    )
  }
  if (bracketed) segs.push({ text: '[', tone: 'muted' })
  segs.push(
    { text: user, tone: user === 'root' ? 'red' : 'green', bold: user === 'root' },
    { text: '@', tone: 'muted' },
    { text: host, tone: 'cyan' },
    sep === ':' ? { text: sep, tone: 'muted' } : { text: sep },
    { text: dir, tone: 'blue' }
  )
  if (branch) {
    segs.push({ text: ' (', tone: 'muted' }, { text: branch, tone: 'purple' }, { text: ')', tone: 'muted' })
  }
  if (bracketed) segs.push({ text: ']', tone: 'muted' })
  segs.push({ text: sym, tone: sym === '#' ? 'red' : 'muted', bold: sym === '#' })
  return segs
}

function renderPosixBracketPrompt(match: RegExpExecArray): HighlightStyledSegment[] {
  return buildPosixPromptSegments(
    match[1] ?? '',
    match[2],
    match[3],
    match[4],
    match[5],
    match[6],
    match[7],
    match[8],
    true
  )
}

function renderPosixColonPrompt(match: RegExpExecArray): HighlightStyledSegment[] {
  return buildPosixPromptSegments(
    match[1] ?? '',
    match[2],
    match[3],
    match[4],
    ':',
    match[5],
    match[6],
    match[7],
    false
  )
}

function renderZshPrompt(match: RegExpExecArray): HighlightStyledSegment[] {
  const segs: HighlightStyledSegment[] = []
  if (match[1]) segs.push({ text: match[1] })
  if (match[2]) {
    segs.push({ text: '(', tone: 'muted' }, { text: match[2], tone: 'muted' }, { text: ') ', tone: 'muted' })
  }
  segs.push({ text: match[3], tone: 'green', bold: true }, { text: ' ' }, { text: match[4], tone: 'blue' })
  if (match[5]) {
    segs.push(
      { text: ' git:(', tone: 'cyan' },
      { text: match[5], tone: 'purple' },
      { text: ')', tone: 'cyan' }
    )
  }
  return segs
}

function renderWinPrompt(match: RegExpExecArray): HighlightStyledSegment[] {
  const segs: HighlightStyledSegment[] = []
  if (match[1]) segs.push({ text: match[1] })
  if (match[2]) {
    segs.push(
      { text: '(', tone: 'muted' },
      { text: match[2], tone: 'muted' },
      { text: ') ', tone: 'muted' }
    )
  }
  if (match[3]) {
    segs.push({ text: match[3], tone: 'cyan', bold: true }, { text: ' ' }, { text: match[4], tone: 'blue' })
  } else if (match[5]) {
    segs.push({ text: match[5], tone: 'blue' })
  }
  segs.push({ text: match[6] ?? '>', tone: 'muted' })
  return segs
}

function renderReplPrompt(match: RegExpExecArray): HighlightStyledSegment[] {
  const segs: HighlightStyledSegment[] = []
  if (match[1]) segs.push({ text: match[1] })
  const head = match[2] ?? ''
  const tail = match[3] ?? ''
  if (head) segs.push({ text: head, tone: 'purple', bold: true })
  if (tail) segs.push({ text: tail, tone: tail.includes('#') ? 'red' : 'muted', bold: tail.includes('#') })
  return segs
}

function renderCiscoNetdevPrompt(match: RegExpExecArray): HighlightStyledSegment[] {
  const segs: HighlightStyledSegment[] = []
  if (match[1]) segs.push({ text: match[1] })
  const devAndMode = match[2] ?? ''
  const sym = match[3] ?? '>'
  const parenIdx = devAndMode.indexOf('(')
  if (parenIdx > 0) {
    segs.push(
      { text: devAndMode.slice(0, parenIdx), tone: 'cyan', bold: true },
      { text: devAndMode.slice(parenIdx), tone: 'amber' }
    )
  } else {
    segs.push({ text: devAndMode, tone: 'cyan', bold: true })
  }
  segs.push({ text: sym, tone: sym === '#' ? 'red' : 'muted', bold: sym === '#' })
  return segs
}

function renderHuaweiNetdevPrompt(match: RegExpExecArray): HighlightStyledSegment[] {
  const segs: HighlightStyledSegment[] = []
  if (match[1]) segs.push({ text: match[1] })
  const raw = match[2] ?? ''
  if (raw.startsWith('<') && raw.endsWith('>')) {
    segs.push(
      { text: '<', tone: 'muted' },
      { text: raw.slice(1, -1), tone: 'cyan', bold: true },
      { text: '>', tone: 'muted' }
    )
    return segs
  }
  if (raw.startsWith('[') && raw.endsWith(']')) {
    const inner = raw.slice(1, -1)
    const dashIdx = inner.indexOf('-')
    if (dashIdx > 0 && !inner.startsWith('edit')) {
      segs.push(
        { text: '[', tone: 'muted' },
        { text: inner.slice(0, dashIdx), tone: 'cyan', bold: true },
        { text: inner.slice(dashIdx), tone: 'amber' },
        { text: ']', tone: 'muted' }
      )
    } else {
      segs.push(
        { text: '[', tone: 'muted' },
        { text: inner, tone: 'amber', bold: true },
        { text: ']', tone: 'muted' }
      )
    }
    return segs
  }
  segs.push({ text: raw, tone: 'cyan' })
  return segs
}

function renderPermissionSegments(match: RegExpExecArray): HighlightStyledSegment[] {
  const raw = match[0]
  const segs: HighlightStyledSegment[] = []
  let activeTone: HighlightColorKey | undefined
  let start = 0

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]
    let tone: HighlightColorKey
    if (i === 0) {
      tone = ch === '-' ? 'muted' : 'blue'
    } else if (ch === 'r') {
      tone = 'green'
    } else if (ch === 'w') {
      tone = 'amber'
    } else if (ch === 'x' || ch === 's' || ch === 'S' || ch === 't' || ch === 'T') {
      tone = 'red'
    } else {
      tone = 'muted'
    }
    if (i > 0 && tone !== activeTone) {
      segs.push({ text: raw.slice(start, i), tone: activeTone })
      start = i
    }
    activeTone = tone
  }
  if (start < raw.length) {
    segs.push({ text: raw.slice(start), tone: activeTone })
  }
  return segs
}

function renderPercentSegments(match: RegExpExecArray): HighlightStyledSegment[] {
  const raw = match[0]
  const val = Number.parseFloat(raw)
  const tone: HighlightColorKey =
    Number.isFinite(val) && val >= 90
      ? 'red'
      : Number.isFinite(val) && val >= 70
        ? 'amber'
        : 'green'
  return [{ text: raw, tone, bold: Number.isFinite(val) && val >= 90 }]
}

/**
 * 终端基础与系统运维内置高亮规则集合
 */
export const SHELL_SYSTEM_RULES: readonly BuiltinRuleSpec[] = [
  {
    id: 'builtin-prompt',
    name: '全场景命令提示符',
    category: 'terminal',
    sample: '(prod) [root@srv01 /var/log]# | PS C:\\> | mysql> | rs0 [primary] test> | <Huawei>',
    pattern: '',
    flags: 'g',
    color: 'green',
    priority: 110,
    overrideSubRulesColor: true,
    subRules: [
      {
        id: 'builtin-prompt-posix-bracket',
        pattern:
          '^(\\s*)(?:\\(([A-Za-z0-9._-]{1,32})\\)\\s+)?\\[([A-Za-z0-9._-]{1,32})@([A-Za-z0-9._-]{1,64})(\\s+|:)([^\\s\\]]{1,80})(?:\\s+\\(([A-Za-z0-9._/-]{1,32})\\))?\\]([#$%>])(?=$|\\s)',
        color: 'green',
        priority: 110,
        prefilterMask: LINE_MASK.AT | LINE_MASK.LBRACKET | LINE_MASK.RBRACKET,
        prefilterAnyMask: LINE_MASK.HASH | LINE_MASK.DOLLAR | LINE_MASK.PERCENT | LINE_MASK.GT,
        renderSegments: renderPosixBracketPrompt
      },
      {
        id: 'builtin-prompt-posix-colon',
        pattern:
          '^(\\s*)(?:\\(([A-Za-z0-9._-]{1,32})\\)\\s+)?([A-Za-z0-9._-]{1,32})@([A-Za-z0-9._-]{1,64}):([^\\s#$%>]{1,80})(?:\\s+\\(([A-Za-z0-9._/-]{1,32})\\))?([#$%>])(?=$|\\s)',
        color: 'green',
        priority: 110,
        prefilterMask: LINE_MASK.AT | LINE_MASK.COLON,
        prefilterAnyMask: LINE_MASK.HASH | LINE_MASK.DOLLAR | LINE_MASK.PERCENT | LINE_MASK.GT,
        renderSegments: renderPosixColonPrompt
      },
      {
        id: 'builtin-prompt-zsh',
        pattern:
          '^(\\s*)(?:\\(([A-Za-z0-9._-]{1,32})\\)\\s+)?([➜❯])\\s+([^\\s]{1,64})(?:\\s+git:\\(([A-Za-z0-9._/-]{1,40})\\))?(?=$|\\s)',
        color: 'green',
        priority: 110,
        prefilterMask: LINE_MASK.SPACE,
        prefilter: (line) => {
          const c = line.charCodeAt(0)
          return (c === 10140 || c === 10095 || c === 40 || c <= 32) && (line.includes('➜') || line.includes('❯'))
        },
        renderSegments: renderZshPrompt
      },
      {
        id: 'builtin-prompt-win',
        pattern:
          '^(\\s*)(?:\\(([A-Za-z0-9._-]{1,32})\\)\\s+)?(?:(PS)\\s+([A-Za-z]:\\\\[^\\s>]{0,120}|/[^\\s>]{0,120})|([A-Za-z]:\\\\[^\\s>]{0,120}))(>)(?=$|\\s)',
        color: 'cyan',
        priority: 110,
        prefilterMask: LINE_MASK.GT,
        prefilterAnyMask: LINE_MASK.BACKSLASH | LINE_MASK.SLASH,
        prefilter: (line) => line.includes('PS ') || line.includes(':\\'),
        renderSegments: renderWinPrompt
      },
      {
        id: 'builtin-prompt-repl-db',
        pattern:
          '^(\\s*)((?:mysql|mariadb|MariaDB|postgres|psql|sqlite3?|mongosh|mongo|redis-cli|redis|clickhouse|cqlsh|SQL|disql|ksql|duckdb)(?:\\s+(?:\\[[^\\]]{1,32}\\]|[A-Za-z0-9._-]+:\\d{1,5}))?|localhost:\\d{1,5}|127\\.0\\.0\\.1:\\d{1,5})(>|=>)(?=$|\\s)',
        color: 'purple',
        priority: 110,
        prefilterMask: LINE_MASK.GT,
        prefilter: (line) => {
          const idx = line.indexOf('>')
          return (
            idx > 0 &&
            idx <= 48 &&
            !line.includes('<') &&
            (idx + 1 === line.length || line.charCodeAt(idx + 1) <= 32)
          )
        },
        renderSegments: renderReplPrompt
      },
      {
        id: 'builtin-prompt-repl-mongo',
        pattern:
          '^(\\s*)([A-Za-z0-9._-]{1,24}(?:\\s+\\[(?:primary|secondary|direct:[^\\]]{1,24}|STARTUP2?|RECOVERING|ARBITER|ROLLBACK)\\](?:\\s+[A-Za-z0-9._-]{1,32})?|:(?:PRIMARY|SECONDARY|ARBITER|STARTUP2?|RECOVERING))|mongos)(>)(?=$|\\s)',
        color: 'purple',
        priority: 110,
        prefilterMask: LINE_MASK.GT,
        prefilterAnyMask: LINE_MASK.LBRACKET | LINE_MASK.COLON | LINE_MASK.LOWER,
        prefilter: (line) => {
          const idx = line.indexOf('>')
          return idx > 0 && idx <= 64 && (line.includes('[') || line.includes(':') || line.includes('mongos>'))
        },
        renderSegments: renderReplPrompt
      },
      {
        id: 'builtin-prompt-repl-lang',
        pattern:
          '^(\\s*)(?:([A-Za-z0-9_.-]{1,32})(=#|-#)|(>>>|\\((?:gdb|lldb|i?pdb)\\)|In \\[\\d{1,5}\\]:|(?:irb|iex|ghci|scala|lua|node)>))(?=$|\\s)',
        color: 'purple',
        priority: 110,
        prefilterAnyMask: LINE_MASK.GT | LINE_MASK.HASH | LINE_MASK.COLON | LINE_MASK.LPAREN,
        prefilter: (line) => {
          const c = line.charCodeAt(0)
          return (
            c === 62 ||
            c === 40 ||
            c === 73 ||
            line.includes('=#') ||
            line.includes('-#') ||
            (c >= 97 && c <= 122 && line.indexOf('>') > 0 && line.indexOf('>') <= 12)
          )
        },
        renderSegments: (match) => {
          if (match[2]) {
            return renderReplPrompt([match[0], match[1], match[2], match[3]] as unknown as RegExpExecArray)
          }
          return renderReplPrompt([match[0], match[1], match[4], ''] as unknown as RegExpExecArray)
        }
      },
      {
        id: 'builtin-prompt-netdev-cisco',
        pattern:
          '^(\\s*)([A-Za-z][A-Za-z0-9._-]{1,31}\\((?:config[A-Za-z0-9_-]{0,20}|router|vlan|line|if)\\)|(?:Router|Switch|Core[-_]?[A-Za-z0-9_-]{0,16}|SW\\d{0,4}|R\\d{1,3}|FW[-_]?[A-Za-z0-9_-]{0,16}|Gateway|Nexus|Catalyst|Arista))([>#])(?=$|\\s)',
        color: 'cyan',
        priority: 110,
        prefilterAnyMask: LINE_MASK.HASH | LINE_MASK.GT,
        prefilter: (line) => {
          const c = line.charCodeAt(0)
          if (!((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c <= 32)) return false
          if (line.includes('#') || line.includes('(config')) return true
          const idx = line.indexOf('>')
          return idx > 0 && idx <= 32 && !line.includes('<') && (idx + 1 === line.length || line.charCodeAt(idx + 1) <= 32)
        },
        renderSegments: renderCiscoNetdevPrompt
      },
      {
        id: 'builtin-prompt-netdev-hw-user',
        pattern:
          '^(\\s*)(<(?=[A-Za-z0-9._-]*[A-Z0-9-])[A-Za-z][A-Za-z0-9._-]{1,39}>)(?!\\s*</)(?=$|\\s|[A-Za-z])',
        color: 'cyan',
        priority: 110,
        prefilterMask: LINE_MASK.LT | LINE_MASK.GT,
        prefilter: (line) => {
          const c = line.charCodeAt(0)
          return c === 60 || c <= 32
        },
        renderSegments: renderHuaweiNetdevPrompt
      },
      {
        id: 'builtin-prompt-netdev-hw-view',
        pattern:
          '^(\\s*)(\\[(?:[A-Za-z][A-Za-z0-9._-]{1,24}-(?:GigabitEthernet|Ten-GigabitEthernet|Eth-Trunk|Vlanif|LoopBack|Tunnel|GE|XGE|bgp|ospf|isis)[A-Za-z0-9_/.:-]{0,28}|edit[^\\]]{0,48})\\])(?=$|\\s|[A-Za-z])',
        color: 'cyan',
        priority: 110,
        prefilterMask: LINE_MASK.LBRACKET | LINE_MASK.RBRACKET,
        prefilter: (line) => {
          const c = line.charCodeAt(0)
          return c === 91 || c <= 32
        },
        renderSegments: renderHuaweiNetdevPrompt
      },
      {
        id: 'builtin-prompt-netdev-hw-sys',
        pattern:
          '^(\\s*)(\\[(?:Huawei|H3C|Quidway|Ruijie|[A-Z]{2,6}-\\d{1,3}|[A-Za-z]+-SW\\d{0,3})\\])(?=\\s*(?:display|system-view|sysname|interface|vlan|undo|quit|return|save|ip|ospf|bgp|ping)|$)',
        color: 'cyan',
        priority: 110,
        prefilterMask: LINE_MASK.LBRACKET | LINE_MASK.RBRACKET,
        prefilter: (line) => {
          const c = line.charCodeAt(0)
          return c === 91 || c <= 32
        },
        renderSegments: renderHuaweiNetdevPrompt
      }
    ]
  },
  {
    id: 'builtin-cli-flag',
    name: '命令选项参数',
    category: 'terminal',
    sample: '-bn1 / --connect-timeout / -- / ipconfig /all',
    pattern: '',
    flags: 'g',
    color: 'cyan',
    priority: 87,
    prefilterAnyMask: LINE_MASK.DASH | LINE_MASK.SLASH,
    overrideSubRulesColor: true,
    subRules: [
      {
        id: 'builtin-cli-flag-posix',
        pattern:
          '(?<=\\s)(?:--[A-Za-z0-9][A-Za-z0-9._-]{0,36}|--(?!-)(?=\\s|$)|-[A-Za-z][A-Za-z0-9]{0,12}|-[0-9](?=\\s|$))(?=$|[\\s=:,;)\'"])',
        color: 'cyan',
        priority: 87,
        prefilterMask: LINE_MASK.SPACE | LINE_MASK.DASH,
        prefilter: hasCliFlagCandidate
      },
      {
        id: 'builtin-cli-flag-win',
        pattern:
          '(?<=(?:^|\\s|>\\s?)(?:dir|ipconfig|netstat|tasklist|taskkill|sc|net|ping|tracert|robocopy|xcopy|chkdsk|sfc|dism|shutdown|findstr|systeminfo)\\b[^\\r\\n>]{0,60}\\s)/[A-Za-z?]{1,8}(?=$|\\s|:)',
        color: 'cyan',
        priority: 87,
        prefilterMask: LINE_MASK.SPACE | LINE_MASK.SLASH,
        prefilter: hasWinCliFlagContext
      }
    ]
  },
  {
    id: 'builtin-shell-cmd',
    name: '运维命令、PS 动词与管道符',
    category: 'terminal',
    sample: 'top | grep / Get-Service / 2>&1 / -> target',
    pattern: '',
    flags: 'g',
    color: 'blue',
    priority: 68,
    prefilterMask: LINE_MASK.LOWER,
    overrideSubRulesColor: false,
    subRules: [
      {
        id: 'builtin-pipe-op',
        pattern: '(?<=\\s)(?:\\|\\||&&|\\||>>|<<|[012]?>&[12]|[012]?>>?(?=\\s|/)|<(?=/|\\s))',
        color: 'purple',
        priority: 71,
        prefilterMask: LINE_MASK.SPACE,
        prefilterAnyMask: LINE_MASK.PIPE | LINE_MASK.AMP | LINE_MASK.GT | LINE_MASK.LT
      },
      {
        id: 'builtin-ls-symlink',
        pattern: '(?<=\\s)->(?=\\s+\\S)',
        color: 'cyan',
        priority: 71,
        prefilterMask: LINE_MASK.SPACE | LINE_MASK.DASH | LINE_MASK.GT,
        prefilter: (line) => line.includes(' -> ')
      },
      {
        id: 'builtin-pwsh-verb',
        pattern:
          '(?<=^|[\\s|;(&])(?:Get|Set|New|Remove|Start|Stop|Restart|Test|Invoke|Export|Import|Select|Where|Sort|Format|Clear|Write|Read|Connect|Disconnect|Update|Enable|Disable|Add|Out)-(?!(?:Only|Up|Down|On|Off|In|Out|To|By|Of)\\b)[A-Z][A-Za-z0-9]{1,30}(?=$|[\\s;|)])',
        color: 'blue',
        priority: 69,
        prefilterMask: LINE_MASK.DASH | LINE_MASK.UPPER | LINE_MASK.LOWER,
        prefilter: hasPwshVerbCandidate
      },
      {
        id: 'builtin-shell-cmd-fs',
        pattern:
          '(?:(?<=[#$%>|;&]\\s)|(?<=sudo\\s))(?:cd|ls|ll|pwd|top|htop|ps|df|du|free|tail|head|cat|less|more|grep|egrep|rg|awk|sed|cut|tr|sort|uniq|wc|find|xargs|tee|tar|gzip|gunzip|zip|unzip|chmod|chown|cp|mv|rm|mkdir|rmdir|touch|ln|stat|file|diff)(?=$|\\s)',
        color: 'blue',
        priority: 68,
        prefilterMask: LINE_MASK.SPACE | LINE_MASK.LOWER,
        prefilter: (line) => (getShellLineFlags(line) & F_CMD_PREFIX) !== 0
      },
      {
        id: 'builtin-shell-cmd-net',
        pattern:
          '(?:(?<=[#$%>|;&]\\s)|(?<=sudo\\s))(?:ss|netstat|ip|ifconfig|ping|curl|wget|dig|nslookup|nc|telnet|ethtool|tcpdump|iptables|nft|firewall-cmd|ufw|systemctl|journalctl|service|supervisorctl|docker|docker-compose|podman|kubectl|helm|crictl|git|nginx)(?=$|\\s)',
        color: 'blue',
        priority: 68,
        prefilterMask: LINE_MASK.SPACE | LINE_MASK.LOWER,
        prefilter: (line) => (getShellLineFlags(line) & F_CMD_PREFIX) !== 0
      },
      {
        id: 'builtin-shell-cmd-ops',
        pattern:
          '(?:(?<=[#$%>|;&]\\s)|(?<=sudo\\s))(?:terraform|ansible|ansible-playbook|redis-cli|mysql|mysqldump|psql|mongosh|disql|ksql|lsblk|fdisk|lscpu|iostat|vmstat|sar|nvidia-smi|lsof|fuser|strace|kill|killall|pkill|yum|dnf|apt|apt-get|dpkg|rpm|apk|brew)(?=$|\\s)',
        color: 'blue',
        priority: 68,
        prefilterMask: LINE_MASK.SPACE | LINE_MASK.LOWER,
        prefilter: (line) => (getShellLineFlags(line) & F_CMD_PREFIX) !== 0
      },
      {
        id: 'builtin-shell-cmd-dev',
        pattern:
          '(?:(?<=[#$%>|;&]\\s)|(?<=sudo\\s))(?:env|export|which|whoami|id|uname|uptime|dmesg|sysctl|date|echo|sudo|su|ssh|scp|sftp|rsync|crontab|mount|umount|java|python|python3|pip|node|npm|pnpm|yarn|go|cargo|rustc|cmake|pytest|vitest|dotnet|php|ruby|vim)(?=$|\\s)',
        color: 'blue',
        priority: 68,
        prefilterMask: LINE_MASK.SPACE | LINE_MASK.LOWER,
        prefilter: (line) => (getShellLineFlags(line) & F_CMD_PREFIX) !== 0
      },
      {
        id: 'builtin-shell-cmd-bare1',
        pattern:
          '^(?:systemctl|journalctl|supervisorctl|kubectl|helm|crictl|docker|docker-compose|podman|terraform|ansible|ansible-playbook|nginx|mysqldump|redis-cli|mongosh|disql|ksql|tcpdump|iptables|nft|firewall-cmd|lsblk|lscpu|nvidia-smi)(?=\\s)|^top(?=\\s+-)',
        color: 'blue',
        priority: 67,
        prefilterMask: LINE_MASK.SPACE | LINE_MASK.LOWER,
        prefilter: (line) => startsWithBareCmd(line, BARE_CMD_SET_1)
      },
      {
        id: 'builtin-shell-cmd-bare2',
        pattern:
          '^(?:iostat|vmstat|ethtool|ifconfig|netstat|chmod|chown|mkdir|grep|egrep|rg|awk|sed|xargs|rsync|ssh|scp|sftp|curl|wget|git|yum|dnf|apt-get|dpkg|pnpm|yarn|cargo|rustc|pytest|vitest|cmake|ninja)(?=\\s)',
        color: 'blue',
        priority: 67,
        prefilterMask: LINE_MASK.SPACE | LINE_MASK.LOWER,
        prefilter: (line) => startsWithBareCmd(line, BARE_CMD_SET_2)
      }
    ]
  },
  {
    id: 'builtin-kv-label',
    name: '运维表头行与系统状态标签',
    category: 'ops',
    sample: 'PID USER %CPU COMMAND / NAME READY STATUS / Tasks: / key=val',
    pattern:
      '(?:^|(?<=\\s))(?:Tasks|%Cpu\\(s\\)|[KMG]iB\\s+Mem|[KMG]iB\\s+Swap|load average|Mem|Swap|Loaded|Active|Main PID|Memory|CPU|CGroup|Docs|Drop-In|Process|Trigger|Architecture|Model name|CPU\\(s\\))\\s*:|(?<=^|[\\s,(])[A-Za-z_][A-Za-z0-9_.-]{1,31}(?==[^\\s=])',
    flags: 'g',
    color: 'cyan',
    priority: 70,
    prefilterAnyMask: LINE_MASK.COLON | LINE_MASK.EQ,
    prefilter: (line) => (getShellLineFlags(line) & F_KV_CAND) !== 0,
    groupPrefilterAnyMask: LINE_MASK.COLON | LINE_MASK.EQ | LINE_MASK.SPACE,
    overrideSubRulesColor: false,
    subRules: [
      {
        id: 'builtin-ops-hdr-proc',
        pattern:
          '^\\s*(?:PID\\s+USER\\s+[^\\r\\n]{0,60}(?:COMMAND|Command)|USER\\s+PID\\s+%CPU\\s+%MEM|UID\\s+PID\\s+PPID\\s+[^\\r\\n]{0,60}CMD)[^\\r\\n]{0,80}',
        color: 'blue',
        bold: true,
        priority: 92,
        prefilterMask: LINE_MASK.UPPER_PAIR | LINE_MASK.SPACE,
        prefilter: (line) => line.includes('PID')
      },
      {
        id: 'builtin-ops-hdr-io',
        pattern:
          '^\\s*(?:procs\\s+-+memory-+|r\\s+b\\s+swpd\\s+free\\s+buff\\s+cache|Device\\s+r/s\\s+(?:rkB/s|w/s))[^\\r\\n]{0,80}|(?<=^\\s*\\d{1,2}:\\d{2}:\\d{2}(?:\\s+[AP]M)?\\s+)(?:CPU|IFACE|DEV)\\s+[^\\r\\n]{0,80}',
        color: 'blue',
        bold: true,
        priority: 92,
        prefilterMask: LINE_MASK.SPACE,
        prefilterAnyMask: LINE_MASK.DASH | LINE_MASK.SLASH | LINE_MASK.COLON,
        prefilter: (line) =>
          line.includes('memory--') ||
          line.includes('swpd') ||
          line.includes('r/s') ||
          line.includes(' %user') ||
          line.includes('IFACE') ||
          line.includes(' tps')
      },
      {
        id: 'builtin-ops-hdr-disknet',
        pattern:
          '^\\s*(?:Filesystem\\s+[^\\r\\n]{0,45}Use%\\s+Mounted on|total\\s+used\\s+free\\s+shared\\s+buff/cache\\s+available|(?:Netid|Proto)\\s+[^\\r\\n]{0,45}Local Address).*',
        color: 'blue',
        bold: true,
        priority: 92,
        prefilterMask: LINE_MASK.SPACE,
        prefilter: (line) =>
          line.includes('Mounted on') || line.includes('buff/cache') || line.includes('Local Address')
      },
      {
        id: 'builtin-ops-hdr-netfw',
        pattern:
          '^\\s*(?:HOST:\\s+\\S+\\s+Loss%\\s+Snt\\s+Last\\s+Avg\\s+Best\\s+Wrst|(?:num\\s+)?(?:pkts\\s+bytes\\s+)?target\\s+prot\\s+opt|Chain\\s+[A-Z0-9_-]{2,24}\\s+\\(policy\\s+[A-Z]+)[^\\r\\n]{0,60}',
        color: 'blue',
        bold: true,
        priority: 92,
        prefilterMask: LINE_MASK.SPACE,
        prefilter: (line) => line.includes('prot ') || line.includes('(policy ') || line.includes('Loss%')
      },
      {
        id: 'builtin-ops-hdr-cloud',
        pattern:
          '^\\s*(?:CONTAINER ID\\s+IMAGE\\s+COMMAND|REPOSITORY\\s+TAG\\s+IMAGE ID|NAME\\s+READY\\s+(?:STATUS\\s+RESTARTS|UP-TO-DATE)|NAME\\s+(?:STATUS\\s+ROLES|TYPE\\s+CLUSTER-IP|NAMESPACE\\s+REVISION))\\b[^\\r\\n]{0,80}',
        color: 'blue',
        bold: true,
        priority: 92,
        prefilterMask: LINE_MASK.UPPER_PAIR | LINE_MASK.SPACE,
        prefilter: (line) =>
          line.includes('IMAGE') ||
          line.includes('RESTARTS') ||
          line.includes('ROLES') ||
          line.includes('CLUSTER-IP') ||
          line.includes('REVISION')
      },
      {
        id: 'builtin-ops-hdr-hw',
        pattern:
          '^\\s*(?:CONTAINER\\s+IMAGE\\s+CREATED\\s+STATE\\s+NAME|NAME\\s+MAJ:MIN\\s+RM\\s+SIZE|CPU\\s+NODE\\s+SOCKET\\s+CORE|UNIT\\s+LOAD\\s+ACTIVE\\s+SUB\\s+DESCRIPTION)\\b[^\\r\\n]{0,60}',
        color: 'blue',
        bold: true,
        priority: 92,
        prefilterMask: LINE_MASK.UPPER_PAIR | LINE_MASK.SPACE,
        prefilter: (line) =>
          line.includes('MAJ:MIN') ||
          line.includes('SOCKET') ||
          line.includes('STATE ') ||
          line.includes('DESCRIPTION')
      },
      {
        id: 'builtin-ops-hdr-gpuhw',
        pattern:
          '\\|\\s*(?:GPU\\s+Name\\s+Persistence-M|Fan\\s+Temp\\s+Perf\\s+Pwr:Usage/Cap|GPU\\s+GI\\s+CI\\s+PID\\s+Type\\s+Process name)\\b',
        color: 'blue',
        bold: true,
        priority: 92,
        prefilterMask: LINE_MASK.PIPE | LINE_MASK.UPPER_PAIR | LINE_MASK.SPACE,
        prefilter: (line) => line.includes('GPU') || line.includes('Fan')
      },
      {
        id: 'builtin-ops-hdr-win',
        pattern:
          '^\\s*(?:Mode\\s+LastWriteTime\\s+Length\\s+Name\\s*$|Handles\\s+NPM\\(K\\)\\s+PM\\(K\\)\\s+WS\\(K\\)\\s+[^\\r\\n]{0,60}ProcessName\\b[^\\r\\n]{0,40}|Status\\s+Name\\s+DisplayName\\s*$)',
        color: 'blue',
        bold: true,
        priority: 92,
        prefilterMask: LINE_MASK.UPPER | LINE_MASK.LOWER | LINE_MASK.SPACE,
        prefilter: (line) =>
          line.includes('LastWriteTime') || line.includes('NPM(K)') || line.includes('DisplayName')
      },
      {
        id: 'builtin-ops-route-kw',
        pattern:
          '^\\s*(?:default\\s+via|unreachable|blackhole|prohibit|throw)\\b|(?<=\\s)(?:proto\\s+(?:kernel|static|dhcp|boot|ra)|scope\\s+(?:link|global|host))(?=$|\\s)',
        color: 'cyan',
        priority: 71,
        prefilterMask: LINE_MASK.SPACE | LINE_MASK.LOWER,
        prefilter: (line) =>
          line.includes('via ') || line.includes('proto ') || line.includes('scope ') || line.includes('blackhole')
      }
    ]
  },
  {
    id: 'builtin-ops-crontab',
    name: 'Crontab 定时表达式',
    category: 'ops',
    sample: '*/5 * * * * /usr/local/bin/check.sh | @reboot /start.sh',
    pattern:
      '^\\s*(?:@(?:reboot|yearly|annually|monthly|weekly|daily|hourly|midnight)|(?![^\\r\\n]*\\d{4}[-/])(?=[0-9*/,\\t -]*[*/])[0-9*/,-]{1,16}\\s+[0-9*/,-]{1,16}\\s+[0-9*/,-]{1,16}\\s+[0-9*/,-]{1,16}\\s+[0-9A-Za-z*/,-]{1,16})(?=\\s+\\S)',
    flags: 'g',
    color: 'purple',
    priority: 74,
    prefilterMask: LINE_MASK.SPACE,
    prefilterAnyMask: LINE_MASK.AT | LINE_MASK.SLASH | LINE_MASK.DIGIT | LINE_MASK.LOWER,
    prefilter: hasCrontabCandidate
  },
  {
    id: 'builtin-ops-signal',
    name: 'Linux 系统信号',
    category: 'ops',
    sample: 'SIGTERM / SIGKILL / SIGSEGV / SIGHUP / SIGPIPE',
    pattern:
      '\\bSIG(?:TERM|KILL|SEGV|HUP|INT|PIPE|ABRT|ALRM|USR1|USR2|BUS|ILL|FPE|STOP|CONT|CHLD|CLD|QUIT|TRAP|SYS|TSTP|TTIN|TTOU|URG|XCPU|XFSZ|VTALRM|PROF|WINCH|IO|PWR)\\b',
    flags: 'g',
    color: 'red',
    bold: true,
    priority: 88,
    prefilterMask: LINE_MASK.UPPER_PAIR,
    prefilter: (line) => line.includes('SIG')
  },
  {
    id: 'builtin-ops-errno',
    name: 'POSIX 系统错误码',
    category: 'ops',
    sample: 'ENOENT / EACCES / ECONNREFUSED / ETIMEDOUT / EADDRINUSE',
    pattern: '',
    flags: 'g',
    color: 'red',
    bold: true,
    priority: 88,
    prefilterMask: LINE_MASK.UPPER_PAIR,
    prefilter: hasErrnoCandidate,
    overrideSubRulesColor: true,
    subRules: [
      {
        id: 'builtin-ops-errno-fs',
        pattern:
          '\\b(?:ENOENT|EACCES|EPERM|ENOMEM|ENOSPC|EBADF|EAGAIN|EWOULDBLOCK|EPIPE|EINVAL|EMFILE|ENFILE|EROFS|ENOTEMPTY|EBUSY|EXDEV|EEXIST|EISDIR|ENOTDIR|ESRCH|EIO|ENXIO|E2BIG|ECHILD|EFAULT|ERANGE|EDOM|ENAMETOOLONG|ENOSYS|EINTR|EDEADLK|ENOLCK|ENODEV)\\b',
        color: 'red',
        bold: true,
        priority: 88
      },
      {
        id: 'builtin-ops-errno-net',
        pattern:
          '\\b(?:ECONNREFUSED|ETIMEDOUT|ECONNRESET|ECONNABORTED|EADDRINUSE|EADDRNOTAVAIL|EHOSTUNREACH|ENETUNREACH|ENETDOWN|EPROTO|ENOTCONN|EISCONN|EINPROGRESS|EALREADY|EMSGSIZE|ENOPROTOOPT|EPROTONOSUPPORT|ESOCKTNOSUPPORT|EOPNOTSUPP|EAFNOSUPPORT)\\b',
        color: 'red',
        bold: true,
        priority: 88
      }
    ]
  },
  {
    id: 'builtin-permission',
    name: '文件权限位',
    category: 'ops',
    sample: 'drwxr-xr-x / drwxrwxrwt / -rw-r--r--+',
    pattern: '(?<=^|\\s)[dcbpls-][r-][w-][xsStT-][r-][w-][xsStT-][r-][w-][xsStT-][.+@]?(?=$|\\s)',
    flags: 'g',
    color: 'purple',
    priority: 89,
    prefilterAnyMask: LINE_MASK.DASH | LINE_MASK.LOWER,
    prefilter: (line) => (getShellLineFlags(line) & F_PERM_CAND) !== 0,
    renderSegments: renderPermissionSegments
  },
  {
    id: 'builtin-size-percent',
    name: '硬件度量、容量速率与百分比',
    category: 'ops',
    sample: '38.5°C / 4.20GHz / 12000 IOPS / 12.7g / 62% / 95%',
    pattern: '',
    flags: 'g',
    color: 'purple',
    priority: 76,
    prefilterMask: LINE_MASK.DIGIT,
    overrideSubRulesColor: false,
    subRules: [
      {
        id: 'builtin-percent',
        pattern: '\\b\\d{1,3}(?:\\.\\d{1,3})?%(?![A-Za-z0-9])',
        color: 'green',
        priority: 77,
        prefilterMask: LINE_MASK.DIGIT | LINE_MASK.PERCENT,
        renderSegments: renderPercentSegments
      },
      {
        id: 'builtin-size-rate',
        pattern:
          '(?<![A-Za-z0-9_.x])\\d+(?:\\.\\d+)?\\s*(?:[KMGTPE]i?B/s|B/s|[KMGT]?bps|[KMGTPE]i?B|[KMGTPE]B)|(?<=^|[\\s(,[:=])\\d+(?:\\.\\d+)?[KMGTPEkmgt](?=$|[\\s,;\\)\\]])',
        color: 'purple',
        priority: 76,
        prefilterMask: LINE_MASK.DIGIT,
        prefilterAnyMask: LINE_MASK.UPPER | LINE_MASK.LOWER,
        prefilter: (line) => (getShellLineFlags(line) & F_SIZE_RATE) !== 0
      },
      {
        id: 'builtin-hw-metric',
        pattern:
          '(?<![A-Za-z0-9_.x])(?:\\d+(?:\\.\\d+)?\\s*(?:°[CF]|[kMG]?Hz|[km]?W(?=$|[\\s,;/\\)\\]])|IOPS|QPS|TPS|RPM)\\b|\\d{1,3}(?:\\.\\d{1,2})?[CF](?=$|[\\s,;/\\)\\]]))',
        color: 'cyan',
        priority: 76,
        prefilterMask: LINE_MASK.DIGIT,
        prefilter: (line) => (getShellLineFlags(line) & F_HW_METRIC) !== 0
      }
    ]
  },
  {
    id: 'builtin-entity',
    name: '文件系统、网络态与守护进程',
    category: 'ops',
    sample: 'ext4 / overlay2 / TIME-WAIT / nginx / dmserver',
    pattern: '',
    flags: 'g',
    color: 'cyan',
    priority: 62,
    prefilterAnyMask: LINE_MASK.LOWER | LINE_MASK.UPPER_PAIR,
    overrideSubRulesColor: false,
    subRules: [
      {
        id: 'builtin-entity-fs',
        pattern:
          '\\b(?:overlay2?|tmpfs|devtmpfs|ext[234]|xfs|btrfs|zfs|nfs4?|cifs|smb|vfat|fat32|ntfs|fuse(?:\\.[A-Za-z0-9_-]+)?|squashfs|proc|sysfs|cgroup2?|shm|autofs)\\b',
        color: 'cyan',
        priority: 62,
        prefilterMask: LINE_MASK.LOWER,
        prefilter: (line) => (getShellLineFlags(line) & F_TRI_FS) !== 0
      },
      {
        id: 'builtin-entity-proto-state',
        pattern:
          '\\b(?:TCP6?|UDP6?|ICMP6?|SCTP|UNIX|SSH|TLS|SSL|DNS|TIME-WAIT|CLOSE-WAIT|SYN-SENT|SYN-RECV|FIN-WAIT[12]?|LAST-ACK|CLOSING|UNCONN|LOOPBACK|BROADCAST|MULTICAST|POINTOPOINT|UP|LOWER_UP)\\b',
        color: 'cyan',
        priority: 62,
        prefilterMask: LINE_MASK.UPPER_PAIR
      },
      {
        id: 'builtin-entity-proc-sys',
        pattern:
          '\\b(?:bash|zsh|fish|sshd|systemd(?:-[a-z]+)?|nginx|httpd|apache2|caddy|haproxy|envoy|traefik|dockerd|containerd(?:-shim)?|kubelet|kube-apiserver|kube-proxy|kube-controller|supervisord|crond?|rsyslogd|journald|php-fpm|python3?|node)\\b',
        color: 'blue',
        priority: 61,
        prefilterMask: LINE_MASK.LOWER,
        prefilter: (line) => (getShellLineFlags(line) & F_TRI_PSYS) !== 0
      },
      {
        id: 'builtin-entity-proc-db',
        pattern:
          '\\b(?:java|redis-(?:server|sentinel)|mysqld|mariadbd|postgres|mongod|etcd|kafka|zookeeper|elasticsearch|meilisearch|nacos|dmserver|kingbase|obproxy|observer|tidb-server|tikv-server|prometheus|grafana|clickhouse(?:-server)?|minio|rabbitmq|gunicorn|uvicorn)\\b',
        color: 'blue',
        priority: 61,
        prefilterMask: LINE_MASK.LOWER,
        prefilter: (line) => (getShellLineFlags(line) & F_TRI_PDB) !== 0
      }
    ]
  }
]
