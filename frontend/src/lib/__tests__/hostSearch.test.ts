import { describe, expect, it } from 'vitest'
import { formatHostAddress } from '@/lib/hostAddress'
import { createHostMatcher } from '@/lib/hostSearch'
import { matchPinyinFields } from '@/lib/pinyin'
import type { HostSummary } from '@/types/arcssh'

const host = {
  name: '重庆生产网关', host: '192.0.2.11', port: 2200, username: 'ops',
  osHint: 'Linux', tags: ['Cloud', 'primary'], note: '支付订单'
} as HostSummary

describe('主机检索', () => {
  it('保留原有多音字、首字母、跨字段和空白分词规则', () => {
    const extra = '上海集群'
    const fields = [host.name, host.host, String(host.port), host.username, host.note, host.osHint, extra, ...host.tags!]
    for (const query of [
      'CQSC shjq 2200', 'zhongqing linux', '重庆\tCLOUD', 'ops 192.0.2', 'zfdD primary',
      '0ops', '网关192', '   ', 'shanghai missing', '重庆 支付 2201', 'shang hai'
    ]) {
      expect(createHostMatcher(query)(host, extra), query).toBe(matchPinyinFields(fields, query))
    }
  })

  it('新主机摘要、分组和系统名变化后不沿用旧结果', () => {
    const matches = createHostMatcher('bj ops')
    expect(matches(host, '北京')).toBe(true)
    expect(matches(host, '上海')).toBe(false)
    expect(matches({ ...host, name: '北京节点' })).toBe(true)
    expect(matches({ ...host, username: 'other' }, '北京')).toBe(false)
    expect(createHostMatcher('debian')(host, 'Debian')).toBe(true)
    expect(createHostMatcher('debian')(host)).toBe(false)
  })
})

describe('地址显示', () => {
  it('未开启隐私打码时正确显示地址和端口', () => {
    expect(formatHostAddress('2001:db8::1', 22, false)).toBe('[2001:db8::1]:22')
    expect(formatHostAddress('[::1]', 22, false)).toBe('[::1]:22')
    expect(formatHostAddress('test', undefined, false)).toBe('test')
  })

  it.each(['db', '192.0.2.1', '2001:db8::1', 'host.example'])('对 %s 和端口统一打码', address => {
    const masked = formatHostAddress(address, 2200, true)
    expect(masked).not.toContain(address)
    expect(masked).not.toContain('2200')
    expect(masked).toBe(formatHostAddress(address, undefined, true) + ':***')
  })
})
