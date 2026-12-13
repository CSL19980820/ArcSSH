import type { McpStatus } from '@/types/arcssh'

export type McpTransportKind = 'stdio' | 'http'

export type McpTemplateFormat = 'json' | 'toml'

export interface McpTemplateRenderContext {
  binaryPath: string
  dataDir?: string
  includeDataDirEnv: boolean
  httpEndpoint: string
  httpToken?: string
  embedPlainToken?: boolean
}

export interface McpClientTemplate {
  id: string
  name: string
  transport: McpTransportKind
  format: McpTemplateFormat
  configHint: string
  /** 是否在填入明文 Token 或不支持环境变量引用时提醒明文风险 */
  plainTokenWarning?: boolean
  /** HTTP 模板是否支持环境变量引用语法 */
  supportsEnvToken?: boolean
  render: (ctx: McpTemplateRenderContext) => string
}

const DEFAULT_HTTP_ENDPOINT = 'http://127.0.0.1:18930/mcp'

function isWindowsPath(p: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(p) || p.includes('\\')
}

function escapeTomlString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

/**
 * 解析面向客户端展示与复制的 MCP 二进制路径（严禁硬编码本机开发路径）
 * 优先稳定安装路径 ~/.arcssh/bin/arcssh-mcp(.exe)，其次当前运行路径，最后通用命令名
 */
export function resolveMcpBinaryPath(status?: McpStatus | null): string {
  if (status?.stableBinaryInstalled && status.stableBinaryPath?.trim()) {
    return status.stableBinaryPath.trim()
  }
  if (status?.mcpBinaryPath?.trim()) {
    return status.mcpBinaryPath.trim()
  }
  if (status?.stableBinaryPath?.trim()) {
    return status.stableBinaryPath.trim()
  }
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : ''
  return /Windows/i.test(ua) ? 'arcssh-mcp.exe' : 'arcssh-mcp'
}

/**
 * 安装版零环境变量原则：
 * 仅当 dataDirMode 明确不是 standard（即 portable 或 env）且存在 dataDir 时才附带 ARCSSH_DATA_DIR
 */
export function shouldIncludeDataDirEnv(status?: McpStatus | null): boolean {
  if (!status?.dataDir?.trim()) return false
  const mode = (status.dataDirMode ?? 'standard').trim().toLowerCase()
  return mode !== '' && mode !== 'standard'
}

export function buildTemplateContext(
  status?: McpStatus | null,
  options?: { embedPlainToken?: boolean }
): McpTemplateRenderContext {
  const endpoint = status?.httpEndpoint?.trim() || DEFAULT_HTTP_ENDPOINT
  return {
    binaryPath: resolveMcpBinaryPath(status),
    dataDir: status?.dataDir?.trim() || undefined,
    includeDataDirEnv: shouldIncludeDataDirEnv(status),
    httpEndpoint: endpoint,
    httpToken: status?.httpToken?.trim() || undefined,
    embedPlainToken: options?.embedPlainToken ?? false
  }
}

function buildStdioEnv(ctx: McpTemplateRenderContext): Record<string, string> | undefined {
  if (ctx.includeDataDirEnv && ctx.dataDir) {
    return { ARCSSH_DATA_DIR: ctx.dataDir }
  }
  return undefined
}

function renderStandardMcpServersJson(
  ctx: McpTemplateRenderContext,
  extra?: Record<string, unknown>
): string {
  const env = buildStdioEnv(ctx)
  const entry: Record<string, unknown> = {
    command: ctx.binaryPath,
    ...(extra ?? {})
  }
  if (env) {
    entry.env = env
  }
  return JSON.stringify(
    {
      mcpServers: {
        arcssh: entry
      }
    },
    null,
    2
  )
}

function resolveBearerValue(
  ctx: McpTemplateRenderContext,
  envPlaceholder: string,
  alwaysPlain = false
): string {
  if (alwaysPlain || ctx.embedPlainToken) {
    return `Bearer ${ctx.httpToken || '<YOUR_ARCSSH_MCP_TOKEN>'}`
  }
  return `Bearer ${envPlaceholder}`
}

/**
 * 12+ 主流 AI 客户端本地 stdio 接入模板
 */
export const STDIO_CLIENT_TEMPLATES: McpClientTemplate[] = [
  {
    id: 'claude-code',
    name: 'Claude Code',
    transport: 'stdio',
    format: 'json',
    configHint: '~/.claude.json 或项目 .mcp.json',
    render: (ctx) => renderStandardMcpServersJson(ctx)
  },
  {
    id: 'claude-desktop',
    name: 'Claude Desktop',
    transport: 'stdio',
    format: 'json',
    configHint: 'claude_desktop_config.json',
    render: (ctx) => renderStandardMcpServersJson(ctx)
  },
  {
    id: 'cursor',
    name: 'Cursor',
    transport: 'stdio',
    format: 'json',
    configHint: '~/.cursor/mcp.json 或项目 .cursor/mcp.json',
    render: (ctx) => renderStandardMcpServersJson(ctx)
  },
  {
    id: 'windsurf',
    name: 'Windsurf',
    transport: 'stdio',
    format: 'json',
    configHint: '~/.codeium/windsurf/mcp_config.json',
    render: (ctx) => renderStandardMcpServersJson(ctx)
  },
  {
    id: 'vscode',
    name: 'VS Code',
    transport: 'stdio',
    format: 'json',
    configHint: '.vscode/mcp.json 或用户 settings.json',
    render: (ctx) => {
      const env = buildStdioEnv(ctx)
      const entry: Record<string, unknown> = {
        type: 'stdio',
        command: ctx.binaryPath
      }
      if (env) entry.env = env
      return JSON.stringify(
        {
          servers: {
            arcssh: entry
          }
        },
        null,
        2
      )
    }
  },
  {
    id: 'codex',
    name: 'Codex',
    transport: 'stdio',
    format: 'toml',
    configHint: '~/.codex/config.toml',
    render: (ctx) => {
      const env = buildStdioEnv(ctx)
      const lines = [
        '[mcp_servers.arcssh]',
        `command = "${escapeTomlString(ctx.binaryPath)}"`
      ]
      if (env?.ARCSSH_DATA_DIR) {
        lines.push('')
        lines.push('[mcp_servers.arcssh.env]')
        lines.push(`ARCSSH_DATA_DIR = "${escapeTomlString(env.ARCSSH_DATA_DIR)}"`)
      }
      return lines.join('\n')
    }
  },
  {
    id: 'antigravity',
    name: 'Antigravity',
    transport: 'stdio',
    format: 'json',
    configHint: '~/.gemini/antigravity/mcp_config.json',
    render: (ctx) => renderStandardMcpServersJson(ctx)
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    transport: 'stdio',
    format: 'json',
    configHint: '~/.config/opencode/opencode.json',
    render: (ctx) => {
      const env = buildStdioEnv(ctx)
      const entry: Record<string, unknown> = {
        type: 'local',
        command: [ctx.binaryPath],
        enabled: true
      }
      if (env) entry.environment = env
      return JSON.stringify(
        {
          mcp: {
            arcssh: entry
          }
        },
        null,
        2
      )
    }
  },
  {
    id: 'cline',
    name: 'Cline / Roo Code',
    transport: 'stdio',
    format: 'json',
    configHint: 'cline_mcp_settings.json / mcp_settings.json',
    render: (ctx) => renderStandardMcpServersJson(ctx, { args: [], disabled: false })
  },
  {
    id: 'trae',
    name: 'Trae',
    transport: 'stdio',
    format: 'json',
    configHint: 'Trae MCP 配置 (mcp.json)',
    render: (ctx) => renderStandardMcpServersJson(ctx)
  },
  {
    id: 'cherry-studio',
    name: 'Cherry Studio',
    transport: 'stdio',
    format: 'json',
    configHint: '设置 → MCP 服务器 → 从 JSON 导入',
    render: (ctx) => {
      const env = buildStdioEnv(ctx)
      const entry: Record<string, unknown> = {
        name: 'ArcSSH',
        type: 'stdio',
        isActive: true,
        command: ctx.binaryPath,
        args: []
      }
      if (env) entry.env = env
      return JSON.stringify(
        {
          mcpServers: {
            arcssh: entry
          }
        },
        null,
        2
      )
    }
  },
  {
    id: 'generic-stdio',
    name: '通用 JSON',
    transport: 'stdio',
    format: 'json',
    configHint: '标准 MCP stdio JSON 片段',
    render: (ctx) => renderStandardMcpServersJson(ctx)
  }
]

/**
 * 7+ 主流 AI 客户端 Streamable HTTP 接入模板
 */
export const HTTP_CLIENT_TEMPLATES: McpClientTemplate[] = [
  {
    id: 'claude-code',
    name: 'Claude Code',
    transport: 'http',
    format: 'json',
    configHint: '~/.claude.json 或项目 .mcp.json',
    supportsEnvToken: true,
    render: (ctx) =>
      JSON.stringify(
        {
          mcpServers: {
            arcssh: {
              type: 'http',
              url: ctx.httpEndpoint,
              headers: {
                Authorization: resolveBearerValue(ctx, '${ARCSSH_MCP_TOKEN}')
              }
            }
          }
        },
        null,
        2
      )
  },
  {
    id: 'cursor',
    name: 'Cursor',
    transport: 'http',
    format: 'json',
    configHint: '~/.cursor/mcp.json',
    supportsEnvToken: true,
    render: (ctx) =>
      JSON.stringify(
        {
          mcpServers: {
            arcssh: {
              url: ctx.httpEndpoint,
              headers: {
                Authorization: resolveBearerValue(ctx, '${env:ARCSSH_MCP_TOKEN}')
              }
            }
          }
        },
        null,
        2
      )
  },
  {
    id: 'vscode',
    name: 'VS Code',
    transport: 'http',
    format: 'json',
    configHint: '.vscode/mcp.json',
    supportsEnvToken: true,
    render: (ctx) => {
      if (ctx.embedPlainToken) {
        return JSON.stringify(
          {
            servers: {
              arcssh: {
                type: 'http',
                url: ctx.httpEndpoint,
                headers: {
                  Authorization: `Bearer ${ctx.httpToken || '<YOUR_ARCSSH_MCP_TOKEN>'}`
                }
              }
            }
          },
          null,
          2
        )
      }
      return JSON.stringify(
        {
          inputs: [
            {
              type: 'promptString',
              id: 'arcssh-mcp-token',
              description: 'ArcSSH MCP Bearer Token',
              password: true
            }
          ],
          servers: {
            arcssh: {
              type: 'http',
              url: ctx.httpEndpoint,
              headers: {
                Authorization: 'Bearer ${input:arcssh-mcp-token}'
              }
            }
          }
        },
        null,
        2
      )
    }
  },
  {
    id: 'windsurf',
    name: 'Windsurf',
    transport: 'http',
    format: 'json',
    configHint: '~/.codeium/windsurf/mcp_config.json',
    supportsEnvToken: true,
    render: (ctx) =>
      JSON.stringify(
        {
          mcpServers: {
            arcssh: {
              serverUrl: ctx.httpEndpoint,
              headers: {
                Authorization: resolveBearerValue(ctx, '${env:ARCSSH_MCP_TOKEN}')
              }
            }
          }
        },
        null,
        2
      )
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    transport: 'http',
    format: 'json',
    configHint: '~/.config/opencode/opencode.json',
    supportsEnvToken: true,
    render: (ctx) =>
      JSON.stringify(
        {
          mcp: {
            arcssh: {
              type: 'remote',
              url: ctx.httpEndpoint,
              enabled: true,
              headers: {
                Authorization: resolveBearerValue(ctx, '{env:ARCSSH_MCP_TOKEN}')
              }
            }
          }
        },
        null,
        2
      )
  },
  {
    id: 'antigravity',
    name: 'Antigravity',
    transport: 'http',
    format: 'json',
    configHint: '~/.gemini/antigravity/mcp_config.json',
    plainTokenWarning: true,
    supportsEnvToken: false,
    render: (ctx) =>
      JSON.stringify(
        {
          mcpServers: {
            arcssh: {
              serverUrl: ctx.httpEndpoint,
              headers: {
                Authorization: resolveBearerValue(ctx, '${ARCSSH_MCP_TOKEN}', true)
              }
            }
          }
        },
        null,
        2
      )
  },
  {
    id: 'generic-http',
    name: '通用 HTTP JSON',
    transport: 'http',
    format: 'json',
    configHint: '通用 Streamable HTTP 客户端配置',
    plainTokenWarning: true,
    supportsEnvToken: true,
    render: (ctx) =>
      JSON.stringify(
        {
          mcpServers: {
            arcssh: {
              type: 'http',
              url: ctx.httpEndpoint,
              headers: {
                Authorization: resolveBearerValue(ctx, '${ARCSSH_MCP_TOKEN}')
              }
            }
          }
        },
        null,
        2
      )
  }
]

export function getTemplatesByTransport(transport: McpTransportKind): McpClientTemplate[] {
  return transport === 'http' ? HTTP_CLIENT_TEMPLATES : STDIO_CLIENT_TEMPLATES
}

export function findClientTemplate(
  clientId: string,
  transport: McpTransportKind = 'stdio'
): McpClientTemplate {
  const list = getTemplatesByTransport(transport)
  return list.find((t) => t.id === clientId) ?? list[0]
}

export function renderClientConfigSnippet(
  clientId: string,
  transport: McpTransportKind,
  status?: McpStatus | null,
  options?: { embedPlainToken?: boolean }
): { template: McpClientTemplate; content: string; includesDataDirEnv: boolean } {
  const template = findClientTemplate(clientId, transport)
  const ctx = buildTemplateContext(status, options)
  return {
    template,
    content: template.render(ctx),
    includesDataDirEnv: ctx.includeDataDirEnv
  }
}

export function formatBinaryShortLabel(status?: McpStatus | null): string {
  const full = resolveMcpBinaryPath(status)
  if (!full) return 'arcssh-mcp'
  const sep = isWindowsPath(full) ? '\\' : '/'
  const parts = full.split(/[\\/]/).filter(Boolean)
  if (parts.length <= 2) return full
  return `…${sep}${parts.slice(-2).join(sep)}`
}
