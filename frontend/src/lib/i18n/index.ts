import { useCallback } from 'react'
import { useHostsStore } from '@/stores/hostsStore'
import type { AppLanguage } from '@/types/arcssh'
import { en } from './en'
import { zhCN, type I18nDict, type I18nKey } from './zh-CN'

export type ResolvedLocale = 'zh-CN' | 'en'
export type I18nVars = Record<string, string | number>
export type { I18nDict, I18nKey }

const DICTIONARIES: Record<ResolvedLocale, I18nDict> = {
  'zh-CN': zhCN,
  en
}

export function detectSystemLocale(): ResolvedLocale {
  if (typeof navigator === 'undefined') return 'zh-CN'
  const raw = (navigator.languages?.[0] || navigator.language || '').toLowerCase()
  if (raw.startsWith('zh')) return 'zh-CN'
  if (raw.startsWith('en')) return 'en'
  return 'zh-CN'
}

export function resolveLocale(language?: AppLanguage | string | null): ResolvedLocale {
  if (language === 'zh-CN' || language === 'en') return language
  return detectSystemLocale()
}

function interpolate(template: string, vars?: I18nVars): string {
  if (!vars) return template
  return template.replace(/\{(\w+)\}/g, (_, token: string) => {
    const val = vars[token]
    return val === undefined || val === null ? `{${token}}` : String(val)
  })
}

export function translate(
  locale: ResolvedLocale,
  key: I18nKey,
  vars?: I18nVars
): string {
  const dict = DICTIONARIES[locale] ?? zhCN
  const raw = dict[key] ?? zhCN[key] ?? key
  return interpolate(raw, vars)
}

/**
 * 供非 React 模块（store / 工具函数 / toast）直接调用的即时翻译函数。
 */
export function t(key: I18nKey, vars?: I18nVars, overrideLocale?: ResolvedLocale): string {
  const locale = overrideLocale ?? resolveLocale(useHostsStore.getState().prefs.language)
  return translate(locale, key, vars)
}

/**
 * React 组件内响应式国际化 Hook，随 prefs.language 变更秒切界面文案。
 */
export function useI18n() {
  const language = useHostsStore((s) => s.prefs.language)
  const updatePrefs = useHostsStore((s) => s.updatePrefs)
  const locale = resolveLocale(language)

  const tf = useCallback(
    (key: I18nKey, vars?: I18nVars) => translate(locale, key, vars),
    [locale]
  )

  const setLanguage = useCallback(
    (next: AppLanguage) => updatePrefs({ language: next }),
    [updatePrefs]
  )

  return {
    locale,
    language: (language ?? '') as AppLanguage,
    isZh: locale === 'zh-CN',
    t: tf,
    setLanguage
  }
}
