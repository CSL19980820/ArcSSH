import { describe, expect, it, vi } from 'vitest'
import { en } from '@/lib/i18n/en'
import { zhCN, type I18nKey } from '@/lib/i18n/zh-CN'
import { detectSystemLocale, resolveLocale, translate } from '@/lib/i18n'

function extractPlaceholders(template: string): string[] {
  const tokens = new Set<string>()
  const re = /\{(\w+)\}/g
  let match: RegExpExecArray | null
  while ((match = re.exec(template)) !== null) {
    tokens.add(match[1])
  }
  return Array.from(tokens).sort()
}

describe('i18n dictionaries and translate()', () => {
  const zhKeys = Object.keys(zhCN).sort() as I18nKey[]
  const enKeys = Object.keys(en).sort() as I18nKey[]

  it('has identical key sets in zh-CN and en', () => {
    expect(enKeys).toEqual(zhKeys)
  })

  it('contains no empty or whitespace-only values', () => {
    for (const key of zhKeys) {
      expect(zhCN[key].trim().length, `zhCN[${key}] should not be empty`).toBeGreaterThan(0)
      expect(en[key].trim().length, `en[${key}] should not be empty`).toBeGreaterThan(0)
    }
  })

  it('matches all {var} placeholders identically between zh-CN and en', () => {
    for (const key of zhKeys) {
      const zhVars = extractPlaceholders(zhCN[key])
      const enVars = extractPlaceholders(en[key])
      expect(enVars, `Placeholder mismatch on key "${key}"`).toEqual(zhVars)
    }
  })

  it('interpolates single, multiple, and numeric zero variables cleanly', () => {
    expect(translate('zh-CN', 'hosts.selectedCount', { count: 0 })).toBe('已选 0 台')
    expect(translate('en', 'hosts.selectedCount', { count: 12 })).toBe('12 selected')
    expect(
      translate('zh-CN', 'notices.devImported', { hosts: 5, groups: 2, keys: 3 })
    ).toBe('已安全只读导入 5 台主机、2 个分组与 3 个密钥')
    expect(
      translate('en', 'notices.devImported', { hosts: 5, groups: 2, keys: 3 })
    ).toBe('Imported 5 hosts, 2 groups, 3 keys')
  })

  it('preserves unknown or missing placeholder tokens without crashing', () => {
    expect(translate('en', 'knownHosts.listTitle')).toBe('Trusted Host Keys ({count})')
    expect(translate('zh-CN', 'knownHosts.listTitle', {})).toBe('受信任主机密钥 ({count})')
  })

  it('resolves explicit locales and defaults cleanly in node environment', () => {
    expect(resolveLocale('zh-CN')).toBe('zh-CN')
    expect(resolveLocale('en')).toBe('en')
    expect(resolveLocale('')).toBe(detectSystemLocale())
    expect(resolveLocale(undefined)).toBe(detectSystemLocale())

    try {
      vi.stubGlobal('navigator', { language: 'zh-CN', languages: ['zh-CN'] })
      expect(detectSystemLocale()).toBe('zh-CN')
      expect(resolveLocale('')).toBe('zh-CN')

      vi.stubGlobal('navigator', { language: 'en-US', languages: ['en-US'] })
      expect(detectSystemLocale()).toBe('en')
      expect(resolveLocale(undefined)).toBe('en')

      vi.stubGlobal('navigator', undefined)
      expect(detectSystemLocale()).toBe('zh-CN')
      expect(resolveLocale('')).toBe('zh-CN')
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
