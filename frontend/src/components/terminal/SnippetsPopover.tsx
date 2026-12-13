import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { toast } from 'sonner'
import {
  BookMarked,
  Layers,
  Pencil,
  Pin,
  PinOff,
  Play,
  Plus,
  Send,
  ShieldAlert,
  Trash2
} from '@/components/icons'
import { formatShortcutDisplay, resolveKeybindings } from '@/lib/keybindings'
import { modKeyLabel } from '@/lib/platform'
import { focusTerminal, sendInputToTerminal } from '@/lib/terminalRegistry'
import { collectLeafPanes, useSessionsStore } from '@/stores/sessionsStore'
import { selectFilteredSnippets, useSnippetsStore } from '@/stores/snippetsStore'
import { useHostsStore } from '@/stores/hostsStore'
import { useUiStore } from '@/stores/uiStore'
import type { Snippet } from '@/types/arcssh'
import { OPEN_SNIPPETS_EVENT } from '@/components/terminal/TerminalShellInstance'
import { AppModal } from '@/components/ui/app-dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { SectionCard, SettingRow, FormField } from '@/components/ui/surface'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/lib/utils'

// ============================================================================
// 参数化模板变量解析与记忆存储（供 SnippetsPopover 与 PinnedSnippetBar 共享）
// ============================================================================

export const RUN_SNIPPET_EVENT = 'arcssh:run-snippet'

export interface RunSnippetEventDetail {
  snippet: Snippet
  sessionId?: string
  shellId?: string
  mode?: 'run' | 'insert'
}

const VAR_STORAGE_KEY = 'arcssh.snippetVars.v1'
const TEMPLATE_VAR_RE = /\{\{\s*([^{}:]+?)(?::([^{}]*))?\s*\}\}/g

export interface TemplateVarDef {
  name: string
  defaultValue: string
}

let varCache: Record<string, string> | null = null

function loadVarMemory(): Record<string, string> {
  if (varCache) return varCache
  try {
    const raw = window.localStorage?.getItem(VAR_STORAGE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as unknown
      if (parsed && typeof parsed === 'object') {
        varCache = { ...(parsed as Record<string, string>) }
        return varCache
      }
    }
  } catch {
    // 忽略受限存储环境
  }
  varCache = {}
  return varCache
}

export function getRememberedVarValue(name: string): string | undefined {
  return loadVarMemory()[name]
}

export function rememberVarValues(values: Record<string, string>): void {
  const mem = loadVarMemory()
  let changed = false
  for (const [k, v] of Object.entries(values)) {
    if (k && v !== undefined && mem[k] !== v) {
      mem[k] = v
      changed = true
    }
  }
  if (!changed) return
  try {
    const keys = Object.keys(mem)
    if (keys.length > 200) {
      for (const oldKey of keys.slice(0, keys.length - 200)) {
        delete mem[oldKey]
      }
    }
    window.localStorage?.setItem(VAR_STORAGE_KEY, JSON.stringify(mem))
  } catch {
    // 忽略配额异常
  }
}

export function extractTemplateVars(body: string): TemplateVarDef[] {
  const result: TemplateVarDef[] = []
  const byName = new Map<string, TemplateVarDef>()
  const re = new RegExp(TEMPLATE_VAR_RE.source, 'g')
  let m: RegExpExecArray | null
  while ((m = re.exec(body)) !== null) {
    const name = m[1].trim()
    if (!name) continue
    const defVal = (m[2] ?? '').trim()
    const existing = byName.get(name)
    if (!existing) {
      const entry: TemplateVarDef = { name, defaultValue: defVal }
      byName.set(name, entry)
      result.push(entry)
    } else if (!existing.defaultValue && defVal) {
      existing.defaultValue = defVal
    }
  }
  return result
}

export function renderTemplateCommand(body: string, values: Record<string, string>): string {
  const re = new RegExp(TEMPLATE_VAR_RE.source, 'g')
  return body.replace(re, (_full, rawName: string, rawDefault?: string) => {
    const name = rawName.trim()
    const provided = values[name]
    if (provided !== undefined && provided !== '') return provided
    return (rawDefault ?? '').trim()
  })
}

export function resolveActiveShellTarget(
  sessionId?: string,
  shellId?: string
): { sessionId: string; shellId: string; targetLabel: string } {
  const state = useSessionsStore.getState()
  let sid = sessionId || state.activeSessionId || ''
  let shId = shellId || ''

  if (!shId && sid) {
    shId = state.activeShellBySession[sid] || state.sessionById[sid]?.shells[0]?.shellId || ''
  }
  if (!shId && state.activeTabId) {
    const tab = state.tabs.find((t) => t.tabId === state.activeTabId)
    if (tab) {
      const leaves = collectLeafPanes(tab.root)
      const focusedLeaf = leaves.find((l) => l.paneId === tab.focusedPaneId) ?? leaves[0]
      if (focusedLeaf) {
        sid = focusedLeaf.sessionId
        shId = focusedLeaf.shellId
      }
    }
  }
  const sess = sid ? state.sessionById[sid] : undefined
  const targetLabel = sess ? sess.hostName || sess.host : '当前终端'
  return { sessionId: sid, shellId: shId, targetLabel }
}

/**
 * 统一执行/填入快捷命令（自动处理高危命令二次确认、广播同步与终端焦点归还）。
 */
export function dispatchSnippetCommand(options: {
  snippet: Snippet
  command: string
  execute: boolean
  sessionId?: string
  shellId?: string
  onSendCommand?: (command: string, execute: boolean) => void
}): void {
  const { snippet, command, execute, sessionId, shellId, onSendCommand } = options
  const target = resolveActiveShellTarget(sessionId, shellId)

  const performSend = () => {
    if (onSendCommand) {
      onSendCommand(command, execute)
      return
    }
    if (!target.shellId) {
      toast.warning('当前没有活动的终端')
      return
    }
    const payload =
      execute && !command.endsWith('\r') && !command.endsWith('\n') ? `${command}\r` : command
    if (!sendInputToTerminal(target.shellId, payload)) {
      toast.warning('当前终端未就绪')
      return
    }
    const state = useSessionsStore.getState()
    if (state.broadcast.enabled && state.broadcast.inputMode === 'realtime') {
      state.sendBroadcastInput(payload, target.shellId)
    }
    focusTerminal(target.shellId)
  }

  if (execute && snippet.dangerous) {
    const sess = target.sessionId ? useSessionsStore.getState().sessionById[target.sessionId] : undefined
    const isProd = Boolean(
      sess?.hostId && useHostsStore.getState().hosts.find((h) => h.id === sess.hostId)?.isProduction
    )
    useUiStore.getState().requestDangerousCommandConfirm({
      title: `确认执行高危片段「${snippet.name}」`,
      command,
      targetLabel: target.targetLabel,
      isProduction: isProd,
      onConfirm: performSend,
      onCancel: () => {
        if (target.shellId) focusTerminal(target.shellId)
      }
    })
    return
  }

  performSend()
}

// ============================================================================
// 共享子弹窗：模板变量填参弹窗
// ============================================================================

export interface SnippetVariablesDialogProps {
  snippet: Snippet | null
  initialExecute: boolean
  onClose: () => void
  onSubmit: (renderedCommand: string, execute: boolean) => void
  onOpenBatch?: (renderedCommand: string) => void
}

export function SnippetVariablesDialog({
  snippet,
  initialExecute,
  onClose,
  onSubmit,
  onOpenBatch
}: SnippetVariablesDialogProps) {
  if (!snippet) return null
  return (
    <SnippetVariablesDialogBody
      snippet={snippet}
      initialExecute={initialExecute}
      onClose={onClose}
      onSubmit={onSubmit}
      onOpenBatch={onOpenBatch}
    />
  )
}

function SnippetVariablesDialogBody({
  snippet,
  initialExecute,
  onClose,
  onSubmit,
  onOpenBatch
}: Omit<SnippetVariablesDialogProps, 'snippet'> & { snippet: Snippet }) {
  const vars = useMemo(() => extractTemplateVars(snippet.body), [snippet.body])
  const [values, setValues] = useState<Record<string, string>>(() => {
    const init: Record<string, string> = {}
    for (const v of vars) {
      const remembered = getRememberedVarValue(v.name)
      init[v.name] = remembered !== undefined ? remembered : v.defaultValue
    }
    return init
  })

  useEffect(() => {
    const init: Record<string, string> = {}
    for (const v of vars) {
      const remembered = getRememberedVarValue(v.name)
      init[v.name] = remembered !== undefined ? remembered : v.defaultValue
    }
    setValues(init)
  }, [snippet.id, vars])

  const renderedCommand = useMemo(
    () => renderTemplateCommand(snippet.body, values),
    [snippet.body, values]
  )

  const validateRequired = () => {
    for (const v of vars) {
      const val = (values[v.name] ?? '').trim() || v.defaultValue
      if (!val) {
        toast.warning(`请填写参数「${v.name}」`)
        return false
      }
    }
    return true
  }

  const handleConfirm = (execute: boolean) => {
    if (!validateRequired()) return
    rememberVarValues(values)
    onSubmit(renderedCommand, execute)
    onClose()
  }

  const handleBatch = () => {
    if (!onOpenBatch || !validateRequired()) return
    rememberVarValues(values)
    onOpenBatch(renderedCommand)
    onClose()
  }

  return (
    <AppModal
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
      title={
        <span className="inline-flex items-center gap-2">
          <span>填写参数 · {snippet.name}</span>
          {snippet.dangerous && (
            <Badge
              variant="secondary"
              className="bg-[var(--status-danger-bg)] text-danger"
            >
              高危
            </Badge>
          )}
        </span>
      }
      size="md"
      footerLeft={
        onOpenBatch ? (
          <Button variant="secondary" size="lg" onClick={handleBatch}>
            <Layers className="size-4" />
            <span>批量发送</span>
          </Button>
        ) : undefined
      }
      footerRight={
        <>
          <Button variant="secondary" size="lg" onClick={onClose}>
            取消
          </Button>
          <Button
            variant={initialExecute ? 'secondary' : 'default'}
            size="lg"
            onClick={() => handleConfirm(false)}
          >
            <Send className="size-4" />
            <span>填入终端</span>
          </Button>
          <Button
            variant={snippet.dangerous ? 'destructive' : initialExecute ? 'default' : 'secondary'}
            size="lg"
            onClick={() => handleConfirm(true)}
          >
            <Play className="size-4" />
            <span>立即执行</span>
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {vars.map((v, idx) => (
            <FormField key={v.name} label={v.name} required={!v.defaultValue}>
              <Input
                autoFocus={idx === 0}
                value={values[v.name] ?? ''}
                placeholder={v.defaultValue || `输入 ${v.name}`}
                className="font-mono text-sm"
                onChange={(e) =>
                  setValues((prev) => ({
                    ...prev,
                    [v.name]: e.target.value
                  }))
                }
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    handleConfirm(e.ctrlKey || e.metaKey || initialExecute)
                  }
                }}
              />
            </FormField>
          ))}
        </div>

        <div className="space-y-1.5">
          <div className="text-sm font-medium text-muted-foreground">命令预览</div>
          <pre className="max-h-36 overflow-auto rounded-lg bg-terminal p-2.5 font-mono text-sm text-foreground whitespace-pre-wrap break-all">
            {renderedCommand}
          </pre>
        </div>
      </div>
    </AppModal>
  )
}

// ============================================================================
// 批量发送到多台已连会话弹窗（门卫短路）
// ============================================================================

const HOST_COLOR_DOT: Record<string, string> = {
  red: 'bg-env-red',
  orange: 'bg-env-orange',
  blue: 'bg-env-blue',
  green: 'bg-env-green',
  purple: 'bg-env-purple'
}

interface BatchSendModalProps {
  snippet: Snippet | null
  command: string
  onClose: () => void
}

function BatchSendModal({ snippet, command, onClose }: BatchSendModalProps) {
  if (!snippet) return null
  return <BatchSendModalBody snippet={snippet} command={command} onClose={onClose} />
}

function BatchSendModalBody({
  snippet,
  command,
  onClose
}: {
  snippet: Snippet
  command: string
  onClose: () => void
}) {
  const sessions = useSessionsStore((s) => s.sessions)
  const hosts = useHostsStore((s) => s.hosts)

  const connectedSessions = useMemo(
    () => sessions.filter((s) => s.status === 'connected' && s.shells.length > 0),
    [sessions]
  )

  const hostColorById = useMemo(() => {
    const map = new Map<string, string>()
    for (const h of hosts) {
      if (h.color) map.set(h.id, h.color)
    }
    return map
  }, [hosts])

  const [selectedIds, setSelectedIds] = useState<string[]>(() =>
    connectedSessions.map((s) => s.sessionId)
  )

  const allSelected =
    connectedSessions.length > 0 && selectedIds.length === connectedSessions.length

  const toggleAll = () => {
    if (allSelected) setSelectedIds([])
    else setSelectedIds(connectedSessions.map((s) => s.sessionId))
  }

  const toggleOne = (sid: string) => {
    setSelectedIds((prev) =>
      prev.includes(sid) ? prev.filter((id) => id !== sid) : [...prev, sid]
    )
  }

  const executeBatch = (execute: boolean) => {
    const targets = connectedSessions.filter((s) => selectedIds.includes(s.sessionId))
    if (targets.length === 0) {
      toast.warning('请至少选择一台已连会话')
      return
    }

    const doSend = () => {
      const state = useSessionsStore.getState()
      const payload =
        execute && !command.endsWith('\r') && !command.endsWith('\n') ? `${command}\r` : command
      let sent = 0
      for (const sess of targets) {
        const shId = state.activeShellBySession[sess.sessionId] || sess.shells[0]?.shellId
        if (shId && sendInputToTerminal(shId, payload)) {
          sent += 1
        }
      }
      if (sent > 0) {
        toast.success(`已${execute ? '执行' : '填入'}到 ${sent} 台会话`)
      } else {
        toast.warning('目标会话终端尚未就绪')
      }
      onClose()
    }

    if (execute && snippet.dangerous) {
      const prodIds = new Set(hosts.filter((h) => h.isProduction).map((h) => h.id))
      const hasProdTarget = targets.some((t) => Boolean(t.hostId && prodIds.has(t.hostId)))
      onClose()
      useUiStore.getState().requestDangerousCommandConfirm({
        title: `确认批量执行「${snippet.name}」`,
        command,
        targetLabel: `${targets.length} 台会话`,
        isProduction: hasProdTarget,
        onConfirm: doSend
      })
      return
    }

    doSend()
  }

  return (
    <AppModal
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
      title={`批量发送 · ${snippet.name}`}
      size="md"
      footerLeft={
        <span className="text-sm text-muted-foreground tabular-nums">
          已选 {selectedIds.length} / {connectedSessions.length} 台
        </span>
      }
      footerRight={
        <>
          <Button variant="secondary" size="lg" onClick={onClose}>
            取消
          </Button>
          <Button
            variant="secondary"
            size="lg"
            disabled={selectedIds.length === 0}
            onClick={() => executeBatch(false)}
          >
            <Send className="size-4" />
            <span>批量填入</span>
          </Button>
          <Button
            variant={snippet.dangerous ? 'destructive' : 'default'}
            size="lg"
            disabled={selectedIds.length === 0}
            onClick={() => executeBatch(true)}
          >
            <Play className="size-4" />
            <span>批量执行</span>
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <pre className="max-h-28 overflow-auto rounded-lg bg-terminal p-2.5 font-mono text-sm text-foreground whitespace-pre-wrap break-all">
          {command}
        </pre>

        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-base font-medium text-foreground">选择目标会话</span>
            {connectedSessions.length > 0 && (
              <Button variant="ghost" size="xs" onClick={toggleAll}>
                {allSelected ? '取消全选' : '全选'}
              </Button>
            )}
          </div>

          {connectedSessions.length === 0 ? (
            <div className="rounded-lg bg-group py-6 text-center text-sm text-muted-foreground">
              暂无已连接的会话
            </div>
          ) : (
            <div className="max-h-48 space-y-0.5 overflow-y-auto rounded-lg bg-group p-1.5">
              {connectedSessions.map((sess) => {
                const checked = selectedIds.includes(sess.sessionId)
                const color = hostColorById.get(sess.hostId)
                return (
                  <label
                    key={sess.sessionId}
                    className={cn(
                      'flex cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-base transition-colors',
                      checked ? 'bg-selected text-foreground' : 'hover:bg-hover'
                    )}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <Checkbox
                        checked={checked}
                        onCheckedChange={() => toggleOne(sess.sessionId)}
                      />
                      <span
                        className={cn(
                          'size-1.5 shrink-0 rounded-full',
                          (color && HOST_COLOR_DOT[color]) || 'bg-success'
                        )}
                      />
                      <span className="truncate font-medium">{sess.hostName || sess.host}</span>
                    </span>
                    <span className="shrink-0 font-mono text-sm text-muted-foreground">
                      {sess.username}@{sess.host}:{sess.port}
                    </span>
                  </label>
                )
              })}
            </div>
          )}
        </div>
      </div>
    </AppModal>
  )
}

// ============================================================================
// 主组件：快捷命令弹窗（支持键盘直呼、变量模板、高危确认、置顶切换、批量下发）
// ============================================================================

export interface SnippetsPopoverProps {
  sessionId?: string
  shellId?: string
  onSendCommand?: (command: string, execute: boolean) => void
  open?: boolean
  onOpenChange?: (open: boolean) => void
  trigger?: React.ReactNode
  side?: 'top' | 'bottom' | 'left' | 'right'
  align?: 'start' | 'center' | 'end'
  /** 是否响应全局 arcssh:open-snippets 快捷键事件（工作区状态栏实例建议开启） */
  listenGlobalEvent?: boolean
}

export function SnippetsPopover({
  sessionId,
  shellId,
  onSendCommand,
  open: controlledOpen,
  onOpenChange,
  trigger,
  side = 'top',
  align = 'end',
  listenGlobalEvent = true
}: SnippetsPopoverProps = {}) {
  const {
    snippets,
    loaded,
    loadSnippets,
    saveSnippet,
    deleteSnippet,
    togglePinned
  } = useSnippetsStore(
    useShallow((s) => ({
      snippets: s.snippets,
      loaded: s.loaded,
      loadSnippets: s.loadSnippets,
      saveSnippet: s.saveSnippet,
      deleteSnippet: s.deleteSnippet,
      togglePinned: s.togglePinned
    }))
  )

  const keybindingOverrides = useHostsStore((s) => s.prefs.keybindings)
  const snippetsShortcutLabel = useMemo(() => {
    const resolved = resolveKeybindings(keybindingOverrides)
    const formatted = formatShortcutDisplay(resolved['terminal.snippets'])
    return formatted && formatted !== '未绑定' ? formatted : ''
  }, [keybindingOverrides])

  const [internalOpen, setInternalOpen] = useState(false)
  const open = controlledOpen !== undefined ? controlledOpen : internalOpen

  const setOpen = useCallback(
    (next: boolean) => {
      if (controlledOpen === undefined) setInternalOpen(next)
      onOpenChange?.(next)
    },
    [controlledOpen, onOpenChange]
  )

  const [query, setQuery] = useState('')
  const [selectedTag, setSelectedTag] = useState('全部')
  const [activeIndex, setActiveIndex] = useState(0)

  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const itemRefs = useRef<Array<HTMLDivElement | null>>([])

  // 片段编辑弹窗状态
  const [editOpen, setEditOpen] = useState(false)
  const [draftId, setDraftId] = useState('')
  const [draftName, setDraftName] = useState('')
  const [draftShell, setDraftShell] = useState<'linux' | 'powershell'>('linux')
  const [draftTags, setDraftTags] = useState('')
  const [draftBody, setDraftBody] = useState('')
  const [draftPinned, setDraftPinned] = useState(false)
  const [draftDangerous, setDraftDangerous] = useState(false)
  const [saving, setSaving] = useState(false)

  // 变量填参与批量下发弹窗状态
  const [varPrompt, setVarPrompt] = useState<{
    snippet: Snippet
    execute: boolean
    sessionId?: string
    shellId?: string
  } | null>(null)
  const [batchPrompt, setBatchPrompt] = useState<{ snippet: Snippet; command: string } | null>(null)

  // 监听 arcssh:open-snippets 与 arcssh:run-snippet 事件（支持键盘直呼、右键与 CommandPalette 统一执行）
  const openRef = useRef(open)
  openRef.current = open

  useEffect(() => {
    if (!listenGlobalEvent) return
    const matchesTarget = (targetSessionId?: string, targetShellId?: string): boolean => {
      if (targetShellId && shellId && targetShellId !== shellId) return false
      if (targetSessionId && sessionId && targetSessionId !== sessionId) return false
      // 仅当前活跃会话对应的实例响应，避免多开标签同时弹出多个弹窗
      if (sessionId) {
        const activeSid = useSessionsStore.getState().activeSessionId
        if (activeSid && activeSid !== sessionId) return false
      }
      return true
    }

    const onGlobalOpen = (ev: Event) => {
      const detail = (
        ev as CustomEvent<{ sessionId?: string; shellId?: string; forceOpen?: boolean }>
      ).detail
      if (!matchesTarget(detail?.sessionId, detail?.shellId)) return
      setOpen(detail?.forceOpen ? true : !openRef.current)
    }

    const onRunSnippet = (ev: Event) => {
      const detail = (ev as CustomEvent<RunSnippetEventDetail>).detail
      if (!detail?.snippet) return
      if (!matchesTarget(detail.sessionId, detail.shellId)) return
      const targetSessionId = detail.sessionId || sessionId
      const targetShellId = detail.shellId || shellId
      const execute = (detail.mode ?? 'run') === 'run'
      setOpen(false)
      if (extractTemplateVars(detail.snippet.body).length > 0) {
        setVarPrompt({
          snippet: detail.snippet,
          execute,
          sessionId: targetSessionId,
          shellId: targetShellId
        })
        return
      }
      dispatchSnippetCommand({
        snippet: detail.snippet,
        command: detail.snippet.body,
        execute,
        sessionId: targetSessionId,
        shellId: targetShellId,
        onSendCommand
      })
    }

    window.addEventListener(OPEN_SNIPPETS_EVENT, onGlobalOpen)
    window.addEventListener(RUN_SNIPPET_EVENT, onRunSnippet)
    return () => {
      window.removeEventListener(OPEN_SNIPPETS_EVENT, onGlobalOpen)
      window.removeEventListener(RUN_SNIPPET_EVENT, onRunSnippet)
    }
  }, [listenGlobalEvent, onSendCommand, sessionId, shellId, setOpen])

  useEffect(() => {
    if (!open) return
    if (!loaded) {
      void loadSnippets().catch((err) =>
        toast.error(err instanceof Error ? err.message : String(err))
      )
    }
    setActiveIndex(0)
    const id = requestAnimationFrame(() => {
      searchInputRef.current?.focus()
      searchInputRef.current?.select()
    })
    return () => cancelAnimationFrame(id)
  }, [open, loaded, loadSnippets])

  const allTags = useMemo(() => {
    const set = new Set<string>(['全部'])
    for (const s of snippets) {
      for (const t of s.tags ?? []) {
        if (t.trim()) set.add(t.trim())
      }
    }
    return Array.from(set)
  }, [snippets])

  const filtered = useMemo(
    () =>
      selectFilteredSnippets(snippets, {
        query,
        tag: selectedTag === '全部' ? '' : selectedTag
      }),
    [snippets, query, selectedTag]
  )

  useEffect(() => {
    setActiveIndex((prev) => {
      if (filtered.length === 0) return 0
      return Math.min(prev, filtered.length - 1)
    })
  }, [filtered.length])

  useEffect(() => {
    if (!open) return
    const node = itemRefs.current[activeIndex]
    node?.scrollIntoView({ block: 'nearest' })
  }, [activeIndex, open])

  const triggerSnippet = useCallback(
    (item: Snippet, execute: boolean) => {
      setOpen(false)
      const vars = extractTemplateVars(item.body)
      if (vars.length > 0) {
        setVarPrompt({ snippet: item, execute })
        return
      }
      dispatchSnippetCommand({
        snippet: item,
        command: item.body,
        execute,
        sessionId,
        shellId,
        onSendCommand
      })
    },
    [onSendCommand, sessionId, setOpen, shellId]
  )

  const triggerBatchForSnippet = useCallback(
    (item: Snippet) => {
      setOpen(false)
      const vars = extractTemplateVars(item.body)
      if (vars.length > 0) {
        setVarPrompt({ snippet: item, execute: false })
        return
      }
      setBatchPrompt({ snippet: item, command: item.body })
    },
    [setOpen]
  )

  const openEditor = (item?: Snippet) => {
    setDraftId(item?.id ?? '')
    setDraftName(item?.name ?? '')
    setDraftShell(item?.shell ?? 'linux')
    setDraftTags((item?.tags ?? []).join(', '))
    setDraftBody(item?.body ?? '')
    setDraftPinned(Boolean(item?.pinned))
    setDraftDangerous(Boolean(item?.dangerous))
    setEditOpen(true)
  }

  const handleSave = async () => {
    if (!draftName.trim() || !draftBody.trim()) {
      toast.warning('请填写片段名称和命令内容')
      return
    }
    setSaving(true)
    try {
      await saveSnippet({
        id: draftId,
        name: draftName.trim(),
        body: draftBody,
        shell: draftShell,
        tags: draftTags
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean),
        pinned: draftPinned,
        dangerous: draftDangerous,
        createdAt: 0,
        updatedAt: 0
      })
      setEditOpen(false)
      toast.success(draftId ? '片段已更新' : '片段已保存')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = async (item: Snippet) => {
    try {
      await deleteSnippet(item.id)
      toast.success(`已删除「${item.name}」`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleTogglePin = async (item: Snippet) => {
    try {
      await togglePinned(item.id)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleListKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      if (filtered.length > 0) setActiveIndex((i) => (i + 1) % filtered.length)
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      if (filtered.length > 0) setActiveIndex((i) => (i - 1 + filtered.length) % filtered.length)
      return
    }
    if (e.key === 'Enter') {
      const current = filtered[activeIndex]
      if (!current) return
      e.preventDefault()
      triggerSnippet(current, e.ctrlKey || e.metaKey)
      return
    }
    if (e.key === 'Escape') {
      e.preventDefault()
      setOpen(false)
      const target = resolveActiveShellTarget(sessionId, shellId)
      if (target.shellId) focusTerminal(target.shellId)
    }
  }

  return (
    <>
      <Popover
        open={open}
        onOpenChange={(next) => {
          setOpen(next)
          if (!next) {
            const target = resolveActiveShellTarget(sessionId, shellId)
            if (target.shellId) {
              requestAnimationFrame(() => focusTerminal(target.shellId))
            }
          }
        }}
      >
        <PopoverTrigger asChild>
          {trigger ?? (
            <Button
              variant="ghost"
              size="xs"
              title={snippetsShortcutLabel ? `快捷命令 (${snippetsShortcutLabel})` : '快捷命令'}
            >
              <BookMarked className="size-3.5" />
              <span>命令</span>
            </Button>
          )}
        </PopoverTrigger>

        <PopoverContent
          side={side}
          align={align}
          sideOffset={6}
          collisionPadding={12}
          className="flex h-[min(480px,68vh)] w-[432px] max-w-[92vw] flex-col overflow-hidden rounded-lg border border-line bg-surface-3 p-0 shadow-[var(--shadow-popover)]"
          onKeyDown={handleListKeyDown}
        >
          <div className="flex shrink-0 items-center justify-between border-b border-line-subtle px-3 py-2">
            <div className="flex items-center gap-2">
              <span className="text-base font-semibold text-foreground">快捷命令</span>
              {snippetsShortcutLabel && (
                <span className="rounded-sm bg-hover px-1.5 py-0.5 font-mono text-xs leading-none text-muted-foreground">
                  {snippetsShortcutLabel}
                </span>
              )}
              <span className="font-mono text-xs text-subtle-foreground">
                Enter 填入（不执行）· {modKeyLabel()}+Enter 执行
              </span>
            </div>
            <Button size="xs" variant="secondary" onClick={() => openEditor()}>
              <Plus className="size-3.5" />
              <span>新增</span>
            </Button>
          </div>

          <div className="shrink-0 space-y-2 p-2.5 pb-2">
            <Input
              ref={searchInputRef}
              value={query}
              onChange={(e) => {
                setQuery(e.target.value)
                setActiveIndex(0)
              }}
              placeholder="搜索命令名称、标签或内容..."
            />
            {allTags.length > 1 && (
              <div className="no-scrollbar flex flex-nowrap items-center gap-1 overflow-x-auto">
                {allTags.map((tag) => (
                  <button
                    key={tag}
                    type="button"
                    onClick={() => {
                      setSelectedTag(tag)
                      setActiveIndex(0)
                    }}
                    className={cn(
                      'h-6 shrink-0 rounded-md px-2 text-xs whitespace-nowrap transition-colors duration-150',
                      selectedTag === tag
                        ? 'bg-selected font-medium text-foreground'
                        : 'text-muted-foreground hover:bg-hover hover:text-foreground'
                    )}
                  >
                    {tag}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="min-h-0 flex-1 space-y-1 overflow-y-auto px-1.5 pb-1.5">
            {filtered.length === 0 ? (
              <div className="flex h-full items-center justify-center text-sm text-muted-foreground">暂无匹配片段</div>
            ) : (
              filtered.map((item, idx) => {
                const isSelected = idx === activeIndex
                const hasVars = extractTemplateVars(item.body).length > 0
                const previewLine = item.body.replace(/\s*\r?\n\s*/g, ' ↵ ')
                return (
                  <div
                    key={item.id}
                    ref={(el) => {
                      itemRefs.current[idx] = el
                    }}
                    onMouseEnter={() => setActiveIndex(idx)}
                    className={cn(
                      'group space-y-1.5 rounded-md px-2 py-2 transition-colors',
                      isSelected ? 'bg-selected' : 'hover:bg-hover'
                    )}
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <div className="flex min-w-0 items-center gap-1.5">
                        {item.pinned && (
                          <Pin className="size-3.5 shrink-0 text-muted-foreground" />
                        )}
                        <span className="truncate text-base font-medium text-foreground">
                          {item.name}
                        </span>
                        {item.dangerous && (
                          <span
                            title="高危命令，执行前二次确认"
                            className="inline-flex shrink-0 items-center gap-0.5 rounded-sm bg-[var(--status-danger-bg)] px-1.5 py-0.5 text-xs font-medium leading-none text-danger"
                          >
                            <ShieldAlert className="size-3" />
                            <span>高危</span>
                          </span>
                        )}
                        {hasVars && (
                          <span className="shrink-0 rounded-sm bg-hover px-1.5 py-0.5 font-mono text-xs leading-none text-muted-foreground">
                            参数
                          </span>
                        )}
                        {item.shell === 'powershell' && (
                          <span className="shrink-0 rounded-sm bg-hover px-1.5 py-0.5 font-mono text-xs leading-none text-muted-foreground">
                            PS
                          </span>
                        )}
                      </div>

                      <div className="flex shrink-0 items-center gap-0.5">
                        <div className="mr-0.5 flex items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            title="批量发送到多台会话"
                            onClick={() => triggerBatchForSnippet(item)}
                          >
                            <Layers className="size-3.5" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            title={item.pinned ? '取消置顶快捷栏' : '置顶到底部快捷栏'}
                            aria-pressed={Boolean(item.pinned)}
                            onClick={() => void handleTogglePin(item)}
                          >
                            {item.pinned ? (
                              <PinOff className="size-3.5" />
                            ) : (
                              <Pin className="size-3.5" />
                            )}
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            title="编辑"
                            onClick={() => openEditor(item)}
                          >
                            <Pencil className="size-3.5" />
                          </Button>
                          <Button
                            variant="destructive-ghost"
                            size="icon-xs"
                            title="删除"
                            onClick={() => void handleDelete(item)}
                          >
                            <Trash2 className="size-3.5" />
                          </Button>
                        </div>

                        <Button
                          variant="ghost"
                          size="xs"
                          title="填入终端（不自动回车）"
                          onClick={() => triggerSnippet(item, false)}
                        >
                          <Send className="size-3.5" />
                          <span>填入</span>
                        </Button>

                        <Button
                          variant={item.dangerous ? 'destructive-ghost' : 'ghost'}
                          size="xs"
                          className={!item.dangerous ? 'text-foreground' : undefined}
                          title={
                            item.dangerous
                              ? '执行高危命令（需二次确认）'
                              : `立即执行 (${modKeyLabel()}+Enter)`
                          }
                          onClick={() => triggerSnippet(item, true)}
                        >
                          <Play className="size-3.5" />
                          <span>执行</span>
                        </Button>
                      </div>
                    </div>

                    <div
                      title={item.body}
                      className="truncate rounded-md bg-terminal px-2 py-1 font-mono text-xs leading-relaxed text-muted-foreground"
                    >
                      {previewLine}
                    </div>
                  </div>
                )
              })
            )}
          </div>
        </PopoverContent>
      </Popover>

      {/* 新增 / 编辑快捷命令弹窗 */}
      {editOpen && (
        <AppModal
          open={editOpen}
          onOpenChange={setEditOpen}
          title={draftId ? '编辑快捷命令' : '新增快捷命令'}
          size="md"
          footerRight={
            <>
              <Button variant="secondary" size="lg" onClick={() => setEditOpen(false)}>
                取消
              </Button>
              <Button size="lg" disabled={saving} onClick={() => void handleSave()}>
                {saving ? '保存中...' : '保存'}
              </Button>
            </>
          }
        >
          <div className="space-y-4">
            <SectionCard padding="none">
              <SettingRow label="名称">
                <Input
                  value={draftName}
                  onChange={(e) => setDraftName(e.target.value)}
                  placeholder="例如：查看监听端口"
                  className="w-60"
                />
              </SettingRow>
              <SettingRow label="目标环境">
                <Select
                  value={draftShell}
                  onValueChange={(v) => setDraftShell(v as 'linux' | 'powershell')}
                >
                  <SelectTrigger className="w-60">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="linux">Linux Shell</SelectItem>
                    <SelectItem value="powershell">PowerShell</SelectItem>
                  </SelectContent>
                </Select>
              </SettingRow>
              <SettingRow label="标签">
                <Input
                  value={draftTags}
                  onChange={(e) => setDraftTags(e.target.value)}
                  placeholder="端口, 日志, 排查（逗号分隔）"
                  className="w-60"
                />
              </SettingRow>
              <SettingRow label="命令内容" wide>
                <Textarea
                  rows={4}
                  className="font-mono text-sm"
                  value={draftBody}
                  onChange={(e) => setDraftBody(e.target.value)}
                  placeholder="ss -tlpn | grep {{端口:8080}}"
                />
              </SettingRow>
              <SettingRow label="置顶到底部快捷栏">
                <Switch checked={draftPinned} onCheckedChange={setDraftPinned} />
              </SettingRow>
              <SettingRow label="高危命令（执行前确认）">
                <Switch checked={draftDangerous} onCheckedChange={setDraftDangerous} />
              </SettingRow>
            </SectionCard>
          </div>
        </AppModal>
      )}

      {/* 参数化变量填参弹窗 */}
      <SnippetVariablesDialog
        snippet={varPrompt?.snippet ?? null}
        initialExecute={varPrompt?.execute ?? false}
        onClose={() => setVarPrompt(null)}
        onSubmit={(rendered, execute) => {
          if (!varPrompt) return
          dispatchSnippetCommand({
            snippet: varPrompt.snippet,
            command: rendered,
            execute,
            sessionId: varPrompt.sessionId ?? sessionId,
            shellId: varPrompt.shellId ?? shellId,
            onSendCommand
          })
        }}
        onOpenBatch={(rendered) => {
          if (!varPrompt) return
          setBatchPrompt({ snippet: varPrompt.snippet, command: rendered })
        }}
      />

      {/* 多机批量发送弹窗 */}
      <BatchSendModal
        snippet={batchPrompt?.snippet ?? null}
        command={batchPrompt?.command ?? ''}
        onClose={() => setBatchPrompt(null)}
      />
    </>
  )
}
