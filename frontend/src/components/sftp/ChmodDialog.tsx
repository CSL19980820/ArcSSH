import { useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { Shield } from '@/components/icons'
import { backendApi } from '@/api/backend'
import type { SftpEntry } from '@/types/arcssh'
import { chmodEntriesInBucket, parentDir, runOptimisticDirMutation } from '@/components/sftp/sftpCache'
import { AppModal } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'

interface ChmodDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  sessionId: string
  showHidden?: boolean
  entries: SftpEntry[]
  onApplied: () => void
}

const ROLE_ROWS = [
  { label: '属主', shift: 6 },
  { label: '属组', shift: 3 },
  { label: '其他', shift: 0 }
] as const

const PERM_COLS = [
  { label: '读取 (r)', bit: 4 },
  { label: '写入 (w)', bit: 2 },
  { label: '执行 (x)', bit: 1 }
] as const

const PRESET_MODES = ['0644', '0755', '0600', '0700', '0775', '0777'] as const

function parseOctalToBits(raw: string): number | null {
  const trimmed = raw.trim()
  if (!/^[0-7]{3,4}$/.test(trimmed)) return null
  return Number.parseInt(trimmed, 8)
}

function formatOctal(bits: number): string {
  const normalized = bits & 0o7777
  return normalized.toString(8).padStart(4, '0')
}

function formatSymbolic(bits: number): string {
  const rwx = (v: number) =>
    `${v & 4 ? 'r' : '-'}${v & 2 ? 'w' : '-'}${v & 1 ? 'x' : '-'}`
  return `${rwx((bits >> 6) & 7)}${rwx((bits >> 3) & 7)}${rwx(bits & 7)}`
}

export function ChmodDialog({
  open,
  onOpenChange,
  sessionId,
  showHidden = false,
  entries,
  onApplied
}: ChmodDialogProps) {
  if (!open || entries.length === 0) return null
  return (
    <ChmodDialogInner
      open={open}
      onOpenChange={onOpenChange}
      sessionId={sessionId}
      showHidden={showHidden}
      entries={entries}
      onApplied={onApplied}
    />
  )
}

function ChmodDialogInner({
  open,
  onOpenChange,
  sessionId,
  showHidden = false,
  entries,
  onApplied
}: ChmodDialogProps) {
  const initialBits = useMemo(() => {
    const first = entries[0]
    const parsed = parseOctalToBits(first?.permOctal || '')
    if (parsed !== null) return parsed
    return first?.isDir ? 0o0755 : 0o0644
  }, [entries])

  const [bits, setBits] = useState<number>(initialBits)
  const [octalText, setOctalText] = useState<string>(() => formatOctal(initialBits))
  const [recursive, setRecursive] = useState(false)
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
    setBits(initialBits)
    setOctalText(formatOctal(initialBits))
    setRecursive(false)
  }, [initialBits])

  const hasDirectory = useMemo(() => entries.some((e) => e.isDir), [entries])
  const parsedInput = parseOctalToBits(octalText)
  const isValid = parsedInput !== null

  const toggleBit = (mask: number) => {
    const next = bits ^ mask
    setBits(next)
    setOctalText(formatOctal(next))
  }

  const handleOctalChange = (value: string) => {
    const cleaned = value.replace(/[^0-7]/g, '').slice(0, 4)
    setOctalText(cleaned)
    const parsed = parseOctalToBits(cleaned)
    if (parsed !== null) {
      setBits(parsed)
    }
  }

  const applyPreset = (preset: string) => {
    const parsed = parseOctalToBits(preset)
    if (parsed === null) return
    setBits(parsed)
    setOctalText(preset)
  }

  const handleSubmit = async () => {
    if (!isValid || parsedInput === null || submitting) return
    const targetMode = formatOctal(parsedInput)
    const snapshotEntries = [...entries]
    const affectedParents = snapshotEntries.map((e) => parentDir(e.path))
    setSubmitting(true)
    onOpenChange(false)
    try {
      await runOptimisticDirMutation(
        sessionId,
        showHidden,
        affectedParents,
        (bucket) => chmodEntriesInBucket(bucket, snapshotEntries, targetMode),
        async () => {
          for (const entry of snapshotEntries) {
            await backendApi.sftpChmodRecursive(
              sessionId,
              entry.rawPath ?? entry.path,
              targetMode,
              entry.isDir ? recursive : false
            )
          }
        }
      )
      toast.success(
        snapshotEntries.length === 1
          ? `已修改权限为 ${targetMode}`
          : `已批量修改 ${snapshotEntries.length} 项权限为 ${targetMode}`
      )
      onApplied()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }

  const description =
    entries.length === 1 ? (
      <span className="selectable font-mono text-sm">{entries[0].path}</span>
    ) : (
      `已选中 ${entries.length} 个远程条目`
    )

  return (
    <AppModal
      open={open}
      onOpenChange={onOpenChange}
      title="修改权限"
      description={description}
      icon={<Shield className="size-4" />}
      size="sm"
      footerRight={
        <>
          <Button variant="secondary" size="lg" disabled={submitting} onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button size="lg" disabled={!isValid || submitting} onClick={() => void handleSubmit()}>
            {submitting ? '应用中...' : '应用权限'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {/* 3x3 权限复选框矩阵（无周边硬框线，纯靠分组表面区分） */}
        <div className="overflow-hidden rounded-lg bg-group">
          <div className="grid grid-cols-4 bg-hover px-3 py-2 text-sm font-medium text-muted-foreground">
            <span>对象</span>
            {PERM_COLS.map((col) => (
              <span key={col.bit} className="text-center">
                {col.label}
              </span>
            ))}
          </div>

          <div className="divide-y divide-line-subtle">
            {ROLE_ROWS.map((row) => (
              <div
                key={row.shift}
                className="grid grid-cols-4 items-center px-3 py-2.5 text-base transition-colors duration-150 hover:bg-hover"
              >
                <span className="font-medium text-foreground">{row.label}</span>
                {PERM_COLS.map((col) => {
                  const mask = col.bit << row.shift
                  const checked = (bits & mask) !== 0
                  return (
                    <label
                      key={col.bit}
                      className="flex cursor-pointer items-center justify-center"
                    >
                      <Checkbox
                        checked={checked}
                        onCheckedChange={() => toggleBit(mask)}
                        aria-label={`${row.label}${col.label}`}
                      />
                    </label>
                  )
                })}
              </div>
            ))}
          </div>
        </div>

        {/* 八进制数值与符号联动 */}
        <div className="flex items-center justify-between gap-3">
          <label className="shrink-0 text-base font-medium text-foreground">八进制权限</label>
          <div className="flex items-center gap-2">
            <Input
              value={octalText}
              onChange={(e) => handleOctalChange(e.target.value)}
              placeholder="0644"
              maxLength={4}
              aria-invalid={!isValid}
              className="w-24 font-mono text-sm tabular-nums"
              onKeyDown={(e) => {
                if (e.key === 'Enter' && isValid && !submitting) {
                  e.preventDefault()
                  void handleSubmit()
                }
              }}
            />
            <span className="rounded-md bg-hover px-2.5 py-1 font-mono text-sm text-muted-foreground">
              {formatSymbolic(bits)}
            </span>
          </div>
        </div>

        {/* 常用权限预设（单行齐平排布） */}
        <div className="grid grid-cols-6 gap-1.5">
          {PRESET_MODES.map((preset) => {
            const active = octalText.padStart(4, '0') === preset
            return (
              <button
                key={preset}
                type="button"
                onClick={() => applyPreset(preset)}
                className={cn(
                  'h-6 rounded-md font-mono text-xs tabular-nums transition-[background-color,color] duration-150',
                  active
                    ? 'bg-selected font-medium text-foreground'
                    : 'bg-hover text-muted-foreground hover:bg-selected hover:text-foreground'
                )}
              >
                {preset}
              </button>
            )
          })}
        </div>

        {/* 递归应用选项 */}
        {hasDirectory && (
          <label className="flex cursor-pointer items-center gap-2 rounded-lg bg-surface-2 px-3 py-2.5 text-base text-foreground">
            <Checkbox
              checked={recursive}
              onCheckedChange={(checked) => setRecursive(Boolean(checked))}
            />
            <span>递归应用到子目录</span>
          </label>
        )}
      </div>
    </AppModal>
  )
}
