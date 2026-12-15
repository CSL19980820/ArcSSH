import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { toast } from 'sonner'
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  Download,
  FileCode2,
  FileJson,
  GitBranch,
  KeyRound,
  Lock,
  RefreshCw,
  Upload
} from '@/components/icons'
import { backendApi, type ThirdPartyImportPreview } from '@/api/backend'
import { useI18n } from '@/lib/i18n'
import { copyTextCrossPlatform } from '@/lib/platform'
import { vaultOpsApi } from '@/lib/vaultOpsApi'
import { cn } from '@/lib/utils'
import { buildGroupTree, useHostsStore, type GroupTreeNode } from '@/stores/hostsStore'
import { useUiStore, type ImportExportTab } from '@/stores/uiStore'
import type { SshConfigCandidate } from '@/types/arcssh'
import { AppModal } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { SegmentedTabs, type SegmentedTabItem } from '@/components/ui/segmented-tabs'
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

const LazyOfflineBackupPane = lazy(() =>
  import('@/components/host/OfflineBackupModal').then((m) => ({
    default: m.OfflineBackupPane
  }))
)

const NONE_SENTINEL = '__none__'

const THIRD_PARTY_FORMATS = [
  { value: 'auto', labelZh: '自动识别格式', labelEn: 'Auto-detect Format' },
  { value: 'xshell', labelZh: 'Xshell (.xsh / .xts / 目录)', labelEn: 'Xshell (.xsh / .xts / Dir)' },
  { value: 'tabby', labelZh: 'Tabby (config.yaml)', labelEn: 'Tabby (config.yaml)' },
  { value: 'windterm', labelZh: 'WindTerm (sessions)', labelEn: 'WindTerm (sessions)' },
  { value: 'winscp', labelZh: 'WinSCP (WinSCP.ini)', labelEn: 'WinSCP (WinSCP.ini)' },
  { value: 'mobaxterm', labelZh: 'MobaXterm (.mxtsessions / .ini)', labelEn: 'MobaXterm (.mxtsessions / .ini)' },
  { value: 'finalshell', labelZh: 'FinalShell (conn/*.json)', labelEn: 'FinalShell (conn/*.json)' },
  { value: 'putty', labelZh: 'PuTTY (.reg 注册表导出)', labelEn: 'PuTTY (.reg)' },
  { value: 'securecrt', labelZh: 'SecureCRT (.ini / .xml)', labelEn: 'SecureCRT (.ini / .xml)' },
  { value: 'csv', labelZh: '标准 CSV 表格', labelEn: 'Standard CSV' }
] as const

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

function candidateKey(item: SshConfigCandidate, index: number): string {
  return `${item.alias}::${item.host}:${item.port}:${item.username}::${index}`
}

function buildBackupFilename(): string {
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `arcssh-hosts-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}.json`
}

function triggerJsonDownload(rawJson: string, filename: string) {
  const blob = new Blob([rawJson], { type: 'application/json;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  URL.revokeObjectURL(url)
}

interface JsonPreviewInfo {
  valid: boolean
  hostCount: number
  groupCount: number
  error?: string
}

function inspectImportJson(raw: string, isZh: boolean): JsonPreviewInfo | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed = JSON.parse(trimmed) as unknown
    if (Array.isArray(parsed)) {
      return { valid: true, hostCount: parsed.length, groupCount: 0 }
    }
    if (parsed && typeof parsed === 'object') {
      const obj = parsed as { hosts?: unknown; groups?: unknown }
      const hosts = Array.isArray(obj.hosts) ? obj.hosts : []
      const groups = Array.isArray(obj.groups) ? obj.groups : []
      if (!Array.isArray(obj.hosts) && !Array.isArray(obj.groups)) {
        return {
          valid: false,
          hostCount: 0,
          groupCount: 0,
          error: isZh ? '未识别到 hosts 或 groups 字段' : 'Missing hosts or groups field'
        }
      }
      return { valid: true, hostCount: hosts.length, groupCount: groups.length }
    }
    return {
      valid: false,
      hostCount: 0,
      groupCount: 0,
      error: isZh ? 'JSON 根节点需为备份对象或主机数组' : 'JSON root must be a backup object or host array'
    }
  } catch (err) {
    return {
      valid: false,
      hostCount: 0,
      groupCount: 0,
      error: err instanceof Error ? err.message : isZh ? 'JSON 格式无效' : 'Invalid JSON format'
    }
  }
}

/**
 * 主机导入 / 导出弹窗（外层极轻门卫，关闭时零订阅与零渲染）
 */
export function ImportExportModal() {
  const open = useUiStore((s) => s.importExportModalOpen)
  if (!open) return null
  return <ImportExportModalContent />
}

function ImportExportModalContent() {
  const { t, isZh } = useI18n()
  const { tab, setTab, closeModal } = useUiStore(
    useShallow((s) => ({
      tab: s.importExportTab,
      setTab: s.setImportExportTab,
      closeModal: s.closeImportExportModal
    }))
  )

  const {
    groups,
    hosts,
    refreshList,
    parseOpenSSHConfig,
    importOpenSSHConfigs,
    exportHostsJSON,
    importHostsJSON
  } = useHostsStore(
    useShallow((s) => ({
      groups: s.groups,
      hosts: s.hosts,
      refreshList: s.refreshList,
      parseOpenSSHConfig: s.parseOpenSSHConfig,
      importOpenSSHConfigs: s.importOpenSSHConfigs,
      exportHostsJSON: s.exportHostsJSON,
      importHostsJSON: s.importHostsJSON
    }))
  )

  const tabItems = useMemo<SegmentedTabItem<ImportExportTab>[]>(
    () => [
      { value: 'ssh-config', label: isZh ? 'SSH 配置' : 'SSH Config', icon: FileCode2 },
      { value: 'third-party', label: isZh ? '第三方工具' : 'Third-Party', icon: Upload },
      { value: 'json', label: isZh ? 'JSON 备份' : 'JSON Backup', icon: FileJson },
      { value: 'offline-backup', label: isZh ? '加密备份' : 'Encrypted', icon: Lock }
    ],
    [isZh]
  )

  // 第三方搬家导入状态（支持文本/文件选择或磁盘路径直读）
  const [tpFormat, setTpFormat] = useState<string>('auto')
  const [tpFileName, setTpFileName] = useState('')
  const [tpFilePath, setTpFilePath] = useState('')
  const [tpContent, setTpContent] = useState('')
  const [tpPreview, setTpPreview] = useState<ThirdPartyImportPreview | null>(null)
  const [tpPreviewing, setTpPreviewing] = useState(false)
  const [tpImporting, setTpImporting] = useState(false)
  const [tpFeedback, setTpFeedback] = useState<string | null>(null)
  const tpFileRef = useRef<HTMLInputElement | null>(null)

  // ~/.ssh/config 状态
  const [candidates, setCandidates] = useState<SshConfigCandidate[]>([])
  const [scanning, setScanning] = useState(false)
  const [scanError, setScanError] = useState<string | null>(null)
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set())
  const [targetGroupId, setTargetGroupId] = useState('')
  const [importingSsh, setImportingSsh] = useState(false)
  const [sshFeedback, setSshFeedback] = useState<string | null>(null)

  // JSON 状态
  const [includeSecrets, setIncludeSecrets] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [jsonText, setJsonText] = useState('')
  const [importingJson, setImportingJson] = useState(false)
  const [jsonFeedback, setJsonFeedback] = useState<string | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  const groupOptions = useMemo(() => {
    const tree = buildGroupTree(groups, hosts)
    return flattenGroupOptions(tree)
  }, [groups, hosts])

  const scanSshConfig = useCallback(async () => {
    setScanning(true)
    setScanError(null)
    try {
      const list = (await parseOpenSSHConfig()) ?? []
      setCandidates(list)
      const nextSelected = new Set<string>()
      list.forEach((item, idx) => {
        if (!item.alreadyExists) {
          nextSelected.add(candidateKey(item, idx))
        }
      })
      setSelectedKeys(nextSelected)
    } catch (err) {
      setCandidates([])
      setSelectedKeys(new Set())
      setScanError(err instanceof Error ? err.message : String(err))
    } finally {
      setScanning(false)
    }
  }, [parseOpenSSHConfig])

  useEffect(() => {
    if (tab === 'ssh-config') {
      void scanSshConfig()
    }
  }, [tab, scanSshConfig])

  const selectedCandidates = useMemo(
    () => candidates.filter((item, idx) => selectedKeys.has(candidateKey(item, idx))),
    [candidates, selectedKeys]
  )

  const allSelected = candidates.length > 0 && selectedKeys.size === candidates.length
  const newCount = useMemo(
    () => candidates.filter((c) => !c.alreadyExists).length,
    [candidates]
  )

  const toggleSelectAll = (checked: boolean) => {
    if (!checked) {
      setSelectedKeys(new Set())
      return
    }
    const next = new Set<string>()
    candidates.forEach((item, idx) => next.add(candidateKey(item, idx)))
    setSelectedKeys(next)
  }

  const toggleCandidate = (key: string, checked: boolean) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev)
      if (checked) next.add(key)
      else next.delete(key)
      return next
    })
  }

  const handleImportSshConfig = async () => {
    if (selectedCandidates.length === 0 || importingSsh) return
    setImportingSsh(true)
    setSshFeedback(null)
    try {
      const created = await importOpenSSHConfigs(selectedCandidates, targetGroupId)
      const count = created.length
      const msg = isZh ? `已导入 ${count} 台主机` : `Imported ${count} host(s)`
      setSshFeedback(msg)
      toast.success(msg)
      await scanSshConfig()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setImportingSsh(false)
    }
  }

  const handleExportCopy = async () => {
    if (exporting) return
    setExporting(true)
    try {
      const raw = await exportHostsJSON(includeSecrets)
      const ok = await copyTextCrossPlatform(raw)
      if (ok) {
        toast.success(
          includeSecrets
            ? isZh
              ? '已复制完整 JSON（含凭据）'
              : 'Copied full JSON (with secrets)'
            : isZh
              ? '已复制脱敏 JSON'
              : 'Copied sanitized JSON'
        )
      } else {
        toast.error(isZh ? '剪贴板不可用' : 'Clipboard unavailable')
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setExporting(false)
    }
  }

  const handleExportDownload = async () => {
    if (exporting) return
    setExporting(true)
    try {
      const raw = await exportHostsJSON(includeSecrets)
      const filename = buildBackupFilename()
      triggerJsonDownload(raw, filename)
      toast.success(isZh ? `已导出 ${filename}` : `Exported ${filename}`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setExporting(false)
    }
  }

  const handlePickJsonFile = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    const reader = new FileReader()
    reader.onload = () => {
      const text = typeof reader.result === 'string' ? reader.result : ''
      setJsonText(text)
      setJsonFeedback(null)
    }
    reader.onerror = () => {
      toast.error(isZh ? '读取本地 JSON 文件失败' : 'Failed to read local JSON file')
    }
    reader.readAsText(file, 'utf-8')
  }

  const jsonPreview = useMemo(() => inspectImportJson(jsonText, isZh), [jsonText, isZh])

  const handleImportJson = async () => {
    if (!jsonText.trim() || importingJson) return
    if (jsonPreview && !jsonPreview.valid) {
      toast.warning(
        isZh ? `JSON 校验失败：${jsonPreview.error}` : `JSON validation failed: ${jsonPreview.error}`
      )
      return
    }
    setImportingJson(true)
    setJsonFeedback(null)
    try {
      const count = await importHostsJSON(jsonText)
      const msg =
        count > 0
          ? isZh
            ? `成功导入 ${count} 台主机（重复项已自动跳过）`
            : `Imported ${count} host(s) (duplicates skipped)`
          : isZh
            ? '没有新增主机（目标主机可能均已存在）'
            : 'No new hosts added (hosts may already exist)'
      setJsonFeedback(msg)
      if (count > 0) {
        toast.success(msg)
        setJsonText('')
      } else {
        toast.info(msg)
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setImportingJson(false)
    }
  }

  const handleDownloadCsvTemplate = async () => {
    try {
      const tpl = await vaultOpsApi.getCSVImportTemplate()
      const blob = new Blob([tpl], { type: 'text/csv;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = 'arcssh-import-template.csv'
      document.body.appendChild(a)
      a.click()
      a.remove()
      URL.revokeObjectURL(url)
      toast.success(isZh ? '已下载 CSV 标准导入模板' : 'Downloaded CSV import template')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handlePreviewThirdParty = useCallback(
    async (fmt: string, content: string, fName: string, diskPath = '') => {
      const cleanPath = diskPath.trim()
      if (!cleanPath && !content.trim()) {
        setTpPreview(null)
        return
      }
      setTpPreviewing(true)
      try {
        const res = cleanPath
          ? await backendApi.previewThirdPartyImportFile(fmt, cleanPath)
          : await backendApi.previewThirdPartyImport(fmt, content, fName)
        setTpPreview(res)
      } catch (err) {
        setTpPreview(null)
        toast.error(err instanceof Error ? err.message : String(err))
      } finally {
        setTpPreviewing(false)
      }
    },
    []
  )

  const handlePickThirdPartyFile = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    const reader = new FileReader()
    reader.onload = () => {
      const text = typeof reader.result === 'string' ? reader.result : ''
      setTpFileName(file.name)
      setTpFilePath('')
      setTpContent(text)
      setTpFeedback(null)
      void handlePreviewThirdParty(tpFormat, text, file.name, '')
    }
    reader.onerror = () => toast.error(isZh ? '读取导入文件失败' : 'Failed to read import file')
    reader.readAsText(file, 'utf-8')
  }

  const handleImportThirdParty = async () => {
    const cleanPath = tpFilePath.trim()
    if ((!cleanPath && !tpContent.trim()) || tpImporting) return
    setTpImporting(true)
    setTpFeedback(null)
    try {
      const res = cleanPath
        ? await backendApi.importThirdPartyHostsFromFile(tpFormat, cleanPath, targetGroupId)
        : await backendApi.importThirdPartyHosts(tpFormat, tpContent, tpFileName, targetGroupId)
      await refreshList()
      const msg =
        res.imported > 0
          ? isZh
            ? `已从 ${res.format} 成功导入 ${res.imported} 台主机`
            : `Imported ${res.imported} host(s) from ${res.format}`
          : isZh
            ? '未新增主机（目标主机可能均已存在）'
            : 'No new hosts added (hosts may already exist)'
      setTpFeedback(msg)
      toast.success(msg)
      void handlePreviewThirdParty(tpFormat, tpContent, tpFileName, cleanPath)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setTpImporting(false)
    }
  }

  return (
    <AppModal
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) closeModal()
      }}
      title={isZh ? '导入 / 导出主机配置' : 'Import / Export Hosts'}
      size="lg"
      height="md"
      bodyPadding="none"
      bodyScrollable={false}
      footerLeft={
        <div className="flex min-w-0 items-center gap-2 text-sm text-muted-foreground">
          {tab === 'ssh-config' && sshFeedback && (
            <span className="inline-flex min-w-0 items-center gap-1.5 text-success">
              <CheckCircle2 className="size-3.5 shrink-0" />
              <span className="truncate">{sshFeedback}</span>
            </span>
          )}
          {tab === 'ssh-config' && !sshFeedback && candidates.length > 0 && (
            <span className="truncate tabular-nums">
              {isZh
                ? `发现 ${candidates.length} 项，未导入 ${newCount} 项`
                : `Found ${candidates.length}, ${newCount} new`}
            </span>
          )}
          {tab === 'third-party' && tpFeedback && (
            <span className="inline-flex min-w-0 items-center gap-1.5 text-success">
              <CheckCircle2 className="size-3.5 shrink-0" />
              <span className="truncate">{tpFeedback}</span>
            </span>
          )}
          {tab === 'third-party' && !tpFeedback && tpPreview && (
            <span className="truncate tabular-nums">
              {isZh
                ? `识别为 ${tpPreview.format} · 有效 ${tpPreview.valid} 台（跳过 ${tpPreview.skipped} / 重复 ${tpPreview.duplicates}）`
                : `${tpPreview.format} · ${tpPreview.valid} valid (${tpPreview.skipped} skipped / ${tpPreview.duplicates} duplicates)`}
            </span>
          )}
          {tab === 'json' && jsonFeedback && (
            <span className="inline-flex min-w-0 items-center gap-1.5 text-success">
              <CheckCircle2 className="size-3.5 shrink-0" />
              <span className="truncate">{jsonFeedback}</span>
            </span>
          )}
        </div>
      }
      footerRight={
        <>
          <Button variant="secondary" size="lg" onClick={closeModal}>
            {t('common.close')}
          </Button>
          {tab === 'ssh-config' ? (
            <Button
              size="lg"
              disabled={selectedCandidates.length === 0 || importingSsh || scanning}
              onClick={() => void handleImportSshConfig()}
            >
              <Upload className="size-4" />
              <span>
                {importingSsh
                  ? isZh
                    ? '导入中…'
                    : 'Importing…'
                  : isZh
                    ? `导入主机 (${selectedCandidates.length})`
                    : `Import Hosts (${selectedCandidates.length})`}
              </span>
            </Button>
          ) : tab === 'third-party' ? (
            <Button
              size="lg"
              disabled={(!tpFilePath.trim() && !tpContent.trim()) || tpImporting || tpPreviewing}
              onClick={() => void handleImportThirdParty()}
            >
              <Upload className="size-4" />
              <span>
                {tpImporting
                  ? isZh
                    ? '导入中…'
                    : 'Importing…'
                  : isZh
                    ? `导入主机${tpPreview ? ` (${tpPreview.valid})` : ''}`
                    : `Import Hosts${tpPreview ? ` (${tpPreview.valid})` : ''}`}
              </span>
            </Button>
          ) : tab === 'offline-backup' ? null : (
            <Button
              size="lg"
              disabled={
                !jsonText.trim() || (jsonPreview !== null && !jsonPreview.valid) || importingJson
              }
              onClick={() => void handleImportJson()}
            >
              <Upload className="size-4" />
              <span>
                {importingJson
                  ? isZh
                    ? '导入中…'
                    : 'Importing…'
                  : isZh
                    ? '导入 JSON'
                    : 'Import JSON'}
              </span>
            </Button>
          )}
        </>
      }
    >
      {/* 独立选项卡条：置于页头下方，640px 宽内从容展示零挤压 */}
      <div className="shrink-0 border-b border-line-subtle bg-surface-1/50 px-4 py-2">
        <SegmentedTabs
          items={tabItems}
          value={tab}
          onChange={setTab}
          size="sm"
        />
      </div>

      {tab === 'ssh-config' ? (
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden px-4 py-3.5">
          {/* 顶部工具栏（控件统一 28px 齐平） */}
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-lg bg-group px-3 py-2">
            <div className="flex items-center gap-3">
              <label className="inline-flex cursor-pointer items-center gap-2 text-base whitespace-nowrap text-foreground">
                <Checkbox
                  checked={allSelected}
                  disabled={candidates.length === 0}
                  onCheckedChange={(v) => toggleSelectAll(Boolean(v))}
                />
                <span>{isZh ? '全选' : 'Select All'}</span>
              </label>
              <span className="text-sm whitespace-nowrap text-muted-foreground tabular-nums">
                {isZh
                  ? `已选 ${selectedKeys.size} / ${candidates.length}`
                  : `${selectedKeys.size} / ${candidates.length} selected`}
              </span>
              <Button
                variant="ghost"
                size="md"
                disabled={scanning}
                onClick={() => void scanSshConfig()}
              >
                <RefreshCw className={cn('size-3.5', scanning && 'animate-spin')} />
                <span>{isZh ? '重新扫描' : 'Rescan'}</span>
              </Button>
            </div>

            <div className="flex items-center gap-2">
              <span className="text-sm whitespace-nowrap text-muted-foreground">
                {isZh ? '导入到分组' : 'Target Group'}
              </span>
              <Select
                value={targetGroupId || NONE_SENTINEL}
                onValueChange={(v) => setTargetGroupId(v === NONE_SENTINEL ? '' : v)}
              >
                <SelectTrigger className="w-44">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE_SENTINEL}>{t('hosts.ungrouped')}</SelectItem>
                  {groupOptions.map((g) => (
                    <SelectItem key={g.id} value={g.id}>
                      <span
                        style={{ paddingLeft: `${g.depth * 10}px` }}
                        className="inline-flex items-center gap-1"
                      >
                        {g.depth > 0 && <span className="text-subtle-foreground">└</span>}
                        <span>{g.name}</span>
                      </span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          {/* 候选主机列表 */}
          <div className="min-h-0 flex-1 overflow-y-auto rounded-lg bg-group p-1.5">
            {scanning ? (
              <div className="flex h-full items-center justify-center gap-2 text-base text-muted-foreground">
                <RefreshCw className="size-4 animate-spin" />
                <span>
                  {isZh ? '正在解析本机 ~/.ssh/config…' : 'Scanning ~/.ssh/config…'}
                </span>
              </div>
            ) : scanError ? (
              <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center text-base text-danger">
                <AlertTriangle className="size-5" />
                <span>{isZh ? `解析失败：${scanError}` : `Parse failed: ${scanError}`}</span>
              </div>
            ) : candidates.length === 0 ? (
              <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center text-base text-muted-foreground">
                <FileCode2 className="size-5 text-subtle-foreground" />
                <span>
                  {isZh
                    ? '未在本机 ~/.ssh/config 中发现可导入的主机配置'
                    : 'No importable hosts found in ~/.ssh/config'}
                </span>
              </div>
            ) : (
              <div className="space-y-0.5">
                {candidates.map((item, idx) => {
                  const key = candidateKey(item, idx)
                  const checked = selectedKeys.has(key)
                  return (
                    <label
                      key={key}
                      className={cn(
                        'flex cursor-pointer items-center gap-3 rounded-md px-2.5 py-2 transition-colors duration-150',
                        checked ? 'bg-selected' : 'hover:bg-hover'
                      )}
                    >
                      <Checkbox
                        checked={checked}
                        onCheckedChange={(v) => toggleCandidate(key, Boolean(v))}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex min-w-0 items-center gap-2">
                          <span className="truncate text-base font-medium text-foreground">
                            {item.alias}
                          </span>
                          {item.alreadyExists && (
                            <span className="shrink-0 whitespace-nowrap rounded-sm bg-hover px-1.5 text-xs font-medium text-muted-foreground">
                              {isZh ? '已存在' : 'Exists'}
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-sm text-muted-foreground tabular-nums">
                          <span className="truncate">
                            {item.username}@{item.host}:{item.port}
                          </span>
                          {item.identityFile && (
                            <span
                              className="inline-flex max-w-60 items-center gap-1 truncate"
                              title={item.identityFile}
                            >
                              <KeyRound className="size-3 shrink-0" />
                              <span className="truncate">{item.identityFile}</span>
                            </span>
                          )}
                          {item.proxyJump && (
                            <span
                              className="inline-flex max-w-44 items-center gap-1 truncate"
                              title={`ProxyJump: ${item.proxyJump}`}
                            >
                              <GitBranch className="size-3 shrink-0" />
                              <span className="truncate">{item.proxyJump}</span>
                            </span>
                          )}
                        </div>
                      </div>
                    </label>
                  )
                })}
              </div>
            )}
          </div>
        </div>
      ) : tab === 'third-party' ? (
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-group px-3 py-2">
            <div className="flex flex-wrap items-center gap-2">
              <Select
                value={tpFormat}
                onValueChange={(v) => {
                  setTpFormat(v)
                  if (tpFilePath.trim() || tpContent.trim()) {
                    void handlePreviewThirdParty(v, tpContent, tpFileName, tpFilePath)
                  }
                }}
              >
                <SelectTrigger className="w-52">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {THIRD_PARTY_FORMATS.map((f) => (
                    <SelectItem key={f.value} value={f.value}>
                      {isZh ? f.labelZh : f.labelEn}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <input
                ref={tpFileRef}
                type="file"
                accept=".xsh,.yaml,.yml,.mxtsessions,.ini,.json,.reg,.xml,.csv,.txt"
                className="hidden"
                onChange={handlePickThirdPartyFile}
              />
              <Button variant="secondary" size="md" onClick={() => tpFileRef.current?.click()}>
                <Upload className="size-3.5" />
                <span>{isZh ? '选择导出文件' : 'Choose File'}</span>
              </Button>
              <Button variant="ghost" size="md" onClick={() => void handleDownloadCsvTemplate()}>
                <Download className="size-3.5" />
                <span>{isZh ? '下载 CSV 模板' : 'Download CSV Template'}</span>
              </Button>
            </div>

            <div className="flex items-center gap-2">
              <span className="text-sm whitespace-nowrap text-muted-foreground">
                {isZh ? '目标根分组' : 'Target Group'}
              </span>
              <Select
                value={targetGroupId || NONE_SENTINEL}
                onValueChange={(v) => setTargetGroupId(v === NONE_SENTINEL ? '' : v)}
              >
                <SelectTrigger className="w-40">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE_SENTINEL}>
                    {isZh ? '按原分组结构' : 'Keep Original Groups'}
                  </SelectItem>
                  {groupOptions.map((g) => (
                    <SelectItem key={g.id} value={g.id}>
                      {g.pathLabel}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <Input
                value={tpFilePath}
                onChange={(e) => {
                  setTpFilePath(e.target.value)
                  setTpFeedback(null)
                }}
                placeholder={
                  isZh
                    ? '本机文件或目录路径（支持 Xshell 目录 / .xts 压缩包 / 大文件，可留空直接粘贴文本）'
                    : 'Local file or folder path (optional, supports Xshell dir / .xts archive)'
                }
                className="flex-1 font-mono text-xs"
              />
              <Button
                size="md"
                variant="secondary"
                disabled={(!tpFilePath.trim() && !tpContent.trim()) || tpPreviewing}
                onClick={() => void handlePreviewThirdParty(tpFormat, tpContent, tpFileName, tpFilePath)}
              >
                <RefreshCw className={cn('size-3.5', tpPreviewing && 'animate-spin')} />
                <span>
                  {tpPreviewing
                    ? isZh
                      ? '解析中…'
                      : 'Parsing…'
                    : isZh
                      ? '解析预览'
                      : 'Preview'}
                </span>
              </Button>
            </div>
            {!tpFilePath.trim() && (
              <Textarea
                rows={5}
                value={tpContent}
                onChange={(e) => {
                  setTpContent(e.target.value)
                  setTpFeedback(null)
                }}
                placeholder={
                  isZh
                    ? '选择 Xshell / Tabby / WindTerm / WinSCP / MobaXterm / FinalShell / PuTTY / SecureCRT / CSV 导出文件，或粘贴文本内容…'
                    : 'Choose an export file or paste content…'
                }
                className="font-mono text-xs"
              />
            )}
            <div className="flex items-center justify-between gap-2">
              <span className="min-w-0 truncate text-xs text-muted-foreground">
                {tpFilePath.trim()
                  ? isZh
                    ? `将直接从本机路径解析：${tpFilePath.trim()}`
                    : `Path: ${tpFilePath.trim()}`
                  : tpFileName
                    ? isZh
                      ? `当前文件：${tpFileName}`
                      : `File: ${tpFileName}`
                    : ''}
              </span>
            </div>
          </div>

          {tpPreview && (
            <div className="space-y-2 rounded-lg bg-group p-2.5">
              {tpPreview.warnings.length > 0 && (
                <div className="space-y-1 rounded-md bg-[var(--status-warning-bg)] px-2.5 py-2 text-xs text-warning">
                  {tpPreview.warnings.slice(0, 5).map((w, i) => (
                    <div key={i} className="flex items-center gap-1.5">
                      <AlertTriangle className="size-3.5 shrink-0" />
                      <span className="min-w-0 break-words">{w}</span>
                    </div>
                  ))}
                </div>
              )}

              <div className="max-h-44 space-y-1 overflow-y-auto">
                {tpPreview.items.map((item, idx) => {
                  const addrText = `${item.username}@${item.host}:${item.port}${item.proxyJump ? ` · ProxyJump: ${item.proxyJump}` : ''}`
                  return (
                    <div
                      key={`${item.host}:${item.port}:${idx}`}
                      className="flex items-center justify-between gap-2 rounded-md bg-surface-2 px-2.5 py-1.5 text-xs"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span className="min-w-0 truncate font-medium text-foreground">
                            {item.name}
                          </span>
                          {item.groupPath && (
                            <span
                              title={item.groupPath}
                              className="max-w-28 shrink-0 truncate rounded-sm bg-hover px-1.5 text-[11px] text-muted-foreground"
                            >
                              {item.groupPath}
                            </span>
                          )}
                          {item.hasPassword && (
                            <span className="shrink-0 whitespace-nowrap rounded-sm bg-brand/12 px-1.5 text-[11px] text-brand">
                              {isZh ? '含解码密码' : 'Password'}
                            </span>
                          )}
                          {item.alreadyExists && (
                            <span className="shrink-0 whitespace-nowrap rounded-sm bg-hover px-1.5 text-[11px] text-muted-foreground">
                              {isZh ? '已存在' : 'Exists'}
                            </span>
                          )}
                        </div>
                        <div
                          title={addrText}
                          className="truncate font-mono text-muted-foreground tabular-nums"
                        >
                          {addrText}
                        </div>
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>
          )}
        </div>
      ) : tab === 'offline-backup' ? (
        <Suspense
          fallback={
            <div className="flex flex-1 items-center justify-center py-12 text-sm text-muted-foreground">
              {isZh ? '加载加密备份面板中…' : 'Loading backup panel…'}
            </div>
          }
        >
          <LazyOfflineBackupPane />
        </Suspense>
      ) : (
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-3.5">
          <SectionCard
            title={isZh ? '导出 JSON 备份' : 'Export JSON Backup'}
            action={
              <>
                <Button
                  variant="secondary"
                  size="md"
                  disabled={exporting}
                  onClick={() => void handleExportCopy()}
                >
                  <Copy className="size-3.5" />
                  <span>{isZh ? '复制备份' : 'Copy JSON'}</span>
                </Button>
                <Button
                  variant="secondary"
                  size="md"
                  disabled={exporting}
                  onClick={() => void handleExportDownload()}
                >
                  <Download className="size-3.5" />
                  <span>{isZh ? '导出文件' : 'Download'}</span>
                </Button>
              </>
            }
          >
            <SettingRow
              label={isZh ? '包含密码与私钥' : 'Include Passwords & Keys'}
              description={
                includeSecrets
                  ? isZh
                    ? '含明文密码与私钥，切勿外传'
                    : 'Contains plaintext secrets; keep private'
                  : undefined
              }
            >
              <Switch checked={includeSecrets} onCheckedChange={setIncludeSecrets} />
            </SettingRow>
          </SectionCard>

          <SectionCard
            title={isZh ? '导入 JSON 备份' : 'Import JSON Backup'}
            padding="compact"
            action={
              <>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".json,application/json"
                  className="hidden"
                  onChange={handlePickJsonFile}
                />
                {jsonText && (
                  <Button
                    variant="ghost"
                    size="md"
                    onClick={() => {
                      setJsonText('')
                      setJsonFeedback(null)
                    }}
                  >
                    {isZh ? '清空' : 'Clear'}
                  </Button>
                )}
                <Button
                  variant="secondary"
                  size="md"
                  onClick={() => fileInputRef.current?.click()}
                >
                  <Upload className="size-3.5" />
                  <span>{isZh ? '选择文件' : 'Choose File'}</span>
                </Button>
              </>
            }
          >
            <div className="space-y-2">
              <Textarea
                rows={8}
                value={jsonText}
                onChange={(e) => {
                  setJsonText(e.target.value)
                  setJsonFeedback(null)
                }}
                placeholder={
                  isZh
                    ? '粘贴 JSON 备份内容或选择本地文件'
                    : 'Paste JSON backup or choose a local file'
                }
                className="font-mono text-sm leading-relaxed"
              />
              {jsonPreview && (
                <div
                  className={cn(
                    'flex items-center gap-1.5 text-sm',
                    jsonPreview.valid ? 'text-success' : 'text-danger'
                  )}
                >
                  {jsonPreview.valid ? (
                    <>
                      <CheckCircle2 className="size-3.5 shrink-0" />
                      <span className="tabular-nums">
                        {isZh
                          ? `格式有效：包含 ${jsonPreview.groupCount} 个分组、${jsonPreview.hostCount} 台主机`
                          : `Valid: ${jsonPreview.groupCount} group(s), ${jsonPreview.hostCount} host(s)`}
                      </span>
                    </>
                  ) : (
                    <>
                      <AlertTriangle className="size-3.5 shrink-0" />
                      <span>
                        {isZh
                          ? `格式错误：${jsonPreview.error}`
                          : `Invalid format: ${jsonPreview.error}`}
                      </span>
                    </>
                  )}
                </div>
              )}
            </div>
          </SectionCard>
        </div>
      )}
    </AppModal>
  )
}

export default ImportExportModal
