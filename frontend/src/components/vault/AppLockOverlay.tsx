import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { Lock, LockOpen } from '@/components/icons'
import { useI18n } from '@/lib/i18n'
import { vaultOpsApi } from '@/lib/vaultOpsApi'
import { useUiStore } from '@/stores/uiStore'
import type { AppLockStatus } from '@/types/arcssh'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { SETTING_CONTROL_WIDTH, SectionCard, SettingRow } from '@/components/ui/surface'
import { cn } from '@/lib/utils'

export interface AppLockOverlayProps {
  status?: AppLockStatus | null
  onStatusChange?: (status: AppLockStatus) => void
}

/**
 * 全屏应用锁解锁门禁：锁定时彻底遮罩主机与终端内容，所有密码验证均在 Go 后端完成。
 */
export function AppLockOverlay({ status: propStatus, onStatusChange }: AppLockOverlayProps) {
  const { t, isZh } = useI18n()
  const storeStatus = useUiStore((s) => s.appLockStatus)
  const setStoreStatus = useUiStore((s) => s.setAppLockStatus)
  const status = propStatus ?? storeStatus

  const [password, setPassword] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [errorMsg, setErrorMsg] = useState('')
  const [nowMs, setNowMs] = useState(() => Date.now())

  useEffect(() => {
    if (!status?.lockedUntil || status.lockedUntil <= Date.now()) return
    const timer = window.setInterval(() => setNowMs(Date.now()), 500)
    return () => window.clearInterval(timer)
  }, [status?.lockedUntil])

  if (!status?.enabled || !status.locked) return null

  const cooldownSec =
    status.lockedUntil && status.lockedUntil > nowMs
      ? Math.ceil((status.lockedUntil - nowMs) / 1000)
      : 0

  const applyStatus = (next: AppLockStatus) => {
    setStoreStatus(next)
    onStatusChange?.(next)
  }

  const handleUnlock = async () => {
    if (!password || submitting || cooldownSec > 0) return
    setSubmitting(true)
    setErrorMsg('')
    try {
      const next = await vaultOpsApi.unlockApp(password)
      setPassword('')
      applyStatus(next)
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
      const latest = await vaultOpsApi.getAppLockStatus().catch(() => null)
      if (latest) applyStatus(latest)
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-surface-1/95 p-4 backdrop-blur-md select-none">
      <div className="w-full max-w-sm space-y-4 rounded-xl border border-line bg-surface-2 p-5 shadow-xl">
        <div className="flex flex-col items-center gap-2 text-center">
          <div className="flex size-12 items-center justify-center rounded-full bg-brand/12 text-brand">
            <Lock className="size-6" />
          </div>
          <h2 className="text-lg font-semibold text-foreground">{t('lock.lockedTitle')}</h2>
          <p className="text-xs text-muted-foreground">{t('lock.enterPassword')}</p>
        </div>

        <div className="space-y-3">
          <Input
            autoFocus
            type="password"
            disabled={cooldownSec > 0 || submitting}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                void handleUnlock()
              }
            }}
            placeholder={t('lock.enterPassword')}
          />

          {errorMsg && <div className="text-xs text-danger">{errorMsg}</div>}
          {cooldownSec > 0 && (
            <div className="text-xs text-warning tabular-nums">
              {t('lock.tooManyAttempts')}（{cooldownSec}s）
            </div>
          )}

          <Button
            size="lg"
            className="w-full"
            disabled={!password || submitting || cooldownSec > 0}
            onClick={() => void handleUnlock()}
          >
            <LockOpen className="size-4" />
            <span>{submitting ? (isZh ? '验证中...' : 'Verifying...') : t('lock.unlock')}</span>
          </Button>
        </div>
      </div>
    </div>
  )
}

/**
 * 设置页内嵌的应用锁管理卡片（供 SettingsDialog 直接挂载）。
 */
export function AppLockSettingsCard() {
  const { t, isZh } = useI18n()
  const setStoreStatus = useUiStore((s) => s.setAppLockStatus)
  const [status, setStatus] = useState<AppLockStatus | null>(null)
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [idleMin, setIdleMin] = useState(15)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    void vaultOpsApi
      .getAppLockStatus()
      .then((st) => {
        setStatus(st)
        setStoreStatus(st)
        if (st.idleTimeoutMin >= 0) setIdleMin(st.idleTimeoutMin)
      })
      .catch(() => {})
  }, [setStoreStatus])

  const isEnabled = Boolean(status?.enabled)
  const idleOnlyMode = isEnabled && newPassword.length === 0

  const handleSave = async () => {
    const safeIdleMin = Math.min(480, Math.max(0, Number.isFinite(idleMin) ? Math.round(idleMin) : 0))

    if (idleOnlyMode) {
      setBusy(true)
      try {
        const next = await vaultOpsApi.setAppLockIdleTimeout(safeIdleMin)
        setStatus(next)
        setStoreStatus(next)
        setIdleMin(next.idleTimeoutMin)
        toast.success(isZh ? '空闲自动锁定时间已更新' : 'Idle lock timeout updated')
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err))
      } finally {
        setBusy(false)
      }
      return
    }

    if (isEnabled && !currentPassword) {
      toast.warning(isZh ? '修改主密码时请先输入当前主密码' : 'Enter current master password first')
      return
    }
    if (newPassword.length < 4) {
      toast.warning(isZh ? '主密码至少 4 位字符' : 'Master password must be at least 4 characters')
      return
    }
    setBusy(true)
    try {
      const next = await vaultOpsApi.setupAppLock(currentPassword, newPassword, safeIdleMin)
      setStatus(next)
      setStoreStatus(next)
      setIdleMin(next.idleTimeoutMin)
      setCurrentPassword('')
      setNewPassword('')
      toast.success(isZh ? '应用锁设置已保存' : 'App lock settings saved')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const handleDisable = async () => {
    if (!currentPassword) {
      toast.warning(isZh ? '请输入当前主密码以关闭应用锁' : 'Enter current master password to disable lock')
      return
    }
    setBusy(true)
    try {
      const next = await vaultOpsApi.disableAppLock(currentPassword)
      setStatus(next)
      setStoreStatus(next)
      setCurrentPassword('')
      setNewPassword('')
      toast.success(isZh ? '已关闭应用锁' : 'App lock disabled')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const handleLockNow = async () => {
    try {
      const next = await vaultOpsApi.lockApp()
      setStatus(next)
      setStoreStatus(next)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const primaryButtonText = !isEnabled
    ? isZh
      ? '启用应用锁'
      : 'Enable App Lock'
    : idleOnlyMode
      ? isZh
        ? '保存空闲超时'
        : 'Save Idle Timeout'
      : isZh
        ? '更新主密码与超时'
        : 'Update Password & Timeout'

  return (
    <div className="space-y-3">
      <SectionCard
        title={t('lock.title')}
        action={
          isEnabled ? (
            <Button size="sm" variant="secondary" onClick={() => void handleLockNow()}>
              <Lock className="size-3.5" />
              <span>{t('lock.lockNow')}</span>
            </Button>
          ) : undefined
        }
        padding="none"
      >
        {isEnabled && (
          <SettingRow label={isZh ? '当前主密码' : 'Current Password'}>
            <Input
              type="password"
              className={cn(SETTING_CONTROL_WIDTH.text, 'max-w-full')}
              value={currentPassword}
              onChange={(e) => setCurrentPassword(e.target.value)}
              placeholder={
                isZh ? '改密或关闭应用锁时必填' : 'Required to change or disable lock'
              }
            />
          </SettingRow>
        )}
        <SettingRow label={isEnabled ? t('lock.changePassword') : t('lock.setPassword')}>
          <Input
            type="password"
            className={cn(SETTING_CONTROL_WIDTH.text, 'max-w-full')}
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
            placeholder={
              isEnabled
                ? isZh
                  ? '留空仅保存空闲超时，填写则改密'
                  : 'Leave blank to update timeout only'
                : isZh
                  ? '至少 4 位主密码'
                  : 'At least 4 characters'
            }
          />
        </SettingRow>
        <SettingRow label={t('lock.idleTimeout')}>
          <Input
            type="number"
            min={0}
            max={480}
            className={cn(SETTING_CONTROL_WIDTH.number, 'font-mono tabular-nums')}
            value={idleMin}
            onChange={(e) => setIdleMin(Number(e.target.value))}
          />
        </SettingRow>
      </SectionCard>

      <div className="flex flex-wrap items-center gap-2">
        <Button disabled={busy} onClick={() => void handleSave()}>
          <span>{primaryButtonText}</span>
        </Button>
        {isEnabled && (
          <Button variant="destructive-ghost" disabled={busy} onClick={() => void handleDisable()}>
            <span>{t('lock.disableLock')}</span>
          </Button>
        )}
      </div>
    </div>
  )
}

export default AppLockOverlay
