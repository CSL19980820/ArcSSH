let drawerPreloadPromise: Promise<typeof import('@/components/pi/PiAgentDrawer')> | null = null

/** 预热 AI 抽屉与扩展交互组件 chunk，消除首次打开等待感 */
export function preloadPiAgentDrawer() {
  if (!drawerPreloadPromise) {
    drawerPreloadPromise = import('@/components/pi/PiAgentDrawer')
  }
  return drawerPreloadPromise
}
