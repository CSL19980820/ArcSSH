import type { StatusTone } from '@/components/ui/status-badge'
import type { MountedService, ServiceProbeResult } from '@/types/arcssh'

export const APP_TYPE_OPTIONS = [
  { value: 'java', label: 'Java 应用' },
  { value: 'nacos', label: 'Nacos 注册中心' },
  { value: 'dameng', label: '达梦数据库 DM8' },
  { value: 'redis', label: 'Redis 缓存' },
  { value: 'nginx', label: 'Nginx 网关' },
  { value: 'mysql', label: 'MySQL' },
  { value: 'postgres', label: 'PostgreSQL' },
  { value: 'meilisearch', label: 'Meilisearch' },
  { value: 'kkfileview', label: 'kkFileView' },
  { value: 'node', label: 'Node.js' },
  { value: 'python', label: 'Python' },
  { value: 'go', label: 'Go 服务' },
  { value: 'docker', label: 'Docker 容器' },
  { value: 'other', label: '其他服务' }
] as const

/**
 * 克制中性应用微标 + 极简分类圆点（不再使用高饱和彩虹徽章）
 */
export function appTypeBadge(appType: string): {
  label: string
  dotCls: string
  cls: string
} {
  const t = (appType || 'other').toLowerCase()
  const baseCls = 'bg-hover text-muted-foreground'
  switch (t) {
    case 'java':
      return { label: 'Java', dotCls: 'bg-env-orange', cls: baseCls }
    case 'nacos':
      return { label: 'Nacos', dotCls: 'bg-env-blue', cls: baseCls }
    case 'dameng':
      return { label: 'DM8', dotCls: 'bg-env-purple', cls: baseCls }
    case 'redis':
      return { label: 'Redis', dotCls: 'bg-env-red', cls: baseCls }
    case 'nginx':
      return { label: 'Nginx', dotCls: 'bg-env-green', cls: baseCls }
    case 'mysql':
      return { label: 'MySQL', dotCls: 'bg-env-blue', cls: baseCls }
    case 'postgres':
      return { label: 'PG', dotCls: 'bg-env-blue', cls: baseCls }
    case 'meilisearch':
      return { label: 'Meili', dotCls: 'bg-env-purple', cls: baseCls }
    case 'kkfileview':
      return { label: 'kkFile', dotCls: 'bg-env-green', cls: baseCls }
    case 'docker':
      return { label: 'Docker', dotCls: 'bg-env-blue', cls: baseCls }
    case 'node':
      return { label: 'Node', dotCls: 'bg-env-green', cls: baseCls }
    case 'python':
      return { label: 'Python', dotCls: 'bg-env-orange', cls: baseCls }
    case 'go':
      return { label: 'Go', dotCls: 'bg-env-blue', cls: baseCls }
    default:
      return { label: appType || '其他', dotCls: 'bg-subtle-foreground', cls: baseCls }
  }
}

export function fmtMemBytes(bytes: number | null | undefined): string {
  if (bytes == null || bytes <= 0) return '—'
  const mb = bytes / (1024 * 1024)
  if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`
  return `${Math.round(mb)} MB`
}

export function fmtUptime(sec: number | null | undefined): string {
  if (sec == null || sec <= 0) return '—'
  const d = Math.floor(sec / 86400)
  const h = Math.floor((sec % 86400) / 3600)
  const m = Math.floor((sec % 3600) / 60)
  if (d > 0) return `${d} 天 ${h} 时`
  if (h > 0) return `${h} 时 ${m} 分`
  return `${Math.max(1, m)} 分钟`
}

export function processStatusMeta(probe?: ServiceProbeResult): {
  label: string
  dotCls: string
  textCls: string
} {
  if (!probe) {
    return { label: '未探测', dotCls: 'bg-subtle-foreground', textCls: 'text-muted-foreground' }
  }
  switch (probe.processStatus) {
    case 'running':
      return { label: '运行中', dotCls: 'bg-success', textCls: 'text-success' }
    case 'stopped':
      return { label: '已停止', dotCls: 'bg-danger', textCls: 'text-danger' }
    case 'ambiguous':
      return { label: '多进程匹配', dotCls: 'bg-warning', textCls: 'text-warning' }
    case 'unreachable':
      return { label: '主机离线', dotCls: 'bg-danger', textCls: 'text-danger' }
    default:
      return { label: '状态未知', dotCls: 'bg-warning', textCls: 'text-warning' }
  }
}

export function healthStatusMeta(probe?: ServiceProbeResult): {
  label: string
  tone: StatusTone
} | null {
  if (!probe || probe.healthStatus === 'none') return null
  if (probe.healthStatus === 'healthy') {
    return { label: '健康 200', tone: 'success' }
  }
  if (probe.healthStatus === 'unhealthy') {
    return { label: '健康异常', tone: 'danger' }
  }
  return { label: '健康未知', tone: 'warning' }
}

export function resolveFrontendUrl(svc: MountedService, hostIp?: string): string {
  const explicit = (svc.frontendUrl || '').trim()
  if (explicit) return explicit
  if (svc.frontendPort > 0 && hostIp) {
    return `http://${hostIp}:${svc.frontendPort}`
  }
  return ''
}
