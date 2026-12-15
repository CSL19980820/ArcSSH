import { LINE_MASK } from '../palette'
import type { BuiltinRuleSpec, HighlightColorKey, HighlightStyledSegment } from '../types'

// ============================================================================
// 大小写敏感词首三字母位图（精准剪枝 K8s / Helm / ArgoCD / Ansible 状态词表，彻底淘汰 30 次 includes）
// ============================================================================

const C_ERR = 1 << 0
const C_WARN = 1 << 1
const C_OK = 1 << 2
const C_ANSIBLE_PLAN = 1 << 3
const C_DIGEST = 1 << 4
const C_APPLY = 1 << 5
const C_NIC = 1 << 6
const C_SW = 1 << 7

const CLOUD_TRI_BITMAP = new Uint8Array(262144)
const IFACE_BI_BITMAP = new Uint8Array(4096)
const BI_NIC_FLAG = 1 << 0
const BI_SW_FLAG = 1 << 1

function alphaToSlot(code: number): number {
  if (code >= 65 && code <= 90) return code - 65
  if (code >= 97 && code <= 122) return code - 71
  return -1
}

function registerCloudPrefixes(prefixes: readonly string[], bit: number): void {
  for (let i = 0; i < prefixes.length; i += 1) {
    const p = prefixes[i]
    const s0 = alphaToSlot(p.charCodeAt(0))
    const s1 = alphaToSlot(p.charCodeAt(1))
    const s2 = alphaToSlot(p.charCodeAt(2))
    if (s0 >= 0 && s1 >= 0 && s2 >= 0) {
      CLOUD_TRI_BITMAP[(s0 << 12) | (s1 << 6) | s2] |= bit
    }
  }
}

function registerIfaceBiPrefixes(prefixes: readonly string[], bit: number): void {
  for (let i = 0; i < prefixes.length; i += 1) {
    const p = prefixes[i]
    const s0 = alphaToSlot(p.charCodeAt(0))
    const s1 = alphaToSlot(p.charCodeAt(1))
    if (s0 >= 0 && s1 >= 0) {
      IFACE_BI_BITMAP[(s0 << 6) | s1] |= bit
    }
  }
}

registerCloudPrefixes(
  ['Cra', 'Ima', 'Err', 'Cre', 'OOM', 'Evi', 'Nod', 'Not', 'Fai', 'Bac', 'Ini', 'fai', 'unr', 'Mis'],
  C_ERR
)
registerCloudPrefixes(
  ['Con', 'Pod', 'Ter', 'Pen', 'pen', 'sup', 'uni', 'Deg', 'Thr', 'cha', 'Out', 'Pro', 'Sus'],
  C_WARN
)
registerCloudPrefixes(
  ['Run', 'Com', 'Suc', 'Bou', 'Dep', 'Act', 'Hea', 'App', 'Syn', 'dep'],
  C_OK
)
registerIfaceBiPrefixes(
  ['et', 'en', 'em', 'wl', 'bo', 'te', 'do', 'cn', 'vi', 'tu', 'ta', 'wg', 'fl', 'ca', 've'],
  BI_NIC_FLAG
)
registerIfaceBiPrefixes(
  ['Gi', 'Te', 'Fo', 'Hu', 'Fa', 'Et', 'Vl', 'Lo', 'Po', 'GE', 'XG', 'ge', 'xe', 'et'],
  BI_SW_FLAG
)

let cachedNetLine = ''
let cachedNetFlags = 0

function hasTokenDigitSoon(line: string, start: number): boolean {
  const limit = Math.min(line.length, start + 22)
  for (let j = start; j < limit; j += 1) {
    const c = line.charCodeAt(j)
    if (c >= 48 && c <= 57) return true
    const isCont =
      (c >= 97 && c <= 122) ||
      (c >= 65 && c <= 90) ||
      c === 45 ||
      c === 46 ||
      c === 47
    if (!isCont) return false
  }
  return false
}

function getNetLineFlags(line: string): number {
  if (line === cachedNetLine) return cachedNetFlags

  let flags = 0
  const len = line.length
  let prev = 0
  let prevPrev = 0

  for (let i = 0; i < len; i += 1) {
    const code = line.charCodeAt(i)
    const s0 = alphaToSlot(code)
    if (s0 >= 0 && i + 1 < len) {
      const prevIsWord =
        (prev >= 65 && prev <= 90) ||
        (prev >= 97 && prev <= 122) ||
        (prev >= 48 && prev <= 57) ||
        prev === 95
      if (!prevIsWord) {
        const c1 = line.charCodeAt(i + 1)
        const s1 = alphaToSlot(c1)
        if (s1 >= 0) {
          // 网卡双字母前缀位图快查
          const biHit = IFACE_BI_BITMAP[(s0 << 6) | s1]
          if (biHit !== 0) {
            if ((biHit & BI_NIC_FLAG) !== 0) {
              if (
                hasTokenDigitSoon(line, i + 2) ||
                (code === 118 && c1 === 101 && line.slice(i, i + 4) === 'veth') ||
                (code === 99 && c1 === 97 && line.slice(i, i + 4) === 'cali')
              ) {
                flags |= C_NIC
              }
            }
            if ((biHit & BI_SW_FLAG) !== 0 && hasTokenDigitSoon(line, i + 2)) {
              flags |= C_SW
            }
          } else if (code === 98 && c1 === 114 && i + 2 < len && line.charCodeAt(i + 2) === 45) {
            flags |= C_NIC
          } else if (code === 108 && c1 === 111) {
            const c2 = i + 2 < len ? line.charCodeAt(i + 2) : 32
            if (c2 === 58 || c2 <= 32) flags |= C_NIC
          }

          // 云原生三字母前缀位图快查
          if (i + 2 < len) {
            const s2 = alphaToSlot(line.charCodeAt(i + 2))
            if (s2 >= 0) {
              const hit = CLOUD_TRI_BITMAP[(s0 << 12) | (s1 << 6) | s2]
              if (hit !== 0) flags |= hit
            }
          }
        }
      }
    }

    // 单独捕捉两字母 'ok=' 状态
    if (code === 61 && prev === 107 && prevPrev === 111 && (i < 3 || alphaToSlot(line.charCodeAt(i - 3)) < 0)) {
      flags |= C_OK
    }
    if (code === 91) flags |= C_ANSIBLE_PLAN

    prevPrev = prev
    prev = code
  }

  if ((flags & C_ANSIBLE_PLAN) === 0 && (line.includes('PLAY RECAP') || line.includes('Plan:'))) {
    flags |= C_ANSIBLE_PLAN
  }
  if (line.includes('sha256:')) flags |= C_DIGEST
  if (line.includes('/') && (line.includes(' created') || line.includes(' configured') || line.includes(' unchanged'))) {
    flags |= C_APPLY
  }

  cachedNetLine = line
  cachedNetFlags = flags
  return flags
}

function hasCharAtLeast(line: string, ch: string, minCount: number): boolean {
  let idx = -1
  for (let i = 0; i < minCount; i += 1) {
    idx = line.indexOf(ch, idx + 1)
    if (idx < 0) return false
  }
  return true
}

function hasGitShortStatusPrefix(line: string): boolean {
  if (line.length < 4) return false
  const c0 = line.charCodeAt(0)
  const c1 = line.charCodeAt(1)
  const c2 = line.charCodeAt(2)
  if (c2 !== 32 && c1 !== 32) return false
  const isCodeChar = (c: number) =>
    c === 32 || c === 63 || c === 77 || c === 65 || c === 68 || c === 82 || c === 85 || c === 67
  return isCodeChar(c0) && isCodeChar(c1) && !(c0 === 32 && c1 === 32)
}

function renderHttpStatusSegments(match: RegExpExecArray): HighlightStyledSegment[] {
  const raw = match[0]
  const first = raw.charCodeAt(0)
  let tone: HighlightColorKey = 'cyan'
  let bold = false
  if (first === 53) {
    tone = 'red'
    bold = true
  } else if (first === 52) {
    tone = 'amber'
    bold = true
  } else if (first === 50) {
    tone = 'green'
    bold = true
  } else if (first === 49) {
    tone = 'blue'
  }
  return [{ text: raw, tone, bold }]
}

function renderPacketLossSegments(match: RegExpExecArray): HighlightStyledSegment[] {
  const raw = match[0]
  const pct = Number.parseFloat(raw)
  const isZero = Number.isFinite(pct) && pct === 0
  return [{ text: raw, tone: isZero ? 'green' : 'red', bold: !isZero }]
}

function renderDigSegments(match: RegExpExecArray): HighlightStyledSegment[] {
  const raw = match[0]
  if (raw.startsWith(';;')) {
    return [{ text: raw, tone: 'cyan', bold: true }]
  }
  if (raw.startsWith('IN')) {
    return [{ text: raw, tone: 'blue' }]
  }
  if (raw.includes('NOERROR')) {
    return [{ text: raw, tone: 'green', bold: true }]
  }
  return [{ text: raw, tone: 'red', bold: true }]
}

function renderCurlDiagSegments(match: RegExpExecArray): HighlightStyledSegment[] {
  const raw = match[0]
  const first = raw.charCodeAt(0)
  if (first === 42) return [{ text: raw, tone: 'muted' }]
  if (first === 62) return [{ text: raw, tone: 'blue', bold: true }]
  return [{ text: raw, tone: 'cyan' }]
}

function renderAnsibleSegments(match: RegExpExecArray): HighlightStyledSegment[] {
  const raw = match[0]
  if (raw.startsWith('fatal:') || raw.startsWith('unreachable:') || raw.startsWith('failed:')) {
    return [{ text: raw, tone: 'red', bold: true }]
  }
  if (raw.startsWith('changed:') || raw.startsWith('skipping:')) {
    return [{ text: raw, tone: 'amber' }]
  }
  if (raw.startsWith('ok:')) {
    return [{ text: raw, tone: 'green' }]
  }
  return [{ text: raw, tone: 'blue', bold: true }]
}

function renderApplySegments(match: RegExpExecArray): HighlightStyledSegment[] {
  const raw = match[0]
  const sp = raw.search(/\s+/)
  if (sp <= 0) return [{ text: raw, tone: 'green' }]
  const res = raw.slice(0, sp)
  const midAndAct = raw.slice(sp)
  const tone: HighlightColorKey = midAndAct.includes('unchanged') ? 'muted' : 'green'
  return [
    { text: res, tone: 'cyan' },
    { text: midAndAct, tone }
  ]
}

function renderGitStatusSegments(match: RegExpExecArray): HighlightStyledSegment[] {
  const raw = match[0]
  const trimmed = raw.trimStart()
  let tone: HighlightColorKey = 'amber'
  if (trimmed.startsWith('new file') || trimmed.startsWith('copied')) {
    tone = 'green'
  } else if (trimmed.startsWith('deleted') || trimmed.startsWith('both ')) {
    tone = 'red'
  }
  return [{ text: raw, tone }]
}

function renderGitShortStatusSegments(match: RegExpExecArray): HighlightStyledSegment[] {
  const raw = match[0]
  if (
    raw === 'UU' ||
    raw === 'AA' ||
    raw === 'DD' ||
    raw === 'AU' ||
    raw === 'UA' ||
    raw === 'DU' ||
    raw === 'UD'
  ) {
    return [{ text: raw, tone: 'red', bold: true }]
  }
  if (raw.includes('D')) return [{ text: raw, tone: 'red' }]
  if (raw.includes('A') || raw === '??') return [{ text: raw, tone: 'green', bold: true }]
  return [{ text: raw, tone: 'amber' }]
}

/**
 * 网络、云原生、排障诊断、编排、Git 与安全实体内置高亮规则集合
 */
export const NETWORK_CLOUD_GIT_RULES: readonly BuiltinRuleSpec[] = [
  {
    id: 'builtin-url',
    name: '全协议 URL 与连接串',
    category: 'network',
    sample: 'https://api.internal:8443 | jdbc:dm://10.0.0.8:5236 | git@github.com:org/repo.git',
    pattern: '',
    flags: 'g',
    color: 'blue',
    priority: 104,
    underline: true,
    prefilterMask: LINE_MASK.COLON | LINE_MASK.LOWER,
    overrideSubRulesColor: true,
    subRules: [
      {
        id: 'builtin-url-scheme',
        pattern:
          '(?<![A-Za-z0-9_])(?:https?|wss?|s?ftp|ssh|mysql|rediss?|postgres(?:ql)?|mongodb(?:\\+srv)?|amqps?|grpcs?|s3|oss|cos|obs|minio|tcp|udp|unix|file|docker|oci|jdbc:[A-Za-z0-9:_-]{2,24})://[^\\s\'"<>\\)\\]}]+',
        color: 'blue',
        priority: 104,
        prefilterMask: LINE_MASK.COLON | LINE_MASK.SLASH | LINE_MASK.LOWER,
        prefilter: (line) => line.includes('://')
      },
      {
        id: 'builtin-url-ext',
        pattern:
          '(?<![A-Za-z0-9_.-])(?:git@[A-Za-z0-9.-]{1,64}:[A-Za-z0-9._/-]{1,120}(?:\\.git)?|jdbc:[A-Za-z0-9:_-]{2,24}(?:@|:/)[^\\s\'"<>\\)\\]}]+)(?=$|[\\s\'"<>\\)\\]}])',
        color: 'blue',
        priority: 104,
        prefilterMask: LINE_MASK.COLON | LINE_MASK.LOWER,
        prefilterAnyMask: LINE_MASK.AT | LINE_MASK.SLASH,
        prefilter: (line) => line.includes('git@') || line.includes('jdbc:')
      }
    ]
  },
  {
    id: 'builtin-ip',
    name: 'IP、端口、CIDR 与 MAC 地址',
    category: 'network',
    sample: '172.16.23.200:8080 / 10.0.0.0/24 / fe80::1 / 00:1a:2b:3c:4d:5e / *:443',
    pattern: '',
    flags: 'g',
    color: 'blue',
    priority: 96,
    prefilterAnyMask: LINE_MASK.THREE_DOTS | LINE_MASK.TWO_COLONS | LINE_MASK.COLON | LINE_MASK.DASH,
    overrideSubRulesColor: true,
    subRules: [
      {
        id: 'builtin-ip-mac',
        pattern:
          '(?<![0-9A-Fa-f:-])[0-9A-Fa-f][0-9A-Fa-f](?:[:-][0-9A-Fa-f][0-9A-Fa-f]){5}(?![0-9A-Fa-f:-])',
        color: 'blue',
        priority: 97,
        prefilterAnyMask: LINE_MASK.TWO_COLONS | LINE_MASK.DASH,
        prefilter: (line) => hasCharAtLeast(line, ':', 5) || hasCharAtLeast(line, '-', 5)
      },
      {
        id: 'builtin-ip-v4',
        pattern:
          '(?<![\\d.])(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)\\.(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)\\.(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)\\.(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)(?::\\d{1,5}|/\\d{1,2})?(?![\\d.])',
        color: 'blue',
        priority: 96,
        prefilterMask: LINE_MASK.THREE_DOTS | LINE_MASK.DIGIT
      },
      {
        id: 'builtin-ip-v6-special',
        pattern:
          '\\[(?=[0-9A-Fa-f:]*:[0-9A-Fa-f:]*:)(?![0-9A-Fa-f:]*:::)[0-9A-Fa-f:]{2,39}(?:%[A-Za-z0-9._-]+)?\\](?::\\d{1,5})?|(?<=\\s|^)::(?::\\d{1,5}|/\\d{1,3}|:\\*)?(?=$|\\s|[,;)])',
        color: 'blue',
        priority: 96,
        prefilterMask: LINE_MASK.TWO_COLONS,
        prefilter: (line) => line.includes('::') || line.includes('[')
      },
      {
        id: 'builtin-ip-v6',
        pattern:
          '(?<![0-9A-Za-z_:])(?=[0-9A-Fa-f:]*:[0-9A-Fa-f:]*:)(?=[0-9A-Fa-f:]*\\d)(?![0-9A-Fa-f:]*:::)(?![0-9A-Fa-f:]*[0-9A-Fa-f]{5})(?!\\d{1,2}:[0-5]\\d:[0-5]\\d(?![0-9A-Fa-f:]))[0-9A-Fa-f:]{3,39}(?:%[A-Za-z0-9._-]+)?(?:/\\d{1,3})?(?![0-9A-Za-z_:])',
        color: 'blue',
        priority: 96,
        prefilterMask: LINE_MASK.TWO_COLONS | LINE_MASK.DIGIT,
        prefilter: (line) => line.includes('::') || hasCharAtLeast(line, ':', 5)
      },
      {
        id: 'builtin-ip-wildcard',
        pattern: '(?<=\\s|^)(?:\\*|0\\.0\\.0\\.0):(?:\\d{1,5}|\\*)(?=$|[\\s,;)\'"])',
        color: 'blue',
        priority: 95,
        prefilterMask: LINE_MASK.COLON,
        prefilter: (line) => line.includes('*:') || line.includes('0.0.0.0:')
      }
    ]
  },
  {
    id: 'builtin-net-iface',
    name: '网卡与交换机接口名',
    category: 'network',
    sample: 'eth0 / ens192 / wg0 / GigabitEthernet0/0/1 / Vlanif100',
    pattern: '',
    flags: 'g',
    color: 'cyan',
    priority: 91,
    prefilterAnyMask: LINE_MASK.ALPHA_DIGIT | LINE_MASK.DASH | LINE_MASK.SPACE,
    overrideSubRulesColor: true,
    subRules: [
      {
        id: 'builtin-net-iface-linux',
        pattern:
          '(?:(?<=\\bdev\\s|\\bin\\s|\\bout\\s|\\biface\\s)lo\\b|\\b(?:lo:\\d{1,2}|(?:eth|ens|eno|em|wlan|bond|team|docker|cni|virbr|tun|tap|wg)\\d+(?:\\.\\d+)?|enp\\d+s\\d+(?:f\\d+)?|wlp\\d+s\\d+(?:f\\d+)?|flannel\\.\\d+|cali[0-9a-f]{4,12}|veth[0-9a-zA-Z_-]{2,16}|br-[0-9a-f]{6,16}))\\b',
        color: 'cyan',
        priority: 91,
        prefilterAnyMask: LINE_MASK.ALPHA_DIGIT | LINE_MASK.DASH | LINE_MASK.SPACE,
        prefilter: (line) => (getNetLineFlags(line) & C_NIC) !== 0
      },
      {
        id: 'builtin-net-iface-switch',
        pattern:
          '\\b(?:GigabitEthernet|Ten-GigabitEthernet|FortyGigE|HundredGigE|FastEthernet|Ethernet|Vlanif|LoopBack|Loopback|Eth-Trunk|Port-channel|GE|XGE|ge-|xe-|et-)\\d+(?:/\\d+(?:/\\d+(?:/\\d+)?)?)?(?:\\.\\d+)?\\b',
        color: 'cyan',
        priority: 91,
        prefilterMask: LINE_MASK.DIGIT,
        prefilterAnyMask: LINE_MASK.ALPHA_DIGIT | LINE_MASK.SLASH,
        prefilter: (line) => (getNetLineFlags(line) & C_SW) !== 0
      }
    ]
  },
  {
    id: 'builtin-http-traffic',
    name: 'HTTP 方法与 1xx-5xx 状态码',
    category: 'network',
    sample: 'GET /api HTTP/1.1 200 | POST /auth 401 | status=502',
    pattern: '',
    flags: 'g',
    color: 'cyan',
    priority: 95,
    prefilterAnyMask: LINE_MASK.SLASH | LINE_MASK.EQ | LINE_MASK.COLON,
    overrideSubRulesColor: false,
    subRules: [
      {
        id: 'builtin-http-method',
        pattern:
          '(?<=^|[\\s"\\[])(?:GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS|CONNECT|TRACE)(?=\\s+/(?:[^\\s"]*)|\\s+HTTP/)',
        color: 'cyan',
        bold: true,
        priority: 95,
        prefilterMask: LINE_MASK.UPPER_PAIR | LINE_MASK.SLASH | LINE_MASK.SPACE
      },
      {
        id: 'builtin-http-status-code',
        pattern: '(?<=HTTP/\\d(?:\\.\\d)?"?\\s+|(?:status|code|http_status)[=:]\\s*)[1-5]\\d{2}\\b',
        color: 'cyan',
        priority: 95,
        prefilterMask: LINE_MASK.DIGIT,
        prefilterAnyMask: LINE_MASK.SLASH | LINE_MASK.EQ | LINE_MASK.COLON,
        prefilter: (line) =>
          line.includes('HTTP/') ||
          line.includes('status=') ||
          line.includes('status:') ||
          line.includes('code=') ||
          line.includes('code:'),
        renderSegments: renderHttpStatusSegments
      }
    ]
  },
  {
    id: 'builtin-net-diag',
    name: '网络排障、DNS 与调试流',
    category: 'network',
    sample: 'icmp_seq=1 ttl=117 time=14.2 ms | 0% packet loss | ;; ANSWER SECTION: | > GET / HTTP/2',
    pattern: '',
    flags: 'g',
    color: 'cyan',
    priority: 83,
    prefilterAnyMask:
      LINE_MASK.EQ |
      LINE_MASK.PERCENT |
      LINE_MASK.COLON |
      LINE_MASK.LT |
      LINE_MASK.GT |
      LINE_MASK.DIGIT |
      LINE_MASK.UPPER,
    overrideSubRulesColor: false,
    subRules: [
      {
        id: 'builtin-net-loss',
        pattern: '(?<=\\s|^)\\d+(?:\\.\\d+)?%\\s+packet loss\\b',
        color: 'green',
        priority: 89,
        prefilterMask: LINE_MASK.DIGIT | LINE_MASK.PERCENT | LINE_MASK.SPACE,
        prefilter: (line) => line.includes('packet loss'),
        renderSegments: renderPacketLossSegments
      },
      {
        id: 'builtin-net-dig',
        pattern:
          '^;;\\s*(?:QUESTION|ANSWER|AUTHORITY|ADDITIONAL)\\s+SECTION:|\\bstatus:\\s*(?:NOERROR|NXDOMAIN|SERVFAIL|REFUSED|FORMERR)\\b|(?<=\\s)IN\\s+(?:A|AAAA|CNAME|MX|TXT|NS|PTR|SRV|SOA|CAA)(?=\\s)',
        color: 'cyan',
        priority: 90,
        prefilterMask: LINE_MASK.UPPER_PAIR | LINE_MASK.SPACE,
        prefilter: (line) =>
          (line.charCodeAt(0) === 59 && line.includes('SECTION:')) ||
          line.includes('status:') ||
          line.includes(' IN '),
        renderSegments: renderDigSegments
      },
      {
        id: 'builtin-net-envoy',
        pattern:
          '(?<=HTTP/\\d(?:\\.\\d)?"\\s+\\d{3}\\s+)(?:UH|UF|UO|NR|URX|NC|DT|DC|LR|UT|RL|UAEX|RLSE|SI|IH|DPE|UPE|UMSDR)\\b',
        color: 'amber',
        priority: 82,
        prefilterMask: LINE_MASK.UPPER_PAIR | LINE_MASK.DQUOTE | LINE_MASK.SLASH | LINE_MASK.DIGIT,
        prefilter: (line) => line.includes('HTTP/') && line.includes('" ')
      },
      {
        id: 'builtin-net-curl',
        pattern:
          '^(?:\\*\\s+(?:Trying|Connected to|ALPN|TLSv1\\.[0-3]|SSL connection|Server certificate:|using HTTP/\\d)|[<>]\\s+(?:(?=(?:GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)\\s+\\S+\\s+HTTP/|HTTP/\\d)|[A-Za-z0-9-]+:(?=\\s|$)))',
        color: 'cyan',
        priority: 81,
        prefilterMask: LINE_MASK.SPACE,
        prefilter: (line) => {
          const c = line.charCodeAt(0)
          return (c === 42 || c === 62 || c === 60) && line.charCodeAt(1) === 32
        },
        renderSegments: renderCurlDiagSegments
      },
      {
        id: 'builtin-net-ping',
        pattern:
          '(?<=\\s)(?:icmp_seq|ttl|time)=[0-9.]+(?:\\s*ms)?|\\brtt min/avg/max/mdev\\b|^\\s*\\d{1,2}\\s+\\*\\s+\\*\\s+\\*\\s*$',
        color: 'cyan',
        priority: 101,
        prefilterMask: LINE_MASK.DIGIT | LINE_MASK.SPACE,
        prefilterAnyMask: LINE_MASK.EQ | LINE_MASK.SLASH,
        prefilter: (line) =>
          line.includes('icmp_seq=') ||
          line.includes('ttl=') ||
          line.includes('time=') ||
          line.includes('rtt min/') ||
          line.includes('* * *')
      }
    ]
  },
  {
    id: 'builtin-cloud-native',
    name: '云原生、编排与镜像摘要',
    category: 'network',
    sample: 'CrashLoopBackOff / Running / Synced / OutOfSync / sha256:9f86d0... / TASK [deploy]',
    pattern: '',
    flags: 'g',
    color: 'purple',
    priority: 87,
    prefilter: (line) => (getNetLineFlags(line) & (C_ERR | C_WARN | C_OK | C_ANSIBLE_PLAN | C_DIGEST | C_APPLY)) !== 0,
    overrideSubRulesColor: false,
    subRules: [
      {
        id: 'builtin-cloud-apply',
        pattern: '\\b[a-z0-9.-]+/[a-z0-9.-]+\\s+(?:created|configured|unchanged)\\b',
        color: 'green',
        priority: 91,
        prefilterMask: LINE_MASK.SLASH | LINE_MASK.SPACE | LINE_MASK.LOWER,
        prefilter: (line) => (getNetLineFlags(line) & C_APPLY) !== 0,
        renderSegments: renderApplySegments
      },
      {
        id: 'builtin-cloud-ansible',
        pattern:
          '(?<=^|\\s)(?:(?:ok|changed|fatal|unreachable|failed|skipping):\\s+\\[[^\\]]{1,64}\\]|(?:PLAY|TASK)\\s+\\[[^\\]]{1,80}\\])|\\bPLAY RECAP\\b|\\bPlan:\\s+\\d+\\s+to add,\\s+\\d+\\s+to change,\\s+\\d+\\s+to destroy\\.',
        color: 'blue',
        priority: 90,
        prefilterAnyMask: LINE_MASK.LBRACKET | LINE_MASK.UPPER_PAIR | LINE_MASK.COLON,
        prefilter: (line) => (getNetLineFlags(line) & C_ANSIBLE_PLAN) !== 0,
        renderSegments: renderAnsibleSegments
      },
      {
        id: 'builtin-cloud-error',
        pattern:
          '\\b(?:CrashLoopBackOff|ImagePullBackOff|ErrImagePull|ErrImageNeverPull|CreateContainerConfigError|OOMKilled|Evicted|NodeLost|NotReady|FailedScheduling|BackOff|Init:Error|Init:CrashLoopBackOff|failed=[1-9]\\d*|unreachable=[1-9]\\d*)\\b|(?<=\\s)Missing(?=\\s|$)',
        color: 'red',
        bold: true,
        priority: 90,
        prefilter: (line) => (getNetLineFlags(line) & C_ERR) !== 0
      },
      {
        id: 'builtin-cloud-warn',
        pattern:
          '\\b(?:ContainerCreating|PodInitializing|Terminating|Pending|pending-install|pending-upgrade|pending-rollback|superseded|uninstalling|Degraded|Throttled|changed=[1-9]\\d*|OutOfSync|Progressing|Suspended)\\b',
        color: 'amber',
        priority: 89,
        prefilter: (line) => (getNetLineFlags(line) & C_WARN) !== 0
      },
      {
        id: 'builtin-cloud-success',
        pattern:
          '\\b(?:Running|Completed|Succeeded|Bound|Deployed|Active|Healthy|ok=[1-9]\\d*|Synced(?:\\s+to HEAD)?)\\b|(?:^|(?<=\\s))Apply complete!|\\bSTATUS:\\s+deployed\\b',
        color: 'green',
        priority: 88,
        prefilter: (line) => (getNetLineFlags(line) & C_OK) !== 0
      },
      {
        id: 'builtin-cloud-digest',
        pattern: '\\bsha256:[0-9a-f]{12,64}\\b',
        color: 'purple',
        priority: 84,
        prefilterMask: LINE_MASK.COLON | LINE_MASK.DIGIT | LINE_MASK.LOWER,
        prefilter: (line) => (getNetLineFlags(line) & C_DIGEST) !== 0
      }
    ]
  },
  {
    id: 'builtin-git-diff',
    name: 'Git 状态与 Diff 补丁',
    category: 'network',
    sample: 'diff --git / @@ -1,3 +1,4 @@ / ## main...origin/main / HEAD -> main / +added / -deleted',
    pattern: '',
    flags: 'g',
    color: 'cyan',
    priority: 95,
    overrideSubRulesColor: false,
    subRules: [
      {
        id: 'builtin-git-diff-meta',
        pattern:
          '^(?:diff --git\\s[^\\r\\n]+|index\\s+[0-9a-f]{7,40}\\.\\.[0-9a-f]{7,40}[^\\r\\n]*|---\\s+(?:a/[^\\r\\n]+|/dev/null)|\\+\\+\\+\\s+(?:b/[^\\r\\n]+|/dev/null)|(?:new|deleted) file mode \\d{6}|rename (?:from|to) [^\\r\\n]+)',
        color: 'blue',
        bold: true,
        priority: 96,
        prefilterMask: LINE_MASK.SPACE | LINE_MASK.LOWER,
        prefilter: (line) => {
          const c = line.charCodeAt(0)
          if (c !== 100 && c !== 105 && c !== 45 && c !== 43 && c !== 110 && c !== 114) return false
          return (
            line.startsWith('diff ') ||
            line.startsWith('index ') ||
            line.startsWith('--- ') ||
            line.startsWith('+++ ') ||
            line.startsWith('new file ') ||
            line.startsWith('deleted file ') ||
            line.startsWith('rename ')
          )
        }
      },
      {
        id: 'builtin-git-branch',
        pattern:
          '^##\\s+(?:No commits yet on \\S+|HEAD \\(no branch\\)|[A-Za-z0-9._/-]+(?:\\.\\.\\.[A-Za-z0-9._/-]+)?(?:\\s+\\[(?:ahead|behind)\\s+\\d+[^\\]]*\\])?)\\s*$',
        color: 'cyan',
        bold: true,
        priority: 109,
        prefilterMask: LINE_MASK.HASH | LINE_MASK.SPACE,
        prefilter: (line) => line.charCodeAt(0) === 35 && line.startsWith('## ')
      },
      {
        id: 'builtin-git-hunk',
        pattern: '^@@\\s+-\\d+(?:,\\d+)?\\s+\\+\\d+(?:,\\d+)?\\s+@@[^\\r\\n]*',
        color: 'cyan',
        bold: true,
        priority: 96,
        prefilterMask: LINE_MASK.AT | LINE_MASK.PLUS | LINE_MASK.DASH,
        prefilter: (line) => line.charCodeAt(0) === 64 && line.startsWith('@@ ')
      },
      {
        id: 'builtin-git-conflict',
        pattern: '^(?:<{7}|={7}|>{7})(?:\\s[^\\r\\n]*|$)|^CONFLICT\\s+\\([^)]+\\):',
        color: 'red',
        bold: true,
        priority: 96,
        prefilterAnyMask: LINE_MASK.LT | LINE_MASK.EQ | LINE_MASK.GT | LINE_MASK.UPPER_PAIR,
        prefilter: (line) => {
          const c = line.charCodeAt(0)
          return (
            (c === 60 || c === 61 || c === 62 || c === 67) &&
            (line.startsWith('<<<<<<<') ||
              line.startsWith('=======') ||
              line.startsWith('>>>>>>>') ||
              line.startsWith('CONFLICT'))
          )
        }
      },
      {
        id: 'builtin-git-ref',
        pattern:
          '(?:^|(?<=\\s))commit\\s+[0-9a-f]{7,40}\\b|\\bHEAD\\s+->\\s+[A-Za-z0-9._/-]+\\b|\\btag:\\s+[A-Za-z0-9._/-]+\\b',
        color: 'purple',
        priority: 95,
        prefilterMask: LINE_MASK.SPACE,
        prefilter: (line) =>
          line.includes('commit ') || line.includes('HEAD ->') || line.includes('tag: ')
      },
      {
        id: 'builtin-git-status-word',
        pattern:
          '^\\s+(?:new file|copied|modified|renamed|deleted|both modified|both added|both deleted):(?=\\s)',
        color: 'amber',
        priority: 95,
        prefilterMask: LINE_MASK.SPACE | LINE_MASK.COLON | LINE_MASK.LOWER,
        prefilter: (line) => line.charCodeAt(0) <= 32,
        renderSegments: renderGitStatusSegments
      },
      {
        id: 'builtin-git-short-status',
        pattern: '^(?:(?:UU|AA|DD|AU|UA|DU|UD|\\?\\?|MM|AM|AD|MD|RM|\\s[MARD]|M\\s)(?=\\s+\\S)|[ADRC](?=\\s+\\S+[/.]\\S*))',
        color: 'amber',
        priority: 95,
        prefilterMask: LINE_MASK.SPACE,
        prefilter: hasGitShortStatusPrefix,
        renderSegments: renderGitShortStatusSegments
      },
      {
        id: 'builtin-git-add',
        pattern: '^\\+(?!\\+)(?!\\s*$)(?![+=*|-]{2,})[^\\r\\n]+',
        color: 'green',
        priority: 95,
        prefilterMask: LINE_MASK.PLUS,
        prefilter: (line) => line.length >= 2 && line.charCodeAt(0) === 43 && line.charCodeAt(1) !== 43
      },
      {
        id: 'builtin-git-del',
        pattern:
          '^-(?!-)(?!\\s*$)(?![-=*+|]{2,})(?!\\s+[\\u4e00-\\u9fa5])(?![A-Za-z0-9]{1,8}(?:,|\\s+--))[^\\r\\n]+',
        color: 'red',
        priority: 95,
        prefilterMask: LINE_MASK.DASH,
        prefilter: (line) => line.length >= 2 && line.charCodeAt(0) === 45 && line.charCodeAt(1) !== 45
      }
    ]
  },
  {
    id: 'builtin-sec-cert',
    name: 'PEM 证书与 SSH 指纹',
    category: 'network',
    sample: '-----BEGIN CERTIFICATE-----\nSHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU',
    pattern: '',
    flags: 'g',
    color: 'yellow',
    priority: 102,
    prefilterAnyMask: LINE_MASK.DASH | LINE_MASK.COLON,
    overrideSubRulesColor: true,
    subRules: [
      {
        id: 'builtin-sec-pem',
        pattern: '^-----(?:BEGIN|END) [A-Z0-9 ]{2,40}-----\\s*$',
        color: 'yellow',
        bold: true,
        priority: 102,
        prefilterMask: LINE_MASK.DASH | LINE_MASK.UPPER_PAIR,
        prefilter: (line) => line.startsWith('-----')
      },
      {
        id: 'builtin-sec-ssh-fp',
        pattern:
          '\\b(?:SHA256:[A-Za-z0-9+/]{43}=?|MD5:[0-9a-fA-F][0-9a-fA-F](?::[0-9a-fA-F][0-9a-fA-F]){15})\\b',
        color: 'purple',
        priority: 102,
        prefilterMask: LINE_MASK.UPPER_PAIR | LINE_MASK.COLON,
        prefilter: (line) => line.includes('SHA256:') || line.includes('MD5:')
      }
    ]
  }
]
