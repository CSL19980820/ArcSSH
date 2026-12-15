import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import {
  AlertTriangle,
  Copy,
  Download,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldCheck,
  Upload
} from '@/components/icons'
import { useI18n } from '@/lib/i18n'
import { copyTextCrossPlatform } from '@/lib/platform'
import { vaultOpsApi } from '@/lib/vaultOpsApi'
import { useHostsStore } from '@/stores/hostsStore'
import type { BackupEntry, SyncConfig, SyncStatus } from '@/types/arcssh'
import { AppModal, ConfirmDialog } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { StatusBadge } from '@/components/ui/status-badge'
import { SETTING_CONTROL_WIDTH, SectionCard, SettingRow } from '@/components/ui/surface'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/lib/utils'

interface SyncScopeSpec {
  key: string
  labelZh: string
  labelEn: string
  reserved?: boolean
}

const SYNC_SCOPE_ITEMS: SyncScopeSpec[] = [
  { key: 'groups', labelZh: '主机分组', labelEn: 'Groups' },
  { key: 'hosts', labelZh: '主机配置', labelEn: 'Hosts' },
  { key: 'keys', labelZh: 'SSH 密钥', labelEn: 'SSH Keys' },
  { key: 'identities', labelZh: '身份档案', labelEn: 'Identities' },
  { key: 'proxyProfiles', labelZh: '代理配置', labelEn: 'Proxy Profiles' },
  { key: 'snippets', labelZh: '快捷片段', labelEn: 'Snippets' },
  { key: 'services', labelZh: '挂载服务', labelEn: 'Services' },
  { key: 'tunnels', labelZh: '端口转发', labelEn: 'Tunnels' },
  { key: 'knownHosts', labelZh: '已知主机指纹', labelEn: 'Known Hosts', reserved: true },
  { key: 'prefs', labelZh: '外观与偏好', labelEn: 'Preferences', reserved: true },
  { key: 'mcpRules', labelZh: 'MCP 安全规则', labelEn: 'MCP Rules', reserved: true },
  { key: 'aiProfiles', labelZh: 'AI 驱动配置', labelEn: 'AI Drivers', reserved: true }
]

function fmtTime(ms: number | undefined, locale: string): string {
  if (!ms) return '--'
  return new Date(ms).toLocaleString(locale, { hour12: false })
}

function fmtShortTime(ms?: number): string {
  if (!ms) return '--'
  const d = new Date(ms)
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mi = String(d.getMinutes()).padStart(2, '0')
  return `${mm}-${dd} ${hh}:${mi}`
}

function formatBackupReason(reason: string | undefined, isZh: boolean): string {
  const key = (reason || 'auto').trim().toLowerCase()
  if (!isZh) return key
  switch (key) {
    case 'manual':
      return '手动'
    case 'auto':
      return '自动'
    case 'pre-restore':
      return '回滚前'
    case 'pre-sync':
      return '同步前'
    default:
      return reason || '自动'
  }
}

function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

export function CloudSyncPanel() {
  const { t, locale, isZh } = useI18n()
  const refreshList = useHostsStore((s) => s.refreshList)

  const [cfg, setCfg] = useState<SyncConfig>({
    provider: 'none',
    endpoint: '',
    bucket: '',
    region: 'us-east-1',
    path: 'arcssh-vault.enc.json',
    username: '',
    tokenRef: '',
    gistId: '',
    autoSync: false,
    intervalSec: 300,
    allowInsecureHttp: false,
    s3VirtualHost: false,
    syncScopes: {}
  })
  const [status, setStatus] = useState<SyncStatus>({ state: 'idle' })
  const [backups, setBackups] = useState<BackupEntry[]>([])
  const [masterPassword, setMasterPassword] = useState('')
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [restoreTarget, setRestoreTarget] = useState<BackupEntry | null>(null)
  const [forcePushOpen, setForcePushOpen] = useState(false)

  // Mobile QR pairing modal
  const [qrOpen, setQrOpen] = useState(false)
  const [qrPin, setQrPin] = useState('')
  const [qrPayload, setQrPayload] = useState('')
  const [qrBusy, setQrBusy] = useState(false)

  const loadAll = useCallback(async () => {
    try {
      const [c, st, baks] = await Promise.all([
        vaultOpsApi.getSyncConfig(),
        vaultOpsApi.getSyncStatus(),
        vaultOpsApi.listLocalBackups()
      ])
      if (c) setCfg(c)
      if (st) setStatus(st)
      setBackups(baks ?? [])
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }, [])

  useEffect(() => {
    void loadAll()
    const unsub = vaultOpsApi.onSyncStatus((st) => setStatus(st))
    return unsub
  }, [loadAll])

  const handleSave = async () => {
    setSaving(true)
    try {
      const saved = await vaultOpsApi.saveSyncConfig(cfg, masterPassword)
      setCfg(saved)
      toast.success('云同步配置已加密保存')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const handleTest = async () => {
    setTesting(true)
    try {
      await vaultOpsApi.saveSyncConfig(cfg, masterPassword)
      await vaultOpsApi.testSyncConnection()
      toast.success('云端连接校验通过')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setTesting(false)
    }
  }

  const handleSync = async (forcePushShrink = false, pullOnly = false) => {
    if (!masterPassword.trim()) {
      toast.warning('请先输入端到端同步主密码')
      return
    }
    setSyncing(true)
    try {
      await vaultOpsApi.saveSyncConfig(cfg, masterPassword)
      const st = await vaultOpsApi.runCloudSync(masterPassword, forcePushShrink, pullOnly)
      setStatus(st)
      await refreshList()
      const baks = await vaultOpsApi.listLocalBackups()
      setBackups(baks ?? [])
      toast.success(pullOnly ? '已从云端拉取并更新本地资产' : '加密云同步完成')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
      const st = await vaultOpsApi.getSyncStatus().catch(() => null)
      if (st) setStatus(st)
    } finally {
      setSyncing(false)
    }
  }

  const handleCreateBackup = async () => {
    try {
      await vaultOpsApi.createLocalBackup('manual')
      const baks = await vaultOpsApi.listLocalBackups()
      setBackups(baks ?? [])
      toast.success('已创建本地加密快照')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleRestore = async () => {
    if (!restoreTarget) return
    try {
      await vaultOpsApi.restoreLocalBackup(restoreTarget.id)
      await refreshList()
      const baks = await vaultOpsApi.listLocalBackups()
      setBackups(baks ?? [])
      toast.success('已回滚至所选加密快照（回滚前已自动保留当前护盾快照）')
      setRestoreTarget(null)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleGenerateQR = async () => {
    if (qrPin.trim().length < 4) {
      toast.warning('临时配对 PIN 至少需要 4 位字符')
      return
    }
    setQrBusy(true)
    try {
      await vaultOpsApi.saveSyncConfig(cfg, masterPassword)
      const payload = await vaultOpsApi.exportSyncMobileQRPayload(qrPin.trim())
      setQrPayload(payload)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setQrBusy(false)
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <h3 className="truncate text-md font-semibold text-foreground">{t('sync.title')}</h3>
          <StatusBadge
            title={status.lastSyncAt ? fmtTime(status.lastSyncAt, locale) : undefined}
            mono={Boolean(status.lastSyncAt && !status.shrinkBlocked && status.state !== 'syncing')}
            tone={
              status.shrinkBlocked
                ? 'danger'
                : status.state === 'syncing'
                  ? 'info'
                  : status.error
                    ? 'warning'
                    : 'success'
            }
          >
            {status.shrinkBlocked
              ? isZh
                ? '缩水熔断'
                : 'Shrink blocked'
              : status.state === 'syncing'
                ? isZh
                  ? '同步中'
                  : 'Syncing'
                : status.lastSyncAt
                  ? fmtShortTime(status.lastSyncAt)
                  : isZh
                    ? '未同步'
                    : 'Not synced'}
          </StatusBadge>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <Button
            size="sm"
            variant="secondary"
            disabled={cfg.provider === 'none'}
            onClick={() => {
              setQrPayload('')
              setQrOpen(true)
            }}
          >
            <span>{t('sync.exportMobileQr')}</span>
          </Button>
          <Button size="sm" variant="secondary" disabled={testing} onClick={() => void handleTest()}>
            <span>{testing ? (isZh ? '检测中...' : 'Testing...') : isZh ? '测试连接' : t('common.test')}</span>
          </Button>
          <Button size="sm" disabled={saving} onClick={() => void handleSave()}>
            <Save className="size-3.5" />
            <span>{saving ? (isZh ? '保存中...' : 'Saving...') : t('common.save')}</span>
          </Button>
        </div>
      </div>

      {/* 异常缩水熔断警示栏 */}
      {status.shrinkBlocked && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-danger/40 bg-[var(--status-danger-bg)] p-3 text-sm text-danger">
          <div className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" />
            <div>
              <div className="font-semibold">{t('sync.shrinkBlocked')}</div>
              <div className="text-xs opacity-90">
                本地主机 {status.localCount ?? 0} 台，云端主机 {status.remoteCount ?? 0} 台。
                {status.shrinkReason}
              </div>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Button size="xs" variant="default" onClick={() => void handleSync(false, true)}>
              <Download className="size-3.5" />
              <span>从云端拉取恢复</span>
            </Button>
            <Button size="xs" variant="destructive" onClick={() => setForcePushOpen(true)}>
              <Upload className="size-3.5" />
              <span>确认覆盖云端</span>
            </Button>
          </div>
        </div>
      )}

      <SectionCard padding="none">
        <SettingRow label={t('sync.provider')}>
          <Select
            value={cfg.provider}
            onValueChange={(v) => setCfg((p) => ({ ...p, provider: v as SyncConfig['provider'] }))}
          >
            <SelectTrigger className={cn(SETTING_CONTROL_WIDTH.text, 'max-w-full')}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="none">{t('sync.providerNone')}</SelectItem>
              <SelectItem value="webdav">{t('sync.providerWebdav')}</SelectItem>
              <SelectItem value="s3">{t('sync.providerS3')}</SelectItem>
              <SelectItem value="github-gist">{t('sync.providerGithubGist')}</SelectItem>
              <SelectItem value="gitee-gist">{t('sync.providerGiteeGist')}</SelectItem>
            </SelectContent>
          </Select>
        </SettingRow>

        {cfg.provider !== 'none' && (
          <>
            {(cfg.provider === 'webdav' || cfg.provider === 's3') && (
              <>
                <SettingRow label={t('sync.endpoint')}>
                  <Input
                    className={cn(SETTING_CONTROL_WIDTH.text, 'max-w-full font-mono text-xs')}
                    value={cfg.endpoint ?? ''}
                    onChange={(e) => setCfg((p) => ({ ...p, endpoint: e.target.value }))}
                    placeholder={
                      cfg.provider === 'webdav'
                        ? 'https://dav.jianguoyun.com/dav/ArcSSH'
                        : 'https://s3.amazonaws.com'
                    }
                  />
                </SettingRow>
                <SettingRow label={isZh ? '允许局域网 HTTP 地址（仅本机生效）' : 'Allow LAN HTTP (Local Only)'}>
                  <Switch
                    checked={Boolean(cfg.allowInsecureHttp)}
                    onCheckedChange={(v) => setCfg((p) => ({ ...p, allowInsecureHttp: v }))}
                  />
                </SettingRow>
                {cfg.allowInsecureHttp && (
                  <div className="flex items-center gap-1.5 bg-[var(--status-warning-bg)] px-4 py-2 text-xs text-warning">
                    <AlertTriangle className="size-3.5 shrink-0" />
                    <span>
                      {isZh
                        ? '仅允许可信内网使用 HTTP；外网请使用 HTTPS，且此开关不会随配置导出到远端'
                        : 'Only use HTTP on trusted LANs; local-only setting'}
                    </span>
                  </div>
                )}
              </>
            )}

            {cfg.provider === 's3' && (
              <>
                <SettingRow label={t('sync.bucket')}>
                  <Input
                    className={cn(SETTING_CONTROL_WIDTH.text, 'max-w-full font-mono text-xs')}
                    value={cfg.bucket ?? ''}
                    onChange={(e) => setCfg((p) => ({ ...p, bucket: e.target.value }))}
                    placeholder="arcssh-sync"
                  />
                </SettingRow>
                <SettingRow label={t('sync.region')}>
                  <Input
                    className={cn(SETTING_CONTROL_WIDTH.text, 'max-w-full font-mono text-xs')}
                    value={cfg.region ?? ''}
                    onChange={(e) => setCfg((p) => ({ ...p, region: e.target.value }))}
                    placeholder="us-east-1"
                  />
                </SettingRow>
                <SettingRow label={isZh ? 'S3 虚拟主机样式 (Virtual-Hosted)' : 'S3 Virtual-Hosted-Style'}>
                  <Switch
                    checked={Boolean(cfg.s3VirtualHost)}
                    onCheckedChange={(v) => setCfg((p) => ({ ...p, s3VirtualHost: v }))}
                  />
                </SettingRow>
              </>
            )}

            <SettingRow label={t('sync.path')}>
              <Input
                className={cn(SETTING_CONTROL_WIDTH.text, 'max-w-full font-mono text-xs')}
                value={cfg.path ?? ''}
                onChange={(e) => setCfg((p) => ({ ...p, path: e.target.value }))}
                placeholder="arcssh-vault.enc.json"
              />
            </SettingRow>

            {(cfg.provider === 'webdav' || cfg.provider === 's3') && (
              <SettingRow
                label={cfg.provider === 's3' ? 'Access Key ID' : isZh ? '用户名' : 'Username'}
              >
                <Input
                  className={cn(SETTING_CONTROL_WIDTH.text, 'max-w-full font-mono text-xs')}
                  value={cfg.username ?? ''}
                  onChange={(e) => setCfg((p) => ({ ...p, username: e.target.value }))}
                />
              </SettingRow>
            )}

            <SettingRow
              label={
                cfg.provider === 's3'
                  ? 'Secret Access Key'
                  : cfg.provider === 'webdav'
                    ? t('sync.token')
                    : 'Personal Access Token'
              }
              description={
                cfg.provider === 'github-gist'
                  ? isZh
                    ? '留空时自动调用本机 gh auth token（不落盘）'
                    : 'Leave blank to use local `gh auth token`'
                  : undefined
              }
            >
              <Input
                type="password"
                className={cn(SETTING_CONTROL_WIDTH.text, 'max-w-full font-mono text-xs')}
                value={cfg.tokenRef === '[sealed]' ? '' : (cfg.tokenRef ?? '')}
                onChange={(e) => setCfg((p) => ({ ...p, tokenRef: e.target.value }))}
                placeholder={
                  cfg.tokenRef === '[sealed]'
                    ? isZh
                      ? '已加密保存，留空不变'
                      : 'Saved; leave blank to keep'
                    : cfg.provider === 'github-gist'
                      ? isZh
                        ? '留空自动使用 gh auth token'
                        : 'Optional if gh CLI authenticated'
                      : isZh
                        ? '输入访问密钥'
                        : 'Enter access token'
                }
              />
            </SettingRow>

            {(cfg.provider === 'github-gist' || cfg.provider === 'gitee-gist') && (
              <SettingRow label={isZh ? 'Gist ID（留空自动创建）' : 'Gist ID (auto if empty)'}>
                <Input
                  className={cn(SETTING_CONTROL_WIDTH.text, 'max-w-full font-mono text-xs')}
                  value={cfg.gistId ?? ''}
                  onChange={(e) => setCfg((p) => ({ ...p, gistId: e.target.value }))}
                  placeholder={isZh ? '留空自动新建私有 Gist' : 'Leave blank to create private Gist'}
                />
              </SettingRow>
            )}

            <SettingRow label={t('sync.masterPassword')}>
              <Input
                type="password"
                className={cn(SETTING_CONTROL_WIDTH.text, 'max-w-full')}
                value={masterPassword}
                onChange={(e) => setMasterPassword(e.target.value)}
                placeholder={isZh ? '输入端到端同步主密码' : 'Enter sync master password'}
              />
            </SettingRow>

            <SettingRow label={t('sync.autoSync')}>
              <Switch
                checked={Boolean(cfg.autoSync)}
                onCheckedChange={(v) => setCfg((p) => ({ ...p, autoSync: v }))}
              />
            </SettingRow>

            <SettingRow label={isZh ? '同步间隔（秒）' : 'Sync Interval (sec)'}>
              <Input
                type="number"
                min={30}
                max={86400}
                className={cn(SETTING_CONTROL_WIDTH.number, 'font-mono text-xs tabular-nums')}
                value={cfg.intervalSec ?? 300}
                onChange={(e) => setCfg((p) => ({ ...p, intervalSec: Number(e.target.value) }))}
              />
            </SettingRow>

            <div className="space-y-2 border-t border-line-subtle px-4 py-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-medium text-foreground">
                  {isZh ? '同步内容范围 (SyncScopes · 12 项)' : 'Sync Scopes (12 categories)'}
                </span>
                <button
                  type="button"
                  onClick={() => setCfg((p) => ({ ...p, syncScopes: {} }))}
                  className="text-xs text-brand hover:underline"
                >
                  {isZh ? '恢复全选' : 'Select All'}
                </button>
              </div>
              <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
                {SYNC_SCOPE_ITEMS.map((item) => {
                  const scopes = cfg.syncScopes ?? {}
                  const checked = scopes[item.key] !== false
                  return (
                    <label
                      key={item.key}
                      className="flex cursor-pointer items-center justify-between gap-2 rounded-md border border-line-subtle bg-surface-1/60 px-2.5 py-1.5 text-xs hover:bg-hover/60"
                    >
                      <span className="flex min-w-0 items-center gap-1.5">
                        <Checkbox
                          checked={checked}
                          onCheckedChange={(val) => {
                            const enabled = Boolean(val)
                            setCfg((p) => ({
                              ...p,
                              syncScopes: {
                                ...(p.syncScopes ?? {}),
                                [item.key]: enabled
                              }
                            }))
                          }}
                        />
                        <span className="truncate text-foreground">
                          {isZh ? item.labelZh : item.labelEn}
                        </span>
                      </span>
                      {item.reserved && (
                        <span className="shrink-0 rounded-sm bg-hover px-1 text-[10px] text-subtle-foreground">
                          {isZh ? '预留' : 'Ext'}
                        </span>
                      )}
                    </label>
                  )
                })}
              </div>
            </div>
          </>
        )}
      </SectionCard>

      {cfg.provider !== 'none' && (
        <div className="flex flex-wrap items-center gap-2">
          <Button disabled={syncing} onClick={() => void handleSync(false, false)}>
            <RefreshCw className={`size-4 ${syncing ? 'animate-spin' : ''}`} />
            <span>{syncing ? (isZh ? '同步中...' : 'Syncing...') : t('sync.syncNow')}</span>
          </Button>
          <Button
            variant="secondary"
            disabled={syncing}
            onClick={() => void handleSync(false, true)}
          >
            <Download className="size-4" />
            <span>{isZh ? '仅从云端拉取' : 'Pull from Cloud'}</span>
          </Button>
        </div>
      )}

      {/* 本地加密快照回滚 */}
      <SectionCard padding="compact" divided={false} contentClassName="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <ShieldCheck className="size-4 shrink-0 text-brand" />
            <span className="truncate text-base font-semibold text-foreground">
              {t('sync.backups')}
            </span>
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
              {isZh ? `${backups.length} 份` : `${backups.length}`}
            </span>
          </div>
          <Button size="xs" variant="secondary" onClick={() => void handleCreateBackup()}>
            <span>{isZh ? '立即创建快照' : 'Create Snapshot'}</span>
          </Button>
        </div>

        {backups.length === 0 ? (
          <div className="py-3 text-center text-xs text-muted-foreground">
            {isZh
              ? '暂无本地快照，云端覆盖前会自动创建备份。'
              : 'No local snapshots yet. A backup is created automatically before cloud overwrites.'}
          </div>
        ) : (
          <div className="max-h-52 space-y-1.5 overflow-y-auto">
            {backups.map((b) => (
              <div
                key={b.id}
                className="flex items-center justify-between gap-2 rounded-md bg-surface-2 px-2.5 py-2 text-xs"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                    <span
                      className="truncate font-mono font-medium text-foreground tabular-nums"
                      title={fmtTime(b.createdAt, locale)}
                    >
                      {fmtTime(b.createdAt, locale)}
                    </span>
                    <StatusBadge tone="neutral">{formatBackupReason(b.reason, isZh)}</StatusBadge>
                    <span className="truncate text-muted-foreground tabular-nums">
                      {isZh
                        ? `${b.hostCount ?? 0} 台主机 · ${fmtSize(b.size)}`
                        : `${b.hostCount ?? 0} hosts · ${fmtSize(b.size)}`}
                    </span>
                  </div>
                </div>
                <Button
                  size="xs"
                  variant="ghost"
                  className="shrink-0"
                  onClick={() => setRestoreTarget(b)}
                >
                  <RotateCcw className="size-3.5" />
                  <span>{t('sync.restoreBackup')}</span>
                </Button>
              </div>
            ))}
          </div>
        )}
      </SectionCard>

      {/* 移动端扫码配对加密载荷 */}
      <AppModal
        open={qrOpen}
        onOpenChange={setQrOpen}
        title={t('sync.exportMobileQr')}
        size="md"
        footerRight={
          <>
            <Button size="lg" variant="secondary" onClick={() => setQrOpen(false)}>
              {t('common.close')}
            </Button>
            {qrPayload ? (
              <Button
                size="lg"
                onClick={() => {
                  void copyTextCrossPlatform(qrPayload).then((ok) => {
                    if (ok) toast.success(t('common.copied'))
                  })
                }}
              >
                <Copy className="size-4" />
                <span>{isZh ? '复制加密载荷' : t('common.copy')}</span>
              </Button>
            ) : (
              <Button size="lg" disabled={qrBusy} onClick={() => void handleGenerateQR()}>
                {qrBusy ? (isZh ? '生成中...' : 'Generating...') : isZh ? '生成加密载荷' : 'Generate Payload'}
              </Button>
            )}
          </>
        }
      >
        <div className="space-y-3">
          <SectionCard padding="none">
            <SettingRow label={isZh ? '一次性配对 PIN（≥4位）' : 'One-time Pairing PIN (4+ chars)'}>
              <Input
                type="password"
                className={cn(SETTING_CONTROL_WIDTH.text, 'max-w-full')}
                value={qrPin}
                onChange={(e) => setQrPin(e.target.value)}
                placeholder={isZh ? '输入临时配对码' : 'Enter temporary PIN'}
              />
            </SettingRow>
          </SectionCard>
          {qrPayload && (
            <Textarea
              readOnly
              rows={5}
              className="font-mono text-xs"
              value={qrPayload}
            />
          )}
        </div>
      </AppModal>

      <ConfirmDialog
        open={restoreTarget !== null}
        onOpenChange={(o) => {
          if (!o) setRestoreTarget(null)
        }}
        tone="danger"
        title={isZh ? '确认回滚本地资产' : t('sync.restoreBackup')}
        description={
          restoreTarget
            ? isZh
              ? `将恢复至 ${fmtTime(restoreTarget.createdAt, locale)}（${restoreTarget.hostCount ?? 0} 台主机）。回滚前会自动保留当前状态快照。`
              : `Restore to ${fmtTime(restoreTarget.createdAt, locale)} (${restoreTarget.hostCount ?? 0} hosts). Current state will be backed up first.`
            : ''
        }
        confirmText={isZh ? '确认回滚' : t('common.confirm')}
        cancelText={t('common.cancel')}
        onConfirm={() => void handleRestore()}
      />

      <ConfirmDialog
        open={forcePushOpen}
        onOpenChange={setForcePushOpen}
        tone="danger"
        title={isZh ? '确认跳过缩水熔断并覆盖云端' : 'Confirm Force Overwrite Cloud'}
        description={
          isZh
            ? `当前本地仅 ${status.localCount ?? 0} 台主机，远端有 ${status.remoteCount ?? 0} 台主机。强制推送将以本地为准覆盖云端数据，请确认这是有意清理。`
            : `Local has ${status.localCount ?? 0} hosts while remote has ${status.remoteCount ?? 0}. Force pushing will overwrite cloud data with local state.`
        }
        confirmText={isZh ? '强制覆盖云端' : t('common.confirm')}
        cancelText={t('common.cancel')}
        onConfirm={() => {
          setForcePushOpen(false)
          void handleSync(true, false)
        }}
      />
    </div>
  )
}

export default CloudSyncPanel
