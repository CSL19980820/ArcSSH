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
  const { t } = useI18n()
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
      toast.success(t('notices.diagExported', { name: res.fileName || res.filePath }))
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
      await useHostsStore.getState().refreshList('afterWrite').catch(() => {})
      const [keys, ids, proxies] = await Promise.all([
        backendApi.listCredentialKeys().catch(() => null),
        backendApi.listIdentities().catch(() => null),
        backendApi.listProxyProfiles().catch(() => null)
      ])
      if (keys) useHostsStore.getState().setKeychains(keys)
      if (ids) useHostsStore.getState().setIdentities(ids)
      if (proxies) useHostsStore.getState().setProxyProfiles(proxies)
      toast.success(
        t('notices.devImported', {
          hosts: res.hostCount,
          groups: res.groupCount,
          keys: res.keyCount
        })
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
              {t('notices.crashDetected', { fileName: crashSummary.fileName })}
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
              <span>{exportingDiag ? t('notices.exporting') : t('notices.exportDiag')}</span>
            </Button>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={t('notices.dismiss')}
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
              {t('notices.devFound', {
                hosts: devImportStatus.hostCount ?? 0,
                keys: devImportStatus.keyCount ?? 0
              })}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              size="xs"
              disabled={importingDev}
              onClick={() => void handleImportRelease()}
            >
              <span>{importingDev ? t('notices.importing') : t('notices.importCopy')}</span>
            </Button>
            <Button
              size="xs"
              variant="ghost"
              disabled={importingDev}
              onClick={() => void handleDismissDevImport()}
            >
              <span>{t('notices.skipImport')}</span>
            </Button>
          </div>
        </div>
      )}

      <AppModal
        open={diagResult !== null}
        onOpenChange={(open) => {
          if (!open) setDiagResult(null)
        }}
        title={t('diag.title')}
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
            {t('diag.done')}
          </Button>
        }
      >
        {diagResult && (
          <div className="space-y-3">
            <KeyValueGrid
              columns={2}
              items={[
                { label: t('diag.fileName'), value: diagResult.fileName || '-', mono: true },
                {
                  label: t('diag.size'),
                  value: diagResult.size ? `${Math.max(1, Math.round(diagResult.size / 1024))} KB` : '-',
                  mono: true
                },
                {
                  label: t('diag.redacted'),
                  value: diagResult.redacted === false ? t('diag.redactedNo') : t('diag.redactedYes')
                },
                { label: t('diag.path'), value: diagResult.filePath, mono: true, copyValue: diagResult.filePath }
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
