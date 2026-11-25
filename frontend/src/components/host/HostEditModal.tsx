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
import { cn } from '@/lib/utils'
import { useHostsStore } from '@/stores/hostsStore'
import { useUiStore } from '@/stores/uiStore'
import type { AuthMethod, HostConfig, ProxyType, TestConnectResult } from '@/types/arcssh'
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
import { SectionCard, SettingRow } from '@/components/ui/surface'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'

type SectionKey = 'basic' | 'connection' | 'jump' | 'proxy' | 'other' | 'init'

const NONE_SENTINEL = '__none__'

const HOST_TABS: TabbedModalTab<SectionKey>[] = [
  { id: 'basic', label: '基本信息', icon: Link2 },
  { id: 'connection', label: '连接设置', icon: Network },
  { id: 'jump', label: '跳板机', icon: GitBranch },
  { id: 'proxy', label: '代理设置', icon: Globe },
  { id: 'other', label: '其他设置', icon: Sliders },
  { id: 'init', label: '初始化', icon: TerminalSquare }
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

/**
 * SSH 主机连接新建与编辑弹窗（多分组固定高度，零切页跳动）
 */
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
    <TabbedModal
      open={editModalOpen}
      onOpenChange={(open) => {
        if (!open) closeEditHostModal()
      }}
      title={editingHostId ? '编辑 SSH 连接' : '新建 SSH 连接'}
      size="md"
      navWidthClass="w-40"
      tabs={HOST_TABS}
      activeTab={section}
      onTabChange={setSection}
      footerLeft={
        <div className="flex items-center gap-2.5 min-w-0">
          <Button variant="outline" size="sm" disabled={testing} onClick={handleTestConnection}>
            <Play className="size-3.5" />
            <span>{testing ? '测试中...' : '测试连接'}</span>
          </Button>
          {testResult && (
            <span
              className={cn(
                'text-xs truncate max-w-80 tabular-nums',
                testResult.ok
                  ? 'text-[var(--status-success-fg)]'
                  : 'text-[var(--status-danger-fg)]'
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
      }
      footerRight={
        <>
          <Button variant="outline" size="sm" onClick={closeEditHostModal}>
            取消
          </Button>
          <Button size="sm" disabled={saving || loadingHost} onClick={handleSave}>
            {saving ? '保存中...' : '保存'}
          </Button>
        </>
      }
    >
      {loadingHost ? (
        <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
          正在读取连接配置...
        </div>
      ) : (
        <div className="space-y-3.5">
          {section === 'basic' && (
            <>
              <SectionCard divided>
                <SettingRow label="名称" labelWidth="sm">
                  <Input
                    value={form.name}
                    onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                    placeholder="例如：平台服务2"
                  />
                </SettingRow>

                <SettingRow label="分组" labelWidth="sm">
                  <Select
                    value={form.groupId || NONE_SENTINEL}
                    onValueChange={(v) =>
                      setForm((f) => ({
                        ...f,
                        groupId: v === NONE_SENTINEL ? '' : v
                      }))
                    }
                  >
                    <SelectTrigger className="w-full">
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
                </SettingRow>

                <SettingRow
                  label="地址"
                  description="目标 SSH 主机与端口"
                  labelWidth="sm"
                >
                  <div className="flex w-full items-center gap-2">
                    <Input
                      value={form.host}
                      onChange={(e) => setForm((f) => ({ ...f, host: e.target.value }))}
                      placeholder="192.168.2.215"
                      className="flex-1 font-mono"
                    />
                    <Input
                      type="number"
                      min={1}
                      max={65535}
                      value={form.port}
                      onChange={(e) =>
                        setForm((f) => ({ ...f, port: Number(e.target.value) || 22 }))
                      }
                      className="w-22 font-mono tabular-nums"
                    />
                  </div>
                </SettingRow>
              </SectionCard>

              <SectionCard divided>
                <SettingRow
                  label="验证方式"
                  description="密码、私钥或键盘交互"
                  labelWidth="sm"
                >
                  <div className="flex w-full items-center gap-2">
                    <Select
                      value={form.auth.method}
                      onValueChange={(v) =>
                        setForm((f) => ({
                          ...f,
                          auth: { ...f.auth, method: v as AuthMethod }
                        }))
                      }
                    >
                      <SelectTrigger className="flex-1">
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
                        <Button variant="outline" size="default">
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
                            className="flex items-center justify-between rounded-md border border-border/60 bg-secondary/60 px-2 py-1 text-xs"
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
                </SettingRow>

                <SettingRow
                  label={form.auth.method === 'key' ? '登录用户 / 私钥路径' : '登录用户 / 密码'}
                  align="start"
                  labelWidth="sm"
                >
                  {form.auth.method !== 'key' ? (
                    <div className="flex w-full items-center gap-2">
                      <Input
                        value={form.auth.username}
                        onChange={(e) =>
                          setForm((f) => ({
                            ...f,
                            auth: { ...f.auth, username: e.target.value }
                          }))
                        }
                        placeholder="root"
                        className="w-32 font-mono"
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
                          className="pr-8"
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
                    <div className="w-full space-y-2">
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
                          className="w-28 font-mono"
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
                          className="flex-1 font-mono"
                        />
                        <Button variant="outline" onClick={pickPrivateKey}>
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
                          className="flex-1"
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
                          className="font-mono"
                        />
                      )}
                    </div>
                  )}
                </SettingRow>
              </SectionCard>

              <SectionCard divided>
                <SettingRow label="主机备注" align="start" labelWidth="sm">
                  <Textarea
                    rows={2}
                    value={form.note}
                    onChange={(e) => setForm((f) => ({ ...f, note: e.target.value }))}
                    placeholder="备注信息（可选）"
                  />
                </SettingRow>
                <SettingRow label="超时时间（毫秒）" labelWidth="sm">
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
                    className="tabular-nums"
                  />
                </SettingRow>
                <SettingRow label="心跳时间（毫秒）" labelWidth="sm">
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
                    className="tabular-nums"
                  />
                </SettingRow>
              </SectionCard>
            </>
          )}

          {section === 'connection' && (
            <SectionCard divided>
              <SettingRow
                label="心跳最大失联次数"
                description="连续无响应达到次数后自动断开"
              >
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
                  className="tabular-nums"
                />
              </SettingRow>
              <SettingRow label="终端类型（TERM）">
                <Select
                  value={form.prefs.termType}
                  onValueChange={(v) =>
                    setForm((f) => ({ ...f, prefs: { ...f.prefs, termType: v } }))
                  }
                >
                  <SelectTrigger className="w-full">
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
                  <SelectTrigger className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="utf-8">UTF-8</SelectItem>
                    <SelectItem value="gbk">GBK</SelectItem>
                  </SelectContent>
                </Select>
              </SettingRow>
            </SectionCard>
          )}

          {section === 'jump' && (
            <SectionCard divided>
              <SettingRow
                label="通过跳板机连接"
                description="支持多跳链式代理并自动检测成环"
              >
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
                  <SelectTrigger className="w-full">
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
            <SectionCard divided>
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
                  <SelectTrigger className="w-full">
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
                    <div className="flex w-full items-center gap-2">
                      <Input
                        value={form.proxy.host}
                        onChange={(e) =>
                          setForm((f) => ({
                            ...f,
                            proxy: { ...f.proxy, host: e.target.value }
                          }))
                        }
                        placeholder="127.0.0.1"
                        className="flex-1 font-mono"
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
                        className="w-24 font-mono tabular-nums"
                      />
                    </div>
                  </SettingRow>
                  <SettingRow label="代理认证（可选）">
                    <div className="flex w-full items-center gap-2">
                      <Input
                        value={form.proxy.username}
                        onChange={(e) =>
                          setForm((f) => ({
                            ...f,
                            proxy: { ...f.proxy, username: e.target.value }
                          }))
                        }
                        placeholder="用户名"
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
                      />
                    </div>
                  </SettingRow>
                </>
              )}
            </SectionCard>
          )}

          {section === 'other' && (
            <SectionCard divided>
              <SettingRow label="默认 SFTP 目录" description="留空时使用登录后家目录">
                <Input
                  value={form.prefs.defaultRemoteDir}
                  onChange={(e) =>
                    setForm((f) => ({
                      ...f,
                      prefs: { ...f.prefs, defaultRemoteDir: e.target.value }
                    }))
                  }
                  placeholder="/home/qizhi/workdir"
                  className="font-mono"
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
                  className="tabular-nums"
                />
              </SettingRow>
              <SettingRow label="默认展开工作区面板">
                <div className="flex items-center gap-6 text-xs text-muted-foreground">
                  <label className="inline-flex cursor-pointer items-center gap-2">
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
                  <label className="inline-flex cursor-pointer items-center gap-2">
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
              </SettingRow>
            </SectionCard>
          )}

          {section === 'init' && (
            <SectionCard divided>
              <SettingRow
                label="登录后自动执行"
                description="每行一条命令，在首个交互式终端启动后自动发送"
                align="start"
              >
                <Textarea
                  rows={8}
                  value={initCmdsText}
                  onChange={(e) => setInitCmdsText(e.target.value)}
                  placeholder="cd /home/qizhi/workdir"
                  className="font-mono"
                />
              </SettingRow>
            </SectionCard>
          )}
        </div>
      )}
    </TabbedModal>
  )
}
