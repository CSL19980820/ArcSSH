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
  const { isZh } = useI18n()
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
      toast.success(
        isZh
          ? `离线加密备份已导出：${res.fileName || res.filePath}`
          : `Backup exported: ${res.fileName || res.filePath}`
      )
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
      await refreshList()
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
      toast.success(
        isZh
          ? '已从离线加密备份恢复工作区配置（已自动保存恢复前快照）'
          : 'Workspace restored from encrypted backup'
      )
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setImporting(false)
    }
  }

  return (
    <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3.5">
      <SectionCard
        title={isZh ? '导出跨机加密单文件备份 (.arcsshbak)' : 'Export Encrypted Offline Backup (.arcsshbak)'}
        padding="none"
        action={
          <Button size="sm" disabled={!canExport} onClick={() => void handleExport()}>
            <Download className="size-3.5" />
            <span>{exporting ? (isZh ? '加密导出中…' : 'Exporting…') : isZh ? '导出备份文件' : 'Export Backup'}</span>
          </Button>
        }
      >
        <SettingRow
          label={isZh ? '加密口令（至少 8 位）' : 'Encryption Passphrase (min 8 chars)'}
          controlClassName="w-60"
        >
          <Input
            type="password"
            value={exportPassword}
            onChange={(e) => setExportPassword(e.target.value)}
            placeholder={isZh ? '请输入独立备份口令' : 'At least 8 characters'}
            className="w-full font-mono text-xs"
            autoComplete="new-password"
          />
        </SettingRow>
        <SettingRow label={isZh ? '确认备份口令' : 'Confirm Passphrase'} controlClassName="w-60">
          <Input
            type="password"
            value={exportConfirm}
            onChange={(e) => setExportConfirm(e.target.value)}
            placeholder={isZh ? '再次输入备份口令' : 'Repeat passphrase'}
            className="w-full font-mono text-xs"
            autoComplete="new-password"
          />
        </SettingRow>
        <SettingRow label={isZh ? '包含本地私钥与明文凭据' : 'Include Local Keys & Secrets'}>
          <Switch checked={includeLocalKeys} onCheckedChange={setIncludeLocalKeys} />
        </SettingRow>
        {(passTooShort || passMismatch) && (
          <div className="flex items-center gap-1.5 bg-[var(--status-warning-bg)] px-4 py-2 text-xs text-warning">
            <ShieldAlert className="size-3.5 shrink-0" />
            <span>
              {passTooShort
                ? isZh
                  ? '口令长度不得少于 8 个字符'
                  : 'Passphrase must be at least 8 characters'
                : isZh
                  ? '两次输入的口令不一致'
                  : 'Passphrases do not match'}
            </span>
          </div>
        )}
        {exportResult && (
          <div className="px-4 py-2.5">
            <KeyValueGrid
              bare
              columns={2}
              items={[
                { label: isZh ? '备份文件' : 'File', value: exportResult.filePath, mono: true, copyValue: exportResult.filePath },
                {
                  label: isZh ? '包含内容' : 'Contents',
                  value: `${exportResult.hostCount ?? 0} 主机 / ${exportResult.groupCount ?? 0} 分组 / ${exportResult.keyCount ?? 0} 密钥`,
                  mono: true
                },
                { label: 'SHA-256', value: exportResult.checksum || '-', mono: true, copyValue: exportResult.checksum }
              ]}
            />
          </div>
        )}
      </SectionCard>

      <SectionCard
        title={isZh ? '从 .arcsshbak 备份文件恢复' : 'Restore from .arcsshbak Backup'}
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
                ? isZh
                  ? '解密恢复中…'
                  : 'Restoring…'
                : importPath.trim()
                  ? isZh
                    ? '解密并恢复'
                    : 'Decrypt & Restore'
                  : isZh
                    ? '选择文件并恢复'
                    : 'Choose File & Restore'}
            </span>
          </Button>
        }
      >
        <SettingRow label={isZh ? '备份文件路径（可选）' : 'Backup File Path (Optional)'} controlClassName="w-72">
          <Input
            value={importPath}
            onChange={(e) => {
              setImportPath(e.target.value)
              setImportSuccess(false)
            }}
            placeholder={isZh ? '留空时自动弹出系统文件选择器' : 'Leave empty for file picker'}
            className="w-full font-mono text-xs"
          />
        </SettingRow>
        <SettingRow label={isZh ? '解密口令（至少 8 位）' : 'Decryption Passphrase'} controlClassName="w-60">
          <div className="flex w-full items-center gap-1.5">
            <KeyRound className="size-3.5 shrink-0 text-muted-foreground" />
            <Input
              type="password"
              value={importPassword}
              onChange={(e) => {
                setImportPassword(e.target.value)
                setImportSuccess(false)
              }}
              placeholder={isZh ? '输入备份导出时的口令' : 'Backup passphrase'}
              className="w-full font-mono text-xs"
              autoComplete="current-password"
            />
          </div>
        </SettingRow>
        {importSuccess && (
          <div className="flex items-center gap-1.5 px-4 py-2 text-xs text-success">
            <CheckCircle2 className="size-3.5 shrink-0" />
            <span>
              {isZh ? '恢复完成，主机、钥匙串与 known_hosts 已同步更新' : 'Restore complete'}
            </span>
          </div>
        )}
      </SectionCard>
    </div>
  )
}

export default OfflineBackupPane
