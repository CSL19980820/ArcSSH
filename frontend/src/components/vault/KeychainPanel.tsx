import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import {
  Copy,
  FileKey2,
  Globe,
  KeyRound,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Send,
  Shield,
  Trash2,
  Upload
} from '@/components/icons'
import { useI18n } from '@/lib/i18n'
import { copyTextCrossPlatform } from '@/lib/platform'
import { vaultOpsApi, type KeyGenerateRequest } from '@/lib/vaultOpsApi'
import { useHostsStore } from '@/stores/hostsStore'
import type { CredentialKey, Identity, ProxyProfile } from '@/types/arcssh'
import { AppModal, ConfirmDialog } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { SegmentedTabs, type SegmentedTabItem } from '@/components/ui/segmented-tabs'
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

type KeychainTab = 'keys' | 'identities' | 'proxies'

function KeychainLoadingPlaceholder() {
  return (
    <div className="flex h-48 items-center justify-center">
      <Loader2 className="size-5 animate-spin text-muted-foreground" />
    </div>
  )
}

export function KeychainPanel({ visible = true }: { visible?: boolean } = {}) {
  const { t, isZh } = useI18n()
  const hosts = useHostsStore((s) => s.hosts)
  const setStoreKeychains = useHostsStore((s) => s.setKeychains)
  const setStoreIdentities = useHostsStore((s) => s.setIdentities)
  const setStoreProxyProfiles = useHostsStore((s) => s.setProxyProfiles)

  const [tab, setTab] = useState<KeychainTab>('keys')
  const [keys, setKeys] = useState<CredentialKey[]>(() => useHostsStore.getState().keychains)
  const [identities, setIdentities] = useState<Identity[]>(() => useHostsStore.getState().identities)
  const [proxies, setProxies] = useState<ProxyProfile[]>(() => useHostsStore.getState().proxyProfiles)
  const [hasLoaded, setHasLoaded] = useState(() => {
    const st = useHostsStore.getState()
    return st.keychains.length > 0 || st.identities.length > 0 || st.proxyProfiles.length > 0
  })
  const [loading, setLoading] = useState(false)
  const wasVisibleRef = useRef(visible)

  // Key generation modal
  const [genOpen, setGenOpen] = useState(false)
  const [genForm, setGenForm] = useState<KeyGenerateRequest>({
    name: '',
    keyType: 'ed25519',
    passphrase: '',
    comment: '',
    note: ''
  })
  const [genSaving, setGenSaving] = useState(false)

  // Key import modal
  const [importKeyOpen, setImportKeyOpen] = useState(false)
  const [keyDraft, setKeyDraft] = useState<Partial<CredentialKey>>({})
  const [keySaving, setKeySaving] = useState(false)

  // Deploy public key (ssh-copy-id) modal
  const [deployKey, setDeployKey] = useState<CredentialKey | null>(null)
  const [deployHostId, setDeployHostId] = useState('')
  const [deploySwitchAuth, setDeploySwitchAuth] = useState(true)
  const [deploying, setDeploying] = useState(false)

  // Identity modal
  const [identOpen, setIdentOpen] = useState(false)
  const [identDraft, setIdentDraft] = useState<Partial<Identity>>({})
  const [identSaving, setIdentSaving] = useState(false)

  // Proxy modal
  const [proxyOpen, setProxyOpen] = useState(false)
  const [proxyDraft, setProxyDraft] = useState<Partial<ProxyProfile>>({})
  const [proxySaving, setProxySaving] = useState(false)

  // Delete confirmation
  const [deleteTarget, setDeleteTarget] = useState<{
    kind: KeychainTab
    id: string
    name: string
  } | null>(null)

  const refreshAll = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true)
      try {
        const [kList, iList, pList] = await Promise.all([
          vaultOpsApi.listCredentialKeys(),
          vaultOpsApi.listIdentities(),
          vaultOpsApi.listProxyProfiles()
        ])
        const nextK = kList ?? []
        const nextI = iList ?? []
        const nextP = pList ?? []
        setKeys(nextK)
        setIdentities(nextI)
        setProxies(nextP)
        setStoreKeychains(nextK)
        setStoreIdentities(nextI)
        setStoreProxyProfiles(nextP)
        setHasLoaded(true)
      } catch (err) {
        if (!silent) toast.error(err instanceof Error ? err.message : String(err))
      } finally {
        if (!silent) setLoading(false)
      }
    },
    [setStoreIdentities, setStoreKeychains, setStoreProxyProfiles]
  )

  useEffect(() => {
    void refreshAll(hasLoaded)
  }, [])

  useEffect(() => {
    const prev = wasVisibleRef.current
    wasVisibleRef.current = visible
    if (visible && !prev) {
      void refreshAll(true)
    }
  }, [visible, refreshAll])

  const tabItems: SegmentedTabItem<KeychainTab>[] = [
    { value: 'keys', label: `${t('keychain.keys')} (${keys.length})`, icon: KeyRound },
    { value: 'identities', label: `${t('keychain.identities')} (${identities.length})`, icon: Shield },
    { value: 'proxies', label: `${t('keychain.proxies')} (${proxies.length})`, icon: Globe }
  ]

  const handleGenerateKey = async () => {
    if (!genForm.name.trim()) {
      toast.warning('请输入密钥名称')
      return
    }
    setGenSaving(true)
    try {
      await vaultOpsApi.generateCredentialKey(genForm)
      toast.success('已生成并加密保存 SSH 密钥对')
      setGenOpen(false)
      setGenForm({ name: '', keyType: 'ed25519', passphrase: '', comment: '', note: '' })
      await refreshAll()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setGenSaving(false)
    }
  }

  const handleSaveImportedKey = async () => {
    if (!keyDraft.name?.trim()) {
      toast.warning('请输入密钥名称')
      return
    }
    if (!keyDraft.id && !keyDraft.privateKeyRef?.trim()) {
      toast.warning('请粘贴 OpenSSH / PEM 私钥内容')
      return
    }
    setKeySaving(true)
    try {
      await vaultOpsApi.saveCredentialKey({
        id: keyDraft.id ?? '',
        name: keyDraft.name.trim(),
        keyType: keyDraft.keyType ?? '',
        publicKey: keyDraft.publicKey ?? '',
        privateKeyRef: keyDraft.privateKeyRef ?? '',
        passphraseRef: keyDraft.passphraseRef ?? '',
        note: keyDraft.note ?? '',
        createdAt: keyDraft.createdAt ?? 0
      })
      toast.success('密钥已加密保存')
      setImportKeyOpen(false)
      setKeyDraft({})
      await refreshAll()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setKeySaving(false)
    }
  }

  const handleDeployKey = async () => {
    if (!deployKey || !deployHostId) {
      toast.warning('请选择目标主机')
      return
    }
    setDeploying(true)
    try {
      const res = await vaultOpsApi.deployPublicKeyToHost(
        deployKey.id,
        deployHostId,
        deploySwitchAuth
      )
      toast.success(
        res.switchedHostKey
          ? `${res.message}，已自动切换为该密钥登录`
          : res.message
      )
      setDeployKey(null)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setDeploying(false)
    }
  }

  const handleSaveIdentity = async () => {
    if (!identDraft.name?.trim() || !identDraft.username?.trim()) {
      toast.warning('请填写身份名称与用户名')
      return
    }
    setIdentSaving(true)
    try {
      await vaultOpsApi.saveIdentity({
        id: identDraft.id ?? '',
        name: identDraft.name.trim(),
        username: identDraft.username.trim(),
        authType: identDraft.authType ?? 'password',
        passwordRef: identDraft.passwordRef ?? '',
        keyId: identDraft.keyId ?? '',
        note: identDraft.note ?? '',
        createdAt: identDraft.createdAt ?? 0
      })
      toast.success('复用身份已加密保存')
      setIdentOpen(false)
      setIdentDraft({})
      await refreshAll()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setIdentSaving(false)
    }
  }

  const handleSaveProxy = async () => {
    if (!proxyDraft.name?.trim() || !proxyDraft.type) {
      toast.warning('请填写代理名称与类型')
      return
    }
    setProxySaving(true)
    try {
      await vaultOpsApi.saveProxyProfile({
        id: proxyDraft.id ?? '',
        name: proxyDraft.name.trim(),
        type: proxyDraft.type,
        host: proxyDraft.host ?? '',
        port: Number(proxyDraft.port) || 0,
        username: proxyDraft.username ?? '',
        passwordRef: proxyDraft.passwordRef ?? '',
        command: proxyDraft.command ?? '',
        note: proxyDraft.note ?? ''
      })
      toast.success('代理档案已保存')
      setProxyOpen(false)
      setProxyDraft({})
      await refreshAll()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setProxySaving(false)
    }
  }

  const confirmDelete = async () => {
    if (!deleteTarget) return
    try {
      if (deleteTarget.kind === 'keys') {
        await vaultOpsApi.deleteCredentialKey(deleteTarget.id)
      } else if (deleteTarget.kind === 'identities') {
        await vaultOpsApi.deleteIdentity(deleteTarget.id)
      } else {
        await vaultOpsApi.deleteProxyProfile(deleteTarget.id)
      }
      toast.success(`已删除「${deleteTarget.name}」`)
      setDeleteTarget(null)
      await refreshAll()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-surface-2">
      <header className="flex min-h-11 shrink-0 flex-wrap items-center justify-between gap-3 border-b border-line-subtle bg-surface-2 px-4 py-2">
        <div className="flex items-center gap-3">
          <h2 className="text-md font-semibold text-foreground">{t('keychain.title')}</h2>
          <SegmentedTabs items={tabItems} value={tab} onChange={setTab} size="sm" />
        </div>
        <div className="flex items-center gap-2">
          <Button variant="secondary" size="md" disabled={loading} onClick={() => void refreshAll()}>
            <RefreshCw className={`size-4 ${loading ? 'animate-spin' : ''}`} />
            <span>{t('common.refresh')}</span>
          </Button>
          {tab === 'keys' && (
            <>
              <Button
                variant="secondary"
                size="md"
                onClick={() => {
                  setKeyDraft({})
                  setImportKeyOpen(true)
                }}
              >
                <Upload className="size-4" />
                <span>{t('keychain.importKey')}</span>
              </Button>
              <Button size="md" onClick={() => setGenOpen(true)}>
                <Plus className="size-4" />
                <span>{t('keychain.generateKey')}</span>
              </Button>
            </>
          )}
          {tab === 'identities' && (
            <Button
              size="md"
              onClick={() => {
                setIdentDraft({ authType: 'password' })
                setIdentOpen(true)
              }}
            >
              <Plus className="size-4" />
              <span>{isZh ? '新增身份' : `${t('common.add')} Identity`}</span>
            </Button>
          )}
          {tab === 'proxies' && (
            <Button
              size="md"
              onClick={() => {
                setProxyDraft({ type: 'socks5', host: '127.0.0.1', port: 1080 })
                setProxyOpen(true)
              }}
            >
              <Plus className="size-4" />
              <span>{isZh ? '新增代理档案' : `${t('common.add')} Proxy`}</span>
            </Button>
          )}
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        {tab === 'keys' &&
          (keys.length === 0 ? (
            !hasLoaded ? (
              <KeychainLoadingPlaceholder />
            ) : (
              <EmptyState
                icon={FileKey2}
                title="暂无独立 SSH 密钥"
                description="生成或导入一次密钥即可被多台主机共享，并支持一键部署公钥到远端。"
                action={
                  <Button onClick={() => setGenOpen(true)}>
                    <Plus className="size-4" />
                    <span>{t('keychain.generateKey')}</span>
                  </Button>
                }
              />
            )
          ) : (
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
              {keys.map((k) => (
                <SectionCard
                  key={k.id}
                  divided={false}
                  contentClassName="space-y-2.5 p-3.5"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <KeyRound className="size-4 shrink-0 text-brand" />
                        <span
                          className="min-w-0 flex-1 truncate text-base font-semibold text-foreground"
                          title={k.name}
                        >
                          {k.name}
                        </span>
                        <StatusBadge tone="neutral" mono>
                          {k.keyType || 'ssh'}
                        </StatusBadge>
                        {k.passphraseRef && (
                          <StatusBadge tone="info">{isZh ? '口令' : 'Passphrase'}</StatusBadge>
                        )}
                      </div>
                      {k.fingerprint && (
                        <div
                          className="mt-1 truncate font-mono text-xs text-muted-foreground"
                          title={`${t('keychain.fingerprint')}: ${k.fingerprint}`}
                        >
                          {k.fingerprint}
                        </div>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Button
                        size="xs"
                        variant="secondary"
                        disabled={!k.publicKey || hosts.length === 0}
                        title={t('keychain.deployKey')}
                        onClick={() => {
                          setDeployKey(k)
                          setDeployHostId(hosts[0]?.id ?? '')
                        }}
                      >
                        <Send className="size-3.5" />
                        <span>{isZh ? '部署' : 'Deploy'}</span>
                      </Button>
                      <span aria-hidden="true" className="mx-0.5 h-3.5 w-px bg-line-subtle" />
                      <div className="flex items-center gap-0.5">
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          disabled={!k.publicKey}
                          title={t('keychain.copyPublicKey')}
                          aria-label={`${t('keychain.copyPublicKey')} ${k.name}`}
                          onClick={() => {
                            void copyTextCrossPlatform(k.publicKey).then((ok) => {
                              if (ok) toast.success(t('common.copied'))
                            })
                          }}
                        >
                          <Copy className="size-3.5" />
                        </Button>
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          title={t('common.edit')}
                          aria-label={`${t('common.edit')} ${k.name}`}
                          onClick={() => {
                            setKeyDraft(k)
                            setImportKeyOpen(true)
                          }}
                        >
                          <Pencil className="size-3.5" />
                        </Button>
                        <Button
                          size="icon-xs"
                          variant="destructive-ghost"
                          title={t('common.delete')}
                          aria-label={`${t('common.delete')} ${k.name}`}
                          onClick={() => setDeleteTarget({ kind: 'keys', id: k.id, name: k.name })}
                        >
                          <Trash2 className="size-3.5" />
                        </Button>
                      </div>
                    </div>
                  </div>
                  {k.publicKey && (
                    <div
                      className="truncate rounded-md border border-line-subtle bg-terminal px-2.5 py-1.5 font-mono text-xs text-muted-foreground"
                      title={k.publicKey}
                    >
                      {k.publicKey}
                    </div>
                  )}
                </SectionCard>
              ))}
            </div>
          ))}

        {tab === 'identities' &&
          (identities.length === 0 ? (
            !hasLoaded ? (
              <KeychainLoadingPlaceholder />
            ) : (
              <EmptyState
                icon={Shield}
                title="暂无复用身份"
                description="将共享用户名与密码或密钥建档后，主机与分组可直接引用，改密一处全组生效。"
                action={
                  <Button
                    onClick={() => {
                      setIdentDraft({ authType: 'password' })
                      setIdentOpen(true)
                    }}
                  >
                    <Plus className="size-4" />
                    <span>新增身份</span>
                  </Button>
                }
              />
            )
          ) : (
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
              {identities.map((item) => {
                const linkedKey = keys.find((k) => k.id === item.keyId)
                const credSummary = linkedKey
                  ? `${isZh ? '绑定密钥：' : 'Key: '}${linkedKey.name}`
                  : item.passwordRef
                    ? isZh ? '已加密保存密码' : 'Encrypted password'
                    : isZh ? '未配置凭据' : 'No credentials'
                const detailText = `${credSummary}${item.note ? ` · ${item.note}` : ''}`
                return (
                  <SectionCard
                    key={item.id}
                    divided={false}
                    contentClassName="flex items-center justify-between gap-2.5 px-3.5 py-2.5"
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <span
                        className="max-w-36 shrink-0 truncate text-base font-semibold text-foreground"
                        title={item.name}
                      >
                        {item.name}
                      </span>
                      <StatusBadge tone="neutral" mono>
                        {item.username}
                      </StatusBadge>
                      <StatusBadge tone="info">
                        {item.authType === 'key' ? (isZh ? '密钥' : 'Key') : (isZh ? '密码' : 'Password')}
                      </StatusBadge>
                      <span
                        className="min-w-0 flex-1 truncate text-xs text-muted-foreground"
                        title={detailText}
                      >
                        {detailText}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        title={t('common.edit')}
                        aria-label={`${t('common.edit')} ${item.name}`}
                        onClick={() => {
                          setIdentDraft(item)
                          setIdentOpen(true)
                        }}
                      >
                        <Pencil className="size-3.5" />
                      </Button>
                      <Button
                        size="icon-xs"
                        variant="destructive-ghost"
                        title={t('common.delete')}
                        aria-label={`${t('common.delete')} ${item.name}`}
                        onClick={() =>
                          setDeleteTarget({ kind: 'identities', id: item.id, name: item.name })
                        }
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                    </div>
                  </SectionCard>
                )
              })}
            </div>
          ))}

        {tab === 'proxies' &&
          (proxies.length === 0 ? (
            !hasLoaded ? (
              <KeychainLoadingPlaceholder />
            ) : (
              <EmptyState
                icon={Globe}
                title="暂无代理档案"
                description="保存常用 SOCKS5、HTTP 或 ProxyCommand 代理，在多台主机或整个分组间一键复用。"
                action={
                  <Button
                    onClick={() => {
                      setProxyDraft({ type: 'socks5', host: '127.0.0.1', port: 1080 })
                      setProxyOpen(true)
                    }}
                  >
                    <Plus className="size-4" />
                    <span>新增代理档案</span>
                  </Button>
                }
              />
            )
          ) : (
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
              {proxies.map((p) => {
                const targetSummary =
                  p.type === 'command'
                    ? p.command
                    : `${p.username ? `${p.username}@` : ''}${p.host}:${p.port}`
                return (
                  <SectionCard
                    key={p.id}
                    divided={false}
                    contentClassName="flex items-center justify-between gap-2.5 px-3.5 py-2.5"
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <span
                        className="max-w-40 shrink-0 truncate text-base font-semibold text-foreground"
                        title={p.name}
                      >
                        {p.name}
                      </span>
                      <StatusBadge tone="neutral" mono>
                        {p.type.toUpperCase()}
                      </StatusBadge>
                      <span
                        className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground"
                        title={targetSummary}
                      >
                        {targetSummary}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        title={t('common.edit')}
                        aria-label={`${t('common.edit')} ${p.name}`}
                        onClick={() => {
                          setProxyDraft(p)
                          setProxyOpen(true)
                        }}
                      >
                        <Pencil className="size-3.5" />
                      </Button>
                      <Button
                        size="icon-xs"
                        variant="destructive-ghost"
                        title={t('common.delete')}
                        aria-label={`${t('common.delete')} ${p.name}`}
                        onClick={() =>
                          setDeleteTarget({ kind: 'proxies', id: p.id, name: p.name })
                        }
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                    </div>
                  </SectionCard>
                )
              })}
            </div>
          ))}
      </div>

      {/* 生成 SSH 密钥对弹窗 */}
      <AppModal
        open={genOpen}
        onOpenChange={setGenOpen}
        title={t('keychain.generateKey')}
        size="md"
        footerRight={
          <>
            <Button size="lg" variant="secondary" onClick={() => setGenOpen(false)}>
              {t('common.cancel')}
            </Button>
            <Button size="lg" disabled={genSaving} onClick={() => void handleGenerateKey()}>
              {genSaving ? (isZh ? '生成中...' : 'Generating...') : (isZh ? '生成并保存' : t('common.save'))}
            </Button>
          </>
        }
      >
        <SectionCard padding="none">
          <SettingRow label="密钥名称">
            <Input
              className={cn(SETTING_CONTROL_WIDTH.text, 'max-w-full')}
              value={genForm.name}
              onChange={(e) => setGenForm((p) => ({ ...p, name: e.target.value }))}
              placeholder="例如：生产环境 Ed25519"
            />
          </SettingRow>
          <SettingRow label="密钥算法">
            <Select
              value={genForm.keyType}
              onValueChange={(v) =>
                setGenForm((p) => ({ ...p, keyType: v as KeyGenerateRequest['keyType'] }))
              }
            >
              <SelectTrigger className={cn(SETTING_CONTROL_WIDTH.text, 'max-w-full')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="ed25519">Ed25519（推荐）</SelectItem>
                <SelectItem value="rsa-4096">RSA 4096</SelectItem>
                <SelectItem value="rsa-2048">RSA 2048</SelectItem>
                <SelectItem value="ecdsa-256">ECDSA P-256</SelectItem>
                <SelectItem value="ecdsa-384">ECDSA P-384</SelectItem>
              </SelectContent>
            </Select>
          </SettingRow>
          <SettingRow label="私钥口令（可选）">
            <Input
              type="password"
              className={cn(SETTING_CONTROL_WIDTH.text, 'max-w-full')}
              value={genForm.passphrase ?? ''}
              onChange={(e) => setGenForm((p) => ({ ...p, passphrase: e.target.value }))}
              placeholder="留空表示无口令"
            />
          </SettingRow>
          <SettingRow label="公钥注释">
            <Input
              className={cn(SETTING_CONTROL_WIDTH.text, 'max-w-full')}
              value={genForm.comment ?? ''}
              onChange={(e) => setGenForm((p) => ({ ...p, comment: e.target.value }))}
              placeholder="例如：ops@arcssh"
            />
          </SettingRow>
        </SectionCard>
      </AppModal>

      {/* 导入 / 编辑私钥弹窗 */}
      <AppModal
        open={importKeyOpen}
        onOpenChange={setImportKeyOpen}
        title={keyDraft.id ? `${t('common.edit')} ${t('keychain.keys')}` : t('keychain.importKey')}
        size="md"
        footerRight={
          <>
            <Button size="lg" variant="secondary" onClick={() => setImportKeyOpen(false)}>
              {t('common.cancel')}
            </Button>
            <Button size="lg" disabled={keySaving} onClick={() => void handleSaveImportedKey()}>
              {keySaving ? (isZh ? '保存中...' : 'Saving...') : t('common.save')}
            </Button>
          </>
        }
      >
        <SectionCard padding="none">
          <SettingRow label="名称">
            <Input
              className={cn(SETTING_CONTROL_WIDTH.text, 'max-w-full')}
              value={keyDraft.name ?? ''}
              onChange={(e) => setKeyDraft((p) => ({ ...p, name: e.target.value }))}
              placeholder="例如：公司跳板机私钥"
            />
          </SettingRow>
          <SettingRow label={keyDraft.id ? '私钥 PEM 内容' : '私钥 PEM 内容 *'} wide>
            <Textarea
              rows={5}
              className="font-mono text-xs"
              value={keyDraft.privateKeyRef === '[sealed]' ? '' : (keyDraft.privateKeyRef ?? '')}
              onChange={(e) => setKeyDraft((p) => ({ ...p, privateKeyRef: e.target.value }))}
              placeholder={
                keyDraft.id
                  ? '已加密托管；留空保持原私钥不变'
                  : '-----BEGIN OPENSSH PRIVATE KEY-----'
              }
            />
          </SettingRow>
          <SettingRow label="私钥口令（可选）">
            <Input
              type="password"
              className={cn(SETTING_CONTROL_WIDTH.text, 'max-w-full')}
              value={keyDraft.passphraseRef === '[sealed]' ? '' : (keyDraft.passphraseRef ?? '')}
              onChange={(e) => setKeyDraft((p) => ({ ...p, passphraseRef: e.target.value }))}
              placeholder={keyDraft.id ? '留空保持原口令不变' : '无口令请留空'}
            />
          </SettingRow>
        </SectionCard>
      </AppModal>

      {/* 一键推送公钥到远端主机（ssh-copy-id） */}
      <AppModal
        open={deployKey !== null}
        onOpenChange={(o) => {
          if (!o) setDeployKey(null)
        }}
        title={`${t('keychain.deployKey')} · ${deployKey?.name ?? ''}`}
        size="md"
        footerRight={
          <>
            <Button size="lg" variant="secondary" onClick={() => setDeployKey(null)}>
              {t('common.cancel')}
            </Button>
            <Button
              size="lg"
              disabled={deploying || !deployHostId}
              onClick={() => void handleDeployKey()}
            >
              {deploying ? (isZh ? '部署中...' : 'Deploying...') : t('keychain.deployKey')}
            </Button>
          </>
        }
      >
        <SectionCard padding="none">
          <SettingRow label="目标主机">
            <Select value={deployHostId} onValueChange={setDeployHostId}>
              <SelectTrigger className="w-64">
                <SelectValue placeholder="选择主机" />
              </SelectTrigger>
              <SelectContent>
                {hosts.map((h) => (
                  <SelectItem key={h.id} value={h.id}>
                    {h.name} ({h.host}:{h.port})
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </SettingRow>
          <SettingRow label="成功后切换主机为该密钥登录">
            <Switch checked={deploySwitchAuth} onCheckedChange={setDeploySwitchAuth} />
          </SettingRow>
        </SectionCard>
      </AppModal>

      {/* 新增 / 编辑复用身份弹窗 */}
      <AppModal
        open={identOpen}
        onOpenChange={setIdentOpen}
        title={
          identDraft.id
            ? `${t('common.edit')} ${t('keychain.identities')}`
            : `${t('common.add')} ${t('keychain.identities')}`
        }
        size="md"
        footerRight={
          <>
            <Button size="lg" variant="secondary" onClick={() => setIdentOpen(false)}>
              {t('common.cancel')}
            </Button>
            <Button size="lg" disabled={identSaving} onClick={() => void handleSaveIdentity()}>
              {identSaving ? (isZh ? '保存中...' : 'Saving...') : t('common.save')}
            </Button>
          </>
        }
      >
        <SectionCard padding="none">
          <SettingRow label="身份名称">
            <Input
              className="w-64"
              value={identDraft.name ?? ''}
              onChange={(e) => setIdentDraft((p) => ({ ...p, name: e.target.value }))}
              placeholder="例如：生产部署账号"
            />
          </SettingRow>
          <SettingRow label="用户名">
            <Input
              className="w-64"
              value={identDraft.username ?? ''}
              onChange={(e) => setIdentDraft((p) => ({ ...p, username: e.target.value }))}
              placeholder="root / deploy"
            />
          </SettingRow>
          <SettingRow label="认证方式">
            <Select
              value={identDraft.authType ?? 'password'}
              onValueChange={(v) => setIdentDraft((p) => ({ ...p, authType: v }))}
            >
              <SelectTrigger className="w-64">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="password">密码认证</SelectItem>
                <SelectItem value="key">钥匙串密钥</SelectItem>
              </SelectContent>
            </Select>
          </SettingRow>
          {identDraft.authType === 'key' ? (
            <SettingRow label="关联密钥">
              <Select
                value={identDraft.keyId || '__none__'}
                onValueChange={(v) =>
                  setIdentDraft((p) => ({ ...p, keyId: v === '__none__' ? '' : v }))
                }
              >
                <SelectTrigger className="w-64">
                  <SelectValue placeholder="选择密钥" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__none__">未选择</SelectItem>
                  {keys.map((k) => (
                    <SelectItem key={k.id} value={k.id}>
                      {k.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </SettingRow>
          ) : (
            <SettingRow label="登录密码">
              <Input
                type="password"
                className="w-64"
                value={identDraft.passwordRef === '[sealed]' ? '' : (identDraft.passwordRef ?? '')}
                onChange={(e) => setIdentDraft((p) => ({ ...p, passwordRef: e.target.value }))}
                placeholder={identDraft.id ? '留空保持原密码不变' : '输入密码'}
              />
            </SettingRow>
          )}
          <SettingRow label="备注">
            <Input
              className="w-64"
              value={identDraft.note ?? ''}
              onChange={(e) => setIdentDraft((p) => ({ ...p, note: e.target.value }))}
            />
          </SettingRow>
        </SectionCard>
      </AppModal>

      {/* 新增 / 编辑代理档案弹窗 */}
      <AppModal
        open={proxyOpen}
        onOpenChange={setProxyOpen}
        title={
          proxyDraft.id
            ? `${t('common.edit')} ${t('keychain.proxies')}`
            : `${t('common.add')} ${t('keychain.proxies')}`
        }
        size="md"
        footerRight={
          <>
            <Button size="lg" variant="secondary" onClick={() => setProxyOpen(false)}>
              {t('common.cancel')}
            </Button>
            <Button size="lg" disabled={proxySaving} onClick={() => void handleSaveProxy()}>
              {proxySaving ? (isZh ? '保存中...' : 'Saving...') : t('common.save')}
            </Button>
          </>
        }
      >
        <SectionCard padding="none">
          <SettingRow label="档案名称">
            <Input
              className="w-64"
              value={proxyDraft.name ?? ''}
              onChange={(e) => setProxyDraft((p) => ({ ...p, name: e.target.value }))}
              placeholder="例如：内网 SOCKS5 代理"
            />
          </SettingRow>
          <SettingRow label="代理类型">
            <Select
              value={proxyDraft.type ?? 'socks5'}
              onValueChange={(v) => setProxyDraft((p) => ({ ...p, type: v }))}
            >
              <SelectTrigger className="w-64">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="socks5">SOCKS5</SelectItem>
                <SelectItem value="http">HTTP CONNECT</SelectItem>
                <SelectItem value="command">ProxyCommand 命令</SelectItem>
              </SelectContent>
            </Select>
          </SettingRow>
          {proxyDraft.type === 'command' ? (
            <SettingRow label="执行命令">
              <Input
                className="w-64 font-mono text-xs"
                value={proxyDraft.command ?? ''}
                onChange={(e) => setProxyDraft((p) => ({ ...p, command: e.target.value }))}
                placeholder="cloudflared access ssh --hostname %h"
              />
            </SettingRow>
          ) : (
            <>
              <SettingRow label="代理地址">
                <Input
                  className="w-64 font-mono"
                  value={proxyDraft.host ?? ''}
                  onChange={(e) => setProxyDraft((p) => ({ ...p, host: e.target.value }))}
                  placeholder="127.0.0.1"
                />
              </SettingRow>
              <SettingRow label="端口">
                <Input
                  type="number"
                  className="w-64 font-mono"
                  value={proxyDraft.port ?? 1080}
                  onChange={(e) => setProxyDraft((p) => ({ ...p, port: Number(e.target.value) }))}
                />
              </SettingRow>
              <SettingRow label="用户名（可选）">
                <Input
                  className="w-64"
                  value={proxyDraft.username ?? ''}
                  onChange={(e) => setProxyDraft((p) => ({ ...p, username: e.target.value }))}
                />
              </SettingRow>
              <SettingRow label="密码（可选）">
                <Input
                  type="password"
                  className="w-64"
                  value={proxyDraft.passwordRef === '[sealed]' ? '' : (proxyDraft.passwordRef ?? '')}
                  onChange={(e) => setProxyDraft((p) => ({ ...p, passwordRef: e.target.value }))}
                  placeholder={proxyDraft.id ? '留空保持原密码' : ''}
                />
              </SettingRow>
            </>
          )}
        </SectionCard>
      </AppModal>

      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={(o) => {
          if (!o) setDeleteTarget(null)
        }}
        tone="danger"
        title={t('common.delete')}
        description={
          deleteTarget
            ? isZh
              ? `确认删除「${deleteTarget.name}」？引用该项的主机将回退为自身配置。`
              : `Delete "${deleteTarget.name}"? Hosts referencing it will fall back to their own settings.`
            : ''
        }
        confirmText={t('common.delete')}
        cancelText={t('common.cancel')}
        onConfirm={() => void confirmDelete()}
      />
    </div>
  )
}

export default KeychainPanel
