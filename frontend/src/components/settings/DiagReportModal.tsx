import { FileText } from '@/components/icons'
import { useI18n } from '@/lib/i18n'
import type { DiagReportResult } from '@/types/arcssh'
import { AppModal } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'
import { KeyValueGrid } from '@/components/ui/surface'

export function DiagReportModal({
  report,
  onClose
}: {
  report: DiagReportResult | null
  onClose: () => void
}) {
  const { isZh } = useI18n()
  if (!report) return null

  return (
    <AppModal
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
      title={isZh ? '脱敏诊断报告已生成' : 'Sanitized Diagnostic Report'}
      icon={<FileText className="size-4 text-brand" />}
      size="md"
      footerRight={
        <Button size="lg" onClick={onClose}>
          {isZh ? '关闭' : 'Close'}
        </Button>
      }
    >
      <div className="space-y-3">
        <KeyValueGrid
          columns={2}
          items={[
            { label: isZh ? '文件名' : 'File', value: report.fileName || '-', mono: true },
            {
              label: isZh ? '大小' : 'Size',
              value: report.size ? `${Math.max(1, Math.round(report.size / 1024))} KB` : '-',
              mono: true
            },
            {
              label: isZh ? '脱敏保护' : 'Redacted',
              value: report.redacted === false ? (isZh ? '否' : 'No') : isZh ? '已脱敏' : 'Yes'
            },
            {
              label: isZh ? '保存路径' : 'Path',
              value: report.filePath,
              mono: true,
              copyValue: report.filePath
            }
          ]}
        />
        {report.summary && (
          <pre className="selectable max-h-48 overflow-auto rounded-md border border-line-subtle bg-surface-1 p-2.5 font-mono text-xs whitespace-pre-wrap text-foreground">
            {report.summary}
          </pre>
        )}
      </div>
    </AppModal>
  )
}

export default DiagReportModal
