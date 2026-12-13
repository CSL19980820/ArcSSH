import { useEffect, useMemo, useRef, useState, type ChangeEvent, type KeyboardEvent } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { toast } from 'sonner'
import {
  ArrowDown,
  ArrowUp,
  Check,
  Eye,
  EyeOff,
  FolderOpen,
  GitBranch,
  Globe,
  KeyRound,
  Link2,
  ListChecks,
  Network,
  Play,
  Settings,
  Sliders,
  TerminalSquare,
  X
} from '@/components/icons'
import { backendApi, isWailsRuntime } from '@/api/backend'
import { cn } from '@/lib/utils'
import { buildGroupTree, useHostsStore, type GroupTreeNode } from '@/stores/hostsStore'
import { useUiStore } from '@/stores/uiStore'
import type {
  AppPrefs,
  AuthMethod,
  HostColor,
  HostConfig,
  ProxyType,
  TestConnectResult
} from '@/types/arcssh'
import { TabbedModal, type TabbedModalTab } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { SectionCard, SETTING_CONTROL_WIDTH, SettingRow } from '@/components/ui/surface'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'

type SectionKey = 'basic' | 'connection' | 'jump' | 'proxy' | 'other' | 'init'

const NONE_SENTINEL = '__none__'

const HOST_TABS: TabbedModalTab<SectionKey>[] = [
  { id: 'basic', label: '基本信息', icon: Link2 },
  { id: 'connection', label: '连接设置', icon: Network },
  { id: 'jump', label: '跳板机', icon: GitBranch },
  { id: 'proxy', label: '代理设置', icon: Globe },
  { id: 'other', label: '工作区偏好', icon: Sliders },
  { id: 'init', label: '初始化', icon: TerminalSquare }
]

const DEFAULT_AUTH_ORDER = ['key', 'password', 'keyboard-interactive'] as const

const AUTH_METHOD_LABELS: Record<string, string> = {
  key: '私钥认证',
  password: '密码认证',
  'keyboard-interactive': '键盘交互'
}

function normalizeAuthOrder(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    return [...DEFAULT_AUTH_ORDER]
  }
  const valid = raw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
  return valid.length > 0 ? valid : [...DEFAULT_AUTH_ORDER]
}

function basenamePath(fullPath: string): string {
  const normalized = fullPath.replace(/\\/g, '/')
  const idx = normalized.lastIndexOf('/')
  return idx >= 0 ? normalized.slice(idx + 1) : normalized
}

const HOST_COLOR_OPTIONS: Array<{
  value: HostColor
  label: string
  dotClass: string
}> = [
  { value: '', label: '无', dotClass: 'bg-subtle-foreground/45' },
  { value: 'red', label: '生产', dotClass: 'bg-env-red' },
  { value: 'orange', label: '预发', dotClass: 'bg-env-orange' },
  { value: 'blue', label: '测试', dotClass: 'bg-env-blue' },
  { value: 'green', label: '开发', dotClass: 'bg-env-green' },
  { value: 'purple', label: '核心', dotClass: 'bg-env-purple' }
]

interface FlatGroupOption {
  id: string
  name: string
  pathLabel: string
  depth: number
}

function flattenGroupOptions(nodes: GroupTreeNode[], parentPath = ''): FlatGroupOption[] {
  const result: FlatGroupOption[] = []
  for (const node of nodes) {
    const pathLabel = parentPath ? `${parentPath} / ${node.group.name}` : node.group.name
    result.push({
      id: node.group.id,
      name: node.group.name,
      pathLabel,
      depth: node.depth
    })
    if (node.children.length > 0) {
      result.push(...flattenGroupOptions(node.children, pathLabel))
    }
  }
  return result
}

function parseTagTokens(raw: string): string[] {
  return raw
    .split(/[,，\s]+/)
    .map((t) => t.trim())
    .filter(Boolean)
}

function createEmptyConfig(defaultGroupId = '', appPrefs?: AppPrefs): HostConfig {
  return {
    id: '',
    name: '',
    groupId: defaultGroupId,
    host: '',
    port: 22,
    note: '',
    favorite: false,
    osHint: '',
    color: '',
    tags: [],
    bookmarks: [],
    readOnly: false,
    isProduction: false,
    auth: {
      method: 'password',
      username: 'root',
      password: '',
      privateKeyPath: '',
      privateKeyPem: '',
      passphrase: '',
      authOrder: [...DEFAULT_AUTH_ORDER]
    },
    jump: { enabled: false, hostId: '' },
    proxy: { type: 'none', host: '', port: 1080, username: '', password: '' },
    prefs: {
      timeoutMs: appPrefs?.defaultHostTimeoutMs ?? 10000,
      keepaliveMs: appPrefs?.defaultHostKeepaliveMs ?? 5000,
      keepaliveMaxCount: appPrefs?.defaultHostKeepaliveMaxCount ?? 3,
      termType: appPrefs?.defaultHostTermType || 'xterm-256color',
      encoding: appPrefs?.defaultHostEncoding || 'utf-8',
      compression: appPrefs?.defaultHostCompression ?? false,
      defaultRemoteDir: '',
      followCwd: appPrefs?.defaultHostFollowCwd ?? true,
      monitorIntervalMs: 2000,
      openFilesByDefault: appPrefs?.defaultHostOpenFiles ?? true,
      openMonitorByDefault: appPrefs?.defaultHostOpenMonitor ?? false,
      initCommands: []
    },
    useCount: 0,
    lastConnectedAt: 0,
    createdAt: 0,
    updatedAt: 0
  }
}

/**
 * SSH 主机连接新建与编辑弹窗（外层极轻门卫，关闭时零订阅与零渲染）
 */
export function HostEditModal() {
  const editModalOpen = useUiStore((s) => s.editModalOpen)
  if (!editModalOpen) return null
  return <HostEditModalContent />
}

function HostEditModalContent() {
  const { groups, hosts, appPrefs, saveHost, enqueueChallenge } = useHostsStore(
    useShallow((s) => ({
      groups: s.groups,
      hosts: s.hosts,
      appPrefs: s.prefs,
      saveHost: s.saveHost,
      enqueueChallenge: s.enqueueChallenge
    }))
  )
  const { editingHostId, editingDefaultGroupId, closeEditHostModal } = useUiStore(
    useShallow((s) => ({
      editingHostId: s.editingHostId,
      editingDefaultGroupId: s.editingDefaultGroupId,
      closeEditHostModal: s.closeEditHostModal
    }))
  )

  const [section, setSection] = useState<SectionKey>('basic')
  const [form, setForm] = useState<HostConfig>(() =>
    createEmptyConfig(editingDefaultGroupId, appPrefs)
  )
  const [initCmdsText, setInitCmdsText] = useState('')
  const [tagDraft, setTagDraft] = useState('')
  const [showPwd, setShowPwd] = useState(false)
  const [showInlineKey, setShowInlineKey] = useState(false)
  const [loadingHost, setLoadingHost] = useState(Boolean(editingHostId))
  const [localKeys, setLocalKeys] = useState<string[]>([])
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<TestConnectResult | null>(null)
  const keyFileInputRef = useRef<HTMLInputElement | null>(null)

  const groupOptions = useMemo(() => {
    const tree = buildGroupTree(groups, hosts)
    return flattenGroupOptions(tree)
  }, [groups, hosts])

  const jumpHostOptions = useMemo(
    () => hosts.filter((h) => h.id !== form.id),
    [hosts, form.id]
  )

  useEffect(() => {
    let active = true
    setSection('basic')
    setTestResult(null)
    setShowPwd(false)
    setShowInlineKey(false)
    setTagDraft('')

    if (editingHostId) {
      setLoadingHost(true)
      void backendApi
        .getHostForEdit(editingHostId)
        .then((cfg) => {
          if (!active) return
          const empty = createEmptyConfig('', useHostsStore.getState().prefs)
          setForm({
            ...empty,
            ...cfg,
            color: cfg.color ?? '',
            tags: Array.isArray(cfg.tags) ? cfg.tags : [],
            bookmarks: Array.isArray(cfg.bookmarks) ? cfg.bookmarks : [],
            readOnly: Boolean(cfg.readOnly),
            isProduction: Boolean(cfg.isProduction),
            auth: {
              ...empty.auth,
              ...(cfg.auth ?? {}),
              authOrder: normalizeAuthOrder(cfg.auth?.authOrder)
            },
            jump: { ...empty.jump, ...(cfg.jump ?? {}) },
            proxy: { ...empty.proxy, ...(cfg.proxy ?? {}) },
            prefs: {
              ...empty.prefs,
              ...(cfg.prefs ?? {}),
              initCommands: Array.isArray(cfg.prefs?.initCommands) ? cfg.prefs.initCommands : []
            }
          })
          setShowInlineKey(Boolean(cfg.auth?.privateKeyPem && !cfg.auth?.privateKeyPath))
          setInitCmdsText(
            (Array.isArray(cfg.prefs?.initCommands) ? cfg.prefs.initCommands : []).join('\n')
          )
        })
        .catch((err) => {
          if (!active) return
          toast.error(err instanceof Error ? err.message : String(err))
          closeEditHostModal()
        })
        .finally(() => {
          if (active) setLoadingHost(false)
        })
    } else {
      setForm(createEmptyConfig(editingDefaultGroupId, useHostsStore.getState().prefs))
      setInitCmdsText('')
      setLoadingHost(false)
    }

    return () => {
      active = false
    }
  }, [editingHostId, editingDefaultGroupId, closeEditHostModal])

  // 打开编辑弹窗时预扫一次本机 ~/.ssh/ 可用私钥
  useEffect(() => {
    let active = true
    void backendApi
      .listLocalSSHKeys()
      .then((keys) => {
        if (active && Array.isArray(keys)) {
          setLocalKeys(keys)
        }
      })
      .catch(() => {
        // 本机无 ~/.ssh 目录或扫描不可用时静默忽略
      })
    return () => {
      active = false
    }
  }, [])

  const commitTagsFromDraft = (raw: string) => {
    const incoming = parseTagTokens(raw)
    if (incoming.length === 0) {
      setTagDraft('')
      return
    }
    setForm((f) => {
      const next = Array.from(new Set([...(f.tags ?? []), ...incoming])).slice(0, 12)
      return { ...f, tags: next }
    })
    setTagDraft('')
  }

  const removeTag = (tag: string) => {
    setForm((f) => ({
      ...f,
      tags: (f.tags ?? []).filter((t) => t !== tag)
    }))
  }

  const authOrder = useMemo(
    () => normalizeAuthOrder(form.auth?.authOrder),
    [form.auth?.authOrder]
  )

  const buildPayload = (): HostConfig => {
    const cmds = initCmdsText
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
    const pendingTags = parseTagTokens(tagDraft)
    const mergedTags = Array.from(new Set([...(form.tags ?? []), ...pendingTags])).slice(0, 12)
    return {
      ...form,
      name: form.name.trim() || `${form.host.trim()}:${Number(form.port) || 22}`,
      host: form.host.trim(),
      port: Number(form.port) || 22,
      color: (form.color ?? '') as HostColor,
      tags: mergedTags,
      readOnly: Boolean(form.readOnly),
      isProduction: Boolean(form.isProduction),
      auth: {
        ...form.auth,
        authOrder: normalizeAuthOrder(form.auth?.authOrder)
      },
      prefs: {
        ...form.prefs,
        initCommands: cmds
      }
    }
  }

  const moveAuthOrder = (idx: number, delta: number) => {
    const arr = [...normalizeAuthOrder(form.auth?.authOrder)]
    const target = idx + delta
    if (target < 0 || target >= arr.length) return
    ;[arr[idx], arr[target]] = [arr[target], arr[idx]]
    setForm((f) => ({ ...f, auth: { ...f.auth, authOrder: arr } }))
  }

  const pickPrivateKey = async () => {
    if (!isWailsRuntime()) {
      keyFileInputRef.current?.click()
      return
    }
    try {
      const path = await backendApi.selectPrivateKeyFile()
      if (path) {
        setForm((f) => ({ ...f, auth: { ...f.auth, privateKeyPath: path } }))
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleLocalKeyFilePicked = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    if (file.size > 256 * 1024) {
      toast.warning('私钥文件过大（超过 256 KB），请确认是否选择了正确的密钥文件')
      return
    }
    const reader = new FileReader()
    reader.onload = () => {
      const pem = typeof reader.result === 'string' ? reader.result : ''
      if (!pem.trim()) {
        toast.warning('所选私钥文件内容为空')
        return
      }
      setForm((f) => ({
        ...f,
        auth: {
          ...f.auth,
          privateKeyPath: '',
          privateKeyPem: pem
        }
      }))
      setShowInlineKey(true)
      toast.success(`已读取私钥「${file.name}」`)
    }
    reader.onerror = () => {
      toast.error('读取本地私钥文件失败')
    }
    reader.readAsText(file, 'utf-8')
  }

  const handleTestConnection = async () => {
    if (!form.host.trim() || !form.auth.username.trim()) {
      toast.warning('请先填写主机地址与登录用户名')
      return
    }
    setTesting(true)
    setTestResult(null)
    try {
      const res = await backendApi.testConnection(buildPayload())
      setTestResult(res)
      if (res.hostKeyPending) {
        enqueueChallenge(res.hostKeyPending)
      } else if (res.ok && res.osName && !form.osHint) {
        setForm((f) => ({ ...f, osHint: res.osName.toLowerCase() }))
      }
    } catch (err) {
      setTestResult({
        ok: false,
        latencyMs: 0,
        osName: '',
        osVersion: '',
        error: err instanceof Error ? err.message : String(err),
        hostKeyPending: null
      })
    } finally {
      setTesting(false)
    }
  }

  const handleSave = async () => {
    if (saving || loadingHost) return
    if (!form.host.trim()) {
      setSection('basic')
      toast.warning('请填写 SSH 主机地址')
      return
    }
    if (!form.auth.username.trim()) {
      setSection('basic')
      toast.warning('请填写登录用户名')
      return
    }
    setSaving(true)
    try {
      await saveHost(buildPayload())
      closeEditHostModal()
      toast.success(editingHostId ? '主机配置已更新' : '已添加 SSH 主机')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const handleFormKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (
      e.key !== 'Enter' ||
      e.nativeEvent.isComposing ||
      e.shiftKey ||
      e.ctrlKey ||
      e.metaKey ||
      e.altKey
    ) {
      return
    }
    const target = e.target as HTMLElement | null
    if (!target) return
    const tag = target.tagName.toLowerCase()
    if (tag === 'textarea' || tag === 'button') return
    if (target.getAttribute('role') === 'combobox') return
    e.preventDefault()
    void handleSave()
  }

  const tags = form.tags ?? []

  return (
    <TabbedModal
      open
      onOpenChange={(open) => {
        if (!open) closeEditHostModal()
      }}
      title={editingHostId ? '编辑 SSH 主机' : '新建 SSH 主机'}
      size="md"
      tabs={HOST_TABS}
      activeTab={section}
      onTabChange={setSection}
      footerLeft={
        <div className="flex min-w-0 items-center gap-2.5">
          <Button
            variant="secondary"
            size="lg"
            disabled={testing || loadingHost}
            onClick={handleTestConnection}
          >
            <Play className="size-4" />
            <span>{testing ? '测试中...' : '测试连接'}</span>
          </Button>
          {testResult && (
            <span
              className={cn(
                'max-w-72 truncate text-sm tabular-nums',
                testResult.ok ? 'text-success' : 'text-danger'
              )}
            >
              {testResult.ok
                ? `连接成功 ${testResult.latencyMs} ms${testResult.osName ? `（${testResult.osName} ${testResult.osVersion}）` : ''}`
                : testResult.hostKeyPending
                  ? '需要确认主机指纹'
                  : testResult.error}
            </span>
          )}
        </div>
      }
      footerRight={
        <>
          <Button variant="secondary" size="lg" onClick={closeEditHostModal}>
            取消
          </Button>
          <Button size="lg" disabled={saving || loadingHost} onClick={handleSave}>
            {saving ? '保存中...' : editingHostId ? '保存修改' : '创建主机'}
          </Button>
        </>
      }
    >
      {loadingHost ? (
        <div className="flex h-48 items-center justify-center text-base text-muted-foreground">
          正在读取主机配置...
        </div>
      ) : (
        <div className="space-y-5" onKeyDown={handleFormKeyDown}>
          {section === 'basic' && (
            <>
              <SectionCard title="基础信息">
                <SettingRow label="名称">
                  <Input
                    value={form.name}
                    onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                    placeholder="生产-网关-01"
                    autoFocus={!editingHostId}
                    className={SETTING_CONTROL_WIDTH.text}
                  />
                </SettingRow>

                <SettingRow label="分组">
                  <Select
                    value={form.groupId || NONE_SENTINEL}
                    onValueChange={(v) =>
                      setForm((f) => ({
                        ...f,
                        groupId: v === NONE_SENTINEL ? '' : v
                      }))
                    }
                  >
                    <SelectTrigger className={SETTING_CONTROL_WIDTH.select}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={NONE_SENTINEL}>不分组</SelectItem>
                      {groupOptions.map((g) => (
                        <SelectItem key={g.id} value={g.id}>
                          <span
                            style={{ paddingLeft: `${g.depth * 12}px` }}
                            className="inline-flex items-center gap-1"
                          >
                            {g.depth > 0 && <span className="text-subtle-foreground">└</span>}
                            <span>{g.name}</span>
                            {g.depth > 0 && (
                              <span className="text-xs text-subtle-foreground">
                                ({g.pathLabel})
                              </span>
                            )}
                          </span>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </SettingRow>

                <SettingRow label="地址与端口">
                  <div className={cn('flex items-center gap-2', SETTING_CONTROL_WIDTH.text)}>
                    <Input
                      value={form.host}
                      onChange={(e) => setForm((f) => ({ ...f, host: e.target.value }))}
                      placeholder="10.0.0.12"
                      className="min-w-0 flex-1 font-mono"
                    />
                    <Input
                      type="number"
                      min={1}
                      max={65535}
                      value={form.port}
                      onChange={(e) =>
                        setForm((f) => ({ ...f, port: Number(e.target.value) || 22 }))
                      }
                      className="w-18 shrink-0 font-mono tabular-nums"
                    />
                  </div>
                </SettingRow>

                <SettingRow label="环境色标">
                  <div className="flex flex-nowrap items-center gap-1.5">
                    {HOST_COLOR_OPTIONS.map((opt) => {
                      const active = (form.color ?? '') === opt.value
                      if (!opt.value) {
                        return (
                          <button
                            key="none"
                            type="button"
                            title="无环境色标"
                            onClick={() => setForm((f) => ({ ...f, color: '' }))}
                            className={cn(
                              'inline-flex h-6 shrink-0 items-center rounded-md px-2 text-sm transition-colors duration-150',
                              active
                                ? 'bg-selected font-medium text-foreground'
                                : 'bg-hover text-muted-foreground hover:text-foreground'
                            )}
                          >
                            无
                          </button>
                        )
                      }
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          title={opt.label}
                          aria-label={`环境色标：${opt.label}`}
                          aria-pressed={active}
                          onClick={() => setForm((f) => ({ ...f, color: opt.value }))}
                          className={cn(
                            'inline-flex size-6 shrink-0 items-center justify-center rounded-full transition-transform duration-150 hover:scale-105',
                            opt.dotClass,
                            active && 'ring-2 ring-foreground/70 ring-offset-2 ring-offset-popover'
                          )}
                        >
                          {active && <Check className="size-3 text-white" />}
                        </button>
                      )
                    })}
                  </div>
                </SettingRow>
              </SectionCard>

              <SectionCard title="认证凭据">
                <SettingRow label="验证方式">
                  <div className="flex items-center gap-2">
                    <Select
                      value={form.auth.method}
                      onValueChange={(v) =>
                        setForm((f) => ({
                          ...f,
                          auth: { ...f.auth, method: v as AuthMethod }
                        }))
                      }
                    >
                      <SelectTrigger className="w-40">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="password">密码认证</SelectItem>
                        <SelectItem value="key">私钥认证</SelectItem>
                        <SelectItem value="keyboard-interactive">键盘交互</SelectItem>
                      </SelectContent>
                    </Select>

                    <Popover>
                      <PopoverTrigger asChild>
                        <Button variant="secondary" size="md">
                          <Settings className="size-4" />
                          <span>顺序</span>
                        </Button>
                      </PopoverTrigger>
                      <PopoverContent align="end" className="w-56 space-y-1.5 p-3">
                        <div className="flex items-center gap-1.5 pb-1 text-sm font-medium text-muted-foreground">
                          <ListChecks className="size-3.5" />
                          <span>认证尝试顺序</span>
                        </div>
                        {authOrder.map((m, idx) => (
                          <div
                            key={m}
                            className="flex items-center justify-between rounded-md bg-hover px-2.5 py-1.5 text-sm"
                          >
                            <span>
                              {idx + 1}. {AUTH_METHOD_LABELS[m] ?? m}
                            </span>
                            <div className="flex gap-0.5">
                              <Button
                                variant="ghost"
                                size="icon-sm"
                                disabled={idx === 0}
                                aria-label="上移"
                                onClick={() => moveAuthOrder(idx, -1)}
                              >
                                <ArrowUp className="size-3" />
                              </Button>
                              <Button
                                variant="ghost"
                                size="icon-sm"
                                disabled={idx === authOrder.length - 1}
                                aria-label="下移"
                                onClick={() => moveAuthOrder(idx, 1)}
                              >
                                <ArrowDown className="size-3" />
                              </Button>
                            </div>
                          </div>
                        ))}
                      </PopoverContent>
                    </Popover>
                  </div>
                </SettingRow>

                <SettingRow label="登录用户名">
                  <Input
                    value={form.auth.username}
                    onChange={(e) =>
                      setForm((f) => ({
                        ...f,
                        auth: { ...f.auth, username: e.target.value }
                      }))
                    }
                    placeholder="root"
                    className={cn(SETTING_CONTROL_WIDTH.text, 'font-mono')}
                  />
                </SettingRow>

                {form.auth.method !== 'key' ? (
                  <SettingRow label="登录密码">
                    <div className={cn('relative', SETTING_CONTROL_WIDTH.text)}>
                      <Input
                        type={showPwd ? 'text' : 'password'}
                        value={form.auth.password}
                        onChange={(e) =>
                          setForm((f) => ({
                            ...f,
                            auth: { ...f.auth, password: e.target.value }
                          }))
                        }
                        placeholder="留空则连接时询问"
                        className="pr-8 font-mono"
                      />
                      <button
                        type="button"
                        tabIndex={-1}
                        aria-label={showPwd ? '隐藏密码' : '显示密码'}
                        onClick={() => setShowPwd((v) => !v)}
                        className="absolute right-1 top-1/2 inline-flex size-6 -translate-y-1/2 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-hover hover:text-foreground"
                      >
                        {showPwd ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                      </button>
                    </div>
                  </SettingRow>
                ) : (
                  <>
                    <SettingRow label="私钥文件" wide>
                      <div className="space-y-2">
                        <div className="flex items-center gap-2">
                          <Input
                            value={form.auth.privateKeyPath}
                            onChange={(e) =>
                              setForm((f) => ({
                                ...f,
                                auth: { ...f.auth, privateKeyPath: e.target.value }
                              }))
                            }
                            placeholder="~/.ssh/id_ed25519"
                            className="min-w-0 flex-1 font-mono"
                          />
                          <input
                            ref={keyFileInputRef}
                            type="file"
                            className="hidden"
                            onChange={handleLocalKeyFilePicked}
                          />
                          <Button variant="secondary" size="md" onClick={pickPrivateKey}>
                            <FolderOpen className="size-4" />
                            <span>{isWailsRuntime() ? '浏览' : '导入文件'}</span>
                          </Button>
                        </div>

                        {localKeys.length > 0 && (
                          <div className="no-scrollbar flex items-center gap-1.5 overflow-x-auto pb-0.5">
                            <span className="inline-flex shrink-0 items-center gap-1 text-xs text-subtle-foreground">
                              <KeyRound className="size-3" />
                              <span>本机私钥</span>
                            </span>
                            {localKeys.map((keyPath) => {
                              const active = form.auth.privateKeyPath === keyPath
                              return (
                                <button
                                  key={keyPath}
                                  type="button"
                                  title={keyPath}
                                  onClick={() =>
                                    setForm((f) => ({
                                      ...f,
                                      auth: { ...f.auth, privateKeyPath: keyPath }
                                    }))
                                  }
                                  className={cn(
                                    'inline-flex h-6 shrink-0 items-center rounded-md px-2 font-mono text-xs transition-colors duration-150',
                                    active
                                      ? 'bg-selected font-medium text-foreground'
                                      : 'bg-hover text-muted-foreground hover:bg-selected hover:text-foreground'
                                  )}
                                >
                                  {basenamePath(keyPath)}
                                </button>
                              )
                            })}
                          </div>
                        )}
                      </div>
                    </SettingRow>

                    <SettingRow label="私钥口令">
                      <div className="flex items-center gap-2">
                        <Input
                          type="password"
                          value={form.auth.passphrase}
                          onChange={(e) =>
                            setForm((f) => ({
                              ...f,
                              auth: { ...f.auth, passphrase: e.target.value }
                            }))
                          }
                          placeholder="无口令可留空"
                          className="w-44 font-mono"
                        />
                        <Button
                          variant="ghost"
                          size="md"
                          onClick={() => setShowInlineKey((v) => !v)}
                        >
                          {showInlineKey ? '收起文本' : '粘贴私钥'}
                        </Button>
                      </div>
                    </SettingRow>

                    {showInlineKey && (
                      <SettingRow label="私钥 PEM 内容" wide>
                        <Textarea
                          rows={4}
                          value={form.auth.privateKeyPem}
                          onChange={(e) =>
                            setForm((f) => ({
                              ...f,
                              auth: { ...f.auth, privateKeyPem: e.target.value }
                            }))
                          }
                          placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                          className="font-mono text-sm"
                        />
                      </SettingRow>
                    )}
                  </>
                )}
              </SectionCard>

              <SectionCard title="标签与备注">
                <SettingRow label="标签" wide>
                  <div className="space-y-2">
                    {tags.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        {tags.map((tag) => (
                          <span
                            key={tag}
                            className="inline-flex items-center gap-1 rounded-sm bg-hover px-1.5 py-0.5 text-xs font-medium text-foreground"
                          >
                            <span>{tag}</span>
                            <button
                              type="button"
                              onClick={() => removeTag(tag)}
                              className="inline-flex size-3.5 items-center justify-center rounded-sm text-muted-foreground hover:text-foreground"
                              aria-label={`移除标签 ${tag}`}
                            >
                              <X className="size-3" />
                            </button>
                          </span>
                        ))}
                      </div>
                    )}
                    <Input
                      value={tagDraft}
                      onChange={(e) => setTagDraft(e.target.value)}
                      onBlur={() => {
                        if (tagDraft.trim()) commitTagsFromDraft(tagDraft)
                      }}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing) return
                        if (
                          (e.key === 'Enter' || e.key === ',' || e.key === '，') &&
                          tagDraft.trim()
                        ) {
                          e.preventDefault()
                          e.stopPropagation()
                          commitTagsFromDraft(tagDraft)
                        } else if (e.key === 'Backspace' && !tagDraft && tags.length > 0) {
                          removeTag(tags[tags.length - 1])
                        }
                      }}
                      placeholder="输入标签后按回车或逗号添加，如：网关、核心库"
                    />
                  </div>
                </SettingRow>

                <SettingRow label="备注" wide>
                  <Textarea
                    rows={2}
                    value={form.note}
                    onChange={(e) => setForm((f) => ({ ...f, note: e.target.value }))}
                    placeholder="业务用途或值班说明（可选）"
                  />
                </SettingRow>
              </SectionCard>

              <SectionCard title="安全保护">
                <SettingRow label="只读保护（禁止 MCP 写入）">
                  <Switch
                    checked={Boolean(form.readOnly)}
                    onCheckedChange={(v) => setForm((f) => ({ ...f, readOnly: v }))}
                  />
                </SettingRow>
                <SettingRow label="生产保护（高危强制人工审核）">
                  <Switch
                    checked={Boolean(form.isProduction)}
                    onCheckedChange={(v) => setForm((f) => ({ ...f, isProduction: v }))}
                  />
                </SettingRow>
              </SectionCard>
            </>
          )}

          {section === 'connection' && (
            <SectionCard>
              <SettingRow label="连接超时（毫秒）">
                <Input
                  type="number"
                  min={1000}
                  step={1000}
                  value={form.prefs.timeoutMs}
                  onChange={(e) =>
                    setForm((f) => ({
                      ...f,
                      prefs: { ...f.prefs, timeoutMs: Number(e.target.value) || 10000 }
                    }))
                  }
                  className={cn(SETTING_CONTROL_WIDTH.number, 'tabular-nums')}
                />
              </SettingRow>
              <SettingRow label="心跳间隔（毫秒）">
                <Input
                  type="number"
                  min={0}
                  step={1000}
                  value={form.prefs.keepaliveMs}
                  onChange={(e) =>
                    setForm((f) => ({
                      ...f,
                      prefs: { ...f.prefs, keepaliveMs: Number(e.target.value) || 0 }
                    }))
                  }
                  placeholder="5000"
                  className={cn(SETTING_CONTROL_WIDTH.number, 'tabular-nums')}
                />
              </SettingRow>
              <SettingRow label="心跳失联断开次数">
                <Input
                  type="number"
                  min={1}
                  max={30}
                  value={form.prefs.keepaliveMaxCount}
                  onChange={(e) =>
                    setForm((f) => ({
                      ...f,
                      prefs: { ...f.prefs, keepaliveMaxCount: Number(e.target.value) || 3 }
                    }))
                  }
                  className={cn(SETTING_CONTROL_WIDTH.number, 'tabular-nums')}
                />
              </SettingRow>
              <SettingRow label="终端类型（TERM）">
                <Select
                  value={form.prefs.termType}
                  onValueChange={(v) =>
                    setForm((f) => ({ ...f, prefs: { ...f.prefs, termType: v } }))
                  }
                >
                  <SelectTrigger className={SETTING_CONTROL_WIDTH.select}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="xterm-256color">xterm-256color</SelectItem>
                    <SelectItem value="xterm">xterm</SelectItem>
                    <SelectItem value="vt100">vt100</SelectItem>
                  </SelectContent>
                </Select>
              </SettingRow>
              <SettingRow label="字符编码">
                <Select
                  value={form.prefs.encoding}
                  onValueChange={(v) =>
                    setForm((f) => ({ ...f, prefs: { ...f.prefs, encoding: v } }))
                  }
                >
                  <SelectTrigger className={SETTING_CONTROL_WIDTH.select}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="utf-8">UTF-8</SelectItem>
                    <SelectItem value="gbk">GBK</SelectItem>
                  </SelectContent>
                </Select>
              </SettingRow>
              <SettingRow label="SSH 传输压缩">
                <Switch
                  checked={Boolean(form.prefs.compression)}
                  onCheckedChange={(v) =>
                    setForm((f) => ({ ...f, prefs: { ...f.prefs, compression: v } }))
                  }
                />
              </SettingRow>
            </SectionCard>
          )}

          {section === 'jump' && (
            <SectionCard>
              <SettingRow label="通过跳板机连接">
                <Switch
                  checked={form.jump.enabled}
                  onCheckedChange={(v) =>
                    setForm((f) => ({ ...f, jump: { ...f.jump, enabled: v } }))
                  }
                />
              </SettingRow>
              <SettingRow label="选择跳板主机">
                <Select
                  disabled={!form.jump.enabled}
                  value={form.jump.hostId || NONE_SENTINEL}
                  onValueChange={(v) =>
                    setForm((f) => ({
                      ...f,
                      jump: { ...f.jump, hostId: v === NONE_SENTINEL ? '' : v }
                    }))
                  }
                >
                  <SelectTrigger className={SETTING_CONTROL_WIDTH.select}>
                    <SelectValue placeholder="请选择跳板机" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={NONE_SENTINEL}>请选择跳板机</SelectItem>
                    {jumpHostOptions.map((h) => (
                      <SelectItem key={h.id} value={h.id}>
                        {h.name} ({h.username}@{h.host}:{h.port})
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </SettingRow>
            </SectionCard>
          )}

          {section === 'proxy' && (
            <SectionCard>
              <SettingRow label="代理协议">
                <Select
                  value={form.proxy.type}
                  onValueChange={(v) =>
                    setForm((f) => ({
                      ...f,
                      proxy: { ...f.proxy, type: v as ProxyType }
                    }))
                  }
                >
                  <SelectTrigger className={SETTING_CONTROL_WIDTH.select}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">不使用代理</SelectItem>
                    <SelectItem value="socks5">SOCKS5</SelectItem>
                    <SelectItem value="http">HTTP 代理</SelectItem>
                  </SelectContent>
                </Select>
              </SettingRow>
              {form.proxy.type !== 'none' && (
                <>
                  <SettingRow label="代理地址与端口">
                    <div className={cn('flex items-center gap-2', SETTING_CONTROL_WIDTH.text)}>
                      <Input
                        value={form.proxy.host}
                        onChange={(e) =>
                          setForm((f) => ({
                            ...f,
                            proxy: { ...f.proxy, host: e.target.value }
                          }))
                        }
                        placeholder="127.0.0.1"
                        className="min-w-0 flex-1 font-mono"
                      />
                      <Input
                        type="number"
                        min={1}
                        max={65535}
                        value={form.proxy.port}
                        onChange={(e) =>
                          setForm((f) => ({
                            ...f,
                            proxy: { ...f.proxy, port: Number(e.target.value) || 1080 }
                          }))
                        }
                        className="w-18 shrink-0 font-mono tabular-nums"
                      />
                    </div>
                  </SettingRow>
                  <SettingRow label="代理用户名（可选）">
                    <Input
                      value={form.proxy.username}
                      onChange={(e) =>
                        setForm((f) => ({
                          ...f,
                          proxy: { ...f.proxy, username: e.target.value }
                        }))
                      }
                      placeholder="用户名"
                      className={SETTING_CONTROL_WIDTH.text}
                    />
                  </SettingRow>
                  <SettingRow label="代理密码（可选）">
                    <Input
                      type="password"
                      value={form.proxy.password}
                      onChange={(e) =>
                        setForm((f) => ({
                          ...f,
                          proxy: { ...f.proxy, password: e.target.value }
                        }))
                      }
                      placeholder="密码"
                      className={SETTING_CONTROL_WIDTH.text}
                    />
                  </SettingRow>
                </>
              )}
            </SectionCard>
          )}

          {section === 'other' && (
            <SectionCard>
              <SettingRow label="默认 SFTP 目录">
                <Input
                  value={form.prefs.defaultRemoteDir}
                  onChange={(e) =>
                    setForm((f) => ({
                      ...f,
                      prefs: { ...f.prefs, defaultRemoteDir: e.target.value }
                    }))
                  }
                  placeholder="/etc/nginx（留空为家目录）"
                  className={cn(SETTING_CONTROL_WIDTH.text, 'font-mono')}
                />
              </SettingRow>
              <SettingRow label="文件栏跟随终端目录">
                <Switch
                  checked={form.prefs.followCwd}
                  onCheckedChange={(v) =>
                    setForm((f) => ({ ...f, prefs: { ...f.prefs, followCwd: v } }))
                  }
                />
              </SettingRow>
              <SettingRow label="监控采集间隔（毫秒）">
                <Input
                  type="number"
                  min={1000}
                  max={30000}
                  step={500}
                  value={form.prefs.monitorIntervalMs}
                  onChange={(e) =>
                    setForm((f) => ({
                      ...f,
                      prefs: {
                        ...f.prefs,
                        monitorIntervalMs: Number(e.target.value) || 2000
                      }
                    }))
                  }
                  className={cn(SETTING_CONTROL_WIDTH.number, 'tabular-nums')}
                />
              </SettingRow>
              <SettingRow label="建连后默认展开文件栏">
                <Switch
                  checked={form.prefs.openFilesByDefault}
                  onCheckedChange={(v) =>
                    setForm((f) => ({
                      ...f,
                      prefs: { ...f.prefs, openFilesByDefault: v }
                    }))
                  }
                />
              </SettingRow>
              <SettingRow label="建连后默认展开监控栏">
                <Switch
                  checked={form.prefs.openMonitorByDefault}
                  onCheckedChange={(v) =>
                    setForm((f) => ({
                      ...f,
                      prefs: { ...f.prefs, openMonitorByDefault: v }
                    }))
                  }
                />
              </SettingRow>
            </SectionCard>
          )}

          {section === 'init' && (
            <SectionCard>
              <SettingRow label="登录后自动执行" wide>
                <Textarea
                  rows={8}
                  value={initCmdsText}
                  onChange={(e) => setInitCmdsText(e.target.value)}
                  placeholder={'每行一条命令，如：\ncd /var/log/nginx'}
                  className="font-mono text-sm"
                />
              </SettingRow>
            </SectionCard>
          )}
        </div>
      )}
    </TabbedModal>
  )
}

export default HostEditModal
