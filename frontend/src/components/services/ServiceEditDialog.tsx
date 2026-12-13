import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { APP_TYPE_OPTIONS } from '@/components/services/serviceMeta'
import { useHostsStore } from '@/stores/hostsStore'
import { useServicesStore } from '@/stores/servicesStore'
import type { MountedService, ServiceMatchMode } from '@/types/arcssh'
import { AppModal } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import {
  SETTING_CONTROL_WIDTH,
  SectionCard,
  SettingRow
} from '@/components/ui/surface'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/lib/utils'

interface ServiceEditDialogProps {
  open: boolean
  initial: Partial<MountedService> | null
  onOpenChange: (open: boolean) => void
  onSaved?: (saved: MountedService) => void
}

/**
 * 挂载或编辑主机运行服务弹窗（单层分组 + 左右结构行）
 */
export function ServiceEditDialog({
  open,
  initial,
  onOpenChange,
  onSaved
}: ServiceEditDialogProps) {
  const hosts = useHostsStore((s) => s.hosts)
  const saveService = useServicesStore((s) => s.saveService)

  const [id, setId] = useState('')
  const [hostId, setHostId] = useState('')
  const [name, setName] = useState('')
  const [appType, setAppType] = useState('java')
  const [matchMode, setMatchMode] = useState<ServiceMatchMode>('listen_port')
  const [matchPattern, setMatchPattern] = useState('')
  const [backendPortsText, setBackendPortsText] = useState('')
  const [frontendPort, setFrontendPort] = useState('')
  const [frontendUrl, setFrontendUrl] = useState('')
  const [workDir, setWorkDir] = useState('')
  const [logPath, setLogPath] = useState('')
  const [healthUrl, setHealthUrl] = useState('')
  const [note, setNote] = useState('')
  const [favorite, setFavorite] = useState(false)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!open) return
    setId(initial?.id ?? '')
    setHostId(initial?.hostId || hosts[0]?.id || '')
    setName(initial?.name ?? '')
    setAppType(initial?.appType || 'java')
    setMatchMode(initial?.matchMode ?? 'listen_port')
    setMatchPattern(initial?.matchPattern ?? '')
    setBackendPortsText((initial?.backendPorts ?? []).join(', '))
    setFrontendPort(initial?.frontendPort ? String(initial.frontendPort) : '')
    setFrontendUrl(initial?.frontendUrl ?? '')
    setWorkDir(initial?.workDir ?? '')
    setLogPath(initial?.logPath ?? '')
    setHealthUrl(initial?.healthUrl ?? '')
    setNote(initial?.note ?? '')
    setFavorite(Boolean(initial?.favorite))
  }, [open, initial])

  const handleSave = async () => {
    if (!hostId) {
      toast.warning('请选择关联的 SSH 主机')
      return
    }
    if (!name.trim()) {
      toast.warning('请输入服务名称')
      return
    }
    if (!matchPattern.trim()) {
      toast.warning('请填写进程匹配规则值')
      return
    }

    const parsedPorts = backendPortsText
      .split(/[,，\s]+/)
      .map((p) => Number(p.trim()))
      .filter((p) => Number.isInteger(p) && p > 0 && p <= 65535)

    const frontPortNum = Number(frontendPort.trim())
    const validFrontPort =
      Number.isInteger(frontPortNum) && frontPortNum > 0 && frontPortNum <= 65535
        ? frontPortNum
        : 0

    setSaving(true)
    try {
      const saved = await saveService({
        id,
        hostId,
        name: name.trim(),
        appType,
        matchMode,
        matchPattern: matchPattern.trim(),
        backendPorts: parsedPorts,
        frontendPort: validFrontPort,
        frontendUrl: frontendUrl.trim(),
        workDir: workDir.trim(),
        logPath: logPath.trim(),
        healthUrl: healthUrl.trim(),
        note: note.trim(),
        favorite,
        createdAt: initial?.createdAt ?? 0,
        updatedAt: 0
      })
      toast.success(id ? '服务配置已更新' : '已挂载服务')
      onOpenChange(false)
      onSaved?.(saved)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <AppModal
      open={open}
      onOpenChange={onOpenChange}
      title={id ? '编辑挂载服务' : '挂载服务'}
      size="lg"
      height="lg"
      footerLeft={
        <label className="inline-flex cursor-pointer items-center gap-2 text-base text-foreground select-none">
          <Switch size="sm" checked={favorite} onCheckedChange={setFavorite} />
          <span>置顶收藏</span>
        </label>
      }
      footerRight={
        <>
          <Button size="lg" variant="secondary" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button size="lg" disabled={saving} onClick={() => void handleSave()}>
            {saving ? '保存中...' : '保存'}
          </Button>
        </>
      }
    >
      <div className="space-y-5">
        <SectionCard title="基本信息" padding="none">
          <SettingRow label="所属 SSH 主机">
            <Select value={hostId} onValueChange={setHostId}>
              <SelectTrigger className={SETTING_CONTROL_WIDTH.text}>
                <SelectValue placeholder="选择主机" />
              </SelectTrigger>
              <SelectContent>
                {hosts.map((h) => (
                  <SelectItem key={h.id} value={h.id}>
                    {h.name} ({h.host}:{h.port})
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </SettingRow>

          <SettingRow label="服务名称">
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如：API 网关服务"
              className={SETTING_CONTROL_WIDTH.text}
            />
          </SettingRow>

          <SettingRow label="应用类型">
            <Select value={appType} onValueChange={setAppType}>
              <SelectTrigger className={SETTING_CONTROL_WIDTH.select}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {APP_TYPE_OPTIONS.map((opt) => (
                  <SelectItem key={opt.value} value={opt.value}>
                    {opt.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </SettingRow>
        </SectionCard>

        <SectionCard title="进程与端口识别" padding="none">
          <SettingRow label="识别方式">
            <Select
              value={matchMode}
              onValueChange={(v) => setMatchMode(v as ServiceMatchMode)}
            >
              <SelectTrigger className={SETTING_CONTROL_WIDTH.select}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="listen_port">按监听端口识别</SelectItem>
                <SelectItem value="cmdline_contains">按命令行关键词识别</SelectItem>
                <SelectItem value="exe_exact">按可执行文件精确路径</SelectItem>
              </SelectContent>
            </Select>
          </SettingRow>

          <SettingRow label="识别匹配值">
            <Input
              value={matchPattern}
              onChange={(e) => setMatchPattern(e.target.value)}
              placeholder={
                matchMode === 'listen_port'
                  ? '10022'
                  : matchMode === 'exe_exact'
                    ? '/usr/sbin/nginx'
                    : 'gateway-starter.jar'
              }
              className={cn(SETTING_CONTROL_WIDTH.text, 'font-mono')}
            />
          </SettingRow>

          <SettingRow label="后台监听端口">
            <Input
              value={backendPortsText}
              onChange={(e) => setBackendPortsText(e.target.value)}
              placeholder="8080, 9090"
              className={cn(SETTING_CONTROL_WIDTH.text, 'font-mono')}
            />
          </SettingRow>

          <SettingRow label="健康检查地址">
            <Input
              value={healthUrl}
              onChange={(e) => setHealthUrl(e.target.value)}
              placeholder="http://127.0.0.1:8080/health"
              className={cn(SETTING_CONTROL_WIDTH.text, 'font-mono')}
            />
          </SettingRow>
        </SectionCard>

        <SectionCard title="访问入口与目录" padding="none">
          <SettingRow label="前台访问端口">
            <Input
              value={frontendPort}
              onChange={(e) => setFrontendPort(e.target.value)}
              placeholder="8080"
              className={cn(SETTING_CONTROL_WIDTH.number, 'text-right font-mono tabular-nums')}
            />
          </SettingRow>

          <SettingRow label="前台访问地址">
            <Input
              value={frontendUrl}
              onChange={(e) => setFrontendUrl(e.target.value)}
              placeholder="http://192.168.1.10:8080"
              className={cn(SETTING_CONTROL_WIDTH.text, 'font-mono')}
            />
          </SettingRow>

          <SettingRow label="部署工作目录">
            <Input
              value={workDir}
              onChange={(e) => setWorkDir(e.target.value)}
              placeholder="/opt/app/service"
              className={cn(SETTING_CONTROL_WIDTH.text, 'font-mono')}
            />
          </SettingRow>

          <SettingRow label="日志文件路径">
            <Input
              value={logPath}
              onChange={(e) => setLogPath(e.target.value)}
              placeholder="/opt/app/logs/app.log"
              className={cn(SETTING_CONTROL_WIDTH.text, 'font-mono')}
            />
          </SettingRow>

          <SettingRow label="备注" wide>
            <Textarea
              rows={2}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="维护说明或用途（勿存明文密码）"
            />
          </SettingRow>
        </SectionCard>
      </div>
    </AppModal>
  )
}
