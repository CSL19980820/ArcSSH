import type { PiChatMessage, PiToolCallItem } from '@/stores/piStore'
import type { AiTimelineBlock } from '@/types/arcssh'

export type RenderSegment =
  | {
      kind: 'thinking'
      id: string
      text: string
      startedAt?: number
      endedAt?: number
      active: boolean
    }
  | {
      kind: 'tool_group'
      id: string
      toolCalls: PiToolCallItem[]
    }
  | {
      kind: 'text'
      id: string
      text: string
    }

export type ToolIconKind =
  | 'terminal'
  | 'server'
  | 'file-read'
  | 'file-write'
  | 'search'
  | 'mcp'
  | 'tool'

export interface DescribedToolCall {
  iconKind: ToolIconKind
  actionLabel: string
  summary: string
  commandText?: string
  hostLabel?: string
  filePath?: string
  rawName: string
  normName: string
  effectiveArgsJson: string
}

export interface ParsedToolResult {
  text: string
  exitCode?: number
  durationMs?: number
  truncated?: boolean
  badgeText?: string
  isJsonFormatted?: boolean
}

export function deriveRenderSegments(msg: PiChatMessage): RenderSegment[] {
  const toolById = new Map(msg.toolCalls.map((tc) => [tc.toolCallId, tc]))
  const usedToolIds = new Set<string>()
  const segments: RenderSegment[] = []

  const rawBlocks: AiTimelineBlock[] =
    Array.isArray(msg.blocks) && msg.blocks.length > 0
      ? msg.blocks
      : [
          ...(msg.thinking
            ? [{ id: 'fb-thk', type: 'thinking' as const, text: msg.thinking }]
            : []),
          ...msg.toolCalls.map((tc, i) => ({
            id: `fb-tc-${i}`,
            type: 'tool' as const,
            toolCallId: tc.toolCallId,
            startedAt: tc.startedAt
          })),
          ...(msg.text ? [{ id: 'fb-txt', type: 'text' as const, text: msg.text }] : [])
        ]

  for (let i = 0; i < rawBlocks.length; i++) {
    const blk = rawBlocks[i]
    if (blk.type === 'thinking') {
      const content = blk.text ?? ''
      if (!content.trim() && msg.status !== 'streaming') continue
      const isLast = i === rawBlocks.length - 1
      const active = Boolean(msg.status === 'streaming' && !blk.endedAt && isLast)
      segments.push({
        kind: 'thinking',
        id: blk.id || `thk-${i}`,
        text: content,
        startedAt: blk.startedAt,
        endedAt: blk.endedAt,
        active
      })
      continue
    }

    if (blk.type === 'tool' && blk.toolCallId) {
      const tc = toolById.get(blk.toolCallId)
      if (!tc) continue
      usedToolIds.add(tc.toolCallId)
      const prev = segments[segments.length - 1]
      if (prev && prev.kind === 'tool_group') {
        prev.toolCalls.push(tc)
      } else {
        segments.push({
          kind: 'tool_group',
          id: `tg-${blk.id || i}`,
          toolCalls: [tc]
        })
      }
      continue
    }

    if (blk.type === 'text') {
      const content = blk.text ?? ''
      if (!content) continue
      const prev = segments[segments.length - 1]
      if (prev && prev.kind === 'text') {
        prev.text += content
      } else {
        segments.push({
          kind: 'text',
          id: blk.id || `txt-${i}`,
          text: content
        })
      }
    }
  }

  // 兜底把未被 blocks 引用到的工具调用追加到尾部，防止任何工具漏渲染
  const orphanTools = msg.toolCalls.filter((tc) => !usedToolIds.has(tc.toolCallId))
  if (orphanTools.length > 0) {
    segments.push({
      kind: 'tool_group',
      id: 'tg-orphan',
      toolCalls: orphanTools
    })
  }

  return segments
}

function safeParseJsonObject(raw: string | undefined): Record<string, unknown> | null {
  if (!raw || !raw.trim() || raw.trim() === '{}') return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // 忽略非 JSON 参数
  }
  return null
}

function readStringField(obj: Record<string, unknown> | null, ...keys: string[]): string {
  if (!obj) return ''
  for (const k of keys) {
    const v = obj[k]
    if (typeof v === 'string' && v.trim()) {
      return v.trim()
    }
  }
  return ''
}

const ARCSSH_SERVER_HASH_RE = /^arcssh[_-][0-9a-f]{4,16}$/

export function isArcSshServerName(server: string): boolean {
  const s = server.trim().toLowerCase()
  return s === 'arcssh' || ARCSSH_SERVER_HASH_RE.test(s)
}

function stripMcpToolWrapper(raw: string): string {
  let s = raw.trim().toLowerCase()
  while (s) {
    const prev = s
    s = s.trim()
    if (s.startsWith('mcp tool ')) {
      s = s.slice('mcp tool '.length).trim()
      continue
    }
    if (s.startsWith('mcp(') && s.endsWith(')')) {
      s = s.slice(4, -1).trim()
      continue
    }
    if (
      s.length >= 2 &&
      ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))
    ) {
      s = s.slice(1, -1).trim()
      continue
    }
    if (s === prev) break
  }
  return s
}

function stripArcSshPrefix(rawNorm: string): string {
  const s = stripMcpToolWrapper(rawNorm)
  if (!s) return ''
  if (s.startsWith('mcp__')) {
    const rest = s.slice('mcp__'.length)
    const idx = rest.indexOf('__')
    if (idx > 0 && isArcSshServerName(rest.slice(0, idx))) {
      return rest.slice(idx + 2)
    }
  }
  for (const sep of ['/', ':', '__']) {
    const idx = s.indexOf(sep)
    if (idx > 0 && isArcSshServerName(s.slice(0, idx))) {
      return s.slice(idx + sep.length)
    }
  }
  if (s.startsWith('mcp_')) {
    const rest = s.slice('mcp_'.length)
    const idx = rest.indexOf('_arcssh_')
    if (idx > 0 && isArcSshServerName(rest.slice(0, idx))) {
      return 'arcssh_' + rest.slice(idx + '_arcssh_'.length)
    }
  }
  return s
}

function unwrapToolNameAndArgs(
  rawName: string,
  rawArgsJson: string
): { normName: string; argsObj: Record<string, unknown> | null; effectiveArgsJson: string } {
  let name = rawName.trim()
  let argsObj = safeParseJsonObject(rawArgsJson)
  let effectiveArgsJson = rawArgsJson

  const lower = name.toLowerCase()
  if (lower === 'call_mcp_tool' && argsObj) {
    const innerName = readStringField(argsObj, 'ToolName', 'toolName', 'tool_name', 'tool')
    const innerArgs = argsObj.Arguments ?? argsObj.arguments
    if (innerName) {
      name = innerName
      if (innerArgs && typeof innerArgs === 'object' && !Array.isArray(innerArgs)) {
        argsObj = innerArgs as Record<string, unknown>
        effectiveArgsJson = JSON.stringify(argsObj)
      } else if (typeof innerArgs === 'string' && innerArgs.trim()) {
        const parsedInner = safeParseJsonObject(innerArgs)
        if (parsedInner) {
          argsObj = parsedInner
          effectiveArgsJson = JSON.stringify(parsedInner)
        }
      }
    }
  }

  const norm = stripArcSshPrefix(name)
  return { normName: norm, argsObj, effectiveArgsJson }
}

function basenameOfPath(p: string): string {
  const clean = p.replace(/[\\/]+$/, '')
  if (!clean) return p
  const parts = clean.split(/[\\/]/)
  return parts[parts.length - 1] || clean
}

function resolveHostLabel(
  argsObj: Record<string, unknown> | null,
  hostsById: Map<string, string>,
  isZh: boolean
): string {
  if (!argsObj) return ''
  const hostId = readStringField(argsObj, 'hostId', 'host_id')
  const hostName = readStringField(argsObj, 'hostName', 'host_name')
  if (hostId && hostsById.has(hostId)) {
    return hostsById.get(hostId)!
  }
  if (hostName) return hostName
  if (hostId) return hostId

  const srcId = readStringField(argsObj, 'srcHostId')
  const dstId = readStringField(argsObj, 'dstHostId')
  if (srcId || dstId) {
    const srcLabel = (srcId && hostsById.get(srcId)) || readStringField(argsObj, 'srcHostName') || srcId
    const dstLabel = (dstId && hostsById.get(dstId)) || readStringField(argsObj, 'dstHostName') || dstId
    if (srcLabel && dstLabel) return `${srcLabel} → ${dstLabel}`
    return srcLabel || dstLabel
  }

  const hostIds = argsObj.hostIds
  if (Array.isArray(hostIds) && hostIds.length > 0) {
    const names = hostIds
      .map((id) => (typeof id === 'string' ? hostsById.get(id) || id : ''))
      .filter(Boolean)
    if (names.length === 1) return names[0]
    if (names.length > 1) {
      return isZh ? `${names[0]} 等 ${names.length} 台` : `${names[0]} +${names.length - 1}`
    }
  }
  return ''
}

function resolveArcSshMeta(
  normName: string,
  isZh: boolean
): { iconKind: ToolIconKind; label: string } | null {
  const table: Record<string, { iconKind: ToolIconKind; zh: string; en: string }> = {
    arcssh_list_hosts: { iconKind: 'server', zh: '查询主机列表', en: 'List hosts' },
    arcssh_host_status: { iconKind: 'server', zh: '查看主机状态', en: 'Host status' },
    arcssh_list_services: { iconKind: 'server', zh: '查看服务状态', en: 'List services' },
    arcssh_discover_services: { iconKind: 'search', zh: '扫描主机服务', en: 'Discover services' },
    arcssh_sftp_list: { iconKind: 'file-read', zh: '浏览远端目录', en: 'List directory' },
    arcssh_sftp_read: { iconKind: 'file-read', zh: '读取远端文件', en: 'Read remote file' },
    arcssh_sftp_tail: { iconKind: 'file-read', zh: '追踪远端日志', en: 'Tail remote log' },
    arcssh_sftp_write: { iconKind: 'file-write', zh: '写入远端文件', en: 'Write remote file' },
    arcssh_sftp_relay: { iconKind: 'file-write', zh: '跨机中转文件', en: 'Relay remote file' },
    arcssh_open_terminal: { iconKind: 'terminal', zh: '打开终端会话', en: 'Open terminal' },
    arcssh_exec_readonly: { iconKind: 'terminal', zh: '执行只读命令', en: 'Run read-only command' },
    arcssh_exec_batch_readonly: { iconKind: 'terminal', zh: '批量只读排查', en: 'Batch read-only check' },
    arcssh_exec: { iconKind: 'terminal', zh: '执行终端命令', en: 'Run command' },
    arcssh_exec_start: { iconKind: 'terminal', zh: '启动异步命令', en: 'Start async command' },
    arcssh_exec_poll: { iconKind: 'terminal', zh: '读取命令输出', en: 'Poll command output' },
    arcssh_exec_stop: { iconKind: 'terminal', zh: '中止远端命令', en: 'Stop remote command' },
    arcssh_ask_user: { iconKind: 'tool', zh: '向用户确认', en: 'Ask user' }
  }
  const hit = table[normName]
  if (!hit) return null
  return { iconKind: hit.iconKind, label: isZh ? hit.zh : hit.en }
}

function inferIconKind(normName: string, kind: string | undefined): ToolIconKind {
  if (normName === 'read_file' || normName === 'view_file' || normName === 'read') {
    return 'file-read'
  }
  if (normName === 'write_file' || normName === 'edit' || normName === 'edit_file') {
    return 'file-write'
  }
  if (normName === 'list_resources' || normName === 'read_resource') {
    return 'mcp'
  }
  switch ((kind || '').toLowerCase()) {
    case 'execute':
      return 'terminal'
    case 'read':
      return 'file-read'
    case 'edit':
    case 'delete':
    case 'move':
      return 'file-write'
    case 'search':
    case 'fetch':
      return 'search'
    default:
      return normName.startsWith('arcssh_') ? 'mcp' : 'tool'
  }
}

function isRedundantToolTitle(title: string, normName: string, rawName: string): boolean {
  const clean = title.trim().toLowerCase()
  if (!clean) return true
  if (clean === normName.toLowerCase() || clean === rawName.trim().toLowerCase()) return true
  const stripped = stripArcSshPrefix(clean)
  if (stripped === normName.toLowerCase()) return true
  if (clean.startsWith('mcp tool ') || clean.startsWith('mcp(')) {
    if (stripped.startsWith('arcssh_')) return true
  }
  if (stripped.startsWith('arcssh_') || clean.startsWith('arcssh_') || clean.startsWith('mcp__arcssh')) {
    return true
  }
  return false
}

export function localizeToolName(rawName: string, isZh: boolean): string {
  const { normName } = unwrapToolNameAndArgs(rawName, '{}')
  const meta = resolveArcSshMeta(normName, isZh)
  if (meta) return meta.label
  if (normName === 'call_mcp_tool') return isZh ? '调用 MCP 工具' : 'MCP Tool'
  if (normName === 'list_resources') return isZh ? '读取工具资源' : 'List resources'
  if (normName === 'read_resource') return isZh ? '读取工具定义' : 'Read resource'
  if (normName === 'read_file' || normName === 'view_file' || normName === 'read') {
    return isZh ? '读取文件' : 'Read file'
  }
  if (normName === 'write_file' || normName === 'edit' || normName === 'edit_file') {
    return isZh ? '编辑文件' : 'Edit file'
  }
  if (normName === 'run_command' || normName === 'bash' || normName === 'shell' || normName === 'execute_command') {
    return isZh ? '执行本机命令' : 'Run local command'
  }
  if (normName === 'update_steps') {
    return isZh ? '更新排查步骤' : 'Update steps'
  }
  if (normName === 'grep_search' || normName === 'find_by_name' || normName === 'search_files') {
    return isZh ? '搜索文件' : 'Search files'
  }
  if (normName === 'search_web') {
    return isZh ? '联网搜索' : 'Web search'
  }
  if (normName === 'list_dir') {
    return isZh ? '查看目录' : 'List directory'
  }
  return rawName.trim() || 'tool'
}

export function describeToolCall(
  tc: PiToolCallItem,
  hostsById: Map<string, string>,
  isZh: boolean
): DescribedToolCall {
  const { normName, argsObj, effectiveArgsJson } = unwrapToolNameAndArgs(tc.toolName, tc.argsJson)
  const hostLabel = resolveHostLabel(argsObj, hostsById, isZh)
  const commandText = readStringField(argsObj, 'command', 'cmd', 'CommandLine')
  const toolSummary = readStringField(argsObj, 'toolSummary')
  const filePath = readStringField(
    argsObj,
    'remotePath',
    'path',
    'Path',
    'file_path',
    'filePath',
    'dstPath',
    'srcPath',
    'Uri',
    'uri'
  )

  const arcMeta = resolveArcSshMeta(normName, isZh)
  let iconKind: ToolIconKind = arcMeta?.iconKind ?? inferIconKind(normName, tc.kind)
  let actionLabel = arcMeta?.label ?? ''

  if (!actionLabel) {
    if (normName === 'read_file' || normName === 'view_file' || normName === 'read') {
      actionLabel = isZh ? '读取文件' : 'Read file'
      iconKind = 'file-read'
    } else if (normName === 'write_file' || normName === 'edit' || normName === 'edit_file') {
      actionLabel = isZh ? '编辑文件' : 'Edit file'
      iconKind = 'file-write'
    } else if (normName === 'run_command' || normName === 'bash' || normName === 'shell' || normName === 'execute_command') {
      actionLabel = isZh ? '执行本机命令' : 'Run local command'
      iconKind = 'terminal'
    } else if (normName === 'update_steps') {
      actionLabel = isZh ? '更新排查步骤' : 'Update steps'
      iconKind = 'tool'
    } else if (normName === 'grep_search' || normName === 'find_by_name' || normName === 'search_files') {
      actionLabel = isZh ? '搜索文件' : 'Search files'
      iconKind = 'search'
    } else if (normName === 'search_web') {
      actionLabel = isZh ? '联网搜索' : 'Web search'
      iconKind = 'search'
    } else if (normName === 'list_dir') {
      actionLabel = isZh ? '查看目录' : 'List directory'
      iconKind = 'file-read'
    } else if (normName === 'list_resources') {
      actionLabel = isZh ? '读取工具资源' : 'List MCP resources'
    } else if (normName === 'read_resource') {
      actionLabel = isZh ? '读取工具定义' : 'Read MCP resource'
    } else if (tc.title && !isRedundantToolTitle(tc.title, normName, tc.toolName)) {
      actionLabel = tc.title.trim()
    } else {
      actionLabel = tc.toolName || 'tool'
    }
  }

  let detailPart = ''
  if (normName === 'run_command' && toolSummary) {
    detailPart = toolSummary
  } else if (commandText) {
    detailPart = commandText.replace(/\s+/g, ' ').trim()
  } else if (Array.isArray(argsObj?.commands) && argsObj.commands.length > 0) {
    const first = typeof argsObj.commands[0] === 'string' ? argsObj.commands[0].trim() : ''
    detailPart =
      argsObj.commands.length === 1
        ? first
        : isZh
          ? `${argsObj.commands.length} 条命令`
          : `${argsObj.commands.length} commands`
  } else if (filePath) {
    detailPart = basenameOfPath(filePath)
  } else if (normName === 'arcssh_ask_user' && argsObj) {
    detailPart = readStringField(argsObj, 'title', 'question')
    if (!detailPart && Array.isArray(argsObj.questions) && argsObj.questions.length > 0) {
      const firstQ = argsObj.questions[0]
      if (firstQ && typeof firstQ === 'object') {
        detailPart = readStringField(firstQ as Record<string, unknown>, 'header', 'question')
      }
    }
  } else if (
    tc.title &&
    tc.title.trim() !== actionLabel &&
    !isRedundantToolTitle(tc.title, normName, tc.toolName)
  ) {
    detailPart = tc.title.trim()
  }

  return {
    iconKind,
    actionLabel,
    summary: detailPart,
    commandText: commandText || undefined,
    hostLabel: hostLabel || undefined,
    filePath: filePath || undefined,
    rawName: tc.toolName,
    normName,
    effectiveArgsJson
  }
}

export function parseToolResultPayload(
  rawText: string | undefined,
  iconKind: ToolIconKind,
  normName: string,
  isZh = true
): ParsedToolResult {
  const raw = rawText ?? ''
  const trimmed = raw.trim()
  if (!trimmed) return { text: '' }

  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    return { text: raw }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return { text: raw }
  }

  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>

    // 0. 交互式提问结果格式化（arcssh_ask_user）
    if (normName === 'arcssh_ask_user' && typeof obj.status === 'string') {
      const statusStr = obj.status.toLowerCase()
      if (statusStr === 'cancelled') {
        return {
          text: isZh ? '用户已跳过本次确认。' : 'User skipped this prompt.',
          badgeText: isZh ? '已跳过' : 'Skipped'
        }
      }
      const answers = Array.isArray(obj.answers) ? obj.answers : []
      const lines: string[] = []
      for (const ans of answers) {
        if (!ans || typeof ans !== 'object') continue
        const a = ans as Record<string, unknown>
        const q = typeof a.question === 'string' && a.question.trim() ? a.question.trim() : ''
        const sel = Array.isArray(a.selected)
          ? a.selected.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
          : []
        const custom = typeof a.customText === 'string' ? a.customText.trim() : ''
        const replyParts = [...sel, custom].filter(Boolean)
        const replyText = replyParts.join('；') || (isZh ? '(未填写)' : '(empty)')
        if (q) lines.push(`Q: ${q}`)
        lines.push(`A: ${replyText}`)
      }
      return {
        text: lines.join('\n'),
        badgeText: isZh ? '已回答' : 'Answered'
      }
    }

    // 1. 批量只读巡检结果数组（arcssh_exec_batch_readonly）
    if (Array.isArray(obj.results)) {
      const blocks: string[] = []
      let nonZeroExit: number | undefined
      let allZero = obj.results.length > 0
      for (const item of obj.results) {
        if (!item || typeof item !== 'object') continue
        const rec = item as Record<string, unknown>
        const nested =
          rec.result && typeof rec.result === 'object' && !Array.isArray(rec.result)
            ? (rec.result as Record<string, unknown>)
            : rec
        const label =
          (typeof rec.hostName === 'string' && rec.hostName.trim()) ||
          (typeof rec.hostId === 'string' && rec.hostId.trim()) ||
          'host'
        const code =
          typeof nested.exitCode === 'number'
            ? nested.exitCode
            : typeof rec.exitCode === 'number'
              ? rec.exitCode
              : undefined
        if (code !== undefined) {
          if (code !== 0) {
            allZero = false
            if (nonZeroExit === undefined) nonZeroExit = code
          }
        } else {
          allZero = false
        }
        const stdout = typeof nested.stdout === 'string' ? nested.stdout.replace(/\n+$/, '') : ''
        const stderr = typeof nested.stderr === 'string' ? nested.stderr.replace(/\n+$/, '') : ''
        const errLine = typeof rec.error === 'string' ? rec.error.trim() : ''
        const hdrMeta: string[] = []
        if (code !== undefined) hdrMeta.push(`exit ${code}`)
        if (typeof rec.durationMs === 'number' && rec.durationMs >= 0) {
          hdrMeta.push(formatCompactDuration(rec.durationMs))
        }
        const header = hdrMeta.length > 0 ? `=== ${label} (${hdrMeta.join(', ')}) ===` : `=== ${label} ===`
        const bodyParts = [header]
        if (stdout) bodyParts.push(stdout)
        if (stderr) bodyParts.push(`[stderr]\n${stderr}`)
        if (errLine) bodyParts.push(`[error] ${errLine}`)
        if (!stdout && !stderr && !errLine) {
          bodyParts.push(isZh ? '(无输出)' : '(no output)')
        }
        blocks.push(bodyParts.join('\n'))
      }
      return {
        text: blocks.join('\n\n'),
        exitCode: nonZeroExit ?? (allZero ? 0 : undefined),
        truncated: Boolean(obj.truncated),
        badgeText: isZh ? `${obj.results.length} 台` : `${obj.results.length} hosts`
      }
    }

    // 2. 单机命令结果（{ stdout, stderr, exitCode, durationMs, truncated }）
    const hasExecFields =
      iconKind === 'terminal' &&
      ('stdout' in obj || 'stderr' in obj || 'exitCode' in obj)
    if (hasExecFields) {
      const stdout = typeof obj.stdout === 'string' ? obj.stdout.replace(/\n+$/, '') : ''
      const stderr = typeof obj.stderr === 'string' ? obj.stderr.replace(/\n+$/, '') : ''
      const errField = typeof obj.error === 'string' ? obj.error.trim() : ''
      const exitCode = typeof obj.exitCode === 'number' ? obj.exitCode : undefined
      const durationMs = typeof obj.durationMs === 'number' ? obj.durationMs : undefined
      const truncated = Boolean(obj.truncated)

      const parts: string[] = []
      if (stdout) parts.push(stdout)
      if (stderr && stderr !== stdout) {
        parts.push(stdout ? `[stderr]\n${stderr}` : stderr)
      }
      if (errField && errField !== stderr) {
        parts.push(`[error] ${errField}`)
      }
      return {
        text: parts.join('\n'),
        exitCode,
        durationMs,
        truncated
      }
    }

    // 3. 对象内含列表（如 { entries: [...] } / { services: [...] } / { hosts: [...] }）
    let badgeText: string | undefined
    const listField = obj.hosts ?? obj.services ?? obj.entries ?? obj.items ?? obj.files
    if (Array.isArray(listField)) {
      badgeText = formatResultCountBadge(normName, listField.length, isZh)
    }
    return {
      text: JSON.stringify(obj, null, 2),
      truncated: typeof obj.truncated === 'boolean' ? obj.truncated : undefined,
      badgeText,
      isJsonFormatted: true
    }
  }

  if (Array.isArray(parsed)) {
    return {
      text: JSON.stringify(parsed, null, 2),
      badgeText: formatResultCountBadge(normName, parsed.length, isZh),
      isJsonFormatted: true
    }
  }

  return { text: raw }
}

function formatResultCountBadge(normName: string, count: number, isZh: boolean): string {
  if (normName === 'arcssh_list_hosts') {
    return isZh ? `${count} 台主机` : `${count} hosts`
  }
  if (normName === 'arcssh_list_services' || normName === 'arcssh_discover_services') {
    return isZh ? `${count} 个服务` : `${count} services`
  }
  if (normName === 'arcssh_sftp_list') {
    return isZh ? `${count} 项` : `${count} items`
  }
  return isZh ? `${count} 条` : `${count}`
}

export function formatArgsForDisplay(argsJson: string): string {
  const trimmed = (argsJson || '').trim()
  if (!trimmed || trimmed === '{}') return ''
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      if (Object.keys(parsed as Record<string, unknown>).length === 0) return ''
    }
    return JSON.stringify(parsed, null, 2)
  } catch {
    return trimmed
  }
}

export function extractThinkingHeadline(text: string): string {
  const normalized = (text || '').replace(/\r\n/g, '\n')
  const lines = normalized
    .split('\n')
    .map((ln) => ln.trim())
    .filter((ln) => ln.length > 0 && !/^[-*_`>#=]{2,}$/.test(ln))
  if (lines.length === 0) return ''
  const last = lines[lines.length - 1]
    .replace(/^#{1,6}\s+/, '')
    .replace(/^[-*+]\s+/, '')
    .replace(/^\d+[.)]\s+/, '')
    .replace(/^>\s?/, '')
    .replace(/[*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!last) return ''
  return last.length > 52 ? `${last.slice(0, 52)}…` : last
}

export const extractThinkingSummary = extractThinkingHeadline

export function formatCompactDuration(ms: number): string {
  const safe = Math.max(0, ms)
  if (safe < 1000) return `${Math.round(safe)}ms`
  const sec = safe / 1000
  if (sec < 60) return `${sec.toFixed(1)}s`
  const m = Math.floor(sec / 60)
  const s = Math.floor(sec % 60)
  return `${m}m ${s}s`
}
