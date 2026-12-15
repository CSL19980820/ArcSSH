import { LINE_MASK } from '../palette'
import type { BuiltinRuleSpec, HighlightStyledSegment } from '../types'

/**
 * 快速判断是否可能含语义版本号（含 `v数字.` 或至少两个 `.`）或 UUID（含 `-`）
 */
function mayContainVersionOrUuid(line: string): boolean {
  if (line.includes('-')) return true
  const firstDot = line.indexOf('.')
  if (firstDot < 0) return false
  return line.includes('v') || line.indexOf('.', firstDot + 1) > firstDot
}

/**
 * 快速判断行内是否存在 `.ext:\d` 特征（至少 1 个 `.` 后接 1-8 位字母后缀及 `:数字`，
 * 彻底排除 `17:05:11.123` 等时间行与 `127.0.0.1:8080`）
 */
function hasColonDigit(line: string): boolean {
  const len = line.length
  let idx = line.indexOf(':')
  while (idx >= 2) {
    const next = line.charCodeAt(idx + 1)
    if (next >= 48 && next <= 57) {
      // 往前倒推 1..9 位查找扩展名边界 '.'（后缀最长 8 字符 [A-Za-z][A-Za-z0-9]{0,7}）
      const minStart = Math.max(0, idx - 9)
      let okExt = true
      for (let j = idx - 1; j >= minStart; j -= 1) {
        const ch = line.charCodeAt(j)
        if (ch === 46) {
          // 要求 '.' 后的首字母为 ASCII 字母 [A-Za-z]
          const firstExt = line.charCodeAt(j + 1)
          if (
            j + 1 < idx &&
            ((firstExt >= 97 && firstExt <= 122) || (firstExt >= 65 && firstExt <= 90))
          ) {
            return true
          }
          break
        }
        const isAlnum =
          (ch >= 97 && ch <= 122) || (ch >= 65 && ch <= 90) || (ch >= 48 && ch <= 57)
        if (!isAlnum) {
          okExt = false
          break
        }
      }
      if (!okExt) {
        // 继续找下一个 ':'
      }
    }
    if (idx + 1 >= len) break
    idx = line.indexOf(':', idx + 1)
  }
  return false
}

// 词首双字母 4-bit 规则映射表：bit0=en-words, bit1=en-phrases, bit2=en-ext, bit3=warn-en
const WORD_HEAD_BIT_WORDS = 1
const WORD_HEAD_BIT_PHRASES = 2
const WORD_HEAD_BIT_EXT = 4
const WORD_HEAD_BIT_WARN = 8
const WORD_HEAD_MAP = new Uint8Array(676)

const registerWordHeadBigrams = (bit: number, pairs: readonly string[]) => {
  for (const p of pairs) {
    const idx = (p.charCodeAt(0) - 97) * 26 + (p.charCodeAt(1) - 97)
    WORD_HEAD_MAP[idx] |= bit
  }
}

registerWordHeadBigrams(WORD_HEAD_BIT_WORDS, [
  'er',
  'fa',
  'cr',
  'al',
  'em',
  'pa',
  'se',
  'ab',
  'ex',
  'tr',
  'oo',
  'un',
  're',
  'de',
  'of'
])
registerWordHeadBigrams(WORD_HEAD_BIT_PHRASES, [
  'pe',
  'ac',
  'co',
  'no',
  're',
  'ca',
  'in',
  'to',
  'br',
  'ou'
])
registerWordHeadBigrams(WORD_HEAD_BIT_EXT, [
  'ad',
  'ho',
  'na',
  'op',
  'se',
  'cr',
  'im',
  'er',
  'ev',
  'st',
  'zo'
])
registerWordHeadBigrams(WORD_HEAD_BIT_WARN, [
  'wa',
  'de',
  'ca',
  'no',
  'ti',
  're',
  'pe',
  'un',
  'th',
  'co',
  'sk',
  'st',
  'mi'
])

let lastHeadLine = ''
let lastHeadBits = 0

/**
 * 单趟 O(N) 计算当前行英语报错/警告词首特征位（4 条规则共享单行引用缓存，零堆分配）
 */
function getWordHeadBits(line: string): number {
  if (line === lastHeadLine) return lastHeadBits
  const len = line.length
  let bits = 0
  let inWord = false

  for (let i = 0; i < len; i += 1) {
    const c = line.charCodeAt(i)
    const lower = c >= 65 && c <= 90 ? c + 32 : c
    const isAlpha = lower >= 97 && lower <= 122
    if (!isAlpha) {
      inWord = false
      continue
    }
    if (inWord) continue
    inWord = true
    if (i + 1 >= len) break
    const c2Raw = line.charCodeAt(i + 1)
    const c2 = c2Raw >= 65 && c2Raw <= 90 ? c2Raw + 32 : c2Raw
    if (c2 < 97 || c2 > 122) continue

    let rawBits = WORD_HEAD_MAP[(lower - 97) * 26 + (c2 - 97)]
    if (rawBits === 0) continue

    // 针对极高频前缀加第 3 字母门控，拦截 INFO/server/status/config/request 等无关词穿透
    const c3Raw = i + 2 < len ? line.charCodeAt(i + 2) : 0
    const c3 = c3Raw >= 65 && c3Raw <= 90 ? c3Raw + 32 : c3Raw
    if (lower === 105 && c2 === 110 && c3 !== 97) {
      // 'in' 仅当 'ina' (inactive) 才允许匹配 phrases
      rawBits &= ~WORD_HEAD_BIT_PHRASES
    } else if (lower === 115 && c2 === 101 && c3 !== 118 && c3 !== 103) {
      // 'se' 仅当 'sev'/'seg' (SEVERE/Segfault/Segmentation)
      rawBits &= ~(WORD_HEAD_BIT_WORDS | WORD_HEAD_BIT_EXT)
    } else if (lower === 115 && c2 === 116 && c3 !== 111 && c3 !== 97) {
      // 'st' 仅当 'sto'/'sta' (stopped/stale)
      rawBits &= ~(WORD_HEAD_BIT_EXT | WORD_HEAD_BIT_WARN)
    } else if (lower === 99 && c2 === 111 && c3 !== 110 && c3 !== 109) {
      // 'co' 仅当 'con'/'com' (Connection/command/conflict)
      rawBits &= ~(WORD_HEAD_BIT_PHRASES | WORD_HEAD_BIT_WARN)
    } else if (lower === 114 && c2 === 101 && c3 !== 102 && c3 !== 116 && c3 !== 99 && c3 !== 97) {
      // 're' 仅当 'ref'/'ret'/'rec'/'rea' (refused/retry/reconnecting/Read-only)
      rawBits &= ~(WORD_HEAD_BIT_WORDS | WORD_HEAD_BIT_PHRASES | WORD_HEAD_BIT_WARN)
    }

    bits |= rawBits
    if (bits === 15) break
  }

  if (len <= 1024) {
    lastHeadLine = line
    lastHeadBits = bits
  }
  return bits
}

/**
 * 快速判断行内是否存在 `=` 或 `:` 后紧跟可选空白及布尔/空值常见首字母，大幅压缩误穿透
 */
function hasKvBoolHint(line: string): boolean {
  for (let i = 0; i < line.length - 1; i += 1) {
    const ch = line.charCodeAt(i)
    if (ch !== 61 && ch !== 58) continue
    let j = i + 1
    let spaces = 0
    while (j < line.length && spaces < 3 && line.charCodeAt(j) === 32) {
      j += 1
      spaces += 1
    }
    if (j >= line.length) break
    const v = line.charCodeAt(j)
    // t(116) f(102) n(110) u(117) y(121) o(111) T(84) F(70) N(78)
    if (
      v === 116 ||
      v === 102 ||
      v === 110 ||
      v === 117 ||
      v === 121 ||
      v === 111 ||
      v === 84 ||
      v === 70 ||
      v === 78
    ) {
      return true
    }
  }
  return false
}

/**
 * 原色占坑渲染器：用于在高优先级拦截否定词与零故障计数，保持终端原色而不触发低优先级误染
 */
function renderPlainUnstyled(match: RegExpExecArray): HighlightStyledSegment[] {
  return [{ text: match[0] }]
}

/**
 * 日志、状态等级与结构化数据格式规则集（category: 'data'）
 */
export const DATA_LOGS_RULES: readonly BuiltinRuleSpec[] = [
  {
    id: 'builtin-comment',
    name: '配置与脚本注释',
    category: 'data',
    sample: '# nginx worker config | // graceful shutdown',
    pattern: '^\\s*(?:#(?:\\s|#|=|-|[^\\x00-\\x7f]|$).*|//.*)|(?<=\\s)(?:#\\s.*|//\\s.*)$',
    flags: 'g',
    color: 'muted',
    priority: 108,
    prefilterAnyMask: LINE_MASK.HASH | LINE_MASK.SLASH,
    prefilter: (s) => s.includes('#') || s.includes('//')
  },
  {
    id: 'builtin-datetime',
    name: '日期、时间与耗时',
    category: 'data',
    sample:
      '2026-12-14T08:46:12+08:00 | 2026年12月14日 08:46:12 | [14/Dec/2026:08:46:12 +0800] | [12345.678901] | 12.5ms',
    pattern: '',
    flags: 'g',
    color: 'cyan',
    priority: 100,
    overrideSubRulesColor: true,
    prefilterMask: LINE_MASK.DIGIT,
    subRules: [
      {
        id: 'builtin-datetime-iso',
        pattern:
          '(?<!\\d)\\d{4}[-/.]\\d{2}[-/.]\\d{2}(?:[T\\s]\\d{2}:\\d{2}(?::\\d{2}(?:[.,]\\d{1,6})?)?(?:Z|[+-]\\d{2}:?\\d{2})?)?(?!\\d)',
        color: 'cyan',
        priority: 100,
        prefilterMask: LINE_MASK.FOUR_DIGITS,
        prefilterAnyMask: LINE_MASK.DASH | LINE_MASK.SLASH | LINE_MASK.DOT
      },
      {
        id: 'builtin-datetime-nginx-rfc',
        pattern:
          '(?<=\\[)\\d{2}/[A-Za-z]{3}/\\d{4}:\\d{2}:\\d{2}:\\d{2}\\s+[+-]\\d{4}(?=\\])|\\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),?\\s+\\d{1,2}\\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\\s+\\d{4}\\s+\\d{2}:\\d{2}:\\d{2}(?:\\s+[+-]\\d{4}|\\s+[A-Z]{2,5})?',
        color: 'cyan',
        priority: 100,
        prefilterMask:
          LINE_MASK.FOUR_DIGITS | LINE_MASK.TWO_COLONS | LINE_MASK.UPPER | LINE_MASK.LOWER,
        prefilterAnyMask: LINE_MASK.SLASH | LINE_MASK.SPACE
      },
      {
        id: 'builtin-datetime-syslog',
        pattern:
          '\\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\\s+\\d{1,2}\\s+\\d{2}:\\d{2}:\\d{2}(?:\\s+[A-Z]{2,5})?\\s+\\d{4}\\b|\\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\\s+\\d{1,2}\\s+\\d{2}:\\d{2}(?::\\d{2})?\\b',
        color: 'cyan',
        priority: 100,
        prefilterMask:
          LINE_MASK.DIGIT | LINE_MASK.COLON | LINE_MASK.UPPER | LINE_MASK.LOWER | LINE_MASK.SPACE
      },
      {
        id: 'builtin-datetime-zh',
        pattern:
          '(?<!\\d)\\d{4}年\\d{1,2}月\\d{1,2}日(?:\\s+\\d{2}:\\d{2}(?::\\d{2})?)?|\\b\\d+(?:\\.\\d+)?\\s*(?:天|小时|分钟|毫秒|微秒|纳秒|秒)',
        color: 'cyan',
        priority: 100,
        prefilterMask: LINE_MASK.DIGIT | LINE_MASK.CJK
      },
      {
        id: 'builtin-datetime-dmesg',
        pattern: '(?<=^|\\s)\\[\\s*\\d{1,7}\\.\\d{6}\\](?=\\s)',
        color: 'cyan',
        priority: 100,
        prefilterMask: LINE_MASK.DIGIT | LINE_MASK.LBRACKET | LINE_MASK.RBRACKET | LINE_MASK.DOT
      },
      {
        id: 'builtin-datetime-duration',
        pattern:
          '(?<![0-9A-Za-z:./])\\d{1,4}:[0-5]\\d(?::[0-5]\\d)?(?:\\.\\d{1,6})?(?![0-9A-Za-z:])|\\b\\d+(?:\\.\\d+)?\\s*(?:days?|hrs?|hours?|mins?|minutes?|secs?|seconds?|ms|us|ns|µs)\\b',
        color: 'cyan',
        priority: 100,
        prefilterMask: LINE_MASK.DIGIT,
        prefilterAnyMask: LINE_MASK.COLON | LINE_MASK.LOWER,
        prefilter: (s) =>
          s.includes(':') ||
          s.includes('s') ||
          s.includes('min') ||
          s.includes('hr') ||
          s.includes('day')
      }
    ]
  },
  {
    id: 'builtin-path',
    name: '文件路径、挂载点与行列',
    category: 'data',
    sample:
      '/etc/nginx/gateway.conf | C:\\Users\\ops\\app.log | \\\\filesrv\\logs\\app.log | src/main.ts:42:5',
    pattern: '',
    flags: 'g',
    color: 'yellow',
    priority: 90,
    overrideSubRulesColor: true,
    prefilterAnyMask: LINE_MASK.SLASH | LINE_MASK.BACKSLASH | LINE_MASK.COLON,
    subRules: [
      {
        id: 'builtin-path-unix',
        pattern:
          '(?:(?<=^)|(?<=[\\s"\'(=:,\\[`]))(?:~|\\.\\.?|)/[A-Za-z0-9._@+-][A-Za-z0-9._@+/-]{0,200}(?=$|[\\s"\')\\],;:])|(?<=%\\s)/(?=$|\\s)|(?<=\\s)/(?=$)',
        color: 'yellow',
        priority: 90,
        prefilterMask: LINE_MASK.SLASH
      },
      {
        id: 'builtin-path-win',
        pattern:
          '(?<![A-Za-z0-9_])[A-Za-z]:\\\\[^\\s"\'<>|*?]{1,200}|(?<=^|[\\s"\'(=:,\\[])\\\\\\\\[A-Za-z0-9._-]{1,64}\\\\[^\\s"\'<>|*?]{1,180}',
        color: 'yellow',
        priority: 90,
        prefilterMask: LINE_MASK.BACKSLASH
      },
      {
        id: 'builtin-path-rel',
        pattern:
          '(?:(?<=^)|(?<=[\\s"\'(=:,\\[`]))(?!HTTP/\\d)[A-Za-z0-9._-]+/[A-Za-z0-9._/-]*\\.[A-Za-z][A-Za-z0-9]{0,7}(?::\\d{1,7}(?::\\d{1,5})?)?(?=$|[\\s"\')\\],;:])',
        color: 'yellow',
        priority: 90,
        prefilterMask: LINE_MASK.SLASH | LINE_MASK.DOT,
        prefilterAnyMask: LINE_MASK.LOWER | LINE_MASK.UPPER
      },
      {
        id: 'builtin-path-source-loc',
        pattern:
          '(?<=^|[\\s"\'(=:,\\[`])[A-Za-z0-9._-]{1,64}\\.[A-Za-z][A-Za-z0-9]{0,7}:\\d{1,7}(?::\\d{1,5})?(?=$|[\\s"\')\\],;:])',
        color: 'yellow',
        priority: 90,
        prefilterMask: LINE_MASK.COLON | LINE_MASK.DOT | LINE_MASK.DIGIT,
        prefilterAnyMask: LINE_MASK.LOWER | LINE_MASK.UPPER,
        prefilter: hasColonDigit
      }
    ]
  },
  {
    id: 'builtin-error',
    name: '中英文错误与高危故障',
    category: 'data',
    sample: 'ERROR | Connection refused | OOMKilled | [严重] 数据库连接超时失败 | 内存溢出',
    pattern: '',
    flags: 'g',
    color: 'red',
    priority: 86,
    overrideSubRulesColor: true,
    prefilterAnyMask: LINE_MASK.UPPER | LINE_MASK.LOWER | LINE_MASK.CJK,
    subRules: [
      {
        id: 'builtin-error-zero-guard',
        pattern:
          '\\b0\\s+(?:stopped|zombie|failed|errors?|unreachable|dropped|lost)\\b|\\b(?:failed|unreachable|errors?)=0\\b',
        flags: 'gi',
        color: 'muted',
        priority: 88,
        prefilterMask: LINE_MASK.DIGIT,
        prefilterAnyMask: LINE_MASK.SPACE | LINE_MASK.EQ,
        prefilter: (s) => s.includes('0'),
        renderSegments: renderPlainUnstyled
      },
      {
        id: 'builtin-error-zh-guard',
        pattern: '(?:无|零|未|没有|非)(?:异常|报错|错误|失败|崩溃|严重|致命|拒绝)',
        flags: 'g',
        color: 'muted',
        priority: 88,
        prefilterMask: LINE_MASK.CJK,
        renderSegments: renderPlainUnstyled
      },
      {
        id: 'builtin-error-oom-killer',
        pattern:
          '\\binvoked oom-killer:|\\bOut of memory:\\s+Killed process\\s+\\d+\\s+\\([^)\\r\\n]{1,48}\\)|\\boom_reaper:\\s+reaped process\\s+\\d+',
        flags: 'g',
        color: 'red',
        priority: 90,
        bold: true,
        prefilterMask: LINE_MASK.LOWER | LINE_MASK.COLON,
        prefilter: (s) => s.includes('oom') || s.includes('Killed process')
      },
      {
        id: 'builtin-error-en-words',
        pattern:
          '(?<![A-Za-z0-9_-])(?:ERROR|ERR|FATAL|CRITICAL|CRIT|ALERT|EMERG|PANIC|SEVERE|FAILED|FAIL|FAILURE|CRASH|CRASHED|ABORT|ABORTED|Exception|Traceback|Segfault|OOM|OOMKilled|Unhealthy|refused|denied|offline)(?![A-Za-z0-9_-])',
        flags: 'gi',
        color: 'red',
        priority: 86,
        prefilterAnyMask: LINE_MASK.UPPER | LINE_MASK.LOWER,
        prefilter: (s) => (getWordHeadBits(s) & WORD_HEAD_BIT_WORDS) !== 0
      },
      {
        id: 'builtin-error-en-phrases',
        pattern:
          'Permission denied|Access denied|Connection refused|Connection reset|No such file or directory|command not found|No space left on device|Read-only file system|Cannot allocate memory|inactive\\s+\\(dead\\)|Too many open files|Broken pipe|Out of memory',
        flags: 'gi',
        color: 'red',
        priority: 86,
        prefilterMask: LINE_MASK.SPACE,
        prefilterAnyMask: LINE_MASK.UPPER | LINE_MASK.LOWER,
        prefilter: (s) => (getWordHeadBits(s) & WORD_HEAD_BIT_PHRASES) !== 0
      },
      {
        id: 'builtin-error-en-ext',
        pattern:
          'Address already in use|Host unreachable|Name or service not known|Operation not permitted|Segmentation fault|(?<![A-Za-z0-9_-])(?:CrashLoopBackOff|ImagePullBackOff|ErrImagePull|Evicted|(?<!0 )stopped|(?<!0 )zombie)(?![A-Za-z0-9_-])',
        flags: 'gi',
        color: 'red',
        priority: 86,
        prefilterAnyMask: LINE_MASK.UPPER | LINE_MASK.LOWER,
        prefilter: (s) => (getWordHeadBits(s) & WORD_HEAD_BIT_EXT) !== 0
      },
      {
        id: 'builtin-error-zh',
        pattern:
          '(?<!无|零|未|没有|不|非|0|0个|未发生|未出现)(?:严重错误|致命错误|系统崩溃|内存溢出|磁盘已满|连接被拒绝|连接超时|无法连接|不可达|拒绝访问|权限不足|无响应|超时失败|死锁|严重|致命|报错|异常|失败|拒绝|崩溃|宕机|丢包)',
        flags: 'g',
        color: 'red',
        priority: 86,
        prefilterMask: LINE_MASK.CJK
      }
    ]
  },
  {
    id: 'builtin-warn',
    name: '中英文警告、超时与降级',
    category: 'data',
    sample: 'WARN | timeout | retry | degraded | [告警] 响应缓慢，正在重试降级',
    pattern: '',
    flags: 'g',
    color: 'amber',
    priority: 82,
    overrideSubRulesColor: true,
    prefilterAnyMask: LINE_MASK.UPPER | LINE_MASK.LOWER | LINE_MASK.CJK,
    subRules: [
      {
        id: 'builtin-warn-neg-guard',
        pattern: '(?:无|零|未|没有|不|非)(?:警告|告警|超时|降级|缓慢|阻塞|积压|重试|限流)',
        flags: 'g',
        color: 'muted',
        priority: 84,
        prefilterMask: LINE_MASK.CJK,
        renderSegments: renderPlainUnstyled
      },
      {
        id: 'builtin-warn-en',
        pattern:
          '(?<![A-Za-z0-9_-])(?:WARNING|WARN|DEPRECATED|CAUTION|NOTICE|timeout|timed out|retry|retrying|pending|degraded|unstable|throttled|conflict|skipped|stale|reconnecting|missing|unknown|not found)(?![A-Za-z0-9_-])',
        flags: 'gi',
        color: 'amber',
        priority: 82,
        prefilterAnyMask: LINE_MASK.UPPER | LINE_MASK.LOWER,
        prefilter: (s) => (getWordHeadBits(s) & WORD_HEAD_BIT_WARN) !== 0
      },
      {
        id: 'builtin-warn-zh',
        pattern:
          '(?<!无|零|未|没有|不|非)(?:警告|告警|重试中|正在重试|重试|降级|缓慢|高延迟|阻塞|积压|即将过期|已弃用|限流|超限|超时)',
        flags: 'g',
        color: 'amber',
        priority: 82,
        prefilterMask: LINE_MASK.CJK
      }
    ]
  },
  {
    id: 'builtin-success',
    name: '中英文成功、运行与健康态',
    category: 'data',
    sample: 'OK | active (running) | PASSED | [正常] 服务已启动，运行中，已连接，健康检查通过',
    pattern: '',
    flags: 'g',
    color: 'green',
    priority: 78,
    overrideSubRulesColor: true,
    prefilterAnyMask: LINE_MASK.UPPER | LINE_MASK.LOWER | LINE_MASK.CJK,
    subRules: [
      {
        id: 'builtin-success-neg-guard',
        pattern:
          '(?:未曾|没有|未|不|非|无)(?:成功|正常运行|正常|已启动|启动|运行中|已连接|连接|健康|已通过|通过|已就绪|就绪|已完成|已启用|已挂载|已同步|在线)',
        color: 'muted',
        priority: 80,
        prefilterMask: LINE_MASK.CJK,
        renderSegments: renderPlainUnstyled
      },
      {
        id: 'builtin-success-en-upper',
        pattern:
          '(?<![A-Za-z0-9_-])(?:SUCCESS|SUCCEEDED|SUCCESSFUL|COMPLETED|RUNNING|READY|STARTED|HEALTHY|CONNECTED|ESTABLISHED|ESTAB|LISTENING|LISTEN|ONLINE|ENABLED|LOADED|MOUNTED|PASSED|VERIFIED|ACCEPTED|ALLOWED|OK)(?![A-Za-z0-9_-])',
        color: 'green',
        priority: 78,
        prefilterMask: LINE_MASK.UPPER_PAIR
      },
      {
        id: 'builtin-success-en-ctx',
        pattern: 'active\\s+\\((?:running|exited)\\)|(?<=\\s)[Uu]p(?=\\s+\\d)',
        color: 'green',
        priority: 78,
        prefilterMask: LINE_MASK.SPACE | LINE_MASK.LOWER,
        prefilterAnyMask: LINE_MASK.LPAREN | LINE_MASK.DIGIT,
        prefilter: (s) => s.includes('active') || s.includes('up ') || s.includes('Up ')
      },
      {
        id: 'builtin-success-en-lower',
        pattern:
          '(?<![A-Za-z0-9_-])(?:running|healthy|connected|listening|established|succeeded|completed|passed|enabled)(?![A-Za-z0-9_-])',
        color: 'green',
        priority: 78,
        prefilterMask: LINE_MASK.LOWER,
        prefilter: (s) => s.includes('ed') || s.includes('ing') || s.includes('thy')
      },
      {
        id: 'builtin-success-zh',
        pattern:
          '(?<!未|不|非|无|没有|未曾)(?:正常运行|健康检查通过|已启动|运行中|已连接|已通过|通过测试|已就绪|已完成|已启用|已挂载|已同步|成功|正常|健康|通过|就绪|在线)',
        color: 'green',
        priority: 78,
        prefilterMask: LINE_MASK.CJK
      }
    ]
  },
  {
    id: 'builtin-log-level',
    name: '信息与调试日志级别',
    category: 'data',
    sample: 'INFO [gateway] | DEBUG trace_id=9f8a | TRACE | VERBOSE | 【信息】 【调试】',
    pattern: '',
    flags: 'g',
    color: 'blue',
    priority: 84,
    prefilterAnyMask: LINE_MASK.UPPER_PAIR | LINE_MASK.CJK,
    subRules: [
      {
        id: 'builtin-log-info',
        pattern: '\\bINFO\\b|【信息】|\\[信息\\]',
        color: 'blue',
        priority: 84,
        prefilterAnyMask: LINE_MASK.UPPER_PAIR | LINE_MASK.CJK,
        prefilter: (s) => s.includes('INFO') || s.includes('信息')
      },
      {
        id: 'builtin-log-debug',
        pattern: '\\b(?:DEBUG|TRACE|VERBOSE)\\b|【(?:调试|跟踪|追踪)】|\\[(?:调试|跟踪|追踪)\\]',
        color: 'muted',
        priority: 84,
        dim: true,
        prefilterAnyMask: LINE_MASK.UPPER_PAIR | LINE_MASK.CJK,
        prefilter: (s) =>
          (s.includes('E') &&
            (s.includes('DEBUG') || s.includes('TRACE') || s.includes('VERBOSE'))) ||
          s.includes('调试') ||
          s.includes('跟踪') ||
          s.includes('追踪')
      }
    ]
  },
  {
    id: 'builtin-version-http',
    name: 'HTTP 状态、版本与 UUID',
    category: 'data',
    sample: 'v2.4.1 | 1.18.0-rc.1 | HTTP/1.1 502 | 550e8400-e29b-41d4-a716-446655440000',
    pattern:
      '\\bv\\d+\\.\\d+(?:\\.\\d+)?(?:[-+][A-Za-z0-9._-]+)?\\b|(?<![.\\d])\\b\\d+\\.\\d+\\.\\d+(?:[-+][A-Za-z0-9._-]+)?\\b(?![.\\d])|\\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\\b',
    flags: 'g',
    color: 'purple',
    priority: 74,
    groupPrefilterMask: LINE_MASK.DIGIT,
    prefilterMask: LINE_MASK.DIGIT,
    prefilterAnyMask: LINE_MASK.DOT | LINE_MASK.DASH,
    prefilter: mayContainVersionOrUuid,
    subRules: [
      {
        id: 'builtin-http-5xx',
        pattern:
          '\\bHTTP/\\d(?:\\.\\d)?"?\\s+5\\d{2}\\b|\\b(?:[Ss]tatus|http_status|status_code|code)[=:]\\s*5\\d{2}\\b(?!\\.\\s+DB::)',
        color: 'red',
        priority: 94,
        prefilterMask: LINE_MASK.DIGIT,
        prefilterAnyMask: LINE_MASK.SLASH | LINE_MASK.EQ | LINE_MASK.COLON,
        prefilter: (s) =>
          s.includes('5') &&
          (s.includes('HTTP/') || s.includes('status') || s.includes('Status') || s.includes('code'))
      },
      {
        id: 'builtin-http-4xx',
        pattern:
          '\\bHTTP/\\d(?:\\.\\d)?"?\\s+4\\d{2}\\b|\\b(?:[Ss]tatus|http_status|status_code|code)[=:]\\s*4\\d{2}\\b(?!\\.\\s+DB::)',
        color: 'amber',
        priority: 94,
        prefilterMask: LINE_MASK.DIGIT,
        prefilterAnyMask: LINE_MASK.SLASH | LINE_MASK.EQ | LINE_MASK.COLON,
        prefilter: (s) =>
          s.includes('4') &&
          (s.includes('HTTP/') || s.includes('status') || s.includes('Status') || s.includes('code'))
      },
      {
        id: 'builtin-http-ok',
        pattern:
          '\\bHTTP/\\d(?:\\.\\d)?"?\\s+[23]\\d{2}\\b|\\b(?:[Ss]tatus|http_status|status_code|code)[=:]\\s*[23]\\d{2}\\b(?!\\.\\s+DB::)',
        color: 'green',
        priority: 94,
        prefilterMask: LINE_MASK.DIGIT,
        prefilterAnyMask: LINE_MASK.SLASH | LINE_MASK.EQ | LINE_MASK.COLON,
        prefilter: (s) =>
          (s.includes('2') || s.includes('3')) &&
          (s.includes('HTTP/') || s.includes('status') || s.includes('Status') || s.includes('code'))
      }
    ]
  },
  {
    id: 'builtin-data-section',
    name: 'INI / TOML 区块头',
    category: 'data',
    sample: '[Unit] | [Service] | [mysqld] | [tool.poetry]',
    pattern:
      '^\\s*\\[(?!(?:INFO|WARN|WARNING|ERROR|DEBUG|TRACE|FATAL|OK|FAIL|FAILED|DONE|CACHED|DM8|internal|running)\\b)[A-Za-z0-9_.-]+(?:\\s[A-Za-z0-9_.-]+)?\\](?=\\s*(?:#.*|;.*)?$)',
    flags: 'g',
    color: 'purple',
    priority: 92,
    bold: true,
    prefilterMask: LINE_MASK.LBRACKET | LINE_MASK.RBRACKET
  },
  {
    id: 'builtin-data-kv',
    name: 'JSON 与 YAML 键名',
    category: 'data',
    sample: '"service_name": "gateway", server_port: 8080, spring.profiles.active: prod',
    pattern: '',
    flags: 'g',
    color: 'cyan',
    priority: 71,
    prefilterMask: LINE_MASK.COLON,
    subRules: [
      {
        id: 'builtin-data-json-key',
        pattern: '"[A-Za-z0-9_.$@-]{1,48}"(?=\\s*:)',
        color: 'cyan',
        priority: 71,
        prefilterMask: LINE_MASK.DQUOTE | LINE_MASK.COLON
      },
      {
        id: 'builtin-data-yaml-key',
        pattern:
          '(?<=^[ \\t]*(?:-\\s+)?)(?!(?:http|https|ftp|ssh|tcp|udp|ps|PS|note|Note|NOTE|tip|Tip|tips|Tips|example|Example|summary|Summary|free|todo|TODO|re|Re)\\b)[A-Za-z_][A-Za-z0-9_.-]{0,40}:(?=\\s|$)',
        color: 'blue',
        priority: 69,
        prefilterMask: LINE_MASK.COLON,
        prefilterAnyMask: LINE_MASK.LOWER | LINE_MASK.UPPER | LINE_MASK.UNDERSCORE
      }
    ]
  },
  {
    id: 'builtin-data-envvar',
    name: '环境变量占位符',
    category: 'data',
    sample: '$HOME ${JAVA_HOME} %SystemRoot% $PATH',
    pattern:
      '\\$\\{[A-Za-z_][A-Za-z0-9_]{0,48}\\}|(?<![A-Za-z0-9_\\\\])\\$[A-Za-z_][A-Za-z0-9_]{1,48}\\b|(?<![A-Za-z0-9_])%[A-Za-z_][A-Za-z0-9_]{1,48}%(?![A-Za-z0-9_])',
    flags: 'g',
    color: 'cyan',
    priority: 73,
    prefilterAnyMask: LINE_MASK.DOLLAR | LINE_MASK.PERCENT
  },
  {
    id: 'builtin-data-xml',
    name: 'XML / HTML 标签',
    category: 'data',
    sample: '<dependency> <div class="card"> <input type="text"/> </div>',
    pattern:
      '(?<![A-Za-z0-9_:])(?:</[A-Za-z][A-Za-z0-9:._-]{0,36}>|<[A-Za-z][A-Za-z0-9:._-]{0,36}\\s+[A-Za-z_:][A-Za-z0-9_.:-]{0,32}=[^>\\r\\n]{1,96}/?>|<[A-Za-z][A-Za-z0-9:._-]{0,36}/>|(?<=^\\s*)<[A-Za-z][A-Za-z0-9:._-]{0,36}>)',
    flags: 'g',
    color: 'blue',
    priority: 64,
    prefilterMask: LINE_MASK.LT | LINE_MASK.GT
  },
  {
    id: 'builtin-data-bool-null',
    name: '安全语境布尔与空值',
    category: 'data',
    sample: 'enabled=true, "debug": false, "timeout": null, retry: yes',
    pattern:
      '(?<=[=:]\\s{0,3})(?:true|false|null|nil|none|undefined|yes|no|on|off|TRUE|FALSE|NULL|None)(?=$|[\\s,;)}\\]])',
    flags: 'g',
    color: 'amber',
    priority: 60,
    prefilterAnyMask: LINE_MASK.EQ | LINE_MASK.COLON,
    prefilter: hasKvBoolHint
  },
  {
    id: 'builtin-string',
    name: '引号字符串',
    category: 'data',
    sample: "'/home/qizhi/workdir' | \"application/json\"",
    pattern: '(?<![A-Za-z0-9_])(?:\'[^\'\r\n]{1,120}\'|"[^"\r\n]{1,120}")',
    flags: 'g',
    color: 'green',
    priority: 58,
    prefilterAnyMask: LINE_MASK.SQUOTE | LINE_MASK.DQUOTE
  },
  {
    id: 'builtin-number',
    name: '数值、科学计数与十六进制',
    category: 'data',
    sample: '4325 | 0xff00 | 3.14159 | 1.5e-8',
    pattern:
      '(?<![A-Za-z0-9_./:%-])(?:0[xX][0-9a-fA-F]{1,16}|\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?)(?![A-Za-z0-9_./:%-])',
    flags: 'g',
    color: 'purple',
    priority: 52,
    prefilterMask: LINE_MASK.DIGIT
  }
]
