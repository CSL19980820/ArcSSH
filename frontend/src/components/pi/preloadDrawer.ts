// 模块加载本身会合并并发请求。悬停时预读失败，实际打开时仍可重试。
export function preloadPiAgentDrawer() {
  return import('@/components/pi/PiAgentDrawer')
}
