import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react'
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
  RefreshCw,
  Upload
} from '@/components/icons'
import { copyTextCrossPlatform } from '@/lib/platform'
import { cn } from '@/lib/utils'
import { buildGroupTree, useHostsStore, type GroupTreeNode } from '@/stores/hostsStore'
import { useUiStore, type ImportExportTab } from '@/stores/uiStore'
import type { SshConfigCandidate } from '@/types/arcssh'
import { AppModal } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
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

const NONE_SENTINEL = '__none__'

const TAB_ITEMS: SegmentedTabItem<ImportExportTab>[] = [
  { value: 'ssh-config', label: '~/.ssh/config 导入', icon: FileCode2 },
  { value: 'json', label: 'JSON 备份导入 / 导出', icon: FileJson }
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

function inspectImportJson(raw: string): JsonPreviewInfo | null {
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
        return { valid: false, hostCount: 0, groupCount: 0, error: '未识别到 hosts 或 groups 字段' }
      }
      return { valid: true, hostCount: hosts.length, groupCount: groups.length }
    }
    return { valid: false, hostCount: 0, groupCount: 0, error: 'JSON 根节点需为备份对象或主机数组' }
  } catch (err) {
    return {
      valid: false,
      hostCount: 0,
      groupCount: 0,
      error: err instanceof Error ? err.message : 'JSON 格式无效'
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
    parseOpenSSHConfig,
    importOpenSSHConfigs,
    exportHostsJSON,
    importHostsJSON
  } = useHostsStore(
    useShallow((s) => ({
      groups: s.groups,
      hosts: s.hosts,
      parseOpenSSHConfig: s.parseOpenSSHConfig,
      importOpenSSHConfigs: s.importOpenSSHConfigs,
      exportHostsJSON: s.exportHostsJSON,
      importHostsJSON: s.importHostsJSON
    }))
  )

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
      const msg = `已导入 ${count} 台主机`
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
      if (ok) toast.success(includeSecrets ? '已复制完整 JSON（含凭据）' : '已复制脱敏 JSON')
      else toast.error('剪贴板不可用')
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
      toast.success(`已导出 ${filename}`)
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
      toast.error('读取本地 JSON 文件失败')
    }
    reader.readAsText(file, 'utf-8')
  }

  const jsonPreview = useMemo(() => inspectImportJson(jsonText), [jsonText])

  const handleImportJson = async () => {
    if (!jsonText.trim() || importingJson) return
    if (jsonPreview && !jsonPreview.valid) {
      toast.warning(`JSON 校验失败：${jsonPreview.error}`)
      return
    }
    setImportingJson(true)
    setJsonFeedback(null)
    try {
      const count = await importHostsJSON(jsonText)
      const msg =
        count > 0 ? `成功导入 ${count} 台主机（重复项已自动跳过）` : '没有新增主机（目标主机可能均已存在）'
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

  return (
    <AppModal
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) closeModal()
      }}
      title="导入 / 导出主机配置"
      size="lg"
      height="md"
      bodyScrollable={tab === 'json'}
      bodyClassName={tab === 'ssh-config' ? 'flex flex-col gap-3 overflow-hidden' : 'space-y-5'}
      headerExtra={
        <SegmentedTabs
          items={TAB_ITEMS}
          value={tab}
          onChange={setTab}
          size="sm"
        />
      }
      footerLeft={
        <div className="flex min-w-0 items-center gap-2 text-sm text-muted-foreground">
          {tab === 'ssh-config' && sshFeedback && (
            <span className="inline-flex items-center gap-1.5 truncate text-success">
              <CheckCircle2 className="size-3.5 shrink-0" />
              <span>{sshFeedback}</span>
            </span>
          )}
          {tab === 'ssh-config' && !sshFeedback && candidates.length > 0 && (
            <span className="tabular-nums">
              发现 {candidates.length} 项，未导入 {newCount} 项
            </span>
          )}
          {tab === 'json' && jsonFeedback && (
            <span className="inline-flex items-center gap-1.5 truncate text-success">
              <CheckCircle2 className="size-3.5 shrink-0" />
              <span>{jsonFeedback}</span>
            </span>
          )}
        </div>
      }
      footerRight={
        <>
          <Button variant="secondary" size="lg" onClick={closeModal}>
            关闭
          </Button>
          {tab === 'ssh-config' ? (
            <Button
              size="lg"
              disabled={selectedCandidates.length === 0 || importingSsh || scanning}
              onClick={() => void handleImportSshConfig()}
            >
              <Upload className="size-4" />
              <span>
                {importingSsh ? '导入中...' : `导入选中 (${selectedCandidates.length})`}
              </span>
            </Button>
          ) : (
            <Button
              size="lg"
              disabled={
                !jsonText.trim() || (jsonPreview !== null && !jsonPreview.valid) || importingJson
              }
              onClick={() => void handleImportJson()}
            >
              <Upload className="size-4" />
              <span>{importingJson ? '导入中...' : '导入 JSON'}</span>
            </Button>
          )}
        </>
      }
    >
      {tab === 'ssh-config' ? (
        <>
          {/* 顶部工具栏（控件统一 28px 齐平，无外围硬框线） */}
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-lg bg-group px-3 py-2">
            <div className="flex items-center gap-3">
              <label className="inline-flex cursor-pointer items-center gap-2 text-base text-foreground">
                <Checkbox
                  checked={allSelected}
                  disabled={candidates.length === 0}
                  onCheckedChange={(v) => toggleSelectAll(Boolean(v))}
                />
                <span>全选</span>
              </label>
              <span className="text-sm text-muted-foreground tabular-nums">
                已选 {selectedKeys.size} / {candidates.length}
              </span>
              <Button
                variant="ghost"
                size="md"
                disabled={scanning}
                onClick={() => void scanSshConfig()}
              >
                <RefreshCw className={cn('size-3.5', scanning && 'animate-spin')} />
                <span>重新扫描</span>
              </Button>
            </div>

            <div className="flex items-center gap-2">
              <span className="text-sm text-muted-foreground whitespace-nowrap">导入到分组</span>
              <Select
                value={targetGroupId || NONE_SENTINEL}
                onValueChange={(v) => setTargetGroupId(v === NONE_SENTINEL ? '' : v)}
              >
                <SelectTrigger className="w-44">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE_SENTINEL}>不分组</SelectItem>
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
                <span>正在解析本机 ~/.ssh/config ...</span>
              </div>
            ) : scanError ? (
              <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center text-base text-danger">
                <AlertTriangle className="size-5" />
                <span>解析失败：{scanError}</span>
              </div>
            ) : candidates.length === 0 ? (
              <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center text-base text-muted-foreground">
                <FileCode2 className="size-5 text-subtle-foreground" />
                <span>未在本机 ~/.ssh/config 中发现可导入的主机配置</span>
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
                            <span className="shrink-0 rounded-sm bg-hover px-1.5 text-xs font-medium text-muted-foreground">
                              已存在
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-sm text-muted-foreground tabular-nums">
                          <span>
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
        </>
      ) : (
        <>
          <SectionCard
            title="导出 JSON 备份"
            action={
              <>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={exporting}
                  onClick={() => void handleExportCopy()}
                >
                  <Copy className="size-3.5" />
                  <span>复制 JSON</span>
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={exporting}
                  onClick={() => void handleExportDownload()}
                >
                  <Download className="size-3.5" />
                  <span>下载文件</span>
                </Button>
              </>
            }
          >
            <SettingRow
              label="包含凭据（仅限本机备份）"
              description={includeSecrets ? '含明文密码与私钥，切勿外传' : undefined}
            >
              <Switch checked={includeSecrets} onCheckedChange={setIncludeSecrets} />
            </SettingRow>
          </SectionCard>

          <SectionCard
            title="导入 JSON 备份"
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
                    size="sm"
                    onClick={() => {
                      setJsonText('')
                      setJsonFeedback(null)
                    }}
                  >
                    清空
                  </Button>
                )}
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => fileInputRef.current?.click()}
                >
                  <Upload className="size-3.5" />
                  <span>选择文件</span>
                </Button>
              </>
            }
          >
            <div className="space-y-2">
              <Textarea
                rows={9}
                value={jsonText}
                onChange={(e) => {
                  setJsonText(e.target.value)
                  setJsonFeedback(null)
                }}
                placeholder="在此粘贴导出的 JSON 内容，或点击右上角选择本地 .json 文件"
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
                        格式有效：包含 {jsonPreview.groupCount} 个分组、{jsonPreview.hostCount} 台主机
                      </span>
                    </>
                  ) : (
                    <>
                      <AlertTriangle className="size-3.5 shrink-0" />
                      <span>格式错误：{jsonPreview.error}</span>
                    </>
                  )}
                </div>
              )}
            </div>
          </SectionCard>
        </>
      )}
    </AppModal>
  )
}

export default ImportExportModal
