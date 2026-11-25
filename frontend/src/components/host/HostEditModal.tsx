import { useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import {
  ArrowDown,
  ArrowUp,
  Eye,
  EyeOff,
  FolderOpen,
  GitBranch,
  Globe,
  Link2,
  ListChecks,
  Network,
  Play,
  Settings,
  Sliders,
  TerminalSquare
} from 'lucide-react'
import { backendApi } from '@/api/backend'
import { useHostsStore } from '@/stores/hostsStore'
import { useUiStore } from '@/stores/uiStore'
import type { AuthMethod, HostConfig, ProxyType, TestConnectResult } from '@/types/arcssh'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/lib/utils'

type SectionKey = 'basic' | 'connection' | 'jump' | 'proxy' | 'other' | 'init'

const NONE_SENTINEL = '__none__'

const NAV_ITEMS: Array<{ key: SectionKey; label: string; Icon: typeof Link2 }> = [
  { key: 'basic', label: '基本信息', Icon: Link2 },
  { key: 'connection', label: '连接设置', Icon: Network },
  { key: 'jump', label: '跳板机', Icon: GitBranch },
  { key: 'proxy', label: '代理设置', Icon: Globe },
  { key: 'other', label: '其他设置', Icon: Sliders },
  { key: 'init', label: '初始化', Icon: TerminalSquare }
]

const AUTH_METHOD_LABELS: Record<string, string> = {
  key: '私钥认证',
  password: '密码认证',
  'keyboard-interactive': '键盘交互'
}

function createEmptyConfig(defaultGroupId = ''): HostConfig {
  return {
    id: '',
    name: '',
    groupId: defaultGroupId,
    host: '',
    port: 22,
    note: '',
    favorite: false,
    osHint: '',
    auth: {
      method: 'password',
      username: 'root',
      password: '',
      privateKeyPath: '',
      privateKeyPem: '',
      passphrase: '',
      authOrder: ['key', 'password', 'keyboard-interactive']
    },
    jump: { enabled: false, hostId: '' },
    proxy: { type: 'none', host: '', port: 1080, username: '', password: '' },
    prefs: {
      timeoutMs: 10000,
      keepaliveMs: 5000,
      keepaliveMaxCount: 3,
      termType: 'xterm-256color',
      encoding: 'utf-8',
      compression: false,
      defaultRemoteDir: '',
      followCwd: false,
      monitorIntervalMs: 2000,
      openFilesByDefault: true,
      openMonitorByDefault: true,
      initCommands: []
    },
    useCount: 0,
    lastConnectedAt: 0,
    createdAt: 0,
    updatedAt: 0
  }
}

export function HostEditModal() {
  const { groups, hosts, saveHost, enqueueChallenge } = useHostsStore()
  const { editModalOpen, editingHostId, editingDefaultGroupId, closeEditHostModal } = useUiStore()

  const [section, setSection] = useState<SectionKey>('basic')
  const [form, setForm] = useState<HostConfig>(() => createEmptyConfig())
  const [initCmdsText, setInitCmdsText] = useState('')
  const [showPwd, setShowPwd] = useState(false)
  const [showInlineKey, setShowInlineKey] = useState(false)
  const [loadingHost, setLoadingHost] = useState(false)
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<TestConnectResult | null>(null)

  const jumpHostOptions = useMemo(
    () => hosts.filter((h) => h.id !== form.id),
    [hosts, form.id]
  )

  useEffect(() => {
    if (!editModalOpen) return
    setSection('basic')
    setTestResult(null)
    setShowPwd(false)
    setShowInlineKey(false)

    if (editingHostId) {
      setLoadingHost(true)
      void backendApi
        .getHostForEdit(editingHostId)
        .then((cfg) => {
          setForm(cfg)
          setInitCmdsText((cfg.prefs.initCommands ?? []).join('\n'))
        })
        .catch((err) => {
          toast.error(err instanceof Error ? err.message : String(err))
          closeEditHostModal()
        })
        .finally(() => setLoadingHost(false))
    } else {
      setForm(createEmptyConfig(editingDefaultGroupId))
      setInitCmdsText('')
    }
  }, [editModalOpen, editingHostId, editingDefaultGroupId])

  const buildPayload = (): HostConfig => {
    const cmds = initCmdsText
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
    return {
      ...form,
      name: form.name.trim() || `${form.host}:${form.port}`,
      host: form.host.trim(),
      port: Number(form.port) || 22,
      prefs: {
        ...form.prefs,
        initCommands: cmds
      }
    }
  }

  const moveAuthOrder = (idx: number, delta: number) => {
    const arr = [...form.auth.authOrder]
    const target = idx + delta
    if (target < 0 || target >= arr.length) return
    ;[arr[idx], arr[target]] = [arr[target], arr[idx]]
    setForm((f) => ({ ...f, auth: { ...f.auth, authOrder: arr } }))
  }

  const pickPrivateKey = async () => {
    try {
      const path = await backendApi.selectPrivateKeyFile()
      if (path) {
        setForm((f) => ({ ...f, auth: { ...f.auth, privateKeyPath: path } }))
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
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
      toast.success(editingHostId ? '连接配置已更新' : '已添加 SSH 连接')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog
      open={editModalOpen}
      onOpenChange={(open) => {
        if (!open) closeEditHostModal()
      }}
    >
      <DialogContent className="sm:max-w-[780px] p-0 gap-0 overflow-hidden">
        <DialogHeader className="border-b px-5 py-3.5 text-center sm:text-center">
          <DialogTitle className="text-[15px]">
            {editingHostId ? '编辑 SSH 连接' : '新建 SSH 连接'}
          </DialogTitle>
        </DialogHeader>

        <div className="flex h-[490px]">
          {/* Left 6-item Nav */}
          <nav className="w-40 shrink-0 border-r bg-card/30 p-2.5 space-y-1">
            {NAV_ITEMS.map(({ key, label, Icon }) => (
              <button
                key={key}
                type="button"
                onClick={() => setSection(key)}
                className={cn(
                  'flex w-full items-center gap-2 rounded-md px-3 py-2 text-left text-[13px] transition-colors',
                  section === key
                    ? 'bg-accent text-foreground font-medium'
                    : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground'
                )}
              >
                <Icon className="size-4 shrink-0" />
                <span>{label}</span>
              </button>
            ))}
          </nav>

          {/* Right Grouped Cards */}
          <div className="flex-1 overflow-y-auto p-4 space-y-3">
            {loadingHost ? (
              <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
                正在读取连接配置...
              </div>
            ) : (
              <>
                {section === 'basic' && (
                  <>
                    <div className="rounded-lg border bg-card/70 px-4 divide-y divide-border/60">
                      <div className="flex items-center justify-between gap-4 py-3">
                        <div className="w-48 shrink-0 text-[13px] font-medium">名称</div>
                        <Input
                          value={form.name}
                          onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                          placeholder="例如：平台服务2"
                          className="h-8"
                        />
                      </div>

                      <div className="flex items-center justify-between gap-4 py-3">
                        <div className="w-48 shrink-0 text-[13px] font-medium">分组</div>
                        <Select
                          value={form.groupId || NONE_SENTINEL}
                          onValueChange={(v) =>
                            setForm((f) => ({
                              ...f,
                              groupId: v === NONE_SENTINEL ? '' : v
                            }))
                          }
                        >
                          <SelectTrigger size="sm" className="w-full">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value={NONE_SENTINEL}>不分组</SelectItem>
                            {groups.map((g) => (
                              <SelectItem key={g.id} value={g.id}>
                                {g.name}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>

                      <div className="flex items-center justify-between gap-4 py-3">
                        <div className="w-48 shrink-0">
                          <div className="text-[13px] font-medium">地址</div>
                          <div className="text-[11.5px] text-muted-foreground mt-0.5">
                            填写目标 SSH 地址和端口。
                          </div>
                        </div>
                        <div className="flex flex-1 items-center gap-2">
                          <Input
                            value={form.host}
                            onChange={(e) => setForm((f) => ({ ...f, host: e.target.value }))}
                            placeholder="192.168.2.215"
                            className="h-8 flex-1"
                          />
                          <Input
                            type="number"
                            min={1}
                            max={65535}
                            value={form.port}
                            onChange={(e) =>
                              setForm((f) => ({ ...f, port: Number(e.target.value) || 22 }))
                            }
                            className="h-8 w-22 tabular-nums"
                          />
                        </div>
                      </div>
                    </div>

                    <div className="rounded-lg border bg-card/70 px-4 divide-y divide-border/60">
                      <div className="flex items-center justify-between gap-4 py-3">
                        <div className="w-48 shrink-0">
                          <div className="text-[13px] font-medium">验证方式</div>
                          <div className="text-[11.5px] text-muted-foreground mt-0.5">
                            使用登录用户和密码或私钥完成认证。
                          </div>
                        </div>
                        <div className="flex flex-1 items-center gap-2">
                          <Select
                            value={form.auth.method}
                            onValueChange={(v) =>
                              setForm((f) => ({
                                ...f,
                                auth: { ...f.auth, method: v as AuthMethod }
                              }))
                            }
                          >
                            <SelectTrigger size="sm" className="flex-1">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="password">密码</SelectItem>
                              <SelectItem value="key">私钥</SelectItem>
                              <SelectItem value="keyboard-interactive">键盘交互</SelectItem>
                            </SelectContent>
                          </Select>

                          <Popover>
                            <PopoverTrigger asChild>
                              <Button variant="ghost" size="sm">
                                <Settings className="size-3.5" />
                                <span>认证顺序</span>
                              </Button>
                            </PopoverTrigger>
                            <PopoverContent align="end" className="w-56 p-3 space-y-2">
                              <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                                <ListChecks className="size-3.5" />
                                <span>认证尝试顺序</span>
                              </div>
                              {form.auth.authOrder.map((m, idx) => (
                                <div
                                  key={m}
                                  className="flex items-center justify-between rounded bg-secondary/60 px-2 py-1 text-xs"
                                >
                                  <span>
                                    {idx + 1}. {AUTH_METHOD_LABELS[m] ?? m}
                                  </span>
                                  <div className="flex gap-0.5">
                                    <Button
                                      variant="ghost"
                                      size="icon-xs"
                                      disabled={idx === 0}
                                      onClick={() => moveAuthOrder(idx, -1)}
                                    >
                                      <ArrowUp className="size-3" />
                                    </Button>
                                    <Button
                                      variant="ghost"
                                      size="icon-xs"
                                      disabled={idx === form.auth.authOrder.length - 1}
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
                      </div>

                      <div className="flex items-start justify-between gap-4 py-3">
                        <div className="w-48 shrink-0 pt-1.5 text-[13px] font-medium">
                          {form.auth.method === 'key' ? '登录用户 / 私钥路径' : '登录用户 / 登录密码'}
                        </div>
                        {form.auth.method !== 'key' ? (
                          <div className="flex flex-1 items-center gap-2">
                            <Input
                              value={form.auth.username}
                              onChange={(e) =>
                                setForm((f) => ({
                                  ...f,
                                  auth: { ...f.auth, username: e.target.value }
                                }))
                              }
                              placeholder="root"
                              className="h-8 w-32"
                            />
                            <div className="relative flex-1">
                              <Input
                                type={showPwd ? 'text' : 'password'}
                                value={form.auth.password}
                                onChange={(e) =>
                                  setForm((f) => ({
                                    ...f,
                                    auth: { ...f.auth, password: e.target.value }
                                  }))
                                }
                                placeholder="登录密码"
                                className="h-8 pr-8"
                              />
                              <button
                                type="button"
                                onClick={() => setShowPwd((v) => !v)}
                                className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                              >
                                {showPwd ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div className="flex-1 space-y-2">
                            <div className="flex items-center gap-2">
                              <Input
                                value={form.auth.username}
                                onChange={(e) =>
                                  setForm((f) => ({
                                    ...f,
                                    auth: { ...f.auth, username: e.target.value }
                                  }))
                                }
                                placeholder="root"
                                className="h-8 w-28"
                              />
                              <Input
                                value={form.auth.privateKeyPath}
                                onChange={(e) =>
                                  setForm((f) => ({
                                    ...f,
                                    auth: { ...f.auth, privateKeyPath: e.target.value }
                                  }))
                                }
                                placeholder="C:\Users\...\.ssh\id_ed25519"
                                className="h-8 flex-1"
                              />
                              <Button variant="outline" size="sm" onClick={pickPrivateKey}>
                                <FolderOpen className="size-3.5" />
                                <span>浏览</span>
                              </Button>
                            </div>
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
                                placeholder="私钥密码（无则留空）"
                                className="h-8 flex-1"
                              />
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => setShowInlineKey((v) => !v)}
                              >
                                {showInlineKey ? '收起文本私钥' : '粘贴私钥内容'}
                              </Button>
                            </div>
                            {showInlineKey && (
                              <Textarea
                                rows={3}
                                value={form.auth.privateKeyPem}
                                onChange={(e) =>
                                  setForm((f) => ({
                                    ...f,
                                    auth: { ...f.auth, privateKeyPem: e.target.value }
                                  }))
                                }
                                placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                                className="font-mono text-xs"
                              />
                            )}
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="rounded-lg border bg-card/70 px-4 py-3 flex items-start justify-between gap-4">
                      <div className="w-48 shrink-0 pt-1 text-[13px] font-medium">主机备注</div>
                      <Textarea
                        rows={2}
                        value={form.note}
                        onChange={(e) => setForm((f) => ({ ...f, note: e.target.value }))}
                        placeholder="备注信息（可选）"
                      />
                    </div>

                    <div className="rounded-lg border bg-card/70 px-4 divide-y divide-border/60">
                      <div className="flex items-center justify-between gap-4 py-3">
                        <div className="w-48 shrink-0 text-[13px] font-medium">超时时间（毫秒）</div>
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
                          className="h-8 tabular-nums"
                        />
                      </div>
                      <div className="flex items-center justify-between gap-4 py-3">
                        <div className="w-48 shrink-0 text-[13px] font-medium">心跳时间（毫秒）</div>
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
                          className="h-8 tabular-nums"
                        />
                      </div>
                    </div>
                  </>
                )}

                {section === 'connection' && (
                  <div className="rounded-lg border bg-card/70 px-4 divide-y divide-border/60">
                    <div className="flex items-center justify-between gap-4 py-3">
                      <div className="w-48 shrink-0">
                        <div className="text-[13px] font-medium">心跳最大失联次数</div>
                        <div className="text-[11.5px] text-muted-foreground mt-0.5">
                          连续无响应达到次数后自动断开。
                        </div>
                      </div>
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
                        className="h-8 tabular-nums"
                      />
                    </div>
                    <div className="flex items-center justify-between gap-4 py-3">
                      <div className="w-48 shrink-0 text-[13px] font-medium">终端类型（TERM）</div>
                      <Select
                        value={form.prefs.termType}
                        onValueChange={(v) =>
                          setForm((f) => ({ ...f, prefs: { ...f.prefs, termType: v } }))
                        }
                      >
                        <SelectTrigger size="sm" className="w-full">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="xterm-256color">xterm-256color</SelectItem>
                          <SelectItem value="xterm">xterm</SelectItem>
                          <SelectItem value="vt100">vt100</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    <div className="flex items-center justify-between gap-4 py-3">
                      <div className="w-48 shrink-0 text-[13px] font-medium">字符编码</div>
                      <Select
                        value={form.prefs.encoding}
                        onValueChange={(v) =>
                          setForm((f) => ({ ...f, prefs: { ...f.prefs, encoding: v } }))
                        }
                      >
                        <SelectTrigger size="sm" className="w-full">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="utf-8">UTF-8</SelectItem>
                          <SelectItem value="gbk">GBK</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    <div className="flex items-center justify-between gap-4 py-3">
                      <div className="w-48 shrink-0">
                        <div className="text-[13px] font-medium">启用 SSH 压缩</div>
                        <div className="text-[11.5px] text-muted-foreground mt-0.5">
                          低带宽链路传输大量文本时可开启。
                        </div>
                      </div>
                      <Switch
                        checked={form.prefs.compression}
                        onCheckedChange={(v) =>
                          setForm((f) => ({ ...f, prefs: { ...f.prefs, compression: v } }))
                        }
                      />
                    </div>
                  </div>
                )}

                {section === 'jump' && (
                  <div className="rounded-lg border bg-card/70 px-4 divide-y divide-border/60">
                    <div className="flex items-center justify-between gap-4 py-3">
                      <div className="w-48 shrink-0">
                        <div className="text-[13px] font-medium">通过跳板机连接</div>
                        <div className="text-[11.5px] text-muted-foreground mt-0.5">
                          支持多跳链式代理并自动检测成环。
                        </div>
                      </div>
                      <Switch
                        checked={form.jump.enabled}
                        onCheckedChange={(v) =>
                          setForm((f) => ({ ...f, jump: { ...f.jump, enabled: v } }))
                        }
                      />
                    </div>
                    <div className="flex items-center justify-between gap-4 py-3">
                      <div className="w-48 shrink-0 text-[13px] font-medium">选择跳板主机</div>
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
                        <SelectTrigger size="sm" className="w-full">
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
                    </div>
                  </div>
                )}

                {section === 'proxy' && (
                  <div className="rounded-lg border bg-card/70 px-4 divide-y divide-border/60">
                    <div className="flex items-center justify-between gap-4 py-3">
                      <div className="w-48 shrink-0 text-[13px] font-medium">代理协议</div>
                      <Select
                        value={form.proxy.type}
                        onValueChange={(v) =>
                          setForm((f) => ({
                            ...f,
                            proxy: { ...f.proxy, type: v as ProxyType }
                          }))
                        }
                      >
                        <SelectTrigger size="sm" className="w-full">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="none">不使用代理</SelectItem>
                          <SelectItem value="socks5">SOCKS5</SelectItem>
                          <SelectItem value="http">HTTP 代理</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    {form.proxy.type !== 'none' && (
                      <>
                        <div className="flex items-center justify-between gap-4 py-3">
                          <div className="w-48 shrink-0 text-[13px] font-medium">代理地址与端口</div>
                          <div className="flex flex-1 items-center gap-2">
                            <Input
                              value={form.proxy.host}
                              onChange={(e) =>
                                setForm((f) => ({
                                  ...f,
                                  proxy: { ...f.proxy, host: e.target.value }
                                }))
                              }
                              placeholder="127.0.0.1"
                              className="h-8 flex-1"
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
                              className="h-8 w-24 tabular-nums"
                            />
                          </div>
                        </div>
                        <div className="flex items-center justify-between gap-4 py-3">
                          <div className="w-48 shrink-0 text-[13px] font-medium">代理认证（可选）</div>
                          <div className="flex flex-1 items-center gap-2">
                            <Input
                              value={form.proxy.username}
                              onChange={(e) =>
                                setForm((f) => ({
                                  ...f,
                                  proxy: { ...f.proxy, username: e.target.value }
                                }))
                              }
                              placeholder="用户名"
                              className="h-8"
                            />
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
                              className="h-8"
                            />
                          </div>
                        </div>
                      </>
                    )}
                  </div>
                )}

                {section === 'other' && (
                  <div className="rounded-lg border bg-card/70 px-4 divide-y divide-border/60">
                    <div className="flex items-center justify-between gap-4 py-3">
                      <div className="w-48 shrink-0">
                        <div className="text-[13px] font-medium">默认 SFTP 目录</div>
                        <div className="text-[11.5px] text-muted-foreground mt-0.5">
                          留空时使用登录后家目录。
                        </div>
                      </div>
                      <Input
                        value={form.prefs.defaultRemoteDir}
                        onChange={(e) =>
                          setForm((f) => ({
                            ...f,
                            prefs: { ...f.prefs, defaultRemoteDir: e.target.value }
                          }))
                        }
                        placeholder="/home/qizhi/workdir"
                        className="h-8"
                      />
                    </div>
                    <div className="flex items-center justify-between gap-4 py-3">
                      <div className="w-48 shrink-0 text-[13px] font-medium">文件栏跟随终端目录</div>
                      <Switch
                        checked={form.prefs.followCwd}
                        onCheckedChange={(v) =>
                          setForm((f) => ({ ...f, prefs: { ...f.prefs, followCwd: v } }))
                        }
                      />
                    </div>
                    <div className="flex items-center justify-between gap-4 py-3">
                      <div className="w-48 shrink-0 text-[13px] font-medium">监控采集间隔（毫秒）</div>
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
                        className="h-8 tabular-nums"
                      />
                    </div>
                    <div className="flex items-center justify-between gap-4 py-3">
                      <div className="w-48 shrink-0 text-[13px] font-medium">默认展开工作区面板</div>
                      <div className="flex flex-1 items-center gap-6 text-xs text-muted-foreground">
                        <label className="inline-flex items-center gap-2 cursor-pointer">
                          <span>文件栏</span>
                          <Switch
                            size="sm"
                            checked={form.prefs.openFilesByDefault}
                            onCheckedChange={(v) =>
                              setForm((f) => ({
                                ...f,
                                prefs: { ...f.prefs, openFilesByDefault: v }
                              }))
                            }
                          />
                        </label>
                        <label className="inline-flex items-center gap-2 cursor-pointer">
                          <span>监控栏</span>
                          <Switch
                            size="sm"
                            checked={form.prefs.openMonitorByDefault}
                            onCheckedChange={(v) =>
                              setForm((f) => ({
                                ...f,
                                prefs: { ...f.prefs, openMonitorByDefault: v }
                              }))
                            }
                          />
                        </label>
                      </div>
                    </div>
                  </div>
                )}

                {section === 'init' && (
                  <div className="rounded-lg border bg-card/70 px-4 py-3 flex items-start justify-between gap-4">
                    <div className="w-48 shrink-0">
                      <div className="text-[13px] font-medium">登录后自动执行</div>
                      <div className="text-[11.5px] text-muted-foreground mt-0.5">
                        每行一条命令，在首个交互式终端启动后自动发送。
                      </div>
                    </div>
                    <Textarea
                      rows={6}
                      value={initCmdsText}
                      onChange={(e) => setInitCmdsText(e.target.value)}
                      placeholder="cd /home/qizhi/workdir"
                      className="font-mono text-xs"
                    />
                  </div>
                )}
              </>
            )}
          </div>
        </div>

        <DialogFooter className="border-t px-5 py-3 flex items-center justify-between sm:justify-between">
          <div className="flex items-center gap-2.5 min-w-0">
            <Button variant="outline" size="sm" disabled={testing} onClick={handleTestConnection}>
              <Play className="size-3.5" />
              <span>{testing ? '测试中...' : '测试连接'}</span>
            </Button>
            {testResult && (
              <span
                className={cn(
                  'text-xs truncate max-w-80 tabular-nums',
                  testResult.ok ? 'text-emerald-400' : 'text-destructive'
                )}
              >
                {testResult.ok
                  ? `连接成功 · ${testResult.latencyMs} ms${testResult.osName ? ` · ${testResult.osName} ${testResult.osVersion}` : ''}`
                  : testResult.hostKeyPending
                    ? '需要确认主机指纹'
                    : testResult.error}
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" onClick={closeEditHostModal}>
              取消
            </Button>
            <Button size="sm" disabled={saving || loadingHost} onClick={handleSave}>
              {saving ? '保存中...' : '保存'}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
