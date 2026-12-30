import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { PromptAction, PromptTimer } from '@/components/ai-elements/prompt-controls'
import { AlertTriangle, Check, ChevronDown, Copy, Layers, Server, ShieldAlert, Terminal, X } from '@/components/icons'
import { localizeToolName } from '@/components/pi/acpTimeline'
import { AppModal } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Input } from '@/components/ui/input'
import { StatusBadge } from '@/components/ui/status-badge'
import { useI18n } from '@/lib/i18n'
import { copyTextCrossPlatform } from '@/lib/platform'
import { cn } from '@/lib/utils'
import { useHostsStore } from '@/stores/hostsStore'
import { isInlineDrawerApproval, useMcpStore } from '@/stores/mcpStore'
import { useUiStore } from '@/stores/uiStore'
import type { McpApprovalRequest } from '@/types/arcssh'

function ApprovalPreview({ req, inline }: { req: McpApprovalRequest; inline: boolean }) {
  const { t, isZh } = useI18n()
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(false), 1600)
    return () => window.clearTimeout(timer)
  }, [copied])
  const text = req.command || req.argumentsJson
  const copy = async () => {
    if (await copyTextCrossPlatform(text)) setCopied(true)
    else toast.error(isZh ? '复制失败，请手动选择内容' : 'Copy failed. Select the text to copy it.')
  }
  return (
    <div className="overflow-hidden rounded-lg border border-line bg-surface-2">
      <div className="flex items-center justify-between gap-2 border-b border-line-subtle px-2.5 py-1">
        <div className="flex min-w-0 items-center gap-1.5 text-sm text-muted-foreground">
          <Terminal className="size-4 shrink-0" />
          <span className="truncate font-medium" title={req.tool}>{localizeToolName(req.tool, isZh)}</span>
        </div>
        <Button size="sm" variant="ghost" className="min-w-[4.75rem] justify-start" onClick={() => void copy()}>
          {copied ? <Check className="text-success" aria-hidden="true" /> : <Copy aria-hidden="true" />}
          {copied ? t('common.copied') : t('common.copy')}
        </Button>
      </div>
      <pre dir="ltr" className={cn('selectable overflow-auto whitespace-pre-wrap break-all p-3 font-mono leading-relaxed text-foreground', inline ? 'max-h-32 text-sm' : 'max-h-60 text-base')}>{text}</pre>
    </div>
  )
}

export function ApprovalPrompt({
  req, inline = false, count = 1
}: {
  req: McpApprovalRequest
  inline?: boolean
  count?: number
}) {
  const { isZh, t } = useI18n()
  const respond = useMcpStore((s) => s.respondApproval)
  type Decision = Parameters<typeof respond>[1]
  const production = useHostsStore((s) => Boolean(req.isProduction || s.hosts.find((h) => h.id === req.hostId)?.isProduction))
  const [pending, setPending] = useState<Decision | null>(null)
  const submitting = pending !== null
  const [timed, setTimed] = useState(false)
  const [word, setWord] = useState('')
  const required = req.requireConfirmWord?.trim()
  const ready = !required || word.trim() === required
  const high = req.risk === 'high_risk'
  const canAllowTimed = req.allowTimed && !high && !production
  const scope = !production && !required && req.sessionScope
  const externalTool = req.callerSource === 'pi-agent-external'
  const source = {
    'pi-agent': isZh ? '内置助手' : 'AI assistant',
    'pi-agent-external': isZh ? '外部工具' : 'External tool',
    'http-mcp': 'HTTP MCP',
    'external-mcp': 'stdio MCP'
  }[req.callerSource]
  const title = externalTool
    ? isZh ? '确认调用外部工具' : 'Confirm external tool'
    : req.tool.startsWith('arcssh_exec') ? isZh ? '确认执行命令' : 'Confirm command'
      : isZh ? '确认操作' : 'Confirm operation'
  const approve = async (decision: Decision) => {
    if (submitting || (decision !== 'deny' && !ready)) return
    setPending(decision)
    try {
      await respond(req.requestId, decision, decision === 'deny' ? '' : word.trim())
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setPending(null)
    }
  }
  const actionClass = scope ? 'max-sm:gap-1 max-sm:px-1.5' : undefined
  const actions = (
    <>
      <PromptAction
        icon={X}
        variant="outline"
        className={actionClass}
        title={inline ? undefined : t('common.cancel') + ' (Esc)'}
        aria-keyshortcuts={inline ? undefined : 'Escape'}
        disabled={submitting}
        pending={pending === 'deny'}
        onClick={() => void approve('deny')}
      >
        {t('common.cancel')}
      </PromptAction>
      {scope && (
        <PromptAction
          icon={Layers}
          variant="outline"
          className={actionClass}
          disabled={submitting}
          pending={pending === 'session'}
          onClick={() => void approve('session')}
        >
          {isZh ? '放行同类' : 'Allow similar'}
        </PromptAction>
      )}
      <PromptAction
        icon={Check}
        className={actionClass}
        variant={production || req.riskLevel === 'critical' ? 'destructive' : 'default'}
        disabled={submitting || !ready}
        pending={pending === 'once' || pending === 'hour'}
        onClick={() => void approve(canAllowTimed && timed ? 'hour' : 'once')}
      >
        {canAllowTimed && timed ? isZh ? '放行 1 小时' : 'Allow for 1h' : isZh ? '放行本次' : 'Allow once'}
      </PromptAction>
    </>
  )
  const clock = (
    <div className="flex items-center gap-3">
      {count > 1 && <span className="text-sm text-muted-foreground">{isZh ? `待确认 ${count} 项` : `${count} pending`}</span>}
      <PromptTimer expiresAt={req.expiresAt} />
    </div>
  )
  const body = (
    <div className="min-w-0 space-y-3">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
        <span className="inline-flex min-w-0 items-center gap-1.5 font-medium">
          <Server className="size-4 shrink-0 text-muted-foreground" />
          <span className="selectable break-all">{req.hostName || req.hostId || req.tool}</span>
        </span>
        {production && <StatusBadge tone="danger">{isZh ? '生产环境' : 'Production'}</StatusBadge>}
        {high && <StatusBadge tone="danger">{req.riskLevel === 'critical' ? (isZh ? '极高危' : 'Critical') : (isZh ? '高危' : 'High risk')}</StatusBadge>}
        <span className="min-w-0 break-all text-sm text-muted-foreground">
          {isZh ? '来自 ' : 'From '}{req.clientName ? `${req.clientName} (${source})` : source}
        </span>
      </div>
      <ApprovalPreview req={req} inline={inline} />
      {Boolean(req.reasons?.length) && (
        <div className="flex gap-2 text-sm leading-relaxed">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />
          <div className="min-w-0 space-y-1 [overflow-wrap:anywhere]">
            {req.reasons.map((reason, i) => <p key={i}>{reason}</p>)}
            {req.saferSuggestion && <p className="text-muted-foreground">{req.saferSuggestion}</p>}
          </div>
        </div>
      )}
      {req.command && req.argumentsJson && req.argumentsJson !== '{}' && (
        <Collapsible>
          <CollapsibleTrigger asChild>
            <Button variant="ghost" size="sm" className="group -ml-1.5">
              <ChevronDown className="transition-transform group-data-[state=open]:rotate-180" />
              {isZh ? '原始参数' : 'Request arguments'}
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <pre dir="ltr" className="selectable mt-1 max-h-44 overflow-auto whitespace-pre-wrap break-all rounded-md bg-surface-2 p-2.5 font-mono text-sm leading-relaxed">{req.tool}{'\n'}{req.argumentsJson}</pre>
          </CollapsibleContent>
        </Collapsible>
      )}
      {required && (
        <label className="block space-y-1.5 font-medium">
          <span>{isZh ? '输入 ' : 'Type '}<code className="selectable font-mono text-danger">{required}</code>{isZh ? ' 后放行' : ' to allow'}</span>
          <Input value={word} onChange={(e) => setWord(e.target.value)} autoComplete="off" spellCheck={false} className="font-mono" />
        </label>
      )}
      {canAllowTimed && (
        <label className="flex cursor-pointer items-center gap-2 text-sm">
          <Checkbox checked={timed} onCheckedChange={(v) => setTimed(v === true)} disabled={submitting} />
          {isZh ? '1 小时内相同操作免确认' : 'Remember this exact operation for 1 hour'}
        </label>
      )}
      {scope && (
        <div className="space-y-1 border-t border-line-subtle pt-2.5 text-sm">
          <div className="font-medium">
            {isZh ? '本次会话仅放行这台主机上的等价命令' : 'Only equivalent commands on this host in this session'}
          </div>
          {scope !== req.command && <code dir="ltr" className="selectable block break-all text-muted-foreground">{scope}</code>}
        </div>
      )}
    </div>
  )
  if (inline) {
    return (
      <section className="min-w-0 space-y-3 rounded-lg border border-line bg-surface-1 p-3 text-base">
        <div className="flex items-center justify-between gap-2 font-medium">
          <span className="inline-flex items-center gap-1.5"><ShieldAlert className="size-4 text-warning" />{title}</span>
          {clock}
        </div>
        {body}
        <div className="flex flex-wrap justify-end gap-2">{actions}</div>
      </section>
    )
  }
  return (
    <AppModal
      open
      title={title}
      icon={<ShieldAlert className="size-4" />}
      size="md"
      tone={production || high ? 'danger' : 'warning'}
      showCloseButton={false}
      preventOutsideClose
      onEscapeKeyDown={(e) => {
        e.preventDefault()
        void approve('deny')
      }}
      headerExtra={clock}
      footerRight={actions}
    >
      {body}
    </AppModal>
  )
}

export function McpApprovalDialog() {
  const hosts = useHostsStore((s) => s.hosts)
  const drawerOpen = useUiStore((s) => s.piDrawerOpen)
  const queue = useMcpStore((s) => s.approvalQueue).filter((req) => !isInlineDrawerApproval(req, hosts, drawerOpen))
  const current = queue[0]
  // 切换请求时清空确认词、免审选择和已展开的参数。
  return current ? <ApprovalPrompt key={current.requestId} req={current} count={queue.length} /> : null
}

export default McpApprovalDialog
