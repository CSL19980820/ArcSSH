import { useState } from 'react'
import { toast } from 'sonner'
import { AlertTriangle, Download, FileText, FolderInput, X } from '@/components/icons'
import { useShallow } from 'zustand/react/shallow'
import { backendApi } from '@/api/backend'
import { useI18n } from '@/lib/i18n'
import { useHostsStore } from '@/stores/hostsStore'
import { useUiStore } from '@/stores/uiStore'
import type { DiagReportResult } from '@/types/arcssh'
import { AppModal } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'
import { KeyValueGrid } from '@/components/ui/surface'

export function StartupNoticesBanner() {
  const { isZh } = useI18n()
  const { crashSummary, devImportStatus, setCrashSummary, setDevImportStatus } = useUiStore(
    useShallow((s) => ({
      crashSummary: s.crashSummary,
      devImportStatus: s.devImportStatus,
      setCrashSummary: s.setCrashSummary,
      setDevImportStatus: s.setDevImportStatus
    }))
  )

  const [exportingDiag, setExportingDiag] = useState(false)
  const [diagResult, setDiagResult] = useState<DiagReportResult | null>(null)
  const [importingDev, setImportingDev] = useState(false)

  const showDevBanner = Boolean(
    devImportStatus?.isDevBuild &&
      devImportStatus.eligible &&
      devImportStatus.hasReleaseData &&
      devImportStatus.currentEmpty &&
      !devImportStatus.alreadyImported
  )

  if (!crashSummary && !showDevBanner && !diagResult) return null

  const handleExportDiag = async () => {
    if (exportingDiag) return
    setExportingDiag(true)
    try {
      const res = await backendApi.exportDiagnosticReport()
      setDiagResult(res)
      toast.success(
        isZh ? `已生成脱敏诊断报告：${res.fileName || res.filePath}` : `Exported: ${res.filePath}`
      )
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setExportingDiag(false)
    }
  }

  const handleDismissCrash = async () => {
    try {
      await backendApi.dismissCrashSummary()
    } catch {
      // 忽略清理标记错误
    }
    setCrashSummary(null)
  }

  const handleImportRelease = async () => {
    if (importingDev || !devImportStatus) return
    setImportingDev(true)
    try {
      const res = await backendApi.importFromReleaseData(devImportStatus.releaseDataDir || '')
      setDevImportStatus(null)
      await useHostsStore.getState().refreshList().catch(() => {})
      const [keys, ids, proxies] = await Promise.all([
        backendApi.listCredentialKeys().catch(() => null),
        backendApi.listIdentities().catch(() => null),
        backendApi.listProxyProfiles().catch(() => null)
      ])
      if (keys) useHostsStore.getState().setKeychains(keys)
      if (ids) useHostsStore.getState().setIdentities(ids)
      if (proxies) useHostsStore.getState().setProxyProfiles(proxies)
      toast.success(
        isZh
          ? `已安全只读导入 ${res.hostCount} 台主机、${res.groupCount} 个分组与 ${res.keyCount} 个密钥`
          : `Imported ${res.hostCount} hosts, ${res.groupCount} groups, ${res.keyCount} keys`
      )
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setImportingDev(false)
    }
  }

  const handleDismissDevImport = async () => {
    try {
      await backendApi.dismissDevReleaseImport()
    } catch {
      // 忽略跳过标记错误
    }
    setDevImportStatus(null)
  }

  return (
    <>
      {crashSummary && (
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] px-3 py-1.5 text-xs text-foreground">
          <div className="flex min-w-0 items-center gap-2">
            <AlertTriangle className="size-3.5 shrink-0 text-warning" />
            <span className="truncate font-medium">
              {isZh
                ? `检测到上次运行存在异常日志 (${crashSummary.fileName})`
                : `Crash log detected from previous session (${crashSummary.fileName})`}
            </span>
            {crashSummary.summary && (
              <span className="hidden truncate text-muted-foreground sm:inline">
                {crashSummary.summary}
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              size="xs"
              variant="secondary"
              disabled={exportingDiag}
              onClick={() => void handleExportDiag()}
            >
              <Download className="size-3" />
              <span>{exportingDiag ? (isZh ? '导出中' : 'Exporting') : isZh ? '导出诊断报告' : 'Diagnostic Report'}</span>
            </Button>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={isZh ? '忽略' : 'Dismiss'}
              onClick={() => void handleDismissCrash()}
            >
              <X className="size-3.5" />
            </Button>
          </div>
        </div>
      )}

      {showDevBanner && devImportStatus && (
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--status-info-border)] bg-[var(--status-info-bg)] px-3 py-1.5 text-xs text-foreground">
          <div className="flex min-w-0 items-center gap-2">
            <FolderInput className="size-3.5 shrink-0 text-info" />
            <span className="truncate">
              {isZh
                ? `开发版首次运行：发现正式版数据 (${devImportStatus.hostCount ?? 0} 台主机 / ${devImportStatus.keyCount ?? 0} 个密钥)，可安全只读复制迁移`
                : `Dev build: Found release data (${devImportStatus.hostCount ?? 0} hosts / ${devImportStatus.keyCount ?? 0} keys)`}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              size="xs"
              disabled={importingDev}
              onClick={() => void handleImportRelease()}
            >
              <span>{importingDev ? (isZh ? '导入中...' : 'Importing...') : isZh ? '只读导入副本' : 'Import Copy'}</span>
            </Button>
            <Button
              size="xs"
              variant="ghost"
              disabled={importingDev}
              onClick={() => void handleDismissDevImport()}
            >
              <span>{isZh ? '暂不导入' : 'Dismiss'}</span>
            </Button>
          </div>
        </div>
      )}

      <AppModal
        open={diagResult !== null}
        onOpenChange={(open) => {
          if (!open) setDiagResult(null)
        }}
        title={isZh ? '已生成脱敏诊断报告' : 'Sanitized Diagnostic Report'}
        icon={<FileText className="size-4 text-brand" />}
        size="md"
        footerRight={
          <Button
            size="lg"
            onClick={() => {
              setDiagResult(null)
              void handleDismissCrash()
            }}
          >
            {isZh ? '知道了' : 'Done'}
          </Button>
        }
      >
        {diagResult && (
          <div className="space-y-3">
            <KeyValueGrid
              columns={2}
              items={[
                { label: isZh ? '报告文件名' : 'File Name', value: diagResult.fileName || '-', mono: true },
                {
                  label: isZh ? '体积' : 'Size',
                  value: diagResult.size ? `${Math.max(1, Math.round(diagResult.size / 1024))} KB` : '-',
                  mono: true
                },
                {
                  label: isZh ? '隐私脱敏' : 'Redacted',
                  value: diagResult.redacted === false ? (isZh ? '否' : 'No') : isZh ? '已脱敏' : 'Yes'
                },
                { label: isZh ? '保存路径' : 'Path', value: diagResult.filePath, mono: true, copyValue: diagResult.filePath }
              ]}
            />
            {diagResult.summary && (
              <pre className="selectable max-h-48 overflow-auto rounded-md border border-line-subtle bg-surface-1 p-2.5 font-mono text-xs whitespace-pre-wrap text-foreground">
                {diagResult.summary}
              </pre>
            )}
          </div>
        )}
      </AppModal>
    </>
  )
}

export default StartupNoticesBanner
