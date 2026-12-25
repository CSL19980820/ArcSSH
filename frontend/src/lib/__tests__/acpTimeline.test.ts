import { beforeEach, describe, expect, it, vi } from 'vitest'
import { deriveContextMetrics, parseAnsiSegments, stripAnsi } from '@/components/ai-elements'
import {
  deriveRenderSegments,
  describeToolCall,
  extractThinkingHeadline,
  formatArgsForDisplay,
  isArcSshServerName,
  localizeToolName,
  parseToolResultPayload
} from '@/components/pi/acpTimeline'
import { isInlineDrawerApproval } from '@/stores/mcpStore'
import { backendApi } from '@/api/backend'
import {
  applyStatusToMessage,
  computeEffectiveHostIds,
  usePiStore,
  type PiChatMessage
} from '@/stores/piStore'
import type { AgentModelListResult } from '@/types/arcssh'

describe('acpTimeline helpers', () => {
  it('按真实顺序生成交错渲染段并合并连续工具调用', () => {
    const msg: PiChatMessage = {
      id: 'm1',
      role: 'assistant',
      text: '已排查完毕',
      thinking: '先看端口再分析原因',
      toolCalls: [
        {
          toolCallId: 'tc1',
          toolName: 'arcssh_host_status',
          argsJson: '{"hostId":"h1"}',
          resultText: 'ok',
          isError: false,
          done: true
        },
        {
          toolCallId: 'tc2',
          toolName: 'arcssh_exec_readonly',
          argsJson: '{"hostId":"h1","command":"ss -tlnp"}',
          resultText: 'LISTEN 80',
          isError: false,
          done: true
        }
      ],
      blocks: [
        { id: 'b1', type: 'thinking', text: '先看端口', startedAt: 1000, endedAt: 2000 },
        { id: 'b2', type: 'tool', toolCallId: 'tc1', startedAt: 2000 },
        { id: 'b3', type: 'tool', toolCallId: 'tc2', startedAt: 2100 },
        { id: 'b4', type: 'thinking', text: '再分析原因', startedAt: 2500, endedAt: 3000 },
        { id: 'b5', type: 'text', text: '已排查完毕' }
      ],
      plan: [],
      status: 'done'
    }

    const segs = deriveRenderSegments(msg)
    expect(segs.map((s) => s.kind)).toEqual(['thinking', 'tool_group', 'thinking', 'text'])
    if (segs[1].kind === 'tool_group') {
      expect(segs[1].toolCalls.map((t) => t.toolCallId)).toEqual(['tc1', 'tc2'])
    }
    if (segs[0].kind === 'thinking') {
      expect(segs[0].active).toBe(false)
    }
  })

  it('兼容无 blocks 的历史消息', () => {
    const legacy: PiChatMessage = {
      id: 'old',
      role: 'assistant',
      text: '结果文本',
      thinking: '旧思考',
      toolCalls: [
        {
          toolCallId: 'tc1',
          toolName: 'arcssh_list_hosts',
          argsJson: '{}',
          resultText: '[]',
          isError: false,
          done: true
        }
      ],
      blocks: [],
      plan: [],
      status: 'done'
    }
    const segs = deriveRenderSegments(legacy)
    expect(segs.map((s) => s.kind)).toEqual(['thinking', 'tool_group', 'text'])
  })

  it('能正确解包 call_mcp_tool 并映射主机名与命令摘要', () => {
    const hosts = new Map([['h1', '杭州节点']])
    const d1 = describeToolCall(
      {
        toolCallId: 't1',
        toolName: 'arcssh_exec_readonly',
        argsJson: JSON.stringify({ hostId: 'h1', command: 'df -h /var/log' }),
        resultText: '',
        isError: false,
        done: true
      },
      hosts,
      true
    )
    expect(d1.iconKind).toBe('terminal')
    expect(d1.actionLabel).toBe('执行只读命令')
    expect(d1.hostLabel).toBe('杭州节点')
    expect(d1.summary).toBe('df -h /var/log')
    expect(d1.commandText).toBe('df -h /var/log')

    const d2 = describeToolCall(
      {
        toolCallId: 't2',
        toolName: 'call_mcp_tool',
        argsJson: JSON.stringify({
          ServerName: 'arcssh',
          ToolName: 'arcssh_sftp_read',
          Arguments: { hostId: 'h1', remotePath: '/etc/nginx/nginx.conf' }
        }),
        resultText: '',
        isError: false,
        done: true
      },
      hosts,
      true
    )
    expect(d2.iconKind).toBe('file-read')
    expect(d2.actionLabel).toBe('读取远端文件')
    expect(d2.hostLabel).toBe('杭州节点')
    expect(d2.summary).toBe('nginx.conf')
    expect(d2.filePath).toBe('/etc/nginx/nginx.conf')
  })

  it('过滤 MCP Tool arcssh_* 等冗余内部标题并本地化状态工具名', () => {
    const d = describeToolCall(
      {
        toolCallId: 't3',
        toolName: 'arcssh_list_hosts',
        title: 'MCP Tool arcssh_list_hosts',
        argsJson: '{}',
        resultText: '',
        isError: false,
        done: true
      },
      new Map(),
      true
    )
    expect(d.actionLabel).toBe('查询主机列表')
    expect(d.summary).toBe('')
    expect(localizeToolName('mcp__arcssh__arcssh_exec_readonly', true)).toBe('执行只读命令')
    expect(localizeToolName('arcssh_list_services', false)).toBe('List services')
  })

  it('解包单机命令/批量命令与列表工具的结构化 JSON 返回', () => {
    const single = parseToolResultPayload(
      JSON.stringify({
        durationMs: 310,
        exitCode: 2,
        stdout: 'line1\nline2\n',
        stderr: 'warn: partial',
        truncated: true
      }),
      'terminal',
      'arcssh_exec_readonly',
      true
    )
    expect(single.exitCode).toBe(2)
    expect(single.durationMs).toBe(310)
    expect(single.truncated).toBe(true)
    expect(single.text).toBe('line1\nline2\n[stderr]\nwarn: partial')

    const batch = parseToolResultPayload(
      JSON.stringify({
        results: [
          { hostName: 'node-a', exitCode: 0, durationMs: 85, stdout: 'up 5 days\n' },
          { hostName: 'node-b', exitCode: 1, stderr: 'timeout' }
        ]
      }),
      'terminal',
      'arcssh_exec_batch_readonly',
      true
    )
    expect(batch.exitCode).toBe(1)
    expect(batch.badgeText).toBe('2 台')
    expect(batch.text).toContain('=== node-a (exit 0, 85ms) ===')
    expect(batch.text).toContain('=== node-b (exit 1) ===')
    expect(batch.text).toContain('[stderr]\ntimeout')

    const hostsList = parseToolResultPayload(
      JSON.stringify([{ id: '1', name: 'n1' }, { id: '2', name: 'n2' }]),
      'server',
      'arcssh_list_hosts',
      true
    )
    expect(hostsList.isJsonFormatted).toBe(true)
    expect(hostsList.badgeText).toBe('2 台主机')
    expect(hostsList.text).toContain('\n')
  })

  it('清理思考摘要里的 Markdown 标记与空白并优雅截断', () => {
    const raw =
      '## 1. 第一步\n- **正在检查** `arcssh_host_status` 确认目标服务器当前端口监听状态、系统内存负载情况以及最近的错误日志'
    const headline = extractThinkingHeadline(raw)
    expect(headline).not.toContain('**')
    expect(headline).not.toContain('`')
    expect(headline.endsWith('…')).toBe(true)
    expect(headline.length).toBeLessThanOrEqual(53)
  })

  it('空 JSON 参数格式化为空字符串不占位', () => {
    expect(formatArgsForDisplay('{}')).toBe('')
    expect(formatArgsForDisplay('')).toBe('')
    expect(formatArgsForDisplay('{"a":1}')).toContain('"a": 1')
  })
})

describe('usePiStore 模型隔离与防串台', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    usePiStore.setState({
      activeDriverId: 'codex',
      drivers: [
        { id: 'codex', name: 'Codex', protocol: 'acp-stdio', command: 'codex', enabled: true },
        { id: 'agy', name: 'Antigravity', protocol: 'acp-stdio', command: 'agy', enabled: true }
      ],
      models: [{ id: 'gpt-5.4', displayName: 'GPT-5.4', provider: 'openai', thinkingLevels: [] }],
      modelResult: { driverId: 'codex', models: [], source: 'acp-live' },
      modelsLoading: false,
      selectedModel: 'gpt-5.4'
    })
  })

  it('并发拉取旧驱动模型在切走驱动后返回时不会覆盖新驱动状态', async () => {
    let resolveSlow!: (val: AgentModelListResult) => void
    const slowPromise = new Promise<AgentModelListResult>((res) => {
      resolveSlow = res
    })

    vi.spyOn(backendApi, 'listAgentModels').mockImplementation((driverId?: string) => {
      if (driverId === 'codex') return slowPromise
      return Promise.resolve({
        driverId: 'agy',
        models: [{ id: 'gemini-real', displayName: 'Gemini Real', provider: 'google', thinkingLevels: [] }],
        currentModel: 'gemini-real',
        source: 'acp-live'
      })
    })

    // 先触发 codex 的慢加载
    const pCodex = usePiStore.getState().loadModels('codex', true)

    // 模拟切驱动为 agy（直接修改状态 + 序号递增效果可通过 loadModels 新驱动与切换测试）
    usePiStore.setState({
      activeDriverId: 'agy',
      models: [],
      modelResult: null,
      selectedModel: 'default'
    })
    await usePiStore.getState().loadModels('agy', true)
    expect(usePiStore.getState().models.map((m) => m.id)).toEqual(['gemini-real'])

    // 旧请求迟到返回，必须被丢弃
    resolveSlow({
      driverId: 'codex',
      models: [{ id: 'gpt-stale', displayName: 'Stale', provider: 'openai', thinkingLevels: [] }],
      source: 'acp-live'
    })
    await pCodex

    expect(usePiStore.getState().activeDriverId).toBe('agy')
    expect(usePiStore.getState().models.map((m) => m.id)).toEqual(['gemini-real'])
    expect(usePiStore.getState().selectedModel).toBe('gemini-real')
  })
})

describe('ansi terminal output parser', () => {
  it('解析 16色/256色/TrueColor SGR 样式与复位并保留纯文本', () => {
    const raw = '\x1b[1;32mOK\x1b[0m \x1b[38;5;196mERR\x1b[0m \x1b[38;2;10;20;30mRGB\x1b[0m'
    const lines = parseAnsiSegments(raw)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toEqual([
      { text: 'OK', style: { bold: true, fg: '#a6e3a1' } },
      { text: ' ' },
      { text: 'ERR', style: { fg: '#ff0000' } },
      { text: ' ' },
      { text: 'RGB', style: { fg: '#0a141e' } }
    ])
    expect(stripAnsi(raw)).toBe('OK ERR RGB')
  })

  it('支持 \\r 行内进度覆盖刷新并剥离非颜色 CSI 与 OSC 控制序列', () => {
    const raw = '\x1b]0;ArcSSH Title\x07Downloading 10%\rDownloading 100%\nDone\x1b[2K!'
    const lines = parseAnsiSegments(raw)
    expect(lines.map((row) => row.map((s) => s.text).join(''))).toEqual([
      'Downloading 100%',
      'Done!'
    ])
    expect(stripAnsi(raw)).toBe('Downloading 100%\nDone!')
  })
})

describe('status cleanup and context metrics', () => {
  it('applyStatusToMessage 切换状态时立刻清空旧 runDetail 并按阶段清理 runToolName', () => {
    const base: PiChatMessage = {
      id: 'm-status',
      role: 'assistant',
      runId: 'r1',
      text: '',
      thinking: '',
      toolCalls: [],
      blocks: [],
      plan: [],
      runStatus: 'needs_approval',
      runDetail: 'execute',
      runToolName: 'arcssh_exec',
      status: 'streaming'
    }
    const nextAnalyzing = applyStatusToMessage(base, {
      runId: 'r1',
      status: 'analyzing',
      elapsedMs: 1200
    })
    expect(nextAnalyzing.runDetail).toBe('')
    expect(nextAnalyzing.runToolName).toBeUndefined()

    const nextTool = applyStatusToMessage(nextAnalyzing, {
      runId: 'r1',
      status: 'using_tool',
      toolName: 'arcssh_host_status',
      elapsedMs: 1500
    })
    expect(nextTool.runToolName).toBe('arcssh_host_status')

    const done = applyStatusToMessage(nextTool, {
      runId: 'r1',
      status: 'completed',
      elapsedMs: 2200,
      usage: { inputTokens: 100, outputTokens: 50, contextUsed: 1200, contextSize: 4000 }
    })
    expect(done.runDetail).toBe('')
    expect(done.runToolName).toBeUndefined()
    expect(done.contextUsed).toBe(1200)
    expect(done.contextSize).toBe(4000)
  })

  it('deriveContextMetrics 正确优先采用协议真实上限，未上报时回退已知参考窗口与缓存命中率', () => {
    const msgs: PiChatMessage[] = [
      { id: 'u1', role: 'user', text: 'q1', thinking: '', toolCalls: [], blocks: [], plan: [], status: 'done' },
      {
        id: 'a1',
        role: 'assistant',
        text: 'ans1',
        thinking: '',
        toolCalls: [],
        blocks: [],
        plan: [],
        inputTokens: 1000,
        outputTokens: 200,
        cacheReadTokens: 800,
        thoughtTokens: 50,
        contextUsed: 256000,
        contextSize: 512000,
        elapsedMs: 2200,
        firstTokenMs: 200,
        stepCount: 3,
        status: 'done'
      }
    ]
    const real = deriveContextMetrics(msgs, 'gemini-4-neon')
    expect(real.hasAnyUsage).toBe(true)
    expect(real.isEstimatedLimit).toBe(false)
    expect(real.usagePercent).toBe(50)
    expect(real.cacheHitRate).toBeCloseTo(80, 1)
    expect(real.tokensPerSec).toBeCloseTo(100, 1)

    const withoutSize: PiChatMessage[] = [
      {
        ...msgs[1],
        contextUsed: 0,
        contextSize: 0,
        inputTokens: 100_000,
        outputTokens: 500,
        cacheReadTokens: 0
      }
    ]
    const estimated = deriveContextMetrics(withoutSize, 'claude-sonnet-4-6')
    expect(estimated.isEstimatedLimit).toBe(true)
    expect(estimated.contextLimit).toBe(200_000)
    expect(estimated.usagePercent).toBe(50)

    const partialContextOnly: PiChatMessage[] = [
      {
        id: 'a-partial',
        role: 'assistant',
        text: '',
        thinking: '',
        toolCalls: [],
        blocks: [],
        plan: [],
        contextUsed: 20_605,
        contextSize: 1_048_576,
        elapsedMs: 35_800,
        firstTokenMs: 8_500,
        stepCount: 2,
        status: 'streaming'
      }
    ]
    const partial = deriveContextMetrics(partialContextOnly, 'gemini-4-neon')
    expect(partial.hasAnyUsage).toBe(true)
    expect(partial.usagePercent).toBe(2)
    expect(partial.exactUsagePercent).toBeCloseTo(1.965, 2)
    expect(partial.sessionTotalInput).toBe(0)
    expect(partial.sessionTotalOutput).toBe(0)
    expect(partial.tokensPerSec).toBeUndefined()
  })
})

describe('strict open-host scope and arcssh_ask_user parsing', () => {
  const allSaved = ['h1', 'h2', 'h3', 'h4']

  beforeEach(() => {
    usePiStore.setState({
      manualHostIds: [],
      dismissedOpenHostIds: [],
      pendingQuestions: []
    })
  })

  it('未打开任何远程主机时默认关联 0 台，打开后默认跟随并在撤掉时不反弹', () => {
    expect(computeEffectiveHostIds([], [], [], allSaved)).toEqual([])

    const openHosts = ['h1', 'h3']
    let st = usePiStore.getState()
    expect(
      computeEffectiveHostIds(openHosts, st.manualHostIds, st.dismissedOpenHostIds, allSaved)
    ).toEqual(['h1', 'h3'])

    // 撤掉已打开的 h1
    st.detachHostId('h1', openHosts)
    st = usePiStore.getState()
    expect(
      computeEffectiveHostIds(openHosts, st.manualHostIds, st.dismissedOpenHostIds, allSaved)
    ).toEqual(['h3'])

    // 手动追加未打开的 h4
    st.attachHostId('h4')
    st = usePiStore.getState()
    expect(
      computeEffectiveHostIds(openHosts, st.manualHostIds, st.dismissedOpenHostIds, allSaved)
    ).toEqual(['h3', 'h4'])

    // 一键清空归 0
    st.clearAllContextHosts(openHosts)
    st = usePiStore.getState()
    expect(
      computeEffectiveHostIds(openHosts, st.manualHostIds, st.dismissedOpenHostIds, allSaved)
    ).toEqual([])

    // 一键恢复仅已打开
    st.resetHostsToOpen()
    st = usePiStore.getState()
    expect(
      computeEffectiveHostIds(openHosts, st.manualHostIds, st.dismissedOpenHostIds, allSaved)
    ).toEqual(['h1', 'h3'])

    // 显式全选（已打开主机排前，其余手动加选主机顺序追加）
    st.selectAllContextHosts(allSaved)
    st = usePiStore.getState()
    expect(
      computeEffectiveHostIds(openHosts, st.manualHostIds, st.dismissedOpenHostIds, allSaved)
    ).toEqual(['h1', 'h3', 'h2', 'h4'])
  })

  it('describeToolCall 与 parseToolResultPayload 正确格式化 arcssh_ask_user 工具调用与问答结果', () => {
    const d = describeToolCall(
      {
        toolCallId: 'ask-1',
        toolName: 'arcssh_ask_user',
        argsJson: JSON.stringify({
          title: '确认排查范围',
          questions: [{ id: 'q1', question: '请选择要排查的节点？', options: ['节点A', '节点B'] }]
        }),
        resultText: '',
        isError: false,
        done: false
      },
      new Map(),
      true
    )
    expect(d.actionLabel).toBe('向用户确认')
    expect(d.summary).toBe('确认排查范围')

    const answered = parseToolResultPayload(
      JSON.stringify({
        status: 'answered',
        answers: [
          {
            questionId: 'q1',
            question: '请选择要排查的节点？',
            selected: ['节点A'],
            customText: '只看 nginx 错误日志'
          }
        ]
      }),
      'tool',
      'arcssh_ask_user',
      true
    )
    expect(answered.badgeText).toBe('已回答')
    expect(answered.text).toContain('Q: 请选择要排查的节点？')
    expect(answered.text).toContain('A: 节点A；只看 nginx 错误日志')

    const skipped = parseToolResultPayload(
      JSON.stringify({ status: 'cancelled', answers: [] }),
      'tool',
      'arcssh_ask_user',
      true
    )
    expect(skipped.badgeText).toBe('已跳过')
  })

  it('正确识别并本地化带动态哈希后缀的 ArcSSH MCP 工具名', () => {
    expect(isArcSshServerName('arcssh')).toBe(true)
    expect(isArcSshServerName('arcssh_d283f580')).toBe(true)
    expect(isArcSshServerName('arcssh-a1b2c3d4')).toBe(true)
    expect(isArcSshServerName('arcssh_evil')).toBe(false)
    expect(isArcSshServerName('other')).toBe(false)

    expect(localizeToolName('arcssh_d283f580/arcssh_exec_readonly', true)).toBe('执行只读命令')
    expect(localizeToolName('mcp__arcssh_d283f580__arcssh_ask_user', true)).toBe('向用户确认')
    expect(localizeToolName('mcp(arcssh_d283f580/arcssh_exec_readonly)', true)).toBe('执行只读命令')

    const hosts = new Map([['h1', '固态mysql']])
    const d1 = describeToolCall(
      {
        toolCallId: 'hx-1',
        toolName: 'arcssh_d283f580/arcssh_exec_readonly',
        title: 'MCP Tool arcssh_d283f580/arcssh_exec_readonly',
        argsJson: JSON.stringify({ hostId: 'h1', command: 'ss -tulpn' }),
        resultText: '',
        isError: false,
        done: true
      },
      hosts,
      true
    )
    expect(d1.iconKind).toBe('terminal')
    expect(d1.actionLabel).toBe('执行只读命令')
    expect(d1.hostLabel).toBe('固态mysql')
    expect(d1.summary).toBe('ss -tulpn')

    const d2 = describeToolCall(
      {
        toolCallId: 'hx-2',
        toolName: 'call_mcp_tool',
        argsJson: JSON.stringify({
          ServerName: 'arcssh_d283f580',
          ToolName: 'arcssh_exec_readonly',
          Arguments: { hostId: 'h1', command: 'docker ps -a' }
        }),
        resultText: '',
        isError: false,
        done: true
      },
      hosts,
      true
    )
    expect(d2.actionLabel).toBe('执行只读命令')
    expect(d2.hostLabel).toBe('固态mysql')
    expect(d2.summary).toBe('docker ps -a')
  })

  it('isInlineDrawerApproval 正确分层路由 pi-agent-external 审批请求', () => {
    const baseReq = {
      requestId: 'ext-1',
      tool: 'other_srv/search_docs',
      callerSource: 'pi-agent-external' as const,
      hostId: '',
      hostName: '外部 MCP · other_srv',
      command: 'query',
      argumentsJson: '{}',
      risk: 'write' as const,
      reasons: ['external'],
      allowTimed: false,
      createdAt: 0,
      expiresAt: 60_000
    }
    expect(isInlineDrawerApproval(baseReq, [], true)).toBe(true)
    expect(isInlineDrawerApproval(baseReq, [], false)).toBe(false)
    expect(isInlineDrawerApproval({ ...baseReq, risk: 'high_risk' }, [], true)).toBe(false)
    expect(isInlineDrawerApproval({ ...baseReq, callerSource: 'external-mcp' }, [], true)).toBe(false)
  })

  it('语义化 run_command 等外部工具并优先使用 toolSummary 防止长命令溢出标题', () => {
    const longCmd =
      "$j28 = Get-Content -Raw 'C:\\Users\\demo\\steps\\28\\output.txt' | ConvertFrom-Json; " +
      'Write-Output ("len=" + $j28.stdout.Length); '.repeat(4)
    const d = describeToolCall(
      {
        toolCallId: 'rc-1',
        toolName: 'run_command',
        title: longCmd,
        argsJson: JSON.stringify({
          CommandLine: longCmd,
          toolSummary: '检查截断状态与本地套接字连接'
        }),
        resultText: '',
        isError: false,
        done: false
      },
      new Map(),
      true
    )
    expect(d.iconKind).toBe('terminal')
    expect(d.actionLabel).toBe('执行本机命令')
    expect(d.summary).toBe('检查截断状态与本地套接字连接')
    expect(d.commandText).toBe(longCmd.trim())
    expect(localizeToolName('update_steps', true)).toBe('更新排查步骤')
    expect(localizeToolName('search_web', false)).toBe('Web search')
  })
})
