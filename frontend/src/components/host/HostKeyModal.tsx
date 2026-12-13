import { useState } from 'react'
import { toast } from 'sonner'
import { ShieldAlert, ShieldCheck } from '@/components/icons'
import { useHostsStore } from '@/stores/hostsStore'
import type { HostKeyChallenge } from '@/types/arcssh'
import { ConfirmDialog } from '@/components/ui/app-dialog'
import { KeyValueGrid, type KeyValueItem } from '@/components/ui/surface'

/**
 * SSH TOFU 首次连接指纹核对与密钥变更警告确认框（外层极轻门卫）
 */
export function HostKeyModal() {
  const challenge = useHostsStore((s) => s.challengeQueue[0] ?? null)
  if (!challenge) return null
  return <HostKeyModalContent challenge={challenge} />
}

function HostKeyModalContent({ challenge }: { challenge: HostKeyChallenge }) {
  const resolveChallenge = useHostsStore((s) => s.resolveChallenge)
  const [busy, setBusy] = useState(false)

  const isMismatch = challenge.status === 'mismatch'

  const respond = async (accept: boolean) => {
    if (busy) return
    setBusy(true)
    try {
      await resolveChallenge(challenge.challengeId, accept)
      if (accept) toast.success('已信任并保存主机指纹')
      else toast.warning('已拒绝主机密钥，连接已中止')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const hostAddr = `${challenge.host}:${challenge.port}`

  const items: KeyValueItem[] = [
    { label: '目标主机', value: hostAddr, mono: true, copyValue: hostAddr },
    { label: '密钥算法', value: challenge.keyType, mono: true },
    {
      label: '当前指纹',
      value: challenge.fingerprint,
      mono: true,
      copyValue: challenge.fingerprint
    },
    ...(challenge.previousFingerprint
      ? [
          {
            label: '历史指纹',
            value: <span className="text-danger">{challenge.previousFingerprint}</span>,
            mono: true,
            copyValue: challenge.previousFingerprint
          }
        ]
      : [])
  ]

  return (
    <ConfirmDialog
      open
      title={isMismatch ? '主机指纹已变更' : '确认主机指纹'}
      description={
        isMismatch
          ? '远程主机公钥与本地记录不一致，可能存在中间人风险或服务器已重装'
          : '首次连接该主机，请核对服务器公钥指纹后再信任'
      }
      tone={isMismatch ? 'danger' : 'default'}
      icon={isMismatch ? <ShieldAlert className="size-4" /> : <ShieldCheck className="size-4" />}
      confirmText={isMismatch ? '信任并覆盖' : '信任并保存'}
      cancelText="拒绝连接"
      loading={busy}
      onCancel={() => respond(false)}
      onConfirm={() => respond(true)}
      className="sm:max-w-130"
    >
      <KeyValueGrid items={items} />
    </ConfirmDialog>
  )
}
