import { useState } from 'react'
import { toast } from 'sonner'
import { CheckCircle2, Download, KeyRound, ShieldAlert, Upload } from '@/components/icons'
import { backendApi } from '@/api/backend'
import { useI18n } from '@/lib/i18n'
import { useHostsStore } from '@/stores/hostsStore'
import type { OfflineBackupResult } from '@/types/arcssh'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { KeyValueGrid, SectionCard, SettingRow } from '@/components/ui/surface'
import { Switch } from '@/components/ui/switch'

const MIN_BACKUP_PASS_LEN = 8

export function OfflineBackupPane() {
  const { t } = useI18n()
  const refreshList = useHostsStore((s) => s.refreshList)

  const [exportPassword, setExportPassword] = useState('')
  const [exportConfirm, setExportConfirm] = useState('')
  const [includeLocalKeys, setIncludeLocalKeys] = useState(true)
  const [exporting, setExporting] = useState(false)
  const [exportResult, setExportResult] = useState<OfflineBackupResult | null>(null)

  const [importPath, setImportPath] = useState('')
  const [importPassword, setImportPassword] = useState('')
  const [importing, setImporting] = useState(false)
  const [importSuccess, setImportSuccess] = useState(false)

  const passTooShort = exportPassword.length > 0 && exportPassword.length < MIN_BACKUP_PASS_LEN
  const passMismatch = exportConfirm.length > 0 && exportPassword !== exportConfirm
  const canExport =
    exportPassword.length >= MIN_BACKUP_PASS_LEN &&
    exportPassword === exportConfirm &&
    !exporting

  const handleExport = async () => {
    if (!canExport) return
    setExporting(true)
    setExportResult(null)
    try {
      const res = await backendApi.exportOfflineBackup(exportPassword, includeLocalKeys)
      if (!res?.filePath && !res?.success) {
        return
      }
      setExportResult(res)
      setExportPassword('')
      setExportConfirm('')
      toast.success(t('backup.exported', { name: res.fileName || res.filePath }))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setExporting(false)
    }
  }

  const handleImport = async () => {
    if (importPassword.length < MIN_BACKUP_PASS_LEN || importing) return
    setImporting(true)
    setImportSuccess(false)
    try {
      await backendApi.importOfflineBackup(importPath.trim(), importPassword)
      await refreshList('afterWrite')
      const [keys, ids, proxies] = await Promise.all([
        backendApi.listCredentialKeys().catch(() => null),
        backendApi.listIdentities().catch(() => null),
        backendApi.listProxyProfiles().catch(() => null)
      ])
      if (keys) useHostsStore.getState().setKeychains(keys)
      if (ids) useHostsStore.getState().setIdentities(ids)
      if (proxies) useHostsStore.getState().setProxyProfiles(proxies)
      setImportPassword('')
      setImportSuccess(true)
      toast.success(t('backup.restored'))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setImporting(false)
    }
  }

  return (
    <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3.5">
      <SectionCard
        title={t('backup.exportTitle')}
        padding="none"
        action={
          <Button size="sm" disabled={!canExport} onClick={() => void handleExport()}>
            <Download className="size-3.5" />
            <span>{exporting ? t('backup.exporting') : t('backup.exportBtn')}</span>
          </Button>
        }
      >
        <SettingRow
          label={t('backup.passphraseLabel')}
          controlClassName="w-60"
        >
          <Input
            type="password"
            value={exportPassword}
            onChange={(e) => setExportPassword(e.target.value)}
            placeholder={t('backup.passphrasePlaceholder')}
            className="w-full font-mono text-xs"
            autoComplete="new-password"
          />
        </SettingRow>
        <SettingRow label={t('backup.confirmPassphrase')} controlClassName="w-60">
          <Input
            type="password"
            value={exportConfirm}
            onChange={(e) => setExportConfirm(e.target.value)}
            placeholder={t('backup.confirmPlaceholder')}
            className="w-full font-mono text-xs"
            autoComplete="new-password"
          />
        </SettingRow>
        <SettingRow label={t('backup.includeKeys')}>
          <Switch checked={includeLocalKeys} onCheckedChange={setIncludeLocalKeys} />
        </SettingRow>
        {(passTooShort || passMismatch) && (
          <div className="flex items-center gap-1.5 bg-[var(--status-warning-bg)] px-4 py-2 text-xs text-warning">
            <ShieldAlert className="size-3.5 shrink-0" />
            <span>
              {passTooShort ? t('backup.passTooShort') : t('backup.passMismatch')}
            </span>
          </div>
        )}
        {exportResult && (
          <div className="px-4 py-2.5">
            <KeyValueGrid
              bare
              columns={2}
              items={[
                { label: t('backup.file'), value: exportResult.filePath, mono: true, copyValue: exportResult.filePath },
                {
                  label: t('backup.contents'),
                  value: t('backup.contentsSummary', {
                    hosts: exportResult.hostCount ?? 0,
                    groups: exportResult.groupCount ?? 0,
                    keys: exportResult.keyCount ?? 0
                  }),
                  mono: true
                },
                { label: 'SHA-256', value: exportResult.checksum || '-', mono: true, copyValue: exportResult.checksum }
              ]}
            />
          </div>
        )}
      </SectionCard>

      <SectionCard
        title={t('backup.restoreTitle')}
        padding="none"
        action={
          <Button
            size="sm"
            variant="secondary"
            disabled={importPassword.length < MIN_BACKUP_PASS_LEN || importing}
            onClick={() => void handleImport()}
          >
            <Upload className="size-3.5" />
            <span>
              {importing
                ? t('backup.restoring')
                : importPath.trim()
                  ? t('backup.decryptRestore')
                  : t('backup.chooseRestore')}
            </span>
          </Button>
        }
      >
        <SettingRow label={t('backup.filePathOptional')} controlClassName="w-72">
          <Input
            value={importPath}
            onChange={(e) => {
              setImportPath(e.target.value)
              setImportSuccess(false)
            }}
            placeholder={t('backup.filePathPlaceholder')}
            className="w-full font-mono text-xs"
          />
        </SettingRow>
        <SettingRow label={t('backup.decryptPassphrase')} controlClassName="w-60">
          <div className="flex w-full items-center gap-1.5">
            <KeyRound className="size-3.5 shrink-0 text-muted-foreground" />
            <Input
              type="password"
              value={importPassword}
              onChange={(e) => {
                setImportPassword(e.target.value)
                setImportSuccess(false)
              }}
              placeholder={t('backup.decryptPlaceholder')}
              className="w-full font-mono text-xs"
              autoComplete="current-password"
            />
          </div>
        </SettingRow>
        {importSuccess && (
          <div className="flex items-center gap-1.5 px-4 py-2 text-xs text-success">
            <CheckCircle2 className="size-3.5 shrink-0" />
            <span>{t('backup.restoreComplete')}</span>
          </div>
        )}
      </SectionCard>
    </div>
  )
}

export default OfflineBackupPane
