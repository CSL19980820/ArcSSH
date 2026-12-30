import { useEffect, useRef, useState, type FormEvent } from 'react'
import { toast } from 'sonner'
import { Check, Eye, EyeOff, FolderOpen, KeyRound, Lock, Zap } from '@/components/icons'
import { backendApi } from '@/api/backend'
import { useI18n } from '@/lib/i18n'
import { DEFAULT_SSH_PORT, parseQuickConnectDraft, parseQuickConnectPort } from '@/lib/quickConnect'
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
  SectionCard,
  SETTING_CONTROL_WIDTH,
  SettingRow
} from '@/components/ui/surface'
import { Switch } from '@/components/ui/switch'

const HOST_COLOR_OPTIONS: Array<{
  value: HostColor
  labelZh: string
  labelEn: string
  dotClass: string
}> = [
  { value: '', labelZh: '无', labelEn: 'None', dotClass: 'bg-subtle-foreground/45' },
  { value: 'red', labelZh: '生产', labelEn: 'Prod', dotClass: 'bg-env-red' },
  { value: 'orange', labelZh: '预发', labelEn: 'Staging', dotClass: 'bg-env-orange' },
  { value: 'blue', labelZh: '测试', labelEn: 'Test', dotClass: 'bg-env-blue' },
  { value: 'green', labelZh: '开发', labelEn: 'Dev', dotClass: 'bg-env-green' },
  { value: 'purple', labelZh: '核心', labelEn: 'Core', dotClass: 'bg-env-purple' }
]

function QuickConnectModalInner() {
  const { t, isZh } = useI18n()
  const initialInput = useUiStore((s) => s.quickConnectInitialInput)
  const closeModal = useUiStore((s) => s.closeQuickConnectModal)
  const groups = useHostsStore((s) => s.groups)

  const [initialSeed] = useState(() => parseQuickConnectDraft(initialInput))
  const [quickLine, setQuickLine] = useState(initialInput)
  const [host, setHost] = useState(initialSeed?.host ?? '')
  const [port, setPort] = useState(initialSeed?.port ?? String(DEFAULT_SSH_PORT))
  const [username, setUsername] = useState(initialSeed?.username || 'root')
  const [authMethod, setAuthMethod] = useState<'password' | 'key'>(initialSeed?.identityFile ? 'key' : 'password')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [privateKeyPath, setPrivateKeyPath] = useState(initialSeed?.identityFile ?? '')
  const [passphrase, setPassphrase] = useState('')
  const [showPassphrase, setShowPassphrase] = useState(false)
  const [saveHost, setSaveHost] = useState(false)
  const [name, setName] = useState('')
  const [groupId, setGroupId] = useState('')
  const [color, setColor] = useState<HostColor>('')
  const [connecting, setConnecting] = useState(false)
  const prevInitialInputRef = useRef(initialInput)

  const invalidLine = Boolean(quickLine.trim() && !host)
  const parsedPort = parseQuickConnectPort(port)
  const invalidPort = parsedPort === null
  const focusQuickLine = !initialSeed || parseQuickConnectPort(initialSeed.port) === null

  const applyQuickLine = (raw: string) => {
    setQuickLine(raw)
    const parsed = parseQuickConnectDraft(raw)
    setHost(parsed?.host ?? '')
    setPort(parsed?.port ?? String(DEFAULT_SSH_PORT))
    if (!parsed) return
    if (parsed.username) setUsername(parsed.username)
    if (parsed.identityFile) {
      setAuthMethod('key')
      setPrivateKeyPath(parsed.identityFile)
    }
  }

  useEffect(() => {
    if (prevInitialInputRef.current === initialInput) return
    prevInitialInputRef.current = initialInput
    applyQuickLine(initialInput)
  }, [initialInput])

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
    if (connecting || invalidLine || invalidPort) return

    const trimmedHost = host.trim()
    const trimmedUser = username.trim()

    if (!trimmedHost) {
      toast.warning(isZh ? '请填写主机地址' : 'Please enter a host address')
      return
    }
    if (!trimmedUser) {
      toast.warning(isZh ? '请填写用户名' : 'Please enter a username')
      return
    }
    if (authMethod === 'key' && !privateKeyPath.trim()) {
      toast.warning(isZh ? '请选择私钥文件' : 'Please select a private key file')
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
      title={t('nav.quickConnect')}
      icon={<Zap className="size-4" />}
      size="md"
      footerRight={
        <>
          <Button type="button" variant="secondary" size="lg" disabled={connecting} onClick={closeModal}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" form="quick-connect-form" size="lg" disabled={connecting || invalidLine || invalidPort}>
            {connecting
              ? isZh
                ? '连接中…'
                : 'Connecting…'
              : isZh
                ? '连接主机'
                : 'Connect Host'}
          </Button>
        </>
      }
    >
      <form id="quick-connect-form" onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
        <SectionCard>
          <SettingRow label={isZh ? '快速解析' : 'Quick Parse'} htmlFor="quick-connect-line">
            <div className={cn('space-y-1', SETTING_CONTROL_WIDTH.text)}>
              <Input
                id="quick-connect-line"
                value={quickLine}
                onChange={(e) => applyQuickLine(e.target.value)}
                placeholder="root@10.0.0.12:2222"
                className="font-mono"
                aria-invalid={invalidLine}
                aria-describedby={invalidLine ? 'quick-connect-line-error' : undefined}
                autoFocus={focusQuickLine}
              />
              {invalidLine && (
                <p id="quick-connect-line-error" role="alert" className="text-sm text-danger">
                  {isZh ? '地址格式有误，可在下方填写' : 'Invalid address. Enter the host below.'}
                </p>
              )}
            </div>
          </SettingRow>

          <SettingRow label={isZh ? '地址与端口' : 'Host & Port'}>
            <div className={cn('space-y-1', SETTING_CONTROL_WIDTH.text)}>
              <div className="flex items-center gap-2">
                <Input
                  aria-label={isZh ? '主机地址' : 'Host'}
                  value={host}
                  onChange={(e) => {
                    setQuickLine('')
                    setHost(e.target.value)
                  }}
                  placeholder="10.0.0.12"
                  className="min-w-0 flex-1 font-mono"
                />
                <Input
                  aria-label={isZh ? '端口' : 'Port'}
                  aria-invalid={invalidPort}
                  aria-describedby={invalidPort ? 'quick-connect-port-error' : undefined}
                  inputMode="numeric"
                  value={port}
                  onChange={(e) => {
                    setQuickLine('')
                    setPort(e.target.value)
                  }}
                  placeholder="22"
                  className="w-20 shrink-0 font-mono tabular-nums"
                />
              </div>
              {invalidPort && (
                <p id="quick-connect-port-error" role="alert" className="text-sm text-danger">
                  {isZh ? '端口须为 1–65535 的整数' : 'Enter a port from 1 to 65535.'}
                </p>
              )}
            </div>
          </SettingRow>

          <SettingRow label={t('hosts.username')}>
            <Input
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="root"
              className={cn(SETTING_CONTROL_WIDTH.text, 'font-mono')}
            />
          </SettingRow>
        </SectionCard>

        <SectionCard>
          <SettingRow label={t('hosts.authMethod')}>
            <SegmentedTabs<'password' | 'key'>
              size="sm"
              value={authMethod}
              onChange={setAuthMethod}
              items={[
                { value: 'password', label: isZh ? '密码' : 'Password', icon: Lock },
                { value: 'key', label: isZh ? '私钥' : 'Key', icon: KeyRound }
              ]}
            />
          </SettingRow>

          {authMethod === 'password' ? (
            <SettingRow label={isZh ? '登录密码' : 'Password'}>
              <div className={cn('relative', SETTING_CONTROL_WIDTH.text)}>
                <Input
                  type={showPassword ? 'text' : 'password'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={isZh ? '输入登录密码' : 'Enter password'}
                  autoFocus={!focusQuickLine}
                  className="pr-8 font-mono"
                />
                <button
                  type="button"
                  tabIndex={-1}
                  onClick={() => setShowPassword((v) => !v)}
                  className="absolute right-1 top-1/2 inline-flex size-6 -translate-y-1/2 items-center justify-center rounded-sm text-muted-foreground transition-colors outline-none hover:bg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-brand/40"
                  aria-label={
                    showPassword
                      ? isZh
                        ? '隐藏密码'
                        : 'Hide password'
                      : isZh
                        ? '显示密码'
                        : 'Show password'
                  }
                >
                  {showPassword ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                </button>
              </div>
            </SettingRow>
          ) : (
            <>
              <SettingRow label={isZh ? '私钥文件' : 'Private Key'}>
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
                    <span>{t('common.browse')}</span>
                  </Button>
                </div>
              </SettingRow>
              <SettingRow label={isZh ? '私钥口令' : 'Passphrase'}>
                <div className={cn('relative', SETTING_CONTROL_WIDTH.text)}>
                  <Input
                    type={showPassphrase ? 'text' : 'password'}
                    value={passphrase}
                    onChange={(e) => setPassphrase(e.target.value)}
                    placeholder={isZh ? '留空无口令' : 'Leave blank if none'}
                    autoFocus={!focusQuickLine && Boolean(initialSeed?.identityFile)}
                    className="pr-8 font-mono"
                  />
                  <button
                    type="button"
                    tabIndex={-1}
                    onClick={() => setShowPassphrase((v) => !v)}
                    className="absolute right-1 top-1/2 inline-flex size-6 -translate-y-1/2 items-center justify-center rounded-sm text-muted-foreground transition-colors outline-none hover:bg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-brand/40"
                    aria-label={
                      showPassphrase
                        ? isZh
                          ? '隐藏私钥口令'
                          : 'Hide passphrase'
                        : isZh
                          ? '显示私钥口令'
                          : 'Show passphrase'
                    }
                  >
                    {showPassphrase ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                  </button>
                </div>
              </SettingRow>
            </>
          )}
        </SectionCard>

        <SectionCard>
          <SettingRow label={isZh ? '保存到主机列表' : 'Save to Host List'}>
            <Switch checked={saveHost} onCheckedChange={setSaveHost} />
          </SettingRow>

          {saveHost && (
            <>
              <SettingRow label={isZh ? '显示名称' : 'Display Name'}>
                <Input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={
                    host
                      ? `${username || 'root'}@${host}`
                      : isZh
                        ? '生产-网关-01'
                        : 'prod-gateway-01'
                  }
                  className={SETTING_CONTROL_WIDTH.text}
                />
              </SettingRow>
              <SettingRow label={isZh ? '分组' : 'Group'}>
                <Select
                  value={groupId || '__none'}
                  onValueChange={(v) => setGroupId(v === '__none' ? '' : v)}
                >
                  <SelectTrigger className={SETTING_CONTROL_WIDTH.select}>
                    <SelectValue placeholder={t('hosts.ungrouped')} />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="__none">{t('hosts.ungrouped')}</SelectItem>
                    {groups.map((g) => (
                      <SelectItem key={g.id} value={g.id}>
                        {g.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </SettingRow>
              <SettingRow label={isZh ? '环境色标' : 'Env Tag'}>
                <div className="flex flex-nowrap items-center gap-1.5">
                  {HOST_COLOR_OPTIONS.map((opt) => {
                    const active = color === opt.value
                    const optLabel = isZh ? opt.labelZh : opt.labelEn
                    if (!opt.value) {
                      return (
                        <button
                          key="none"
                          type="button"
                          title={isZh ? '无环境色标' : 'No environment tag'}
                          onClick={() => setColor('')}
                          className={cn(
                            'inline-flex h-6 shrink-0 items-center rounded-md px-2 text-sm transition-[color,background-color,transform] duration-125 outline-none active:scale-95 focus-visible:ring-2 focus-visible:ring-brand/40',
                            active
                              ? 'bg-selected font-medium text-foreground'
                              : 'bg-hover text-muted-foreground hover:text-foreground'
                          )}
                        >
                          {optLabel}
                        </button>
                      )
                    }
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        title={optLabel}
                        aria-label={isZh ? `环境色标：${optLabel}` : `Environment tag: ${optLabel}`}
                        aria-pressed={active}
                        onClick={() => setColor(opt.value)}
                        className={cn(
                          'inline-flex size-6 shrink-0 items-center justify-center rounded-full transition-transform duration-125 outline-none hover:scale-105 active:scale-95 focus-visible:ring-2 focus-visible:ring-brand/60 focus-visible:ring-offset-2 focus-visible:ring-offset-surface-2',
                          opt.dotClass,
                          active && 'ring-2 ring-foreground/70 ring-offset-2 ring-offset-surface-2'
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
