import { describe, expect, it } from 'vitest'
import {
  formatQuickConnectTarget,
  parseQuickConnect,
  parseQuickConnectDraft,
  parseQuickConnectPort
} from '@/lib/quickConnect'

describe('快速连接地址', () => {
  it.each([
    ['mybox', 'mybox', 22, ''],
    ['root@10.0.0.12 2200', '10.0.0.12', 2200, 'root'],
    ['admin@10.0.0.12:65535', '10.0.0.12', 65535, 'admin'],
    ['ssh://dev@[2001:db8::1]:2222/', '2001:db8::1', 2222, 'dev'],
    ['::1', '::1', 22, ''],
    ['ssh mybox 2222', 'mybox', 2222, ''],
    ['ssh -p2222 -ladmin -- mybox', 'mybox', 2222, 'admin'],
    ['ssh -4 mybox', 'mybox', 22, ''],
    ['ssh -6 [::1]', '::1', 22, ''],
    ['ssh mybox -p 2222', 'mybox', 2222, '']
  ])('保留简写 %s', (input, host, port, username) => {
    const target = { host, port, username }
    expect(parseQuickConnect(input)).toEqual(target)
    expect(parseQuickConnect(formatQuickConnectTarget(target))).toEqual(target)
  })

  it.each(['ssh mybox uptime', 'ssh mybox uptime -p 2323', 'ssh mybox uptime -l dev -i file'])(
    '忽略远程命令及其参数 %s',
    (input) => {
      expect(parseQuickConnect(input)).toEqual({ host: 'mybox', port: 22, username: '' })
    }
  )

  it('保留连接参数和带空格的路径，不被命令中的参数覆盖', () => {
    const input = 'ssh -p 2200 -l dev -i "key file" mybox run -p 2323 -l other -i another'
    expect(parseQuickConnect(input)).toEqual({
      host: 'mybox', port: 2200, username: 'dev', identityFile: 'key file'
    })
  })

  it.each([
    '', ':22', ':::', 'mybox:', 'mybox:0', 'mybox:65536', 'mybox:22x', 'ssh -p 0 mybox',
    'ssh mybox 65536', '[::1]:0', 'mybox foo', 'ssh -p 2222', 'ssh "mybox',
    'mybox -1', 'ssh mybox 22.5', 'ssh -p 22 mybox:0', 'ssh -p 0 -p 22 mybox'
  ])(
    '拒绝无效目标 %s', (input) => {
      expect(parseQuickConnect(input)).toBeNull()
    }
  )
})

describe('快速连接表单', () => {
  it.each([
    ['newbox:65536', 'newbox', '65536'],
    ['ssh -p 0 dev@newbox', 'newbox', '0'],
    ['dev@[::1]:', '::1', ''],
    ['ssh://dev@newbox:abc', 'newbox', 'abc'],
    ['newbox 70000', 'newbox', '70000']
  ])('保留新地址和错误端口供修改 %s', (input, host, port) => {
    expect(parseQuickConnectDraft(input)).toMatchObject({ host, port })
    expect(parseQuickConnect(input)).toBeNull()
  })

  it.each(['0', '00000', '65536', '-1', '22.5', '22e3', '22abc', '', ' '])(
    '手填端口不得被截断或回退为默认端口 %s',
    (port) => expect(parseQuickConnectPort(port)).toBeNull()
  )

  it.each(['1', '22', '00222', '65535'])('接受合法端口 %s', (port) => {
    expect(parseQuickConnectPort(port)).toBe(Number(port))
  })
})
