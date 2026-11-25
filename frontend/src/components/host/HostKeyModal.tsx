import { useState } from 'react'
import { toast } from 'sonner'
import { ShieldAlert, ShieldCheck } from 'lucide-react'
import { useHostsStore } from '@/stores/hostsStore'
import { ConfirmDialog } from '@/components/ui/app-dialog'
import { KeyValueGrid, type KeyValueItem } from '@/components/ui/surface'

/**
 * SSH TOFU 首次连接指纹核对与密钥变更警告确认框
 */
export function HostKeyModal() {
  const { challengeQueue, resolveChallenge } = useHostsStore()
  const [busy, setBusy] = useState(false)

  const challenge = challengeQueue[0] ?? null
  const isMismatch = challenge?.status === 'mismatch'

  const respond = async (accept: boolean) => {
    if (!challenge || busy) return
    setBusy(true)
    try {
      await resolveChallenge(challenge.challengeId, accept)
      if (accept) toast.success('已信任并保存主机密钥指纹')
      else toast.warning('已拒绝主机密钥，连接已中止')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const items: KeyValueItem[] = challenge
    ? [
        { label: '目标主机', value: `${challenge.host}:${challenge.port}`, mono: true },
        { label: '密钥算法', value: challenge.keyType },
        {
          label: '当前指纹',
          span: 2,
          value: (
            <code className="selectable font-mono text-[11px] text-[var(--status-success-fg)] break-all">
              {challenge.fingerprint}
            </code>
          )
        },
        ...(challenge.previousFingerprint
          ? [
              {
                label: '历史指纹',
                span: 2 as const,
                value: (
                  <code className="selectable font-mono text-[11px] text-[var(--status-danger-fg)] break-all">
                    {challenge.previousFingerprint}
                  </code>
                )
              }
            ]
          : [])
      ]
    : []

  return (
    <ConfirmDialog
      open={challenge !== null}
      title={isMismatch ? '主机密钥变更警告' : '确认 SSH 主机指纹'}
      description={
        isMismatch
          ? '远程主机公钥与本地 known_hosts 记录不一致，可能存在中间人攻击或服务器重装！'
          : '首次连接到该主机，请核对服务器公钥指纹后再信任保存。'
      }
      tone={isMismatch ? 'danger' : 'default'}
      icon={isMismatch ? <ShieldAlert className="size-4" /> : <ShieldCheck className="size-4" />}
      confirmText={isMismatch ? '仍要信任并覆盖' : '信任并保存'}
      cancelText="拒绝"
      loading={busy}
      onCancel={() => respond(false)}
      onConfirm={() => respond(true)}
      className="sm:max-w-[520px]"
    >
      {challenge && <KeyValueGrid columns={2} items={items} />}
    </ConfirmDialog>
  )
}
