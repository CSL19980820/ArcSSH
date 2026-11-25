import { useState } from 'react'
import { toast } from 'sonner'
import { ShieldAlert, ShieldCheck } from 'lucide-react'
import { useHostsStore } from '@/stores/hostsStore'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from '@/components/ui/alert-dialog'
import { cn } from '@/lib/utils'

export function HostKeyModal() {
  const { challengeQueue, resolveChallenge } = useHostsStore()
  const [busy, setBusy] = useState(false)

  const challenge = challengeQueue[0] ?? null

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

  return (
    <AlertDialog open={challenge !== null}>
      <AlertDialogContent className="sm:max-w-lg">
        <AlertDialogHeader>
          <AlertDialogTitle className="flex items-center gap-2">
            {challenge?.status === 'mismatch' ? (
              <ShieldAlert className="size-5 text-destructive" />
            ) : (
              <ShieldCheck className="size-5 text-primary" />
            )}
            <span>
              {challenge?.status === 'mismatch' ? '主机密钥变更警告' : '确认 SSH 主机指纹'}
            </span>
          </AlertDialogTitle>
          <AlertDialogDescription>
            {challenge?.status === 'mismatch'
              ? '远程主机公钥与本地 known_hosts 记录不一致，可能存在中间人攻击或服务器重装！'
              : '首次连接到该主机，请核对服务器公钥指纹后再信任保存。'}
          </AlertDialogDescription>
        </AlertDialogHeader>

        {challenge && (
          <div className="selectable rounded-md border bg-card/70 p-3 space-y-2 text-xs">
            <div className="flex gap-3">
              <span className="w-16 shrink-0 text-muted-foreground">目标主机</span>
              <span className="tabular-nums text-foreground">
                {challenge.host}:{challenge.port}
              </span>
            </div>
            <div className="flex gap-3">
              <span className="w-16 shrink-0 text-muted-foreground">密钥算法</span>
              <span className="text-foreground">{challenge.keyType}</span>
            </div>
            <div className="flex gap-3">
              <span className="w-16 shrink-0 text-muted-foreground">当前指纹</span>
              <code className="break-all font-mono text-[11px] text-emerald-400">
                {challenge.fingerprint}
              </code>
            </div>
            {challenge.previousFingerprint && (
              <div className="flex gap-3">
                <span className="w-16 shrink-0 text-muted-foreground">历史指纹</span>
                <code className="break-all font-mono text-[11px] text-destructive">
                  {challenge.previousFingerprint}
                </code>
              </div>
            )}
          </div>
        )}

        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy} onClick={() => void respond(false)}>
            拒绝
          </AlertDialogCancel>
          <AlertDialogAction
            disabled={busy}
            variant={challenge?.status === 'mismatch' ? 'destructive' : 'default'}
            className={cn(busy && 'opacity-70')}
            onClick={() => void respond(true)}
          >
            {challenge?.status === 'mismatch' ? '仍要信任并覆盖' : '信任并保存'}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
