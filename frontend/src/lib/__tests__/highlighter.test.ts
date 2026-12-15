import { beforeEach, describe, expect, it, vi } from 'vitest'
import '@/lib/highlighter'
import {
  addTempHighlightRule,
  clearTempHighlightRules,
  createPreviewHighlighter,
  getTempHighlightRules,
  makeTempHighlightScope,
  removeTempHighlightRule,
  subscribeTempHighlights,
  TerminalSemanticHighlighter,
  validateHighlightPattern
} from '@/lib/highlighter/engine'

describe('Highlighter ReDoS guard, temp rules, and matching', () => {
  const scope = makeTempHighlightScope('host-test-1', 'sess-1')

  beforeEach(() => {
    clearTempHighlightRules(scope)
  })

  it('rejects empty, invalid, oversized, and ReDoS-prone nested quantifier patterns', () => {
    expect(validateHighlightPattern('').valid).toBe(false)
    expect(validateHighlightPattern('   ').valid).toBe(false)
    expect(validateHighlightPattern('[unclosed').valid).toBe(false)
    expect(validateHighlightPattern('a'.repeat(257)).valid).toBe(false)

    expect(validateHighlightPattern('(a+)+').valid).toBe(false)
    expect(validateHighlightPattern('(\\w+)*').valid).toBe(false)
    expect(validateHighlightPattern('(a|aa)+').valid).toBe(false)
    expect(validateHighlightPattern('.*.*').valid).toBe(false)
    expect(validateHighlightPattern('.+.+').valid).toBe(false)

    expect(validateHighlightPattern('\\bERROR\\b').valid).toBe(true)
    expect(validateHighlightPattern('10\\.\\d+\\.\\d+\\.\\d+').valid).toBe(true)
    expect(validateHighlightPattern('[A-Z]{2,8}-\\d+').valid).toBe(true)
  })

  it('manages temporary highlight rules and notifies subscribers on add/remove/clear', () => {
    const listener = vi.fn()
    const unsubscribe = subscribeTempHighlights(listener)

    const emptyRes = addTempHighlightRule(scope, '   ')
    expect(emptyRes.ok).toBe(false)

    const redosRes = addTempHighlightRule(scope, '(x+)+', 'red', true)
    expect(redosRes.ok).toBe(false)

    // Non-regex keyword escapes metacharacters cleanly
    const literalRes = addTempHighlightRule(scope, '127.0.0.1 [ERR]', 'amber', false)
    expect(literalRes.ok).toBe(true)
    if (literalRes.ok) {
      expect(literalRes.rule.pattern).toBe('127\\.0\\.0\\.1 \\[ERR\\]')
      expect(getTempHighlightRules(scope)).toHaveLength(1)
      expect(listener).toHaveBeenCalledTimes(1)
      expect(listener).toHaveBeenLastCalledWith(scope)

      removeTempHighlightRule(scope, literalRes.rule.id)
      expect(getTempHighlightRules(scope)).toHaveLength(0)
      expect(listener).toHaveBeenCalledTimes(2)
    }

    addTempHighlightRule(scope, 'TRACE_\\d+', 'cyan', true)
    expect(getTempHighlightRules(scope)).toHaveLength(1)
    clearTempHighlightRules(scope)
    expect(getTempHighlightRules(scope)).toHaveLength(0)
    expect(listener).toHaveBeenCalledTimes(4)

    unsubscribe()
    addTempHighlightRule(scope, 'AFTER_UNSUB', 'green', false)
    expect(listener).toHaveBeenCalledTimes(4)
  })

  it('highlights regex matches in preview and terminal stream while respecting alt screen', () => {
    const preview = createPreviewHighlighter(
      'dark',
      [
        {
          id: 'custom-ticket',
          name: 'Ticket',
          pattern: 'OPS-\\d+',
          color: 'red',
          enabled: true
        }
      ],
      undefined,
      { pattern: 'OPS-999', color: 'cyan' }
    )

    const res = preview.highlightLine('Deploy OPS-999 and OPS-123 done')
    expect(res.draftHits).toBe(1)
    expect(res.segments.some((s) => s.text === 'OPS-999' && s.isDraft === true)).toBe(true)
    expect(res.segments.some((s) => s.text === 'OPS-123' && s.tone === 'red')).toBe(true)

    const hl = new TerminalSemanticHighlighter('dark', [
      {
        id: 'custom-tag',
        name: 'Tag',
        pattern: 'DEPLOY_OK',
        color: 'green',
        enabled: true
      }
    ])
    const highlighted = hl.highlightString('status: DEPLOY_OK')
    expect(highlighted).toContain('DEPLOY_OK')
    expect(highlighted).toContain('\x1b[')

    // Alternate screen mode bypasses highlighting without rewriting content
    const altPayload = new TextEncoder().encode('\x1b[?1049hstatus: DEPLOY_OK')
    const out = hl.transform(altPayload, false)
    expect(new TextDecoder().decode(out)).toBe('\x1b[?1049hstatus: DEPLOY_OK')
  })
})
