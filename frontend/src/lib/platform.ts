import { useEffect, useState } from 'react'

export type PlatformOS = 'windows' | 'macos' | 'linux' | 'android' | 'web'

export const MOBILE_BREAKPOINT_PX = 768

export interface AndroidNativeBridge {
  setSystemBarsTheme?: (mode: 'dark' | 'light') => void
  hapticTick?: () => void
  copyText?: (text: string) => void
  getPlatformInfo?: () => string
}

interface BridgeWindow {
  ArcSSHAndroid?: AndroidNativeBridge
  go?: {
    main?: {
      App?: Record<string, unknown>
    }
  }
}

interface NavigatorWithUAData extends Navigator {
  userAgentData?: {
    platform?: string
    mobile?: boolean
  }
}

let cachedPlatform: PlatformOS | null = null

function getAndroidBridge(): AndroidNativeBridge | undefined {
  if (typeof window === 'undefined') return undefined
  return (window as unknown as BridgeWindow).ArcSSHAndroid
}

/**
 * 判断当前是否挂载了 Android 原生壳 JSBridge（window.ArcSSHAndroid）。
 */
export function hasAndroidBridge(): boolean {
  return typeof getAndroidBridge() !== 'undefined'
}

/**
 * 探测当前运行平台：区分 windows / macos / linux / android / web。
 */
export function getPlatformOS(): PlatformOS {
  if (cachedPlatform) return cachedPlatform

  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return 'web'
  }

  if (hasAndroidBridge()) {
    cachedPlatform = 'android'
    return cachedPlatform
  }

  const nav = navigator as NavigatorWithUAData
  const ua = (nav.userAgent || '').toLowerCase()
  const rawPlatform = (nav.userAgentData?.platform || nav.platform || '').toLowerCase()

  if (ua.includes('android') || rawPlatform.includes('android')) {
    cachedPlatform = 'android'
  } else if (
    rawPlatform.includes('mac') ||
    (ua.includes('macintosh') && !ua.includes('iphone') && !ua.includes('ipad'))
  ) {
    cachedPlatform = 'macos'
  } else if (rawPlatform.includes('win') || ua.includes('windows')) {
    cachedPlatform = 'windows'
  } else if (rawPlatform.includes('linux') || ua.includes('linux') || ua.includes('x11')) {
    cachedPlatform = 'linux'
  } else {
    cachedPlatform = 'web'
  }

  return cachedPlatform
}

export function isMacOS(): boolean {
  return getPlatformOS() === 'macos'
}

export function isWindows(): boolean {
  return getPlatformOS() === 'windows'
}

export function isLinux(): boolean {
  return getPlatformOS() === 'linux'
}

/**
 * 判断当前是否运行于 Android 原生 App 壳或 Android WebView 环境。
 */
export function isAndroidApp(): boolean {
  if (hasAndroidBridge()) return true
  if (getPlatformOS() !== 'android') return false
  if (typeof navigator === 'undefined') return false
  const ua = (navigator.userAgent || '').toLowerCase()
  return ua.includes('; wv)') || ua.includes('android')
}

/**
 * 判断当前是否处于 Wails 桌面原生壳环境。
 */
export function isDesktopShell(): boolean {
  if (typeof window === 'undefined') return false
  return typeof (window as unknown as BridgeWindow).go?.main?.App !== 'undefined'
}

/**
 * 判断设备是否具备触控能力（兼容 Android / 平板 / 触控屏）。
 */
export function isTouchDevice(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false
  if (hasAndroidBridge()) return true
  if ('ontouchstart' in window || (navigator.maxTouchPoints ?? 0) > 0) return true
  try {
    return window.matchMedia('(pointer: coarse)').matches
  } catch {
    return false
  }
}

function queryMobileViewport(breakpoint: number): boolean {
  if (typeof window === 'undefined') return false
  if (typeof window.matchMedia === 'function') {
    return window.matchMedia(`(max-width: ${breakpoint - 1}px)`).matches
  }
  return window.innerWidth < breakpoint
}

/**
 * 响应式移动端窄屏视口钩子（默认 < 768px）。
 * 使用 matchMedia 订阅断点变化，避免窗口缩放期间高频重渲染。
 */
export function useIsMobileViewport(breakpoint = MOBILE_BREAKPOINT_PX): boolean {
  const [isMobile, setIsMobile] = useState<boolean>(() => queryMobileViewport(breakpoint))

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mql = window.matchMedia(`(max-width: ${breakpoint - 1}px)`)
    const update = () => setIsMobile(mql.matches)
    update()

    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', update)
      return () => mql.removeEventListener('change', update)
    }
    mql.addListener(update)
    return () => mql.removeListener(update)
  }, [breakpoint])

  return isMobile
}

/** 主修饰键展示文案：macOS 返回 '⌘'，其余返回 'Ctrl' */
export function modKeyLabel(platform: PlatformOS = getPlatformOS()): string {
  return platform === 'macos' ? '⌘' : 'Ctrl'
}

/** Alt / Option 修饰键展示文案：macOS 返回 '⌥'，其余返回 'Alt' */
export function altKeyLabel(platform: PlatformOS = getPlatformOS()): string {
  return platform === 'macos' ? '⌥' : 'Alt'
}

/** Shift 修饰键展示文案：macOS 返回 '⇧'，其余返回 'Shift' */
export function shiftKeyLabel(platform: PlatformOS = getPlatformOS()): string {
  return platform === 'macos' ? '⇧' : 'Shift'
}

/** 同步系统状态栏与导航栏深浅色调（Android 原生壳生效，其他平台静默忽略） */
export function syncNativeThemeBars(mode: 'dark' | 'light'): void {
  try {
    getAndroidBridge()?.setSystemBarsTheme?.(mode)
  } catch {
    // 忽略非原生桥或宿主异常
  }
}

/** 触发轻触觉震动反馈（优先调用 Android 原生桥，回退浏览器 Vibration API） */
export function triggerHapticTick(): void {
  try {
    const bridge = getAndroidBridge()
    if (bridge?.hapticTick) {
      bridge.hapticTick()
      return
    }
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function' && isTouchDevice()) {
      navigator.vibrate(10)
    }
  } catch {
    // 忽略不支持震动的环境
  }
}

/** 跨端复制文本：优先走标准剪贴板，必要时回退 Android 原生桥 */
export async function copyTextCrossPlatform(text: string): Promise<boolean> {
  if (!text) return false
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // 降级尝试原生桥
  }
  try {
    const bridge = getAndroidBridge()
    if (bridge?.copyText) {
      bridge.copyText(text)
      return true
    }
  } catch {
    // 忽略桥接异常
  }
  return false
}
