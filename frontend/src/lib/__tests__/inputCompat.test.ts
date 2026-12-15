import { describe, expect, it } from 'vitest'
import {
  detectInputCompatIssues,
  isPlainScannableInput,
  isSubprogramOrPagerPrompt,
  resolveWslDistroFromSession
} from '@/lib/inputCompat'

describe('Input compatibility guard', () => {
  it('detects unquoted fullwidth spaces, Chinese dashes, and smart quotes with code points', () => {
    const raw = 'ls\u3000\u2014l \u201c/var/log\u201d \u2018test\u2019'
    const res = detectInputCompatIssues(raw)

    expect(res.hasIssues).toBe(true)
    expect(res.fixedText).toBe('ls -l "/var/log" \'test\'')
    expect(res.issues).toHaveLength(6)

    expect(res.issues[0]).toMatchObject({
      original: '\u3000',
      replacement: ' ',
      codePoint: 0x3000,
      codePointHex: 'U+3000',
      labelZh: '全角空格',
      labelEn: 'Fullwidth Space'
    })
    expect(res.issues[1]).toMatchObject({
      original: '\u2014',
      replacement: '-',
      codePoint: 0x2014,
      codePointHex: 'U+2014'
    })
    expect(res.issues[2]).toMatchObject({
      original: '\u201c',
      replacement: '"',
      codePointHex: 'U+201C'
    })
  })

  it('allows fullwidth punctuation and Chinese text inside single quotes, double quotes, escapes, and comments', () => {
    const singleQuoted = "echo '\u201c中文提示\u201d\u3000\u2014\u2014完成'"
    expect(detectInputCompatIssues(singleQuoted).hasIssues).toBe(false)

    const doubleQuoted = 'grep "\u2018告警\u2019\u3000日志" app.log'
    expect(detectInputCompatIssues(doubleQuoted).hasIssues).toBe(false)

    const escaped = 'echo foo\\\u3000bar\\\u2014baz'
    expect(detectInputCompatIssues(escaped).hasIssues).toBe(false)

    const commented = 'ls -la # \u201c中文注释\u201d\u3000说明'
    expect(detectInputCompatIssues(commented).hasIssues).toBe(false)
  })

  it('only flags unquoted issues in mixed commands and respects prefix quote state', () => {
    const mixed = 'grep\u3000"\u201c正常中文\u201d\u3000内容" /var/log/app.log'
    const mixedRes = detectInputCompatIssues(mixed)
    expect(mixedRes.hasIssues).toBe(true)
    expect(mixedRes.issues).toHaveLength(1)
    expect(mixedRes.issues[0].codePointHex).toBe('U+3000')
    expect(mixedRes.fixedText).toBe('grep "\u201c正常中文\u201d\u3000内容" /var/log/app.log')

    // When cursor is already inside an open double quote from prefixBeforeCursor
    const resumed = detectInputCompatIssues('\u201c中文\u201d\u3000"', 'echo "前缀 ')
    expect(resumed.hasIssues).toBe(false)

    // After quote closes in new text, trailing unquoted fullwidth space is still flagged
    const resumedThenClosed = detectInputCompatIssues('内容"\u3000', 'echo "')
    expect(resumedThenClosed.hasIssues).toBe(true)
    expect(resumedThenClosed.fixedText).toBe('内容" ')
  })

  it('validates scannable inputs, subprogram prompts, and WSL session resolution', () => {
    expect(isPlainScannableInput('ls -la')).toBe(true)
    expect(isPlainScannableInput('\x1b[A')).toBe(false)
    expect(isPlainScannableInput('\x03')).toBe(false)
    expect(isPlainScannableInput('\t')).toBe(true)

    expect(isSubprogramOrPagerPrompt('mysql> ')).toBe(true)
    expect(isSubprogramOrPagerPrompt('-- More --')).toBe(true)
    expect(isSubprogramOrPagerPrompt("root@10.0.0.1's password: ")).toBe(true)
    expect(isSubprogramOrPagerPrompt("Enter passphrase for key '/root/.ssh/id_rsa': ")).toBe(true)
    expect(isSubprogramOrPagerPrompt('[sudo]: ')).toBe(true)
    expect(isSubprogramOrPagerPrompt('root@prod:~# ')).toBe(false)

    expect(
      resolveWslDistroFromSession({
        sessionId: 's1',
        hostId: 'local:wsl:Ubuntu-22.04',
        hostName: 'WSL: Ubuntu-22.04',
        host: 'localhost',
        port: 0,
        username: 'user',
        status: 'connected',
        error: '',
        osName: 'Ubuntu',
        osVersion: '22.04',
        initialCwd: '/home/user',
        isLocal: true,
        localShell: 'wsl:Ubuntu-22.04',
        shells: [],
        wsBaseUrl: '',
        wsToken: ''
      })
    ).toEqual({ isWsl: true, distro: 'Ubuntu-22.04' })
  })
})
