import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { APP_TYPE_OPTIONS } from '@/components/services/serviceMeta'
import { useHostsStore } from '@/stores/hostsStore'
import { useServicesStore } from '@/stores/servicesStore'
import type { MountedService, ServiceMatchMode } from '@/types/arcssh'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'

interface ServiceEditDialogProps {
  open: boolean
  initial: Partial<MountedService> | null
  onOpenChange: (open: boolean) => void
  onSaved?: (saved: MountedService) => void
}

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
      toast.warning('请填写进程匹配规则值（端口号、可执行路径或命令行关键词）')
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
      toast.success(id ? '服务配置已更新' : '已挂载到 SSH 主机')
      onOpenChange(false)
      onSaved?.(saved)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl max-h-[88vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{id ? '编辑挂载服务' : '挂载服务到 SSH 主机'}</DialogTitle>
        </DialogHeader>

        <div className="grid grid-cols-2 gap-3 py-1">
          <div className="space-y-1.5">
            <Label>所属 SSH 主机</Label>
            <Select value={hostId} onValueChange={setHostId}>
              <SelectTrigger>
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
          </div>

          <div className="space-y-1.5">
            <Label>服务名称</Label>
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如：AI Gateway 网关服务"
            />
          </div>

          <div className="space-y-1.5">
            <Label>应用类型</Label>
            <Select value={appType} onValueChange={setAppType}>
              <SelectTrigger>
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
          </div>

          <div className="space-y-1.5">
            <Label>后台监听端口</Label>
            <Input
              value={backendPortsText}
              onChange={(e) => setBackendPortsText(e.target.value)}
              placeholder="例如：10022 或 8080, 9090"
            />
          </div>

          <div className="space-y-1.5">
            <Label>进程识别方式</Label>
            <Select
              value={matchMode}
              onValueChange={(v) => setMatchMode(v as ServiceMatchMode)}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="listen_port">按监听端口识别</SelectItem>
                <SelectItem value="cmdline_contains">按命令行关键词识别</SelectItem>
                <SelectItem value="exe_exact">按可执行文件精确路径</SelectItem>
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-1.5">
            <Label>识别匹配值</Label>
            <Input
              value={matchPattern}
              onChange={(e) => setMatchPattern(e.target.value)}
              placeholder={
                matchMode === 'listen_port'
                  ? '10022'
                  : matchMode === 'exe_exact'
                    ? '/usr/sbin/nginx'
                    : 'qiz-ai-gateway-starter.jar'
              }
            />
          </div>

          <div className="space-y-1.5">
            <Label>用户访问前台端口</Label>
            <Input
              value={frontendPort}
              onChange={(e) => setFrontendPort(e.target.value)}
              placeholder="例如 Nginx 反代出口 80 或 8080"
            />
          </div>

          <div className="space-y-1.5">
            <Label>用户访问地址</Label>
            <Input
              value={frontendUrl}
              onChange={(e) => setFrontendUrl(e.target.value)}
              placeholder="例如 http://192.168.2.215:8080"
            />
          </div>

          <div className="space-y-1.5">
            <Label>部署工作目录</Label>
            <Input
              value={workDir}
              onChange={(e) => setWorkDir(e.target.value)}
              placeholder="/home/qizhi/workdir/platform"
              className="font-mono text-xs"
            />
          </div>

          <div className="space-y-1.5">
            <Label>日志文件路径</Label>
            <Input
              value={logPath}
              onChange={(e) => setLogPath(e.target.value)}
              placeholder="/home/qizhi/workdir/logs/gateway.log"
              className="font-mono text-xs"
            />
          </div>

          <div className="col-span-2 space-y-1.5">
            <Label>健康检查地址（经目标 SSH 隧道探测，仅支持 HTTP/HTTPS）</Label>
            <Input
              value={healthUrl}
              onChange={(e) => setHealthUrl(e.target.value)}
              placeholder="例如 http://127.0.0.1:10022/actuator/health"
              className="font-mono text-xs"
            />
          </div>

          <div className="col-span-2 space-y-1.5">
            <Label>备注</Label>
            <Textarea
              rows={2}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="记录维护说明、环境用途等（请勿存放明文密码）"
            />
          </div>

          <label className="col-span-2 flex items-center gap-2 text-xs cursor-pointer">
            <Switch checked={favorite} onCheckedChange={setFavorite} />
            <span>置顶收藏此服务</span>
          </label>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button disabled={saving} onClick={() => void handleSave()}>
            {saving ? '保存中' : '保存配置'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
