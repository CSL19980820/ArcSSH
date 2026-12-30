/**
 * 快速连接地址解析器。
 * 支持多种常见运维输入格式：
 * - 10.0.0.12
 * - root@10.0.0.12
 * - 10.0.0.12:2222
 * - root@10.0.0.12:2222
 * - root@10.0.0.12 2222
 * - [2001:db8::1]:2222 / root@[::1]:2222
 * - ssh://root@10.0.0.12:2222
 * - ssh -p 2222 admin@10.0.0.12
 * - ssh -l admin -p 2222 -i ~/.ssh/id_ed25519 10.0.0.12
 */

export interface QuickConnectTarget {
  host: string
  port: number
  username: string
  /** 若输入包含 -i <keyPath>，顺带解析私钥路径供表单预填 */
  identityFile?: string
}

type QuickConnectDraft = Omit<QuickConnectTarget, 'port'> & { port: string }

export const DEFAULT_SSH_PORT = 22
const VALUE_FLAGS = new Set(['-p', '-l', '-i', '-J', '-F', '-o', '-b', '-c', '-D', '-L', '-R', '-W'])

export function parseQuickConnectPort(raw: string): number | null {
  if (!/^\d{1,5}$/.test(raw)) return null
  const num = Number(raw)
  return num >= 1 && num <= 65535 ? num : null
}

function isValidHost(host: string): boolean {
  const h = host.trim()
  if (!h || h.length > 253) return false
  if (/[\s/@\\]/.test(h)) return false
  // 合法 IPv6 / IPv4 / 域名 / 主机别名
  if (h.includes(':')) {
    try {
      new URL(`http://[${h}]/`)
      return true
    } catch {
      return false
    }
  }
  return /^[a-zA-Z0-9._-]+$/.test(h) && !h.startsWith('-')
}

function tokenizeCommandLine(input: string): string[] {
  const tokens: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]
    if (quote) {
      if (ch === quote) {
        quote = null
      } else {
        current += ch
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current)
        current = ''
      }
      continue
    }
    current += ch
  }
  if (quote) return []
  if (current) tokens.push(current)
  return tokens
}

function parseEndpointToken(token: string): { host: string; port: string | null; username: string } | null {
  let body = token.trim()
  if (!body) return null

  // 去掉可选 ssh:// 协议头及末尾路径
  if (/^ssh:\/\//i.test(body)) {
    body = body.slice(6)
    const slashIdx = body.indexOf('/')
    if (slashIdx >= 0) body = body.slice(0, slashIdx)
  }

  let username = ''
  const atIdx = body.lastIndexOf('@')
  if (atIdx >= 0) {
    username = body.slice(0, atIdx).trim()
    body = body.slice(atIdx + 1).trim()
    if (!username || /\s/.test(username)) return null
  }

  if (!body) return null

  let host = body
  let port: string | null = null

  // 处理带方括号的 IPv6：[::1]:2222 或 [2001:db8::1]
  if (body.startsWith('[')) {
    const closeIdx = body.indexOf(']')
    if (closeIdx <= 1) return null
    host = body.slice(1, closeIdx)
    const rest = body.slice(closeIdx + 1)
    if (rest) {
      if (!rest.startsWith(':')) return null
      port = rest.slice(1)
    }
  } else {
    const firstColon = body.indexOf(':')
    const lastColon = body.lastIndexOf(':')
    // 只有一个冒号时视为 host:port；多个冒号视为裸 IPv6 地址
    if (firstColon >= 0 && firstColon === lastColon) {
      host = body.slice(0, firstColon)
      port = body.slice(firstColon + 1)
    }
  }

  if (!isValidHost(host)) return null
  return { host, port, username }
}

/** 保留无效的端口原文，表单可直接修正，不能回退到上一台主机。 */
export function parseQuickConnectDraft(rawInput: string): QuickConnectDraft | null {
  const trimmed = rawInput.trim()
  if (!trimmed) return null

  const tokens = tokenizeCommandLine(trimmed)
  if (tokens.length === 0) return null

  const isCommand = tokens[0].toLowerCase() === 'ssh'
  let idx = isCommand ? 1 : 0
  let flagPort: string | null = null
  let flagUser = ''
  let identityFile: string | undefined
  let endpoint: ReturnType<typeof parseEndpointToken> = null
  let options = true

  while (idx < tokens.length) {
    const tok = tokens[idx++]
    if (options && tok === '--') {
      options = false
      continue
    }

    if (options && tok.startsWith('-') && tok.length >= 2) {
      if (/^-\d/.test(tok) && tok !== '-4' && tok !== '-6') return null
      const flag = tok.slice(0, 2)
      if (!VALUE_FLAGS.has(flag)) continue
      const value = tok.slice(2) || tokens[idx++]
      if (!value) return null
      if (flag === '-p') {
        if (flagPort !== null && parseQuickConnectPort(flagPort) === null) return null
        flagPort = value
      }
      if (flag === '-l') flagUser = value
      if (flag === '-i') identityFile = value
      continue
    }

    if (!endpoint) {
      endpoint = parseEndpointToken(tok)
      if (!endpoint) return null
      continue
    }
    // 兼容“主机 端口”简写。遇到远程命令即停止，不把它的参数当成连接选项。
    if (idx === tokens.length && flagPort === null && endpoint.port === null && /^\d+(\.\d+)?$/.test(tok)) {
      endpoint.port = tok
    } else if (!isCommand) {
      return null
    }
    break
  }

  if (!endpoint) return null
  if (flagPort !== null && endpoint.port !== null && parseQuickConnectPort(endpoint.port) === null) {
    return null
  }
  return {
    host: endpoint.host,
    port: flagPort ?? endpoint.port ?? String(DEFAULT_SSH_PORT),
    username: endpoint.username || flagUser,
    ...(identityFile && { identityFile })
  }
}

export function parseQuickConnect(rawInput: string): QuickConnectTarget | null {
  const draft = parseQuickConnectDraft(rawInput)
  if (!draft) return null
  const port = parseQuickConnectPort(draft.port)
  return port === null ? null : { ...draft, port }
}

/**
 * 将解析后的目标格式化为紧凑可读的连接标签（用于实时预览）。
 */
export function formatQuickConnectTarget(target: QuickConnectTarget): string {
  const hostPart = target.host.includes(':') ? `[${target.host}]` : target.host
  const userPrefix = target.username ? `${target.username}@` : ''
  const portSuffix = target.port !== DEFAULT_SSH_PORT ? `:${target.port}` : ''
  return `${userPrefix}${hostPart}${portSuffix}`
}
