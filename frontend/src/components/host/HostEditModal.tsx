import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent
} from 'react'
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
  Plus,
  RefreshCw,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Sliders,
  TerminalSquare,
  Trash2,
  X
} from '@/components/icons'
import { backendApi, isWailsRuntime, type TotpCodeResult } from '@/api/backend'
import { DistroAvatar } from '@/components/host/DistroAvatar'
import { useI18n } from '@/lib/i18n'
import { listAllTerminalThemes } from '@/lib/terminalThemes'
import { cn } from '@/lib/utils'
import { buildGroupTree, useHostsStore, type GroupTreeNode } from '@/stores/hostsStore'
import { useUiStore } from '@/stores/uiStore'
import type {
  AlgorithmPolicy,
  AppPrefs,
  AuthMethod,
  AutoFillRule,
  AutoFillRuleKind,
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

const FIELD_CONTROL_ROW = 'min-w-0 flex-1 max-w-72'
const FIELD_SELECT_ROW = 'min-w-0 flex-1 max-w-60'
const FIELD_TEXT_CLS = 'w-full max-w-72'
const FIELD_SELECT_CLS = 'w-full max-w-60'

const OS_HINT_OPTIONS: Array<{ value: string; labelZh: string; labelEn: string }> = [
  { value: '', labelZh: '自动识别', labelEn: 'Auto Detect' },
  { value: 'linux', labelZh: 'Linux 通用', labelEn: 'Linux (Generic)' },
  { value: 'ubuntu', labelZh: 'Ubuntu', labelEn: 'Ubuntu' },
  { value: 'debian', labelZh: 'Debian', labelEn: 'Debian' },
  { value: 'rocky', labelZh: 'Rocky Linux', labelEn: 'Rocky Linux' },
  { value: 'centos', labelZh: 'CentOS', labelEn: 'CentOS' },
  { value: 'redhat', labelZh: 'Red Hat', labelEn: 'Red Hat' },
  { value: 'alma', labelZh: 'AlmaLinux', labelEn: 'AlmaLinux' },
  { value: 'fedora', labelZh: 'Fedora', labelEn: 'Fedora' },
  { value: 'arch', labelZh: 'Arch Linux', labelEn: 'Arch Linux' },
  { value: 'alpine', labelZh: 'Alpine Linux', labelEn: 'Alpine Linux' },
  { value: 'opensuse', labelZh: 'openSUSE', labelEn: 'openSUSE' },
  { value: 'openeuler', labelZh: 'openEuler', labelEn: 'openEuler' },
  { value: 'kylin', labelZh: '麒麟 Kylin', labelEn: 'Kylin' },
  { value: 'uos', labelZh: '统信 UOS', labelEn: 'UOS' },
  { value: 'anolis', labelZh: '龙蜥 Anolis', labelEn: 'Anolis' },
  { value: 'windows', labelZh: 'Windows (OpenSSH)', labelEn: 'Windows (OpenSSH)' },
  { value: 'macos', labelZh: 'macOS', labelEn: 'macOS' },
  { value: 'freebsd', labelZh: 'FreeBSD', labelEn: 'FreeBSD' }
]

interface NumericDrafts {
  port: string
  proxyPort: string
  timeoutMs: string
  keepaliveMs: string
  keepaliveMaxCount: string
  monitorIntervalMs: string
}

function numericDraftsFromConfig(cfg: HostConfig): NumericDrafts {
  return {
    port: String(cfg.port || 22),
    proxyPort: String(cfg.proxy?.port || 1080),
    timeoutMs: String(cfg.prefs?.timeoutMs ?? 10000),
    keepaliveMs: String(cfg.prefs?.keepaliveMs ?? 5000),
    keepaliveMaxCount: String(cfg.prefs?.keepaliveMaxCount ?? 3),
    monitorIntervalMs: String(cfg.prefs?.monitorIntervalMs ?? 2000)
  }
}

function resolveIntDraft(raw: string, fallback: number, min: number, max: number): number {
  const trimmed = raw.trim()
  if (!trimmed) return fallback
  const n = Number.parseInt(trimmed, 10)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

type SectionKey = 'basic' | 'connection' | 'security' | 'jump' | 'proxy' | 'other' | 'init'

const NONE_SENTINEL = '__none__'

const CHARSET_OPTIONS = [
  { value: 'utf-8', label: 'UTF-8' },
  { value: 'gb18030', label: 'GB18030' },
  { value: 'gbk', label: 'GBK' },
  { value: 'gb2312', label: 'GB2312' },
  { value: 'big5', label: 'Big5' },
  { value: 'shift_jis', label: 'Shift_JIS' },
  { value: 'euc-jp', label: 'EUC-JP' },
  { value: 'euc-kr', label: 'EUC-KR' },
  { value: 'iso-8859-1', label: 'ISO-8859-1' },
  { value: 'iso-8859-15', label: 'ISO-8859-15' },
  { value: 'windows-1252', label: 'Windows-1252' },
  { value: 'koi8-r', label: 'KOI8-R' }
] as const

function normalizeCharsetOption(raw?: string): string {
  const lower = (raw || '').trim().toLowerCase()
  return CHARSET_OPTIONS.some((item) => item.value === lower) ? lower : 'utf-8'
}

function splitSuiteList(raw: string): string[] {
  return raw
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean)
}

const HOST_TABS: TabbedModalTab<SectionKey>[] = [
  { id: 'basic', label: '基本信息', icon: Link2 },
  { id: 'connection', label: '连接设置', icon: Network },
  { id: 'security', label: '安全与填充', icon: ShieldCheck },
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
    credentialKeyId: '',
    identityId: '',
    proxyProfileId: '',
    terminalThemeId: '',
    sudoSftp: false,
    remoteFilenameEncoding: 'utf-8',
    useSshAgent: false,
    forwardAgent: false,
    proxyCommand: '',
    identitiesOnly: false,
    certificatePath: '',
    certificateData: '',
    algorithmPolicy: '',
    customKex: [],
    customCiphers: [],
    customMacs: [],
    customHostKeys: [],
    totpSecret: '',
    interactiveOnly: false,
    useSystemProxy: false,
    proxyBypass: '',
    x11Forwarding: false,
    separateFileConn: false,
    autoFillEnabled: false,
    autoFillRules: [],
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
  const { t, isZh } = useI18n()
  const {
    groups,
    hosts,
    keychains,
    identities,
    proxyProfiles,
    appPrefs,
    saveHost,
    enqueueChallenge
  } = useHostsStore(
    useShallow((s) => ({
      groups: s.groups,
      hosts: s.hosts,
      keychains: s.keychains,
      identities: s.identities,
      proxyProfiles: s.proxyProfiles,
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

  const allTerminalThemes = useMemo(
    () => listAllTerminalThemes(appPrefs.customTerminalThemes),
    [appPrefs.customTerminalThemes]
  )

  const [section, setSection] = useState<SectionKey>('basic')
  const [form, setForm] = useState<HostConfig>(() =>
    createEmptyConfig(editingDefaultGroupId, appPrefs)
  )
  const [numDrafts, setNumDrafts] = useState<NumericDrafts>(() =>
    numericDraftsFromConfig(createEmptyConfig(editingDefaultGroupId, appPrefs))
  )
  const [initCmdsText, setInitCmdsText] = useState('')
  const [tagDraft, setTagDraft] = useState('')
  const [showPwd, setShowPwd] = useState(false)
  const [showInlineKey, setShowInlineKey] = useState(false)
  const [showCertData, setShowCertData] = useState(false)
  const [showTotpSecret, setShowTotpSecret] = useState(false)
  const [totpPreview, setTotpPreview] = useState<TotpCodeResult | null>(null)
  const [totpLoading, setTotpLoading] = useState(false)
  const [customKexText, setCustomKexText] = useState('')
  const [customCiphersText, setCustomCiphersText] = useState('')
  const [customMacsText, setCustomMacsText] = useState('')
  const [customHostKeysText, setCustomHostKeysText] = useState('')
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
    setShowCertData(false)
    setShowTotpSecret(false)
    setTotpPreview(null)
    setTagDraft('')

    if (editingHostId) {
      setLoadingHost(true)
      void backendApi
        .getHostForEdit(editingHostId)
        .then((cfg) => {
          if (!active) return
          const empty = createEmptyConfig('', useHostsStore.getState().prefs)
          const merged: HostConfig = {
            ...empty,
            ...cfg,
            color: cfg.color ?? '',
            tags: Array.isArray(cfg.tags) ? cfg.tags : [],
            bookmarks: Array.isArray(cfg.bookmarks) ? cfg.bookmarks : [],
            autoFillRules: Array.isArray(cfg.autoFillRules) ? cfg.autoFillRules : [],
            remoteFilenameEncoding: normalizeCharsetOption(cfg.remoteFilenameEncoding),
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
              encoding: normalizeCharsetOption(cfg.prefs?.encoding ?? empty.prefs.encoding),
              initCommands: Array.isArray(cfg.prefs?.initCommands) ? cfg.prefs.initCommands : []
            }
          }
          setForm(merged)
          setNumDrafts(numericDraftsFromConfig(merged))
          setShowInlineKey(Boolean(cfg.auth?.privateKeyPem && !cfg.auth?.privateKeyPath))
          setShowCertData(Boolean(cfg.certificateData && !cfg.certificatePath))
          setCustomKexText((cfg.customKex ?? []).join(', '))
          setCustomCiphersText((cfg.customCiphers ?? []).join(', '))
          setCustomMacsText((cfg.customMacs ?? []).join(', '))
          setCustomHostKeysText((cfg.customHostKeys ?? []).join(', '))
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
      const empty = createEmptyConfig(editingDefaultGroupId, useHostsStore.getState().prefs)
      empty.prefs.encoding = normalizeCharsetOption(empty.prefs.encoding)
      setForm(empty)
      setNumDrafts(numericDraftsFromConfig(empty))
      setCustomKexText('')
      setCustomCiphersText('')
      setCustomMacsText('')
      setCustomHostKeysText('')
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

  const commitNumericField = (key: keyof NumericDrafts) => {
    if (key === 'port') {
      const next = resolveIntDraft(numDrafts.port, 22, 1, 65535)
      setNumDrafts((d) => ({ ...d, port: String(next) }))
      setForm((f) => ({ ...f, port: next }))
      return
    }
    if (key === 'proxyPort') {
      const next = resolveIntDraft(numDrafts.proxyPort, 1080, 1, 65535)
      setNumDrafts((d) => ({ ...d, proxyPort: String(next) }))
      setForm((f) => ({ ...f, proxy: { ...f.proxy, port: next } }))
      return
    }
    if (key === 'timeoutMs') {
      const next = resolveIntDraft(
        numDrafts.timeoutMs,
        appPrefs.defaultHostTimeoutMs ?? 10000,
        1000,
        300000
      )
      setNumDrafts((d) => ({ ...d, timeoutMs: String(next) }))
      setForm((f) => ({ ...f, prefs: { ...f.prefs, timeoutMs: next } }))
      return
    }
    if (key === 'keepaliveMs') {
      const next = resolveIntDraft(
        numDrafts.keepaliveMs,
        appPrefs.defaultHostKeepaliveMs ?? 5000,
        0,
        300000
      )
      setNumDrafts((d) => ({ ...d, keepaliveMs: String(next) }))
      setForm((f) => ({ ...f, prefs: { ...f.prefs, keepaliveMs: next } }))
      return
    }
    if (key === 'keepaliveMaxCount') {
      const next = resolveIntDraft(
        numDrafts.keepaliveMaxCount,
        appPrefs.defaultHostKeepaliveMaxCount ?? 3,
        1,
        30
      )
      setNumDrafts((d) => ({ ...d, keepaliveMaxCount: String(next) }))
      setForm((f) => ({ ...f, prefs: { ...f.prefs, keepaliveMaxCount: next } }))
      return
    }
    const next = resolveIntDraft(numDrafts.monitorIntervalMs, 2000, 1000, 30000)
    setNumDrafts((d) => ({ ...d, monitorIntervalMs: String(next) }))
    setForm((f) => ({ ...f, prefs: { ...f.prefs, monitorIntervalMs: next } }))
  }

  const buildPayload = (): HostConfig => {
    const cmds = initCmdsText
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
    const pendingTags = parseTagTokens(tagDraft)
    const mergedTags = Array.from(new Set([...(form.tags ?? []), ...pendingTags])).slice(0, 12)
    const port = resolveIntDraft(numDrafts.port, 22, 1, 65535)
    const proxyPort = resolveIntDraft(numDrafts.proxyPort, 1080, 1, 65535)
    const timeoutMs = resolveIntDraft(
      numDrafts.timeoutMs,
      appPrefs.defaultHostTimeoutMs ?? 10000,
      1000,
      300000
    )
    const keepaliveMs = resolveIntDraft(
      numDrafts.keepaliveMs,
      appPrefs.defaultHostKeepaliveMs ?? 5000,
      0,
      300000
    )
    const keepaliveMaxCount = resolveIntDraft(
      numDrafts.keepaliveMaxCount,
      appPrefs.defaultHostKeepaliveMaxCount ?? 3,
      1,
      30
    )
    const monitorIntervalMs = resolveIntDraft(numDrafts.monitorIntervalMs, 2000, 1000, 30000)
    return {
      ...form,
      name: form.name.trim() || `${form.host.trim()}:${port}`,
      host: form.host.trim(),
      port,
      color: (form.color ?? '') as HostColor,
      tags: mergedTags,
      readOnly: Boolean(form.readOnly),
      isProduction: Boolean(form.isProduction),
      identitiesOnly: Boolean(form.identitiesOnly),
      certificatePath: form.certificatePath?.trim() || '',
      certificateData: form.certificateData?.trim() || '',
      algorithmPolicy: (form.algorithmPolicy || '') as AlgorithmPolicy,
      customKex:
        form.algorithmPolicy === 'custom' ? splitSuiteList(customKexText) : form.customKex,
      customCiphers:
        form.algorithmPolicy === 'custom'
          ? splitSuiteList(customCiphersText)
          : form.customCiphers,
      customMacs:
        form.algorithmPolicy === 'custom' ? splitSuiteList(customMacsText) : form.customMacs,
      customHostKeys:
        form.algorithmPolicy === 'custom'
          ? splitSuiteList(customHostKeysText)
          : form.customHostKeys,
      totpSecret: form.totpSecret?.trim() || '',
      interactiveOnly: Boolean(form.interactiveOnly),
      useSystemProxy: Boolean(form.useSystemProxy),
      proxyBypass: form.proxyBypass?.trim() || '',
      x11Forwarding: Boolean(form.x11Forwarding),
      separateFileConn: Boolean(form.separateFileConn),
      autoFillEnabled: Boolean(form.autoFillEnabled),
      autoFillRules: (form.autoFillRules ?? []).filter((r) => r.pattern.trim().length > 0),
      auth: {
        ...form.auth,
        authOrder: normalizeAuthOrder(form.auth?.authOrder)
      },
      proxy: {
        ...form.proxy,
        port: proxyPort
      },
      prefs: {
        ...form.prefs,
        timeoutMs,
        keepaliveMs,
        keepaliveMaxCount,
        monitorIntervalMs,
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
      toast.warning(isZh ? '请填写 SSH 主机地址' : 'Please enter the SSH host address')
      return
    }
    if (!form.auth.username.trim()) {
      setSection('basic')
      toast.warning(isZh ? '请填写登录用户名' : 'Please enter the login username')
      return
    }
    if (numDrafts.port.trim()) {
      const parsedPort = Number.parseInt(numDrafts.port.trim(), 10)
      if (!Number.isFinite(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
        setSection('basic')
        toast.warning(isZh ? 'SSH 端口需在 1–65535 之间' : 'SSH port must be between 1 and 65535')
        return
      }
    }
    if (form.proxy.type !== 'none' && numDrafts.proxyPort.trim()) {
      const parsedProxyPort = Number.parseInt(numDrafts.proxyPort.trim(), 10)
      if (!Number.isFinite(parsedProxyPort) || parsedProxyPort < 1 || parsedProxyPort > 65535) {
        setSection('proxy')
        toast.warning(isZh ? '代理端口需在 1–65535 之间' : 'Proxy port must be between 1 and 65535')
        return
      }
    }
    setSaving(true)
    try {
      await saveHost(buildPayload())
      closeEditHostModal()
      toast.success(
        editingHostId
          ? isZh
            ? '主机配置已更新'
            : 'Host updated'
          : isZh
            ? '已添加 SSH 主机'
            : 'Host created'
      )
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

  const formContent = loadingHost ? (
    <div className="flex h-48 items-center justify-center text-base text-muted-foreground">
      {t('common.loading')}
    </div>
  ) : (
    <div
      className={cn('space-y-4', section === 'init' && 'flex min-h-0 flex-1 flex-col')}
      onKeyDown={handleFormKeyDown}
    >
          {section === 'basic' && (
            <>
              <SectionCard title="基础信息">
                <SettingRow label="名称" controlClassName={FIELD_CONTROL_ROW}>
                  <Input
                    value={form.name}
                    onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                    placeholder="生产-网关-01"
                    autoFocus={!editingHostId}
                    className={FIELD_TEXT_CLS}
                  />
                </SettingRow>

                <SettingRow label="分组" controlClassName={FIELD_SELECT_ROW}>
                  <Select
                    value={form.groupId || NONE_SENTINEL}
                    onValueChange={(v) =>
                      setForm((f) => ({
                        ...f,
                        groupId: v === NONE_SENTINEL ? '' : v
                      }))
                    }
                  >
                    <SelectTrigger className={FIELD_SELECT_CLS}>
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

                <SettingRow label="地址与端口" controlClassName={FIELD_CONTROL_ROW}>
                  <div className={cn('flex items-center gap-2', FIELD_TEXT_CLS)}>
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
                      value={numDrafts.port}
                      onChange={(e) => {
                        const raw = e.target.value
                        setNumDrafts((d) => ({ ...d, port: raw }))
                        const parsed = Number.parseInt(raw, 10)
                        if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 65535) {
                          setForm((f) => ({ ...f, port: parsed }))
                        }
                      }}
                      onBlur={() => commitNumericField('port')}
                      placeholder="22"
                      className="w-20 shrink-0 font-mono tabular-nums"
                    />
                  </div>
                </SettingRow>

                <SettingRow label={isZh ? '系统类型' : 'OS Type'} controlClassName={FIELD_SELECT_ROW}>
                  <Select
                    value={form.osHint || NONE_SENTINEL}
                    onValueChange={(v) =>
                      setForm((f) => ({
                        ...f,
                        osHint: v === NONE_SENTINEL ? '' : v
                      }))
                    }
                  >
                    <SelectTrigger className={FIELD_SELECT_CLS}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {OS_HINT_OPTIONS.map((opt) => (
                        <SelectItem key={opt.value || 'auto'} value={opt.value || NONE_SENTINEL}>
                          <span className="inline-flex items-center gap-2">
                            {opt.value && (
                              <DistroAvatar osHint={opt.value} size={16} showTitle={false} />
                            )}
                            <span>{isZh ? opt.labelZh : opt.labelEn}</span>
                          </span>
                        </SelectItem>
                      ))}
                      {form.osHint &&
                        !OS_HINT_OPTIONS.some((opt) => opt.value === form.osHint) && (
                          <SelectItem value={form.osHint}>
                            <span className="inline-flex items-center gap-2">
                              <DistroAvatar osHint={form.osHint} size={16} showTitle={false} />
                              <span>{form.osHint}</span>
                            </span>
                          </SelectItem>
                        )}
                    </SelectContent>
                  </Select>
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
                              'inline-flex h-6 shrink-0 items-center rounded-md px-2 text-sm transition-colors duration-150 outline-none focus-visible:ring-2 focus-visible:ring-brand/40',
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
                            'inline-flex size-6 shrink-0 items-center justify-center rounded-full transition-transform duration-150 outline-none hover:scale-105 focus-visible:ring-2 focus-visible:ring-brand/60 focus-visible:ring-offset-2 focus-visible:ring-offset-surface-2',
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
              </SectionCard>

              <SectionCard title="认证凭据">
                {identities.length > 0 && (
                  <SettingRow label={t('hosts.identity')} controlClassName={FIELD_SELECT_ROW}>
                    <Select
                      value={form.identityId || NONE_SENTINEL}
                      onValueChange={(v) => {
                        const nextId = v === NONE_SENTINEL ? '' : v
                        const picked = identities.find((item) => item.id === nextId)
                        setForm((f) => ({
                          ...f,
                          identityId: nextId,
                          auth: picked
                            ? {
                                ...f.auth,
                                username: picked.username || f.auth.username
                              }
                            : f.auth
                        }))
                      }}
                    >
                      <SelectTrigger className={FIELD_SELECT_CLS}>
                        <SelectValue placeholder={isZh ? '不使用复用身份' : 'No shared identity'} />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={NONE_SENTINEL}>
                          {isZh ? '独立填写凭据' : 'Custom credentials'}
                        </SelectItem>
                        {identities.map((idItem) => (
                          <SelectItem key={idItem.id} value={idItem.id}>
                            {idItem.name} ({idItem.username})
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </SettingRow>
                )}

                {keychains.length > 0 && (
                  <SettingRow label={t('hosts.credentialKey')} controlClassName={FIELD_SELECT_ROW}>
                    <Select
                      value={form.credentialKeyId || NONE_SENTINEL}
                      onValueChange={(v) =>
                        setForm((f) => ({
                          ...f,
                          credentialKeyId: v === NONE_SENTINEL ? '' : v
                        }))
                      }
                    >
                      <SelectTrigger className={FIELD_SELECT_CLS}>
                        <SelectValue placeholder={isZh ? '不绑定钥匙串密钥' : 'No keychain key'} />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={NONE_SENTINEL}>
                          {isZh ? '不使用钥匙串密钥' : 'None'}
                        </SelectItem>
                        {keychains.map((k) => (
                          <SelectItem key={k.id} value={k.id}>
                            {k.name} ({k.keyType})
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </SettingRow>
                )}

                <SettingRow label="验证方式" controlClassName={FIELD_CONTROL_ROW}>
                  <div className={cn('flex items-center gap-2', FIELD_TEXT_CLS)}>
                    <Select
                      value={form.auth.method}
                      onValueChange={(v) =>
                        setForm((f) => ({
                          ...f,
                          auth: { ...f.auth, method: v as AuthMethod }
                        }))
                      }
                    >
                      <SelectTrigger className="min-w-0 flex-1">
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

                <SettingRow label="登录用户名" controlClassName={FIELD_CONTROL_ROW}>
                  <Input
                    value={form.auth.username}
                    onChange={(e) =>
                      setForm((f) => ({
                        ...f,
                        auth: { ...f.auth, username: e.target.value }
                      }))
                    }
                    placeholder="root"
                    className={cn(FIELD_TEXT_CLS, 'font-mono')}
                  />
                </SettingRow>

                {form.auth.method !== 'key' ? (
                  <SettingRow label="登录密码" controlClassName={FIELD_CONTROL_ROW}>
                    <div className={cn('relative', FIELD_TEXT_CLS)}>
                      <Input
                        type={showPwd ? 'text' : 'password'}
                        value={form.auth.password}
                        onChange={(e) =>
                          setForm((f) => ({
                            ...f,
                            auth: { ...f.auth, password: e.target.value }
                          }))
                        }
                        placeholder="留空连接时询问"
                        className="pr-8 font-mono"
                      />
                      <button
                        type="button"
                        tabIndex={-1}
                        aria-label={showPwd ? '隐藏密码' : '显示密码'}
                        onClick={() => setShowPwd((v) => !v)}
                        className="absolute right-1 top-1/2 inline-flex size-6 -translate-y-1/2 items-center justify-center rounded-sm text-muted-foreground transition-colors outline-none hover:bg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-brand/40"
                      >
                        {showPwd ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                      </button>
                    </div>
                  </SettingRow>
                ) : (
                  <>
                    <SettingRow
                      label="私钥文件"
                      align={localKeys.length > 0 ? 'start' : 'center'}
                      controlClassName="w-full max-w-[68%] flex-col items-end gap-1.5"
                    >
                      <div className="flex w-full items-center gap-2">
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
                        <div className="no-scrollbar flex w-full flex-wrap items-center justify-end gap-1.5">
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
                                  'inline-flex h-6 shrink-0 items-center rounded-md px-2 font-mono text-xs transition-colors duration-150 outline-none focus-visible:ring-2 focus-visible:ring-brand/40',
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
                    </SettingRow>

                    <SettingRow label="私钥口令" controlClassName={FIELD_CONTROL_ROW}>
                      <div className={cn('flex items-center gap-2', FIELD_TEXT_CLS)}>
                        <Input
                          type="password"
                          value={form.auth.passphrase}
                          onChange={(e) =>
                            setForm((f) => ({
                              ...f,
                              auth: { ...f.auth, passphrase: e.target.value }
                            }))
                          }
                          placeholder="留空无口令"
                          className="min-w-0 flex-1 font-mono"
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

                    <SettingRow label={isZh ? '仅使用配置私钥 (IdentitiesOnly)' : 'IdentitiesOnly'}>
                      <Switch
                        checked={Boolean(form.identitiesOnly)}
                        onCheckedChange={(v) => setForm((f) => ({ ...f, identitiesOnly: v }))}
                      />
                    </SettingRow>

                    <SettingRow label={isZh ? 'OpenSSH 用户证书路径' : 'User Certificate Path'} controlClassName={FIELD_CONTROL_ROW}>
                      <div className={cn('flex items-center gap-2', FIELD_TEXT_CLS)}>
                        <Input
                          value={form.certificatePath || ''}
                          onChange={(e) =>
                            setForm((f) => ({ ...f, certificatePath: e.target.value }))
                          }
                          placeholder="留空自动探测 <key>-cert.pub"
                          className="min-w-0 flex-1 font-mono text-xs"
                        />
                        <Button
                          variant="ghost"
                          size="md"
                          onClick={() => setShowCertData((v) => !v)}
                        >
                          {showCertData ? '收起文本' : '粘贴证书'}
                        </Button>
                      </div>
                    </SettingRow>

                    {showCertData && (
                      <SettingRow label={isZh ? '用户证书内容' : 'Certificate Data'} wide>
                        <Textarea
                          rows={3}
                          value={form.certificateData || ''}
                          onChange={(e) =>
                            setForm((f) => ({ ...f, certificateData: e.target.value }))
                          }
                          placeholder="ssh-ed25519-cert-v01@openssh.com AAA..."
                          className="font-mono text-xs"
                        />
                      </SettingRow>
                    )}
                  </>
                )}

                <div className="grid grid-cols-1 divide-y divide-line-subtle sm:grid-cols-2 sm:divide-x sm:divide-y-0">
                  <div className="flex min-h-10 items-center justify-between gap-4 px-3.5 py-2">
                    <span className="text-base font-medium text-foreground">
                      {t('hosts.useSshAgent')}
                    </span>
                    <Switch
                      checked={Boolean(form.useSshAgent)}
                      onCheckedChange={(v) => setForm((f) => ({ ...f, useSshAgent: v }))}
                    />
                  </div>
                  <div className="flex min-h-10 items-center justify-between gap-4 px-3.5 py-2">
                    <span className="text-base font-medium text-foreground">
                      {t('hosts.forwardAgent')}
                    </span>
                    <Switch
                      checked={Boolean(form.forwardAgent)}
                      onCheckedChange={(v) => setForm((f) => ({ ...f, forwardAgent: v }))}
                    />
                  </div>
                </div>
              </SectionCard>

              <SectionCard title="标签与备注">
                <SettingRow
                  label="标签"
                  align={tags.length > 0 ? 'start' : 'center'}
                  controlClassName="w-full max-w-[68%] flex-col items-end gap-1.5"
                >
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
                    placeholder="回车或逗号添加，如 网关"
                    className={FIELD_TEXT_CLS}
                  />
                  {tags.length > 0 && (
                    <div className="flex w-full flex-wrap items-center justify-end gap-1.5">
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
                </SettingRow>

                <SettingRow label="备注" controlClassName="w-full max-w-[68%]">
                  <Input
                    value={form.note}
                    onChange={(e) => setForm((f) => ({ ...f, note: e.target.value }))}
                    placeholder="用途或值班说明"
                    className="w-full max-w-80"
                  />
                </SettingRow>
              </SectionCard>

              <SectionCard title="安全保护">
                <div className="grid grid-cols-1 divide-y divide-line-subtle sm:grid-cols-2 sm:divide-x sm:divide-y-0">
                  <div className="flex min-h-10 items-center justify-between gap-4 px-3.5 py-2">
                    <span className="text-base font-medium text-foreground">
                      {isZh ? '只读保护' : 'Read-Only Protection'}
                    </span>
                    <Switch
                      checked={Boolean(form.readOnly)}
                      onCheckedChange={(v) => setForm((f) => ({ ...f, readOnly: v }))}
                    />
                  </div>
                  <div className="flex min-h-10 items-center justify-between gap-4 px-3.5 py-2">
                    <span className="text-base font-medium text-foreground">
                      {isZh ? '生产保护' : 'Production Guard'}
                    </span>
                    <Switch
                      checked={Boolean(form.isProduction)}
                      onCheckedChange={(v) => setForm((f) => ({ ...f, isProduction: v }))}
                    />
                  </div>
                </div>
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
                  value={numDrafts.timeoutMs}
                  onChange={(e) => {
                    const raw = e.target.value
                    setNumDrafts((d) => ({ ...d, timeoutMs: raw }))
                    const parsed = Number.parseInt(raw, 10)
                    if (Number.isFinite(parsed) && parsed >= 1000) {
                      setForm((f) => ({ ...f, prefs: { ...f.prefs, timeoutMs: parsed } }))
                    }
                  }}
                  onBlur={() => commitNumericField('timeoutMs')}
                  placeholder="10000"
                  className={cn(SETTING_CONTROL_WIDTH.number, 'tabular-nums')}
                />
              </SettingRow>
              <SettingRow label="心跳间隔（毫秒）">
                <Input
                  type="number"
                  min={0}
                  step={1000}
                  value={numDrafts.keepaliveMs}
                  onChange={(e) => {
                    const raw = e.target.value
                    setNumDrafts((d) => ({ ...d, keepaliveMs: raw }))
                    const parsed = Number.parseInt(raw, 10)
                    if (Number.isFinite(parsed) && parsed >= 0) {
                      setForm((f) => ({ ...f, prefs: { ...f.prefs, keepaliveMs: parsed } }))
                    }
                  }}
                  onBlur={() => commitNumericField('keepaliveMs')}
                  placeholder="5000"
                  className={cn(SETTING_CONTROL_WIDTH.number, 'tabular-nums')}
                />
              </SettingRow>
              <SettingRow label="心跳失联断开次数">
                <Input
                  type="number"
                  min={1}
                  max={30}
                  value={numDrafts.keepaliveMaxCount}
                  onChange={(e) => {
                    const raw = e.target.value
                    setNumDrafts((d) => ({ ...d, keepaliveMaxCount: raw }))
                    const parsed = Number.parseInt(raw, 10)
                    if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 30) {
                      setForm((f) => ({ ...f, prefs: { ...f.prefs, keepaliveMaxCount: parsed } }))
                    }
                  }}
                  onBlur={() => commitNumericField('keepaliveMaxCount')}
                  placeholder="3"
                  className={cn(SETTING_CONTROL_WIDTH.number, 'tabular-nums')}
                />
              </SettingRow>
              <SettingRow label="终端类型" controlClassName={FIELD_SELECT_ROW}>
                <Select
                  value={form.prefs.termType}
                  onValueChange={(v) =>
                    setForm((f) => ({ ...f, prefs: { ...f.prefs, termType: v } }))
                  }
                >
                  <SelectTrigger className={FIELD_SELECT_CLS}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="xterm-256color">xterm-256color</SelectItem>
                    <SelectItem value="xterm">xterm</SelectItem>
                    <SelectItem value="vt100">vt100</SelectItem>
                  </SelectContent>
                </Select>
              </SettingRow>
              <SettingRow label="字符编码" controlClassName={FIELD_SELECT_ROW}>
                <Select
                  value={normalizeCharsetOption(form.prefs.encoding)}
                  onValueChange={(v) =>
                    setForm((f) => ({ ...f, prefs: { ...f.prefs, encoding: v } }))
                  }
                >
                  <SelectTrigger className={FIELD_SELECT_CLS}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {CHARSET_OPTIONS.map((item) => (
                      <SelectItem key={item.value} value={item.value}>
                        {item.label}
                      </SelectItem>
                    ))}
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
              <SettingRow label={isZh ? '单通道堡垒机模式 (InteractiveOnly)' : 'InteractiveOnly Bastion Mode'}>
                <Switch
                  checked={Boolean(form.interactiveOnly)}
                  onCheckedChange={(v) => setForm((f) => ({ ...f, interactiveOnly: v }))}
                />
              </SettingRow>
              <SettingRow label={isZh ? '独立文件传输连接 (SeparateFileConn)' : 'Separate SFTP Connection'}>
                <Switch
                  checked={Boolean(form.separateFileConn)}
                  onCheckedChange={(v) => setForm((f) => ({ ...f, separateFileConn: v }))}
                />
              </SettingRow>
              <SettingRow label={isZh ? 'X11 图形转发 (X11Forwarding)' : 'X11 Forwarding'}>
                <Switch
                  checked={Boolean(form.x11Forwarding)}
                  onCheckedChange={(v) => setForm((f) => ({ ...f, x11Forwarding: v }))}
                />
              </SettingRow>
            </SectionCard>
          )}

          {section === 'security' && (
            <>
              <SectionCard title={isZh ? '加密算法策略' : 'Algorithm Policy'}>
                <SettingRow label={isZh ? '握手套件策略' : 'Suite Policy'} controlClassName={FIELD_SELECT_ROW}>
                  <Select
                    value={form.algorithmPolicy || 'default'}
                    onValueChange={(v) =>
                      setForm((f) => ({
                        ...f,
                        algorithmPolicy: (v === 'default' ? '' : v) as AlgorithmPolicy
                      }))
                    }
                  >
                    <SelectTrigger className={FIELD_SELECT_CLS}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="default">
                        {isZh ? '默认安全套件 (推荐)' : 'Default Secure'}
                      </SelectItem>
                      <SelectItem value="compatible">
                        {isZh ? '兼容老旧设备 (含弱算法)' : 'Compatible (Weak Allowed)'}
                      </SelectItem>
                      <SelectItem value="custom">
                        {isZh ? '自定义套件' : 'Custom Suites'}
                      </SelectItem>
                    </SelectContent>
                  </Select>
                </SettingRow>
                {form.algorithmPolicy === 'compatible' && (
                  <div className="flex items-center gap-1.5 bg-[var(--status-warning-bg)] px-3.5 py-2 text-xs text-warning">
                    <ShieldAlert className="size-3.5 shrink-0" />
                    <span>
                      {isZh
                        ? '注意：兼容模式包含 SHA-1 / CBC 等弱加密套件，仅用于内网可信老旧设备'
                        : 'Warning: Compatible policy enables legacy weak algorithms'}
                    </span>
                  </div>
                )}
                {form.algorithmPolicy === 'custom' && (
                  <>
                    <SettingRow label="KEX 算法" controlClassName={FIELD_CONTROL_ROW}>
                      <Input
                        value={customKexText}
                        onChange={(e) => setCustomKexText(e.target.value)}
                        placeholder="curve25519-sha256, ecdh-sha2-nistp256"
                        className={cn(FIELD_TEXT_CLS, 'font-mono text-xs')}
                      />
                    </SettingRow>
                    <SettingRow label="Cipher 加密" controlClassName={FIELD_CONTROL_ROW}>
                      <Input
                        value={customCiphersText}
                        onChange={(e) => setCustomCiphersText(e.target.value)}
                        placeholder="chacha20-poly1305@openssh.com, aes256-gcm@openssh.com"
                        className={cn(FIELD_TEXT_CLS, 'font-mono text-xs')}
                      />
                    </SettingRow>
                    <SettingRow label="MAC 校验" controlClassName={FIELD_CONTROL_ROW}>
                      <Input
                        value={customMacsText}
                        onChange={(e) => setCustomMacsText(e.target.value)}
                        placeholder="hmac-sha2-256-etm@openssh.com"
                        className={cn(FIELD_TEXT_CLS, 'font-mono text-xs')}
                      />
                    </SettingRow>
                    <SettingRow label="HostKey 算法" controlClassName={FIELD_CONTROL_ROW}>
                      <Input
                        value={customHostKeysText}
                        onChange={(e) => setCustomHostKeysText(e.target.value)}
                        placeholder="ssh-ed25519, rsa-sha2-512"
                        className={cn(FIELD_TEXT_CLS, 'font-mono text-xs')}
                      />
                    </SettingRow>
                  </>
                )}
              </SectionCard>

              <SectionCard title={isZh ? 'TOTP 双因素动态口令' : 'TOTP Authenticator'}>
                <SettingRow label={isZh ? 'TOTP 密钥 / URI' : 'TOTP Secret / URI'} controlClassName={FIELD_CONTROL_ROW}>
                  <div className={cn('relative flex items-center', FIELD_TEXT_CLS)}>
                    <Input
                      type={showTotpSecret ? 'text' : 'password'}
                      value={form.totpSecret || ''}
                      onChange={(e) => setForm((f) => ({ ...f, totpSecret: e.target.value }))}
                      placeholder="Base32 密钥或 otpauth://totp/..."
                      className="w-full pr-8 font-mono text-xs"
                    />
                    <button
                      type="button"
                      tabIndex={-1}
                      onClick={() => setShowTotpSecret((v) => !v)}
                      className="absolute right-1 top-1/2 inline-flex size-6 -translate-y-1/2 items-center justify-center rounded-sm text-muted-foreground hover:text-foreground"
                      aria-label={showTotpSecret ? '隐藏 TOTP' : '显示 TOTP'}
                    >
                      {showTotpSecret ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                    </button>
                  </div>
                </SettingRow>
                {form.id && Boolean(form.totpSecret?.trim()) && (
                  <SettingRow label={isZh ? '当前动态码预览' : 'Current TOTP Code'}>
                    <div className="flex items-center gap-2">
                      {totpPreview && (
                        <span className="rounded-md bg-hover px-2 py-0.5 font-mono text-sm font-semibold tracking-wider text-brand tabular-nums">
                          {totpPreview.code} ({totpPreview.remainingSec}s)
                        </span>
                      )}
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        disabled={totpLoading}
                        onClick={() => {
                          setTotpLoading(true)
                          void backendApi
                            .generateTOTPCode(form.id)
                            .then((res) => setTotpPreview(res))
                            .catch((err) =>
                              toast.error(err instanceof Error ? err.message : String(err))
                            )
                            .finally(() => setTotpLoading(false))
                        }}
                      >
                        <RefreshCw className={cn('size-3.5', totpLoading && 'animate-spin')} />
                        <span>{isZh ? '获取动态码' : 'Refresh Code'}</span>
                      </Button>
                    </div>
                  </SettingRow>
                )}
              </SectionCard>

              <SectionCard
                title={isZh ? '终端提示自动填充' : 'Auto-Fill Prompt Rules'}
                action={
                  <Button
                    type="button"
                    size="xs"
                    variant="secondary"
                    onClick={() => {
                      const next: AutoFillRule = {
                        id: `af-${Date.now()}`,
                        name: isZh ? '新规则' : 'Rule',
                        pattern: '',
                        kind: 'password' as AutoFillRuleKind,
                        secretRef: ''
                      }
                      setForm((f) => ({
                        ...f,
                        autoFillRules: [...(f.autoFillRules ?? []), next]
                      }))
                    }}
                  >
                    <Plus className="size-3" />
                    <span>{isZh ? '添加规则' : 'Add Rule'}</span>
                  </Button>
                }
              >
                <SettingRow label={isZh ? '启用提示自动填充 (AutoFillEnabled)' : 'Enable Auto-Fill'}>
                  <Switch
                    checked={Boolean(form.autoFillEnabled)}
                    onCheckedChange={(v) => setForm((f) => ({ ...f, autoFillEnabled: v }))}
                  />
                </SettingRow>
                {(form.autoFillRules ?? []).map((rule, idx) => (
                  <div
                    key={rule.id || idx}
                    className="space-y-1.5 border-t border-line-subtle px-3.5 py-2.5"
                  >
                    <div className="flex items-center gap-1.5">
                      <Input
                        value={rule.name}
                        onChange={(e) =>
                          setForm((f) => ({
                            ...f,
                            autoFillRules: (f.autoFillRules ?? []).map((r, i) =>
                              i === idx ? { ...r, name: e.target.value } : r
                            )
                          }))
                        }
                        placeholder={isZh ? '规则名称' : 'Name'}
                        className="w-28 text-xs"
                      />
                      <Select
                        value={rule.kind || 'password'}
                        onValueChange={(v) =>
                          setForm((f) => ({
                            ...f,
                            autoFillRules: (f.autoFillRules ?? []).map((r, i) =>
                              i === idx ? { ...r, kind: v as AutoFillRuleKind } : r
                            )
                          }))
                        }
                      >
                        <SelectTrigger className="w-28 text-xs">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="password">{isZh ? '主机密码' : 'Password'}</SelectItem>
                          <SelectItem value="totp">{isZh ? 'TOTP 动态码' : 'TOTP'}</SelectItem>
                          <SelectItem value="passphrase">{isZh ? '私钥口令' : 'Passphrase'}</SelectItem>
                          <SelectItem value="text">{isZh ? '自定义文本' : 'Custom Text'}</SelectItem>
                        </SelectContent>
                      </Select>
                      <Input
                        value={rule.pattern}
                        onChange={(e) =>
                          setForm((f) => ({
                            ...f,
                            autoFillRules: (f.autoFillRules ?? []).map((r, i) =>
                              i === idx ? { ...r, pattern: e.target.value } : r
                            )
                          }))
                        }
                        placeholder={isZh ? '匹配正则如 sudo password' : 'Regex pattern'}
                        className="min-w-0 flex-1 font-mono text-xs"
                      />
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="destructive-ghost"
                        aria-label={isZh ? '删除规则' : 'Delete rule'}
                        onClick={() =>
                          setForm((f) => ({
                            ...f,
                            autoFillRules: (f.autoFillRules ?? []).filter((_, i) => i !== idx)
                          }))
                        }
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                    </div>
                    {rule.kind === 'text' && (
                      <Input
                        type="password"
                        value={rule.secretRef || ''}
                        onChange={(e) =>
                          setForm((f) => ({
                            ...f,
                            autoFillRules: (f.autoFillRules ?? []).map((r, i) =>
                              i === idx ? { ...r, secretRef: e.target.value } : r
                            )
                          }))
                        }
                        placeholder={isZh ? '应答文本或秘钥引用（加密存储）' : 'Secret response value'}
                        className="w-full font-mono text-xs"
                      />
                    )}
                  </div>
                ))}
              </SectionCard>
            </>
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
              <SettingRow label="选择跳板主机" controlClassName={FIELD_SELECT_ROW}>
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
                  <SelectTrigger className={FIELD_SELECT_CLS}>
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
              <SettingRow label={isZh ? '继承系统代理' : 'Use System Proxy'}>
                <Switch
                  checked={Boolean(form.useSystemProxy)}
                  onCheckedChange={(v) => setForm((f) => ({ ...f, useSystemProxy: v }))}
                />
              </SettingRow>
              {form.useSystemProxy && (
                <SettingRow label={isZh ? '代理绕过规则' : 'Proxy Bypass'} controlClassName={FIELD_CONTROL_ROW}>
                  <Input
                    value={form.proxyBypass || ''}
                    onChange={(e) => setForm((f) => ({ ...f, proxyBypass: e.target.value }))}
                    placeholder="<local>, 10.0.0.0/8, *.internal"
                    className={cn(FIELD_TEXT_CLS, 'font-mono text-xs')}
                  />
                </SettingRow>
              )}
              {proxyProfiles.length > 0 && (
                <SettingRow label={t('hosts.proxyProfile')} controlClassName={FIELD_SELECT_ROW}>
                  <Select
                    value={form.proxyProfileId || NONE_SENTINEL}
                    onValueChange={(v) =>
                      setForm((f) => ({
                        ...f,
                        proxyProfileId: v === NONE_SENTINEL ? '' : v
                      }))
                    }
                  >
                    <SelectTrigger className={FIELD_SELECT_CLS}>
                      <SelectValue placeholder={isZh ? '不使用代理档案' : 'No proxy profile'} />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={NONE_SENTINEL}>
                        {isZh ? '下方自定义配置' : 'Custom below'}
                      </SelectItem>
                      {proxyProfiles.map((p) => (
                        <SelectItem key={p.id} value={p.id}>
                          {p.name} ({p.type.toUpperCase()})
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </SettingRow>
              )}

              <SettingRow label="代理协议" controlClassName={FIELD_SELECT_ROW}>
                <Select
                  value={form.proxy.type}
                  onValueChange={(v) =>
                    setForm((f) => ({
                      ...f,
                      proxy: { ...f.proxy, type: v as ProxyType }
                    }))
                  }
                >
                  <SelectTrigger className={FIELD_SELECT_CLS}>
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
                  <SettingRow label="代理地址与端口" controlClassName={FIELD_CONTROL_ROW}>
                    <div className={cn('flex items-center gap-2', FIELD_TEXT_CLS)}>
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
                        value={numDrafts.proxyPort}
                        onChange={(e) => {
                          const raw = e.target.value
                          setNumDrafts((d) => ({ ...d, proxyPort: raw }))
                          const parsed = Number.parseInt(raw, 10)
                          if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 65535) {
                            setForm((f) => ({ ...f, proxy: { ...f.proxy, port: parsed } }))
                          }
                        }}
                        onBlur={() => commitNumericField('proxyPort')}
                        placeholder="1080"
                        className="w-20 shrink-0 font-mono tabular-nums"
                      />
                    </div>
                  </SettingRow>
                  <SettingRow label="代理用户名" controlClassName={FIELD_CONTROL_ROW}>
                    <Input
                      value={form.proxy.username}
                      onChange={(e) =>
                        setForm((f) => ({
                          ...f,
                          proxy: { ...f.proxy, username: e.target.value }
                        }))
                      }
                      placeholder="可选"
                      className={FIELD_TEXT_CLS}
                    />
                  </SettingRow>
                  <SettingRow label="代理密码" controlClassName={FIELD_CONTROL_ROW}>
                    <Input
                      type="password"
                      value={form.proxy.password}
                      onChange={(e) =>
                        setForm((f) => ({
                          ...f,
                          proxy: { ...f.proxy, password: e.target.value }
                        }))
                      }
                      placeholder="可选"
                      className={FIELD_TEXT_CLS}
                    />
                  </SettingRow>
                </>
              )}
              <SettingRow label={t('hosts.proxyCommand')} controlClassName="w-full max-w-[68%]">
                <Input
                  value={form.proxyCommand || ''}
                  onChange={(e) => setForm((f) => ({ ...f, proxyCommand: e.target.value }))}
                  placeholder="如：cloudflared access ssh --hostname %h"
                  className="w-full max-w-80 font-mono text-sm"
                />
              </SettingRow>
            </SectionCard>
          )}

          {section === 'other' && (
            <SectionCard>
              <SettingRow label={t('hosts.terminalTheme')} controlClassName={FIELD_SELECT_ROW}>
                <Select
                  value={form.terminalThemeId || NONE_SENTINEL}
                  onValueChange={(v) =>
                    setForm((f) => ({
                      ...f,
                      terminalThemeId: v === NONE_SENTINEL ? '' : v
                    }))
                  }
                >
                  <SelectTrigger className={FIELD_SELECT_CLS}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={NONE_SENTINEL}>
                      {isZh ? '跟随全局终端配色' : 'Follow Global Terminal Theme'}
                    </SelectItem>
                    {allTerminalThemes.map((preset) => (
                      <SelectItem key={preset.id} value={preset.id}>
                        <span className="inline-flex items-center gap-2">
                          <span
                            className="inline-block size-2.5 shrink-0 rounded-xs border border-line"
                            style={{ backgroundColor: preset.colors.background }}
                          />
                          <span>{preset.name}</span>
                        </span>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </SettingRow>
              <SettingRow label={t('hosts.sudoSftp')}>
                <Switch
                  checked={Boolean(form.sudoSftp)}
                  onCheckedChange={(v) => setForm((f) => ({ ...f, sudoSftp: v }))}
                />
              </SettingRow>
              <SettingRow label={t('hosts.remoteFilenameEncoding')} controlClassName={FIELD_SELECT_ROW}>
                <Select
                  value={normalizeCharsetOption(form.remoteFilenameEncoding)}
                  onValueChange={(v) =>
                    setForm((f) => ({ ...f, remoteFilenameEncoding: v }))
                  }
                >
                  <SelectTrigger className={FIELD_SELECT_CLS}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {CHARSET_OPTIONS.map((item) => (
                      <SelectItem key={item.value} value={item.value}>
                        {item.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </SettingRow>
              <SettingRow label="默认 SFTP 目录" controlClassName={FIELD_CONTROL_ROW}>
                <Input
                  value={form.prefs.defaultRemoteDir}
                  onChange={(e) =>
                    setForm((f) => ({
                      ...f,
                      prefs: { ...f.prefs, defaultRemoteDir: e.target.value }
                    }))
                  }
                  placeholder="/etc/nginx，留空为家目录"
                  className={cn(FIELD_TEXT_CLS, 'font-mono')}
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
                  value={numDrafts.monitorIntervalMs}
                  onChange={(e) => {
                    const raw = e.target.value
                    setNumDrafts((d) => ({ ...d, monitorIntervalMs: raw }))
                    const parsed = Number.parseInt(raw, 10)
                    if (Number.isFinite(parsed) && parsed >= 1000 && parsed <= 30000) {
                      setForm((f) => ({ ...f, prefs: { ...f.prefs, monitorIntervalMs: parsed } }))
                    }
                  }}
                  onBlur={() => commitNumericField('monitorIntervalMs')}
                  placeholder="2000"
                  className={cn(SETTING_CONTROL_WIDTH.number, 'tabular-nums')}
                />
              </SettingRow>
              <div className="grid grid-cols-1 divide-y divide-line-subtle sm:grid-cols-2 sm:divide-x sm:divide-y-0">
                <div className="flex min-h-10 items-center justify-between gap-4 px-3.5 py-2">
                  <span className="text-base font-medium text-foreground">
                    建连后默认展开文件栏
                  </span>
                  <Switch
                    checked={form.prefs.openFilesByDefault}
                    onCheckedChange={(v) =>
                      setForm((f) => ({
                        ...f,
                        prefs: { ...f.prefs, openFilesByDefault: v }
                      }))
                    }
                  />
                </div>
                <div className="flex min-h-10 items-center justify-between gap-4 px-3.5 py-2">
                  <span className="text-base font-medium text-foreground">
                    建连后默认展开监控栏
                  </span>
                  <Switch
                    checked={form.prefs.openMonitorByDefault}
                    onCheckedChange={(v) =>
                      setForm((f) => ({
                        ...f,
                        prefs: { ...f.prefs, openMonitorByDefault: v }
                      }))
                    }
                  />
                </div>
              </div>
            </SectionCard>
          )}

          {section === 'init' && (
            <SectionCard
              className="flex min-h-0 flex-1 flex-col"
              contentClassName="flex min-h-0 flex-1 flex-col"
            >
              <SettingRow label="登录后自动执行" wide fillHeight>
                <Textarea
                  rows={10}
                  value={initCmdsText}
                  onChange={(e) => setInitCmdsText(e.target.value)}
                  placeholder={'每行一条命令，如：\ncd /var/log/nginx'}
                  className="min-h-60 flex-1 resize-none font-mono text-sm leading-relaxed"
                />
              </SettingRow>
            </SectionCard>
          )}
    </div>
  )

  const footerLeftNode = (
    <div className="flex min-w-0 flex-1 items-center gap-2.5">
      <Button
        variant="secondary"
        size="md"
        disabled={testing || loadingHost}
        onClick={handleTestConnection}
      >
        <Play className="size-3.5" />
        <span>{testing ? (isZh ? '测试中…' : 'Testing…') : t('common.test')}</span>
      </Button>
      {testResult && (
        <span
          className={cn(
            'min-w-0 flex-1 truncate text-xs tabular-nums',
            testResult.ok ? 'text-success' : 'text-danger'
          )}
          title={
            testResult.ok
              ? `${testResult.latencyMs} ms${testResult.osName ? ` (${testResult.osName})` : ''}`
              : testResult.error
          }
        >
          {testResult.ok
            ? `${testResult.latencyMs} ms${testResult.osName ? ` (${testResult.osName})` : ''}`
            : testResult.hostKeyPending
              ? isZh
                ? '需要确认主机指纹'
                : 'Host key pending'
              : testResult.error}
        </span>
      )}
    </div>
  )

  const footerRightNode = (
    <>
      <Button variant="secondary" size="md" onClick={closeEditHostModal}>
        {t('common.cancel')}
      </Button>
      <Button size="md" disabled={saving || loadingHost} onClick={handleSave}>
        {saving
          ? isZh
            ? '保存中'
            : 'Saving'
          : editingHostId
            ? t('common.save')
            : t('common.create')}
      </Button>
    </>
  )

  const trimmedHost = form.host.trim()
  const headerTarget = trimmedHost
    ? `${form.auth.username.trim() || 'root'}@${trimmedHost}:${form.port || 22}`
    : ''

  return (
    <TabbedModal
      open
      onOpenChange={(open) => {
        if (!open) closeEditHostModal()
      }}
      title={editingHostId ? t('hosts.editHost') : t('hosts.createHost')}
      icon={
        <DistroAvatar
          osHint={form.osHint}
          hostName={form.name || form.host}
          tags={form.tags}
          size={22}
        />
      }
      headerExtra={
        headerTarget ? (
          <span
            title={headerTarget}
            className="max-w-60 truncate rounded-md bg-hover px-2 py-0.5 font-mono text-xs text-muted-foreground tabular-nums"
          >
            {headerTarget}
          </span>
        ) : undefined
      }
      size="md"
      navWidthClass="w-40"
      contentFillHeight={section === 'init'}
      tabs={HOST_TABS}
      activeTab={section}
      onTabChange={setSection}
      footerLeft={footerLeftNode}
      footerRight={footerRightNode}
    >
      {formContent}
    </TabbedModal>
  )
}

export default HostEditModal
