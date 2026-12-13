import { useEffect, useState, type FormEvent } from 'react'
import { toast } from 'sonner'
import { Check, Eye, EyeOff, FolderOpen, KeyRound, Lock, Zap } from '@/components/icons'
import { backendApi } from '@/api/backend'
import { parseQuickConnect } from '@/lib/quickConnect'
import { cn } from '@/lib/utils'
import { useHostsStore } from '@/stores/hostsStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useUiStore } from '@/stores/uiStore'
import type { HostColor, QuickConnectRequest } from '@/types/arcssh'
import { AppModal } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { SegmentedTabs } from '@/components/ui/segmented-tabs'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import {
  FormField,
  SectionCard,
  SETTING_CONTROL_WIDTH,
  SettingRow
} from '@/components/ui/surface'
import { Switch } from '@/components/ui/switch'

const HOST_COLOR_OPTIONS: Array<{ value: HostColor; label: string; dotClass: string }> = [
  { value: '', label: '无', dotClass: 'bg-subtle-foreground/45' },
  { value: 'red', label: '生产', dotClass: 'bg-env-red' },
  { value: 'orange', label: '预发', dotClass: 'bg-env-orange' },
  { value: 'blue', label: '测试', dotClass: 'bg-env-blue' },
  { value: 'green', label: '开发', dotClass: 'bg-env-green' },
  { value: 'purple', label: '核心', dotClass: 'bg-env-purple' }
]

function QuickConnectModalInner() {
  const initialInput = useUiStore((s) => s.quickConnectInitialInput)
  const closeModal = useUiStore((s) => s.closeQuickConnectModal)
  const groups = useHostsStore((s) => s.groups)

  const [quickLine, setQuickLine] = useState(initialInput)
  const [host, setHost] = useState('')
  const [port, setPort] = useState('22')
  const [username, setUsername] = useState('root')
  const [authMethod, setAuthMethod] = useState<'password' | 'key'>('password')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [privateKeyPath, setPrivateKeyPath] = useState('')
  const [passphrase, setPassphrase] = useState('')
  const [saveHost, setSaveHost] = useState(false)
  const [name, setName] = useState('')
  const [groupId, setGroupId] = useState('')
  const [color, setColor] = useState<HostColor>('')
  const [connecting, setConnecting] = useState(false)

  useEffect(() => {
    const parsed = parseQuickConnect(initialInput)
    if (parsed) {
      setHost(parsed.host)
      setPort(String(parsed.port || 22))
      setUsername(parsed.username || 'root')
      if (parsed.identityFile) {
        setAuthMethod('key')
        setPrivateKeyPath(parsed.identityFile)
      }
    } else if (initialInput.trim()) {
      setHost(initialInput.trim())
    }
  }, [initialInput])

  const applyQuickLine = (raw: string) => {
    setQuickLine(raw)
    const parsed = parseQuickConnect(raw)
    if (!parsed) return
    setHost(parsed.host)
    setPort(String(parsed.port || 22))
    if (parsed.username) setUsername(parsed.username)
    if (parsed.identityFile) {
      setAuthMethod('key')
      setPrivateKeyPath(parsed.identityFile)
    }
  }

  const handlePickKeyFile = async () => {
    try {
      const picked = await backendApi.selectPrivateKeyFile()
      if (picked) setPrivateKeyPath(picked)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleSubmit = async (e?: FormEvent) => {
    e?.preventDefault()
    if (connecting) return

    const trimmedHost = host.trim()
    const trimmedUser = username.trim()
    const parsedPort = Number.parseInt(port.trim(), 10) || 22

    if (!trimmedHost) {
      toast.warning('请填写主机地址')
      return
    }
    if (!trimmedUser) {
      toast.warning('请填写用户名')
      return
    }
    if (parsedPort < 1 || parsedPort > 65535) {
      toast.warning('端口范围需在 1–65535 之间')
      return
    }
    if (authMethod === 'key' && !privateKeyPath.trim()) {
      toast.warning('请选择私钥文件')
      return
    }

    const req: QuickConnectRequest = {
      host: trimmedHost,
      port: parsedPort,
      username: trimmedUser,
      authMethod,
      password: authMethod === 'password' ? password : undefined,
      privateKeyPath: authMethod === 'key' ? privateKeyPath.trim() : undefined,
      passphrase: authMethod === 'key' && passphrase ? passphrase : undefined,
      saveHost,
      name: saveHost ? name.trim() || `${trimmedUser}@${trimmedHost}` : undefined,
      groupId: saveHost ? groupId : undefined,
      color: saveHost ? color : undefined
    }

    setConnecting(true)
    try {
      await useSessionsStore.getState().connectQuickHost(req)
      closeModal()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setConnecting(false)
    }
  }

  return (
    <AppModal
      open
      onOpenChange={(next) => {
        if (!next && !connecting) closeModal()
      }}
      title="快速直连"
      icon={<Zap className="size-4" />}
      size="md"
      footerRight={
        <>
          <Button type="button" variant="secondary" size="lg" disabled={connecting} onClick={closeModal}>
            取消
          </Button>
          <Button type="submit" form="quick-connect-form" size="lg" disabled={connecting}>
            {connecting ? '连接中' : '立即连接'}
          </Button>
        </>
      }
    >
      <form id="quick-connect-form" onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
        <FormField label="快速解析">
          <Input
            value={quickLine}
            onChange={(e) => applyQuickLine(e.target.value)}
            placeholder="root@10.0.0.12:2222 或 ssh -p 2222 admin@10.0.0.12"
            className="font-mono"
            autoFocus={!host}
          />
        </FormField>

        <div className="grid grid-cols-12 gap-2.5">
          <FormField label="主机地址" required className="col-span-6">
            <Input
              value={host}
              onChange={(e) => setHost(e.target.value)}
              placeholder="10.0.0.12"
              className="font-mono"
            />
          </FormField>
          <FormField label="端口" required className="col-span-2">
            <Input
              type="number"
              min={1}
              max={65535}
              value={port}
              onChange={(e) => setPort(e.target.value)}
              className="font-mono tabular-nums"
            />
          </FormField>
          <FormField label="用户名" required className="col-span-4">
            <Input
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="root"
              className="font-mono"
            />
          </FormField>
        </div>

        <SectionCard>
          <SettingRow label="认证方式">
            <SegmentedTabs<'password' | 'key'>
              size="sm"
              value={authMethod}
              onChange={setAuthMethod}
              items={[
                { value: 'password', label: '密码', icon: Lock },
                { value: 'key', label: '私钥', icon: KeyRound }
              ]}
            />
          </SettingRow>

          {authMethod === 'password' ? (
            <SettingRow label="登录密码">
              <div className={cn('relative', SETTING_CONTROL_WIDTH.text)}>
                <Input
                  type={showPassword ? 'text' : 'password'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="输入登录密码"
                  autoFocus={Boolean(host)}
                  className="pr-8 font-mono"
                />
                <button
                  type="button"
                  tabIndex={-1}
                  onClick={() => setShowPassword((v) => !v)}
                  className="absolute right-1 top-1/2 inline-flex size-6 -translate-y-1/2 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-hover hover:text-foreground"
                  aria-label={showPassword ? '隐藏密码' : '显示密码'}
                >
                  {showPassword ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                </button>
              </div>
            </SettingRow>
          ) : (
            <>
              <SettingRow label="私钥文件">
                <div className={cn('flex items-center gap-2', SETTING_CONTROL_WIDTH.text)}>
                  <Input
                    value={privateKeyPath}
                    onChange={(e) => setPrivateKeyPath(e.target.value)}
                    placeholder="~/.ssh/id_ed25519"
                    className="min-w-0 flex-1 font-mono"
                  />
                  <Button
                    type="button"
                    size="md"
                    variant="secondary"
                    onClick={() => void handlePickKeyFile()}
                  >
                    <FolderOpen className="size-4" />
                    <span>浏览</span>
                  </Button>
                </div>
              </SettingRow>
              <SettingRow label="私钥口令">
                <Input
                  type="password"
                  value={passphrase}
                  onChange={(e) => setPassphrase(e.target.value)}
                  placeholder="留空无口令"
                  className={cn(SETTING_CONTROL_WIDTH.text, 'font-mono')}
                />
              </SettingRow>
            </>
          )}
        </SectionCard>

        <SectionCard>
          <SettingRow label="保存到主机列表">
            <Switch checked={saveHost} onCheckedChange={setSaveHost} />
          </SettingRow>

          {saveHost && (
            <>
              <SettingRow label="显示名称">
                <Input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={host ? `${username || 'root'}@${host}` : '生产-网关-01'}
                  className={SETTING_CONTROL_WIDTH.text}
                />
              </SettingRow>
              <SettingRow label="分组">
                <Select
                  value={groupId || '__none'}
                  onValueChange={(v) => setGroupId(v === '__none' ? '' : v)}
                >
                  <SelectTrigger className={SETTING_CONTROL_WIDTH.select}>
                    <SelectValue placeholder="未分组" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="__none">未分组</SelectItem>
                    {groups.map((g) => (
                      <SelectItem key={g.id} value={g.id}>
                        {g.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </SettingRow>
              <SettingRow label="环境色标">
                <div className="flex flex-nowrap items-center gap-1.5">
                  {HOST_COLOR_OPTIONS.map((opt) => {
                    const active = color === opt.value
                    if (!opt.value) {
                      return (
                        <button
                          key="none"
                          type="button"
                          title="无环境色标"
                          onClick={() => setColor('')}
                          className={cn(
                            'inline-flex h-6 shrink-0 items-center rounded-md px-2 text-sm transition-[color,background-color,transform] duration-125 active:scale-95',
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
                        onClick={() => setColor(opt.value)}
                        className={cn(
                          'inline-flex size-6 shrink-0 items-center justify-center rounded-full transition-transform duration-125 hover:scale-105 active:scale-95',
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
            </>
          )}
        </SectionCard>
      </form>
    </AppModal>
  )
}

export function QuickConnectModal() {
  const open = useUiStore((s) => s.quickConnectOpen)
  if (!open) return null
  return <QuickConnectModalInner />
}

export default QuickConnectModal
