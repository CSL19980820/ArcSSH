import { describe, expect, it } from 'vitest'
import {
  getCharPinyins,
  matchPinyinFields,
  matchPinyinQuery,
  toPinyinTokens
} from '@/lib/pinyin'

describe('Pinyin matcher', () => {
  it('extracts single-char and polyphone pinyins accurately', () => {
    expect(getCharPinyins('核')).toContain('he')
    expect(getCharPinyins('库')).toContain('ku')
    expect(getCharPinyins('都')).toEqual(['du', 'dou'])
    expect(getCharPinyins('重')).toEqual(['chong', 'zhong'])
    expect(getCharPinyins('A')).toEqual(['a'])

    const tokens = toPinyinTokens('生产网关')
    expect(tokens.full).toBe('shengchanwangguan')
    expect(tokens.initials).toBe('scwg')
  })

  it('matches Chinese text by full pinyin, initials, case-insensitive, and mixed tokens', () => {
    const label = '北京-核心数据库-prod01'

    expect(matchPinyinQuery(label, '')).toBe(true)
    expect(matchPinyinQuery(label, '核心')).toBe(true)
    expect(matchPinyinQuery(label, 'beijing')).toBe(true)
    expect(matchPinyinQuery(label, 'hexinshujuku')).toBe(true)
    expect(matchPinyinQuery(label, 'bj')).toBe(true)
    expect(matchPinyinQuery(label, 'HXSJK')).toBe(true)
    expect(matchPinyinQuery(label, 'bj hxsjk PROD01')).toBe(true)

    expect(matchPinyinQuery('成都节点', 'chengdu')).toBe(true)
    expect(matchPinyinQuery('重庆集群', 'chongqing')).toBe(true)
    expect(matchPinyinQuery('重庆集群', 'cq')).toBe(true)
    expect(matchPinyinQuery('重庆集群', 'zq')).toBe(true)

    expect(matchPinyinQuery(label, 'shanghai')).toBe(false)
    expect(matchPinyinQuery(null, 'bj')).toBe(false)
  })

  it('matches multi-field queries across name, host, and tags', () => {
    const fields = ['上海生产网关', '10.10.20.8', '支付网关', 'gateway']

    expect(matchPinyinFields(fields, 'sh 10.10')).toBe(true)
    expect(matchPinyinFields(fields, 'zfwg gateway')).toBe(true)
    expect(matchPinyinFields(fields, 'shanghai shengchan')).toBe(true)
    expect(matchPinyinFields(fields, 'shanghai redis')).toBe(false)
    expect(matchPinyinFields([null, undefined, '  '], 'sh')).toBe(false)
  })
})
