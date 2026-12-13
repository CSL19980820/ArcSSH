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

const DEFAULT_SSH_PORT = 22

function parseValidPort(raw: string): number | null {
  if (!/^\d{1,5}$/.test(raw)) return null
  const num = Number.parseInt(raw, 10)
  if (!Number.isInteger(num) || num < 1 || num > 65535) return null
  return num
}

function isValidHost(host: string): boolean {
  const h = host.trim()
  if (!h || h.length > 253) return false
  if (/[\s/@\\]/.test(h)) return false
  // 合法 IPv6 / IPv4 / 域名 / 主机别名
  if (/^[0-9a-fA-F:]+$/.test(h) && h.includes(':')) return true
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
  if (current) tokens.push(current)
  return tokens
}

function parseEndpointToken(token: string): { host: string; port: number | null; username: string } | null {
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
  let port: number | null = null

  // 处理带方括号的 IPv6：[::1]:2222 或 [2001:db8::1]
  if (body.startsWith('[')) {
    const closeIdx = body.indexOf(']')
    if (closeIdx <= 1) return null
    host = body.slice(1, closeIdx)
    const rest = body.slice(closeIdx + 1)
    if (rest) {
      if (!rest.startsWith(':')) return null
      const parsedPort = parseValidPort(rest.slice(1))
      if (parsedPort === null) return null
      port = parsedPort
    }
  } else {
    const firstColon = body.indexOf(':')
    const lastColon = body.lastIndexOf(':')
    // 只有一个冒号时视为 host:port；多个冒号视为裸 IPv6 地址
    if (firstColon > 0 && firstColon === lastColon) {
      host = body.slice(0, firstColon)
      const parsedPort = parseValidPort(body.slice(firstColon + 1))
      if (parsedPort === null) return null
      port = parsedPort
    }
  }

  if (!isValidHost(host)) return null
  return { host, port, username }
}

/**
 * 解析快速连接输入字符串；无法解析为合法 SSH 目标时返回 null。
 */
export function parseQuickConnect(rawInput: string): QuickConnectTarget | null {
  const trimmed = rawInput.trim()
  if (!trimmed) return null

  const tokens = tokenizeCommandLine(trimmed)
  if (tokens.length === 0) return null

  let idx = 0
  if (tokens[0].toLowerCase() === 'ssh') {
    idx = 1
  }

  let flagPort: number | null = null
  let flagUser = ''
  let identityFile: string | undefined
  const positional: string[] = []

  // OpenSSH 常见带值短参数（用于识别并安全跳过或提取）
  const valueFlags = new Set(['-p', '-l', '-i', '-J', '-F', '-o', '-b', '-c', '-D', '-L', '-R', '-W'])

  while (idx < tokens.length) {
    const tok = tokens[idx]
    if (tok === '--') {
      positional.push(...tokens.slice(idx + 1))
      break
    }

    if (tok.startsWith('-') && tok.length >= 2) {
      const flag = tok.slice(0, 2)
      const inlineVal = tok.length > 2 ? tok.slice(2) : ''

      if (flag === '-p') {
        const val = inlineVal || tokens[idx + 1] || ''
        if (!inlineVal) idx += 1
        const parsed = parseValidPort(val)
        if (parsed === null) return null
        flagPort = parsed
      } else if (flag === '-l') {
        const val = inlineVal || tokens[idx + 1] || ''
        if (!inlineVal) idx += 1
        if (!val) return null
        flagUser = val
      } else if (flag === '-i') {
        const val = inlineVal || tokens[idx + 1] || ''
        if (!inlineVal) idx += 1
        if (val) identityFile = val
      } else if (valueFlags.has(flag)) {
        if (!inlineVal) idx += 1
      }
      // 其余无值开关（如 -A -t -v -4 -6 -C -N）直接忽略
      idx += 1
      continue
    }

    positional.push(tok)
    idx += 1
  }

  if (positional.length === 0) return null

  const endpoint = parseEndpointToken(positional[0])
  if (!endpoint) return null

  let trailingPort: number | null = null
  if (positional.length === 2 && flagPort === null && endpoint.port === null) {
    trailingPort = parseValidPort(positional[1])
    if (trailingPort === null) return null
  } else if (positional.length > 1) {
    // 忽略 ssh 命令尾部可能跟的远端命令之外的非预期多余位置参数仅在明确非 ssh 命令时拒绝
    if (tokens[0].toLowerCase() !== 'ssh') return null
  }

  const finalPort = flagPort ?? endpoint.port ?? trailingPort ?? DEFAULT_SSH_PORT
  const finalUser = endpoint.username || flagUser

  const result: QuickConnectTarget = {
    host: endpoint.host,
    port: finalPort,
    username: finalUser
  }
  if (identityFile) {
    result.identityFile = identityFile
  }
  return result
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
