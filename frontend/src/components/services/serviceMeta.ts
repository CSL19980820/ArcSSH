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

export function appTypeBadge(appType: string): { label: string; cls: string } {
  const t = (appType || 'other').toLowerCase()
  switch (t) {
    case 'java':
      return { label: 'Java', cls: 'bg-orange-500/12 text-orange-700 dark:text-orange-300 border-orange-500/30' }
    case 'nacos':
      return { label: 'Nacos', cls: 'bg-sky-500/12 text-sky-700 dark:text-sky-300 border-sky-500/30' }
    case 'dameng':
      return { label: 'DM8', cls: 'bg-indigo-500/12 text-indigo-700 dark:text-indigo-300 border-indigo-500/30' }
    case 'redis':
      return { label: 'Redis', cls: 'bg-rose-500/12 text-rose-700 dark:text-rose-300 border-rose-500/30' }
    case 'nginx':
      return { label: 'Nginx', cls: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border-emerald-500/30' }
    case 'mysql':
      return { label: 'MySQL', cls: 'bg-cyan-500/12 text-cyan-700 dark:text-cyan-300 border-cyan-500/30' }
    case 'postgres':
      return { label: 'PG', cls: 'bg-blue-500/12 text-blue-700 dark:text-blue-300 border-blue-500/30' }
    case 'meilisearch':
      return { label: 'Meili', cls: 'bg-fuchsia-500/12 text-fuchsia-700 dark:text-fuchsia-300 border-fuchsia-500/30' }
    case 'kkfileview':
      return { label: 'kkFile', cls: 'bg-teal-500/12 text-teal-700 dark:text-teal-300 border-teal-500/30' }
    case 'docker':
      return { label: 'Docker', cls: 'bg-sky-500/12 text-sky-700 dark:text-sky-300 border-sky-500/30' }
    case 'node':
      return { label: 'Node', cls: 'bg-lime-500/12 text-lime-700 dark:text-lime-300 border-lime-500/30' }
    case 'python':
      return { label: 'Python', cls: 'bg-yellow-500/12 text-yellow-700 dark:text-yellow-300 border-yellow-500/30' }
    case 'go':
      return { label: 'Go', cls: 'bg-cyan-500/12 text-cyan-700 dark:text-cyan-300 border-cyan-500/30' }
    default:
      return { label: appType || '其他', cls: 'bg-secondary text-secondary-foreground border-border' }
  }
}

export function fmtMemBytes(bytes: number | null | undefined): string {
  if (bytes == null || bytes <= 0) return '--'
  const mb = bytes / (1024 * 1024)
  if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`
  return `${Math.round(mb)} MB`
}

export function fmtUptime(sec: number | null | undefined): string {
  if (sec == null || sec <= 0) return '--'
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
    return { label: '未探测', dotCls: 'bg-muted-foreground/50', textCls: 'text-muted-foreground' }
  }
  switch (probe.processStatus) {
    case 'running':
      return {
        label: '运行中',
        dotCls: 'bg-[var(--status-success-fg)]',
        textCls: 'text-[var(--status-success-fg)]'
      }
    case 'stopped':
      return {
        label: '已停止',
        dotCls: 'bg-[var(--status-danger-fg)]',
        textCls: 'text-[var(--status-danger-fg)]'
      }
    case 'ambiguous':
      return {
        label: '多进程匹配',
        dotCls: 'bg-[var(--status-warning-fg)]',
        textCls: 'text-[var(--status-warning-fg)]'
      }
    case 'unreachable':
      return {
        label: '主机离线',
        dotCls: 'bg-[var(--status-danger-fg)]',
        textCls: 'text-[var(--status-danger-fg)]'
      }
    default:
      return {
        label: '状态未知',
        dotCls: 'bg-[var(--status-warning-fg)]',
        textCls: 'text-[var(--status-warning-fg)]'
      }
  }
}

export function healthStatusMeta(probe?: ServiceProbeResult): {
  label: string
  cls: string
} | null {
  if (!probe || probe.healthStatus === 'none') return null
  if (probe.healthStatus === 'healthy') {
    return {
      label: '健康 200',
      cls: 'border-[var(--status-success-border)] bg-[var(--status-success-bg)] text-[var(--status-success-fg)]'
    }
  }
  if (probe.healthStatus === 'unhealthy') {
    return {
      label: '健康异常',
      cls: 'border-[var(--status-danger-border)] bg-[var(--status-danger-bg)] text-[var(--status-danger-fg)]'
    }
  }
  return {
    label: '健康未知',
    cls: 'border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] text-[var(--status-warning-fg)]'
  }
}

export function resolveFrontendUrl(svc: MountedService, hostIp?: string): string {
  const explicit = (svc.frontendUrl || '').trim()
  if (explicit) return explicit
  if (svc.frontendPort > 0 && hostIp) {
    return `http://${hostIp}:${svc.frontendPort}`
  }
  return ''
}
