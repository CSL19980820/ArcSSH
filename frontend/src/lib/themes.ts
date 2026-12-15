import { useSyncExternalStore } from 'react'
import type { ITheme } from '@xterm/xterm'
import { syncNativeThemeBars } from './platform'
import {
  findTerminalThemePreset,
  terminalColorsToXtermTheme
} from './terminalThemes'
import type { AppPrefs, CustomTerminalTheme, ThemeMode } from '@/types/arcssh'

export type ThemeId =
  | 'obsidian'
  | 'tokyo-night'
  | 'catppuccin-mocha'
  | 'nord'
  | 'rose-pine'
  | 'gruvbox'
  | 'one-dark'
  | 'graphite'
  | 'catppuccin-latte'
  | 'paper-light'
  | 'github-light'
  | 'mist-slate'
  | 'warm-linen'
  | 'eye-care-green'
  | 'eye-care-warm'

export interface ArcThemeDefinition {
  id: ThemeId
  name: string
  subtitle: string
  mode: 'dark' | 'light'
  eyeCare?: boolean
  bgRgb: [number, number, number]
  previewColors: [string, string, string, string]
  cssVars: {
    '--surface-0': string
    '--surface-1': string
    '--surface-2': string
    '--surface-3': string
    '--foreground': string
    '--muted-foreground': string
    '--subtle-foreground': string
    '--primary': string
    '--primary-foreground': string
    '--brand': string
    '--brand-foreground': string
    '--destructive': string
    '--destructive-foreground': string
    '--terminal-bg': string
  }
  terminal: ITheme
}

export const ACCENT_PRESETS: Array<{ label: string; color: string }> = [
  { label: '跟随主题', color: '' },
  { label: '翡翠绿', color: '#10b981' },
  { label: '钴蓝', color: '#3b82f6' },
  { label: '靛青', color: '#6366f1' },
  { label: '青碧', color: '#14b8a6' },
  { label: '琥珀金', color: '#f59e0b' },
  { label: '绯红', color: '#ef4444' },
  { label: '丁香紫', color: '#a855f7' }
]

export const UI_FONT_PRESETS: Array<{ label: string; value: string }> = [
  {
    label: 'Inter（默认）',
    value:
      "'Noto Color Emoji Flags', 'Inter Variable', 'Inter', 'HarmonyOS Sans SC', 'MiSans', 'PingFang SC', 'Segoe UI Variable Text', 'Microsoft YaHei UI', 'Noto Sans SC', system-ui, sans-serif"
  },
  {
    label: 'MiSans / 思源黑体',
    value:
      "'Noto Color Emoji Flags', 'Inter Variable', 'MiSans', 'Noto Sans SC', -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Microsoft YaHei UI', sans-serif"
  },
  {
    label: '系统原生（Segoe UI / SF Pro）',
    value:
      "'Noto Color Emoji Flags', -apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Segoe UI Variable Text', 'Segoe UI', 'PingFang SC', 'Microsoft YaHei UI', sans-serif"
  }
]

export const MONO_FONT_PRESETS: Array<{ label: string; value: string }> = [
  {
    label: 'JetBrains Mono（默认）',
    value:
      "'JetBrains Mono Variable', 'JetBrains Mono', 'Cascadia Mono', 'Cascadia Code', 'SF Mono', Menlo, Consolas, 'Sarasa Mono SC', 'Sarasa Term SC', 'Noto Sans Mono CJK SC', 'Symbols Nerd Font Mono', monospace"
  },
  {
    label: 'Cascadia Mono + SF Mono',
    value:
      "'Cascadia Mono', 'SF Mono', 'JetBrains Mono', Menlo, Consolas, 'Sarasa Mono SC', 'Noto Sans Mono CJK SC', 'Symbols Nerd Font Mono', monospace"
  },
  {
    label: 'SF Mono / Menlo',
    value:
      "'SF Mono', Menlo, Monaco, 'Roboto Mono', Consolas, 'Sarasa Mono SC', 'Symbols Nerd Font Mono', 'DejaVu Sans Mono', monospace"
  },
  {
    label: 'Consolas',
    value:
      "Consolas, 'Cascadia Mono', 'SF Mono', Menlo, 'Sarasa Mono SC', 'Symbols Nerd Font Mono', 'DejaVu Sans Mono', monospace"
  },
  {
    label: 'Sarasa Term SC (更纱黑体)',
    value:
      "'Sarasa Term SC', 'Sarasa Mono SC', 'JetBrains Mono', 'Cascadia Mono', 'SF Mono', Menlo, Consolas, 'Symbols Nerd Font Mono', monospace"
  }
]

/** 比例中文字体黑名单：在终端等宽网格中会导致中英 2:1 错位，必须拦截剔除 */
const PROPORTIONAL_CJK_FONT_RE =
  /^(?:microsoft\s+yahei(?:\s+ui)?|pingfang\s+sc|pingfang\s+tc|pingfang\s+hk|simsun|nsimsun|simhei|kaiti|fangsong|hiragino\s+sans\s+gb|harmonyos\s+sans(?:\s+sc)?|misans|noto\s+sans\s+(?:sc|tc|cjk\s+sc)|segoe\s+ui(?:\s+variable.*)?|system-ui|sans-serif|-apple-system|blinkmacsystemfont|arial|helvetica)$/i

const TERMINAL_CJK_MONO_FALLBACKS = [
  "'Sarasa Mono SC'",
  "'Sarasa Term SC'",
  "'Noto Sans Mono CJK SC'",
  "'Source Han Mono SC'"
]

/**
 * 编排终端等宽字体栈：
 * 1. 自动过滤比例中文字体防止网格错位；
 * 2. 注入内置 JetBrains Mono 拉丁兜底 + CJK 等宽回退 + 内置 Symbols Nerd Font Mono 零乱码图标栈。
 */
export function composeTerminalFontStack(rawFontFamily?: string): string {
  const raw = rawFontFamily?.trim()
  const source = raw || MONO_FONT_PRESETS[0].value
  const tokens = source
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)

  const cleaned: string[] = []
  const seen = new Set<string>()
  const pushUnique = (token: string) => {
    const bare = token.replace(/^['"]|['"]$/g, '').trim().toLowerCase()
    if (!bare || seen.has(bare)) return
    seen.add(bare)
    cleaned.push(token)
  }

  for (const token of tokens) {
    const bare = token.replace(/^['"]|['"]$/g, '').trim()
    if (!bare) continue
    if (bare.toLowerCase() === 'monospace') continue
    if (PROPORTIONAL_CJK_FONT_RE.test(bare)) continue
    pushUnique(token)
  }

  if (cleaned.length === 0) {
    pushUnique("'JetBrains Mono Variable'")
    pushUnique("'JetBrains Mono'")
  } else if (!seen.has('jetbrains mono variable') && !seen.has('jetbrains mono')) {
    pushUnique("'JetBrains Mono Variable'")
  }

  for (const cjk of TERMINAL_CJK_MONO_FALLBACKS) {
    pushUnique(cjk)
  }
  pushUnique("'Symbols Nerd Font Mono'")
  cleaned.push('monospace')
  return cleaned.join(', ')
}

/** 保障界面字体栈前置内置国旗 Emoji 字体（严格限定 unicode-range，根治 Windows 国旗变字母） */
export function composeUiFontStack(rawFontFamily?: string): string {
  const trimmed = rawFontFamily?.trim()
  const base =
    trimmed && !LEGACY_DEFAULT_UI_FONTS.has(trimmed) ? trimmed : UI_FONT_PRESETS[0].value
  if (/noto color emoji flags/i.test(base)) return base
  return `'Noto Color Emoji Flags', ${base}`
}

export const ARC_THEMES: ArcThemeDefinition[] = [
  {
    id: 'obsidian',
    name: '曜石石墨',
    subtitle: '冷静中性深石墨暗色',
    mode: 'dark',
    bgRgb: [23, 25, 30],
    previewColors: ['#1d2026', '#17191e', '#3b82f6', '#eceef2'],
    cssVars: {
      '--surface-0': '#111317',
      '--surface-1': '#17191e',
      '--surface-2': '#1d2026',
      '--surface-3': '#252932',
      '--foreground': '#eceef2',
      '--muted-foreground': '#adb3bf',
      '--subtle-foreground': '#7f8694',
      '--primary': '#3b82f6',
      '--primary-foreground': '#ffffff',
      '--brand': '#3b82f6',
      '--brand-foreground': '#ffffff',
      '--destructive': '#e5535e',
      '--destructive-foreground': '#ffffff',
      '--terminal-bg': '#15171c'
    },
    terminal: {
      background: '#15171c',
      foreground: '#e8e8ec',
      cursor: '#e8e8ec',
      cursorAccent: '#15171c',
      selectionBackground: 'rgba(96, 165, 250, 0.24)',
      overviewRulerBorder: '#15171c',
      black: '#23242a',
      red: '#f2747e',
      green: '#4ade80',
      yellow: '#f5c156',
      blue: '#60a5fa',
      magenta: '#c084fc',
      cyan: '#38bdf8',
      white: '#d4d4d8',
      brightBlack: '#686b76',
      brightRed: '#fb8c95',
      brightGreen: '#6ee7b7',
      brightYellow: '#fcd34d',
      brightBlue: '#93c5fd',
      brightMagenta: '#d8b4fe',
      brightCyan: '#7dd3fc',
      brightWhite: '#fafafa'
    }
  },
  {
    id: 'tokyo-night',
    name: 'Tokyo Night',
    subtitle: '深邃夜蓝与霓虹青蓝',
    mode: 'dark',
    bgRgb: [22, 22, 30],
    previewColors: ['#1a1b26', '#16161e', '#7aa2f7', '#c0caf5'],
    cssVars: {
      '--surface-0': '#121319',
      '--surface-1': '#16161e',
      '--surface-2': '#1a1b26',
      '--surface-3': '#222435',
      '--foreground': '#c0caf5',
      '--muted-foreground': '#9aa5ce',
      '--subtle-foreground': '#626a92',
      '--primary': '#7aa2f7',
      '--primary-foreground': '#11131c',
      '--brand': '#7aa2f7',
      '--brand-foreground': '#11131c',
      '--destructive': '#f7768e',
      '--destructive-foreground': '#1a1b26',
      '--terminal-bg': '#14151e'
    },
    terminal: {
      background: '#14151e',
      foreground: '#c0caf5',
      cursor: '#7aa2f7',
      cursorAccent: '#14151e',
      selectionBackground: 'rgba(122, 162, 247, 0.28)',
      black: '#15161e',
      red: '#f7768e',
      green: '#9ece6a',
      yellow: '#e0af68',
      blue: '#7aa2f7',
      magenta: '#bb9af7',
      cyan: '#7dcfff',
      white: '#a9b1d6',
      brightBlack: '#565f89',
      brightRed: '#ff899d',
      brightGreen: '#b9f27c',
      brightYellow: '#ff9e64',
      brightBlue: '#89ddff',
      brightMagenta: '#c099ff',
      brightCyan: '#73daca',
      brightWhite: '#c0caf5'
    }
  },
  {
    id: 'catppuccin-mocha',
    name: 'Catppuccin Mocha',
    subtitle: '温润柔和的低眩光深紫褐',
    mode: 'dark',
    bgRgb: [24, 24, 37],
    previewColors: ['#1e1e2e', '#181825', '#89b4fa', '#cdd6f4'],
    cssVars: {
      '--surface-0': '#11111b',
      '--surface-1': '#181825',
      '--surface-2': '#1e1e2e',
      '--surface-3': '#27273a',
      '--foreground': '#cdd6f4',
      '--muted-foreground': '#a6adc8',
      '--subtle-foreground': '#7f849c',
      '--primary': '#89b4fa',
      '--primary-foreground': '#11111b',
      '--brand': '#89b4fa',
      '--brand-foreground': '#11111b',
      '--destructive': '#f38ba8',
      '--destructive-foreground': '#181825',
      '--terminal-bg': '#161622'
    },
    terminal: {
      background: '#161622',
      foreground: '#cdd6f4',
      cursor: '#f5e0dc',
      cursorAccent: '#161622',
      selectionBackground: 'rgba(203, 166, 247, 0.25)',
      black: '#45475a',
      red: '#f38ba8',
      green: '#a6e3a1',
      yellow: '#f9e2af',
      blue: '#89b4fa',
      magenta: '#f5c2e7',
      cyan: '#94e2d5',
      white: '#bac2de',
      brightBlack: '#6c7086',
      brightRed: '#f38ba8',
      brightGreen: '#a6e3a1',
      brightYellow: '#f9e2af',
      brightBlue: '#89b4fa',
      brightMagenta: '#f5c2e7',
      brightCyan: '#94e2d5',
      brightWhite: '#cdd6f4'
    }
  },
  {
    id: 'nord',
    name: 'Nord Polar',
    subtitle: '冷峻克制的北欧极地冰蓝',
    mode: 'dark',
    bgRgb: [32, 36, 45],
    previewColors: ['#242933', '#20242d', '#88c0d0', '#eceff4'],
    cssVars: {
      '--surface-0': '#1b1f27',
      '--surface-1': '#20242d',
      '--surface-2': '#242933',
      '--surface-3': '#2e3440',
      '--foreground': '#eceff4',
      '--muted-foreground': '#b4bccb',
      '--subtle-foreground': '#7b8496',
      '--primary': '#88c0d0',
      '--primary-foreground': '#1b2029',
      '--brand': '#88c0d0',
      '--brand-foreground': '#1b2029',
      '--destructive': '#bf616a',
      '--destructive-foreground': '#ffffff',
      '--terminal-bg': '#1b2029'
    },
    terminal: {
      background: '#1b2029',
      foreground: '#eceff4',
      cursor: '#88c0d0',
      cursorAccent: '#1b2029',
      selectionBackground: 'rgba(136, 192, 208, 0.25)',
      black: '#3b4252',
      red: '#bf616a',
      green: '#a3be8c',
      yellow: '#ebcb8b',
      blue: '#81a1c1',
      magenta: '#b48ead',
      cyan: '#88c0d0',
      white: '#e5e9f0',
      brightBlack: '#616e88',
      brightRed: '#d08770',
      brightGreen: '#a3be8c',
      brightYellow: '#ebcb8b',
      brightBlue: '#81a1c1',
      brightMagenta: '#b48ead',
      brightCyan: '#8fbcbb',
      brightWhite: '#eceff4'
    }
  },
  {
    id: 'rose-pine',
    name: 'Rosé Pine',
    subtitle: '优雅温和的暮色松韵',
    mode: 'dark',
    bgRgb: [21, 19, 31],
    previewColors: ['#191724', '#15131f', '#ebbcba', '#e0def4'],
    cssVars: {
      '--surface-0': '#110f1a',
      '--surface-1': '#15131f',
      '--surface-2': '#191724',
      '--surface-3': '#211f30',
      '--foreground': '#e0def4',
      '--muted-foreground': '#a8a4c4',
      '--subtle-foreground': '#6e6a86',
      '--primary': '#ebbcba',
      '--primary-foreground': '#191724',
      '--brand': '#ebbcba',
      '--brand-foreground': '#191724',
      '--destructive': '#eb6f92',
      '--destructive-foreground': '#191724',
      '--terminal-bg': '#14121f'
    },
    terminal: {
      background: '#14121f',
      foreground: '#e0def4',
      cursor: '#ebbcba',
      cursorAccent: '#14121f',
      selectionBackground: 'rgba(235, 188, 186, 0.26)',
      black: '#26233a',
      red: '#eb6f92',
      green: '#9ccfd8',
      yellow: '#f6c177',
      blue: '#31748f',
      magenta: '#c4a7e7',
      cyan: '#ebbcba',
      white: '#e0def4',
      brightBlack: '#6e6a86',
      brightRed: '#eb6f92',
      brightGreen: '#9ccfd8',
      brightYellow: '#f6c177',
      brightBlue: '#569fba',
      brightMagenta: '#c4a7e7',
      brightCyan: '#ebbcba',
      brightWhite: '#ffffff'
    }
  },
  {
    id: 'gruvbox',
    name: 'Gruvbox Dark',
    subtitle: '复古温暖的琥珀护眼色调',
    mode: 'dark',
    bgRgb: [24, 25, 26],
    previewColors: ['#1d2021', '#18191a', '#fabd2f', '#ebdbb2'],
    cssVars: {
      '--surface-0': '#141617',
      '--surface-1': '#18191a',
      '--surface-2': '#1d2021',
      '--surface-3': '#282828',
      '--foreground': '#ebdbb2',
      '--muted-foreground': '#bdae93',
      '--subtle-foreground': '#7c6f64',
      '--primary': '#fabd2f',
      '--primary-foreground': '#1d2021',
      '--brand': '#fabd2f',
      '--brand-foreground': '#1d2021',
      '--destructive': '#fb4934',
      '--destructive-foreground': '#1d2021',
      '--terminal-bg': '#181a1b'
    },
    terminal: {
      background: '#181a1b',
      foreground: '#ebdbb2',
      cursor: '#fabd2f',
      cursorAccent: '#181a1b',
      selectionBackground: 'rgba(250, 189, 47, 0.25)',
      black: '#282828',
      red: '#cc241d',
      green: '#98971a',
      yellow: '#d79921',
      blue: '#458588',
      magenta: '#b16286',
      cyan: '#689d6a',
      white: '#a89984',
      brightBlack: '#7c6f64',
      brightRed: '#fb4934',
      brightGreen: '#b8bb26',
      brightYellow: '#fabd2f',
      brightBlue: '#83a598',
      brightMagenta: '#d3869b',
      brightCyan: '#8ec07c',
      brightWhite: '#fbf1c7'
    }
  },
  {
    id: 'one-dark',
    name: 'One Dark Pro',
    subtitle: '清晰明快的经典开发者配色',
    mode: 'dark',
    bgRgb: [26, 29, 35],
    previewColors: ['#1e222a', '#1a1d23', '#61afef', '#dce0e8'],
    cssVars: {
      '--surface-0': '#15181e',
      '--surface-1': '#1a1d23',
      '--surface-2': '#1e222a',
      '--surface-3': '#272c35',
      '--foreground': '#dce0e8',
      '--muted-foreground': '#9ba2b2',
      '--subtle-foreground': '#636b7b',
      '--primary': '#61afef',
      '--primary-foreground': '#0e141c',
      '--brand': '#61afef',
      '--brand-foreground': '#0e141c',
      '--destructive': '#e06c75',
      '--destructive-foreground': '#1e222a',
      '--terminal-bg': '#171a21'
    },
    terminal: {
      background: '#171a21',
      foreground: '#abb2bf',
      cursor: '#61afef',
      cursorAccent: '#171a21',
      selectionBackground: 'rgba(97, 175, 239, 0.25)',
      black: '#282c34',
      red: '#e06c75',
      green: '#98c379',
      yellow: '#e5c07b',
      blue: '#61afef',
      magenta: '#c678dd',
      cyan: '#56b6c2',
      white: '#abb2bf',
      brightBlack: '#5c6370',
      brightRed: '#e06c75',
      brightGreen: '#98c379',
      brightYellow: '#e5c07b',
      brightBlue: '#61afef',
      brightMagenta: '#c678dd',
      brightCyan: '#56b6c2',
      brightWhite: '#ffffff'
    }
  },
  {
    id: 'graphite',
    name: 'Linear Graphite',
    subtitle: '纯粹中性的冷静极简灰黑',
    mode: 'dark',
    bgRgb: [13, 13, 16],
    previewColors: ['#111114', '#0d0d10', '#38bdf8', '#f4f4f5'],
    cssVars: {
      '--surface-0': '#09090b',
      '--surface-1': '#0d0d10',
      '--surface-2': '#111114',
      '--surface-3': '#19191d',
      '--foreground': '#f4f4f5',
      '--muted-foreground': '#a1a1aa',
      '--subtle-foreground': '#6b6b75',
      '--primary': '#38bdf8',
      '--primary-foreground': '#082f49',
      '--brand': '#38bdf8',
      '--brand-foreground': '#082f49',
      '--destructive': '#f43f5e',
      '--destructive-foreground': '#ffffff',
      '--terminal-bg': '#0b0b0e'
    },
    terminal: {
      background: '#0b0b0e',
      foreground: '#e4e4e7',
      cursor: '#38bdf8',
      cursorAccent: '#0b0b0e',
      selectionBackground: 'rgba(56, 189, 248, 0.25)',
      black: '#18181b',
      red: '#f43f5e',
      green: '#4ade80',
      yellow: '#facc15',
      blue: '#60a5fa',
      magenta: '#c084fc',
      cyan: '#22d3ee',
      white: '#d4d4d8',
      brightBlack: '#71717a',
      brightRed: '#fb7185',
      brightGreen: '#86efac',
      brightYellow: '#fde047',
      brightBlue: '#93c5fd',
      brightMagenta: '#d8b4fe',
      brightCyan: '#67e8f9',
      brightWhite: '#ffffff'
    }
  },
  {
    id: 'catppuccin-latte',
    name: 'Catppuccin Latte',
    subtitle: '柔和米灰浅色',
    mode: 'light',
    bgRgb: [230, 233, 239],
    previewColors: ['#eff1f5', '#e6e9ef', '#1e66f5', '#3c3f57'],
    cssVars: {
      '--surface-0': '#dce0e8',
      '--surface-1': '#e6e9ef',
      '--surface-2': '#eff1f5',
      '--surface-3': '#fbfcfd',
      '--foreground': '#3c3f57',
      '--muted-foreground': '#5c5f77',
      '--subtle-foreground': '#8c8fa1',
      '--primary': '#1e66f5',
      '--primary-foreground': '#ffffff',
      '--brand': '#1e66f5',
      '--brand-foreground': '#ffffff',
      '--destructive': '#d20f39',
      '--destructive-foreground': '#ffffff',
      '--terminal-bg': '#f6f7fb'
    },
    terminal: {
      background: '#f6f7fb',
      foreground: '#3c3f57',
      cursor: '#1e66f5',
      cursorAccent: '#f6f7fb',
      selectionBackground: 'rgba(30, 102, 245, 0.18)',
      black: '#4c4f69',
      red: '#d20f39',
      green: '#40a02b',
      yellow: '#df8e1d',
      blue: '#1e66f5',
      magenta: '#8839ef',
      cyan: '#179299',
      white: '#bcc0cc',
      brightBlack: '#6c6f85',
      brightRed: '#d20f39',
      brightGreen: '#40a02b',
      brightYellow: '#df8e1d',
      brightBlue: '#1e66f5',
      brightMagenta: '#ea76cb',
      brightCyan: '#04a5e5',
      brightWhite: '#3c3f57'
    }
  },
  {
    id: 'paper-light',
    name: '静白文档',
    subtitle: '洁净中性灰白工作台',
    mode: 'light',
    bgRgb: [244, 245, 247],
    previewColors: ['#fafafa', '#f4f5f7', '#2f66e8', '#0d8a80'],
    cssVars: {
      '--surface-0': '#ebedf0',
      '--surface-1': '#f4f5f7',
      '--surface-2': '#fafafa',
      '--surface-3': '#ffffff',
      '--foreground': '#18191c',
      '--muted-foreground': '#555963',
      '--subtle-foreground': '#808490',
      '--primary': '#2f66e8',
      '--primary-foreground': '#ffffff',
      '--brand': '#2f66e8',
      '--brand-foreground': '#ffffff',
      '--destructive': '#dc2626',
      '--destructive-foreground': '#ffffff',
      '--terminal-bg': '#fcfcfd'
    },
    terminal: {
      background: '#fcfcfd',
      foreground: '#1e222a',
      cursor: '#2f66e8',
      cursorAccent: '#fcfcfd',
      selectionBackground: 'rgba(47, 102, 232, 0.16)',
      overviewRulerBorder: '#fcfcfd',
      black: '#1e222a',
      red: '#cf3442',
      green: '#167d53',
      yellow: '#b4620a',
      blue: '#2962d9',
      magenta: '#7c45d4',
      cyan: '#0d8588',
      white: '#cbd5e1',
      brightBlack: '#64748b',
      brightRed: '#e04855',
      brightGreen: '#1e9665',
      brightYellow: '#c97214',
      brightBlue: '#3f76ec',
      brightMagenta: '#935de8',
      brightCyan: '#0e9ea2',
      brightWhite: '#0f172a'
    }
  },
  {
    id: 'github-light',
    name: 'GitHub 亮白',
    subtitle: '极简清爽纯白浅色',
    mode: 'light',
    bgRgb: [243, 244, 246],
    previewColors: ['#ffffff', '#f3f4f6', '#0969da', '#1f2328'],
    cssVars: {
      '--surface-0': '#eaecef',
      '--surface-1': '#f3f4f6',
      '--surface-2': '#f9fafb',
      '--surface-3': '#ffffff',
      '--foreground': '#1f2328',
      '--muted-foreground': '#59636e',
      '--subtle-foreground': '#656d76',
      '--primary': '#0969da',
      '--primary-foreground': '#ffffff',
      '--brand': '#0969da',
      '--brand-foreground': '#ffffff',
      '--destructive': '#cf222e',
      '--destructive-foreground': '#ffffff',
      '--terminal-bg': '#ffffff'
    },
    terminal: {
      background: '#ffffff',
      foreground: '#1f2328',
      cursor: '#1f2328',
      cursorAccent: '#ffffff',
      selectionBackground: 'rgba(15, 23, 42, 0.12)',
      overviewRulerBorder: '#ffffff',
      black: '#24292f',
      red: '#c2414b',
      green: '#2f7d4c',
      yellow: '#9a6700',
      blue: '#2c6aa0',
      magenta: '#7c4da8',
      cyan: '#1f7a85',
      white: '#6e7781',
      brightBlack: '#57606a',
      brightRed: '#a40e26',
      brightGreen: '#3b915b',
      brightYellow: '#b87a24',
      brightBlue: '#3b82c4',
      brightMagenta: '#9463c2',
      brightCyan: '#28909c',
      brightWhite: '#1f2328'
    }
  },
  {
    id: 'mist-slate',
    name: '晴雾瓷青',
    subtitle: '清透淡青灰与松石青点缀',
    mode: 'light',
    bgRgb: [233, 241, 243],
    previewColors: ['#f6fafb', '#e9f1f3', '#0f766e', '#2563eb'],
    cssVars: {
      '--surface-0': '#dfe9ec',
      '--surface-1': '#e9f1f3',
      '--surface-2': '#f3f8f9',
      '--surface-3': '#ffffff',
      '--foreground': '#1b2b30',
      '--muted-foreground': '#4c6268',
      '--subtle-foreground': '#748b91',
      '--primary': '#0f766e',
      '--primary-foreground': '#ffffff',
      '--brand': '#0f766e',
      '--brand-foreground': '#ffffff',
      '--destructive': '#cc3b47',
      '--destructive-foreground': '#ffffff',
      '--terminal-bg': '#f6fafb'
    },
    terminal: {
      background: '#f6fafb',
      foreground: '#1b2b30',
      cursor: '#0f766e',
      cursorAccent: '#f6fafb',
      selectionBackground: 'rgba(15, 118, 110, 0.16)',
      overviewRulerBorder: '#f6fafb',
      black: '#1b2b30',
      red: '#c83e4b',
      green: '#167c5c',
      yellow: '#b06b12',
      blue: '#2563eb',
      magenta: '#7e4dc9',
      cyan: '#0d7c86',
      white: '#cbd8dc',
      brightBlack: '#607880',
      brightRed: '#dc4e5b',
      brightGreen: '#1e946f',
      brightYellow: '#c67d1b',
      brightBlue: '#3b76f6',
      brightMagenta: '#9362de',
      brightCyan: '#14939e',
      brightWhite: '#0f1d21'
    }
  },
  {
    id: 'warm-linen',
    name: '晨光暖瓷',
    subtitle: '温润象牙纸感与靛蓝点缀',
    mode: 'light',
    bgRgb: [241, 237, 229],
    previewColors: ['#fbf9f4', '#f1ede5', '#3b5bdb', '#0f766e'],
    cssVars: {
      '--surface-0': '#e8e3da',
      '--surface-1': '#f1ede5',
      '--surface-2': '#f8f5ef',
      '--surface-3': '#fffefb',
      '--foreground': '#26231f',
      '--muted-foreground': '#5c554c',
      '--subtle-foreground': '#857c70',
      '--primary': '#3b5bdb',
      '--primary-foreground': '#ffffff',
      '--brand': '#3b5bdb',
      '--brand-foreground': '#ffffff',
      '--destructive': '#cb3d45',
      '--destructive-foreground': '#ffffff',
      '--terminal-bg': '#fbf9f4'
    },
    terminal: {
      background: '#fbf9f4',
      foreground: '#26231f',
      cursor: '#3b5bdb',
      cursorAccent: '#fbf9f4',
      selectionBackground: 'rgba(59, 91, 219, 0.15)',
      overviewRulerBorder: '#fbf9f4',
      black: '#26231f',
      red: '#c53c45',
      green: '#1e7856',
      yellow: '#a86414',
      blue: '#3656ce',
      magenta: '#7c4ab8',
      cyan: '#0f7676',
      white: '#d5cfc4',
      brightBlack: '#6e665b',
      brightRed: '#d94c55',
      brightGreen: '#278f68',
      brightYellow: '#be751e',
      brightBlue: '#4b6ce6',
      brightMagenta: '#915ecd',
      brightCyan: '#158c8c',
      brightWhite: '#171512'
    }
  },
  {
    id: 'eye-care-green',
    name: '豆沙护眼绿',
    subtitle: '柔和低对比 · 长时阅读与运维',
    mode: 'light',
    eyeCare: true,
    bgRgb: [227, 238, 229],
    previewColors: ['#f3f8f4', '#e3eee5', '#2a7d5f', '#1f2e24'],
    cssVars: {
      '--surface-0': '#dce8de',
      '--surface-1': '#e3eee5',
      '--surface-2': '#eaf3ec',
      '--surface-3': '#f3f8f4',
      '--foreground': '#1f2e24',
      '--muted-foreground': '#485c4f',
      '--subtle-foreground': '#6c8073',
      '--primary': '#2a7d5f',
      '--primary-foreground': '#f7fbf8',
      '--brand': '#2a7d5f',
      '--brand-foreground': '#f7fbf8',
      '--destructive': '#b45348',
      '--destructive-foreground': '#faf7f0',
      '--terminal-bg': '#eff6f0'
    },
    terminal: {
      background: '#eff6f0',
      foreground: '#1f2e24',
      cursor: '#2a7d5f',
      cursorAccent: '#eff6f0',
      selectionBackground: 'rgba(42, 125, 95, 0.18)',
      overviewRulerBorder: '#eff6f0',
      black: '#24352a',
      red: '#b84a48',
      green: '#2a7d5f',
      yellow: '#9c7322',
      blue: '#366f8a',
      magenta: '#7c5b91',
      cyan: '#297a76',
      white: '#55695c',
      brightBlack: '#4a5e51',
      brightRed: '#a13c3a',
      brightGreen: '#216b50',
      brightYellow: '#866118',
      brightBlue: '#2c5e78',
      brightMagenta: '#6a4b80',
      brightCyan: '#216764',
      brightWhite: '#74897c'
    }
  },
  {
    id: 'eye-care-warm',
    name: '暖杏羊皮纸',
    subtitle: '去蓝光暖调 · 舒适护眼纸感',
    mode: 'light',
    eyeCare: true,
    bgRgb: [239, 232, 213],
    previewColors: ['#faf6ec', '#efe8d5', '#2f745c', '#2e2820'],
    cssVars: {
      '--surface-0': '#e7dfc9',
      '--surface-1': '#efe8d5',
      '--surface-2': '#f5f0e1',
      '--surface-3': '#faf6ec',
      '--foreground': '#2e2820',
      '--muted-foreground': '#5e5446',
      '--subtle-foreground': '#857867',
      '--primary': '#2f745c',
      '--primary-foreground': '#fcfaf4',
      '--brand': '#2f745c',
      '--brand-foreground': '#fcfaf4',
      '--destructive': '#b55246',
      '--destructive-foreground': '#fcfaf4',
      '--terminal-bg': '#f7f2e5'
    },
    terminal: {
      background: '#f7f2e5',
      foreground: '#2e2820',
      cursor: '#2f745c',
      cursorAccent: '#f7f2e5',
      selectionBackground: 'rgba(47, 116, 92, 0.17)',
      overviewRulerBorder: '#f7f2e5',
      black: '#3a3228',
      red: '#b55246',
      green: '#3b7352',
      yellow: '#996a1f',
      blue: '#3d698c',
      magenta: '#7f5785',
      cyan: '#2f7570',
      white: '#6b6052',
      brightBlack: '#5c5143',
      brightRed: '#9e4237',
      brightGreen: '#2f6143',
      brightYellow: '#835814',
      brightBlue: '#315878',
      brightMagenta: '#6c4772',
      brightCyan: '#25625d',
      brightWhite: '#877a6a'
    }
  }
]

export function getThemeDefinition(themeId?: string): ArcThemeDefinition {
  return ARC_THEMES.find((t) => t.id === themeId) ?? ARC_THEMES[0]
}

function parseHexColor(hex: string): [number, number, number] | null {
  const clean = hex.trim().replace(/^#/, '')
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return null
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16)
  ]
}

// Compute readable foreground contrast against an arbitrary custom hex accent color using WCAG contrast ratio.
export function contrastingTextColor(hex: string): string {
  const rgb = parseHexColor(hex)
  if (!rgb) return '#ffffff'
  const toLinear = (c: number) => {
    const s = c / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  const L = 0.2126 * toLinear(rgb[0]) + 0.7152 * toLinear(rgb[1]) + 0.0722 * toLinear(rgb[2])
  const whiteRatio = 1.05 / (L + 0.05)
  const darkRatio = (L + 0.05) / 0.053
  return whiteRatio >= darkRatio ? '#ffffff' : '#09090b'
}

export function getSystemPreferredMode(): 'dark' | 'light' {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return 'dark'
  }
  if (window.matchMedia('(prefers-color-scheme: light)').matches) return 'light'
  if (window.matchMedia('(prefers-color-scheme: dark)').matches) return 'dark'
  return 'dark'
}

export function subscribeSystemColorScheme(onChange: (mode: 'dark' | 'light') => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return () => {}
  }
  const mq = window.matchMedia('(prefers-color-scheme: light)')
  const handler = (ev: MediaQueryListEvent) => onChange(ev.matches ? 'light' : 'dark')
  if (typeof mq.addEventListener === 'function') {
    mq.addEventListener('change', handler)
    return () => mq.removeEventListener('change', handler)
  }
  mq.addListener(handler)
  return () => mq.removeListener(handler)
}

const subscribeSystemColorSchemeStore = (onStoreChange: () => void): (() => void) =>
  subscribeSystemColorScheme(() => onStoreChange())

const getSystemColorSchemeServerSnapshot = (): 'dark' | 'light' => 'dark'

/**
 * 响应式读取系统深浅色偏好，操作系统外观变更时自动触发重渲染。
 */
export function useSystemColorScheme(): 'dark' | 'light' {
  return useSyncExternalStore(
    subscribeSystemColorSchemeStore,
    getSystemPreferredMode,
    getSystemColorSchemeServerSnapshot
  )
}

/**
 * 响应式解析当前生效的壳体主题定义：跟随系统时也能在系统明暗变化后即时刷新组件状态。
 */
export function useEffectiveShellTheme(
  prefs: Pick<AppPrefs, 'theme'> &
    Partial<Pick<AppPrefs, 'themeMode' | 'darkTheme' | 'lightTheme' | 'eyeCareTheme'>>
): ArcThemeDefinition {
  const sysMode = useSystemColorScheme()
  return resolveEffectiveShellTheme(prefs, sysMode)
}

/**
 * 计算用户点击某款壳体主题后应当写入配置的补丁：
 * - 点击护眼主题：切换至 eye-care 并记住护眼槽位；
 * - 处于跟随系统模式时：若所选主题与当前系统生效明暗一致，保持跟随系统并实时更新对应槽位；
 *   若所选主题与当前生效明暗相反（例如系统浅色时主动点选深色主题），则退出跟随系统并立即切至目标明暗。
 */
export function buildShellThemeSelectionPatch(
  prefs: Pick<AppPrefs, 'theme'> &
    Partial<Pick<AppPrefs, 'themeMode' | 'darkTheme' | 'lightTheme' | 'eyeCareTheme'>>,
  theme: Pick<ArcThemeDefinition, 'id' | 'mode' | 'eyeCare'>,
  systemModeOverride?: 'dark' | 'light'
): Partial<AppPrefs> {
  if (theme.eyeCare) {
    return {
      theme: theme.id,
      themeMode: 'eye-care',
      eyeCareTheme: theme.id
    }
  }
  const slotPatch: Partial<AppPrefs> =
    theme.mode === 'dark' ? { darkTheme: theme.id } : { lightTheme: theme.id }
  const currentMode = resolveEffectiveShellTheme(prefs, systemModeOverride).mode
  if (prefs.themeMode === 'system' && theme.mode === currentMode) {
    return {
      theme: theme.id,
      themeMode: 'system',
      ...slotPatch
    }
  }
  return {
    theme: theme.id,
    themeMode: theme.mode,
    ...slotPatch
  }
}

/**
 * 解析当前生效的壳体主题定义：支持 dark / light / eye-care / system 四态及系统昼夜切换
 */
export function resolveEffectiveShellTheme(
  prefs: Pick<AppPrefs, 'theme'> &
    Partial<Pick<AppPrefs, 'themeMode' | 'darkTheme' | 'lightTheme' | 'eyeCareTheme'>>,
  systemModeOverride?: 'dark' | 'light'
): ArcThemeDefinition {
  const mode: ThemeMode | undefined = prefs.themeMode
  const fallbackDef = getThemeDefinition(prefs.theme)

  const pickNonEyeCareLight = (candidateId?: string): ArcThemeDefinition => {
    const picked = candidateId ? getThemeDefinition(candidateId) : undefined
    if (picked && picked.id === candidateId && picked.mode === 'light' && !picked.eyeCare) {
      return picked
    }
    return ARC_THEMES.find((t) => t.mode === 'light' && !t.eyeCare) ?? fallbackDef
  }

  if (mode === 'eye-care') {
    const picked = prefs.eyeCareTheme ? getThemeDefinition(prefs.eyeCareTheme) : undefined
    if (picked && picked.id === prefs.eyeCareTheme && picked.eyeCare) return picked
    if (fallbackDef.eyeCare) return fallbackDef
    return ARC_THEMES.find((t) => t.eyeCare) ?? fallbackDef
  }

  if (mode === 'system') {
    const sysMode = systemModeOverride ?? getSystemPreferredMode()
    if (sysMode === 'light') {
      const targetId =
        prefs.lightTheme || (fallbackDef.mode === 'light' && !fallbackDef.eyeCare ? fallbackDef.id : 'paper-light')
      return pickNonEyeCareLight(targetId)
    }
    const targetId = prefs.darkTheme || (fallbackDef.mode === 'dark' ? fallbackDef.id : 'obsidian')
    const picked = getThemeDefinition(targetId)
    if (picked.mode === sysMode) return picked
    return ARC_THEMES.find((t) => t.mode === sysMode) ?? fallbackDef
  }

  if (mode === 'light') {
    if (fallbackDef.mode === 'light' && !fallbackDef.eyeCare) return fallbackDef
    return pickNonEyeCareLight(prefs.lightTheme || 'paper-light')
  }

  if (mode === 'dark') {
    if (fallbackDef.mode === 'dark') return fallbackDef
    const picked = getThemeDefinition(prefs.darkTheme || 'obsidian')
    return picked.mode === 'dark' ? picked : ARC_THEMES.find((t) => t.mode === 'dark') ?? fallbackDef
  }

  return fallbackDef
}

export function resolveEffectiveTerminalTheme(
  prefs: Pick<AppPrefs, 'theme' | 'accentColor'> &
    Partial<
      Pick<
        AppPrefs,
        'themeMode' | 'darkTheme' | 'lightTheme' | 'eyeCareTheme' | 'terminalThemeId' | 'customTerminalThemes'
      >
    >,
  hostTerminalThemeId?: string
): {
  mode: 'dark' | 'light'
  terminal: ITheme
  themeId: string
} {
  const shellDef = resolveEffectiveShellTheme(prefs)
  const customThemes: CustomTerminalTheme[] | undefined = prefs.customTerminalThemes

  // 优先级：单主机独立配色 > 全局独立终端配色 > 跟随当前壳体主题
  const overrideId = hostTerminalThemeId?.trim() || prefs.terminalThemeId?.trim() || ''
  if (overrideId && overrideId !== 'follow-ui') {
    const preset = findTerminalThemePreset(overrideId, customThemes)
    if (preset) {
      return {
        mode: preset.mode,
        terminal: terminalColorsToXtermTheme(preset.colors),
        themeId: preset.id
      }
    }
  }

  const custom = prefs.accentColor?.trim()
  if (custom && parseHexColor(custom)) {
    return {
      mode: shellDef.mode,
      terminal: {
        ...shellDef.terminal,
        cursor: custom
      },
      themeId: shellDef.id
    }
  }
  return { mode: shellDef.mode, terminal: shellDef.terminal, themeId: shellDef.id }
}

/** 旧版本默认界面字体栈：用户未主动更改时升级为新默认栈 */
const LEGACY_DEFAULT_UI_FONTS = new Set([
  "'Inter', 'PingFang SC', 'Microsoft YaHei UI', system-ui, sans-serif",
  "'Inter Variable', 'Inter', 'HarmonyOS Sans SC', 'MiSans', 'PingFang SC', 'Segoe UI Variable Text', 'Microsoft YaHei UI', 'Noto Sans SC', system-ui, sans-serif",
  "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Inter', 'PingFang SC', 'Microsoft YaHei UI', Roboto, system-ui, sans-serif",
  "'Segoe UI Variable Text', 'Segoe UI', -apple-system, BlinkMacSystemFont, 'SF Pro Text', 'PingFang SC', 'Microsoft YaHei UI', 'Noto Sans SC', system-ui, sans-serif"
])

/** 是否为默认界面字体（含旧版本默认值），设置页据此判断是否显示「自定义」 */
export function isDefaultUiFont(value?: string): boolean {
  const v = value?.trim()
  return !v || v === UI_FONT_PRESETS[0].value || LEGACY_DEFAULT_UI_FONTS.has(v)
}

/** 旧版本由主题直接写入、现已改为 CSS 推导的变量，切换时清掉遗留的行内值 */
const DERIVED_VARS = [
  '--background',
  '--card',
  '--card-foreground',
  '--popover',
  '--popover-foreground',
  '--primary-glow',
  '--secondary',
  '--secondary-foreground',
  '--muted',
  '--accent',
  '--accent-foreground',
  '--border',
  '--input',
  '--ring',
  '--surface-titlebar',
  '--surface-statusbar',
  '--surface-rail',
  '--scrollbar-thumb'
]

let lastAppliedThemeSig = ''
let themeTransitionTimer: ReturnType<typeof setTimeout> | null = null

export interface BootSnapshot {
  themeId?: string
  mode?: 'dark' | 'light'
  eyeCare?: boolean
  bgRgb?: [number, number, number]
  cssVars?: Record<string, string>
  prefs?: Partial<AppPrefs>
}

export function readBootSnapshot(): BootSnapshot | null {
  if (typeof window === 'undefined') return null
  const injected = (window as Window & { __ARCSSH_BOOT__?: BootSnapshot }).__ARCSSH_BOOT__
  if (injected && typeof injected === 'object') {
    return injected
  }
  try {
    const raw = window.localStorage.getItem('arcssh.bootSnapshot')
    if (raw) {
      const parsed = JSON.parse(raw) as BootSnapshot
      if (parsed && typeof parsed === 'object') return parsed
    }
  } catch {
    // 忽略受限存储读取错误
  }
  return null
}

function applyCssTokensImmediate(prefs: AppPrefs, def: ArcThemeDefinition) {
  const root = document.documentElement

  root.classList.remove('dark', 'light')
  root.classList.add(def.mode)
  root.dataset.theme = def.id
  root.dataset.density = prefs.uiDensity || 'compact'
  if (def.eyeCare) {
    root.dataset.eyeCare = 'true'
  } else {
    delete root.dataset.eyeCare
  }

  for (const key of DERIVED_VARS) {
    root.style.removeProperty(key)
  }
  for (const [key, val] of Object.entries(def.cssVars)) {
    root.style.setProperty(key, val)
  }

  // 自定义强调色联动品牌色与每屏唯一主行动按钮，自动计算高对比前景色
  const customAccent = prefs.accentColor?.trim()
  if (customAccent && parseHexColor(customAccent)) {
    const contrastFg = contrastingTextColor(customAccent)
    root.style.setProperty('--brand', customAccent)
    root.style.setProperty('--brand-foreground', contrastFg)
    root.style.setProperty('--primary', customAccent)
    root.style.setProperty('--primary-foreground', contrastFg)
  }

  // 若配置了独立终端配色，同步 --terminal-bg / --terminal-fg 与模式，避免浅壳配深终端撞色
  const resolvedTerm = resolveEffectiveTerminalTheme(prefs)
  if (resolvedTerm.terminal.background) {
    root.style.setProperty('--terminal-bg', resolvedTerm.terminal.background)
  }
  if (resolvedTerm.terminal.foreground) {
    root.style.setProperty('--terminal-fg', resolvedTerm.terminal.foreground)
  }
  root.dataset.terminalMode = resolvedTerm.mode
  // 仅当终端与壳体同明暗模式时顶栏激活标签直接融合终端底色，异明暗模式回退壳体 L2 防撞色
  root.style.setProperty(
    '--tab-connected-bg',
    resolvedTerm.mode === def.mode
      ? resolvedTerm.terminal.background || def.cssVars['--terminal-bg']
      : def.cssVars['--surface-2']
  )

  root.style.setProperty('--font-sans', composeUiFontStack(prefs.uiFontFamily))
  root.style.setProperty('--font-mono', composeTerminalFontStack(prefs.fontFamily))

  // 界面字号偏好只缩放字阶与行高，不改 html 根字号（间距和控件尺寸保持固定像素）
  const uiSize = Math.min(18, Math.max(11, prefs.uiFontSize || 13))
  const scale = Math.min(1.25, Math.max(0.85, uiSize / 13))
  root.style.setProperty('--ui-font-size', `${uiSize}px`)
  root.style.setProperty('--ui-font-scale', scale.toFixed(4))
  root.style.removeProperty('font-size')

  // 同步 Android 原生状态栏与导航栏深浅色图标
  syncNativeThemeBars(def.mode)

  // 持久化当前主题窗口底色、模式与完整引导快照，消除二次重启首帧闪烁
  try {
    const cssVarsPayload: Record<string, string> = { ...def.cssVars }
    const customAccent = prefs.accentColor?.trim()
    if (customAccent && parseHexColor(customAccent)) {
      const contrastFg = contrastingTextColor(customAccent)
      cssVarsPayload['--brand'] = customAccent
      cssVarsPayload['--brand-foreground'] = contrastFg
      cssVarsPayload['--primary'] = customAccent
      cssVarsPayload['--primary-foreground'] = contrastFg
    }
    if (resolvedTerm.terminal.background) {
      cssVarsPayload['--terminal-bg'] = resolvedTerm.terminal.background
    }
    const snapshot: BootSnapshot = {
      themeId: def.id,
      mode: def.mode,
      eyeCare: Boolean(def.eyeCare),
      bgRgb: def.bgRgb,
      cssVars: cssVarsPayload,
      prefs: {
        theme: prefs.theme,
        themeMode: prefs.themeMode,
        darkTheme: prefs.darkTheme,
        lightTheme: prefs.lightTheme,
        eyeCareTheme: prefs.eyeCareTheme,
        accentColor: prefs.accentColor,
        terminalThemeId: prefs.terminalThemeId,
        uiFontFamily: prefs.uiFontFamily,
        uiFontSize: prefs.uiFontSize,
        uiDensity: prefs.uiDensity,
        hostViewMode: prefs.hostViewMode,
        fontFamily: prefs.fontFamily
      }
    }
    window.localStorage.setItem('arcssh.bootSnapshot', JSON.stringify(snapshot))
    window.localStorage.setItem('arcssh.bootBg', def.cssVars['--surface-1'])
    window.localStorage.setItem('arcssh.bootMode', def.mode)
  } catch {
    // 忽略受限存储环境错误
  }
}

export function applyAppearancePrefs(prefs: AppPrefs, opts?: { animate?: boolean }): ArcThemeDefinition {
  const def = resolveEffectiveShellTheme(prefs)
  const themeSig = `${def.id}|${def.mode}|${Boolean(def.eyeCare)}|${prefs.accentColor || ''}|${prefs.terminalThemeId || ''}`
  const shouldAnimate = opts?.animate !== false && Boolean(lastAppliedThemeSig && lastAppliedThemeSig !== themeSig)
  lastAppliedThemeSig = themeSig

  const reducedMotion =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches

  if (shouldAnimate && !reducedMotion && typeof document !== 'undefined') {
    const docWithVT = document as Document & {
      startViewTransition?: (cb: () => void) => { finished: Promise<void> }
    }
    if (typeof docWithVT.startViewTransition === 'function') {
      try {
        docWithVT.startViewTransition(() => applyCssTokensImmediate(prefs, def))
        return def
      } catch {
        // 降级到 CSS 属性过渡
      }
    }
    const root = document.documentElement
    root.dataset.themeTransition = 'true'
    applyCssTokensImmediate(prefs, def)
    if (themeTransitionTimer !== null) clearTimeout(themeTransitionTimer)
    themeTransitionTimer = setTimeout(() => {
      themeTransitionTimer = null
      delete root.dataset.themeTransition
    }, 220)
    return def
  }

  applyCssTokensImmediate(prefs, def)
  return def
}

const PREV_NON_EYECARE_MODE_KEY = 'arcssh.prevNonEyeCareMode'

/**
 * 切换护眼模式，并记住切入前的常规模式（深色/浅色/跟随系统）以便一键恢复
 */
export function buildEyeCareTogglePatch(
  prefs: Pick<AppPrefs, 'theme' | 'themeMode' | 'darkTheme' | 'lightTheme' | 'eyeCareTheme'>
): Partial<AppPrefs> {
  const effectiveDef = resolveEffectiveShellTheme(prefs)
  const isEyeCare = prefs.themeMode === 'eye-care' || Boolean(effectiveDef.eyeCare)

  if (!isEyeCare) {
    const prevMode: ThemeMode =
      prefs.themeMode === 'dark' || prefs.themeMode === 'light' || prefs.themeMode === 'system'
        ? prefs.themeMode
        : 'system'
    try {
      window.localStorage.setItem(PREV_NON_EYECARE_MODE_KEY, prevMode)
    } catch {
      // 忽略受限存储写入错误
    }
    const targetEyeCare = prefs.eyeCareTheme?.trim() || 'eye-care-green'
    return { themeMode: 'eye-care', theme: targetEyeCare, eyeCareTheme: targetEyeCare }
  }

  let restoredMode: 'dark' | 'light' | 'system' = 'system'
  try {
    const saved = window.localStorage.getItem(PREV_NON_EYECARE_MODE_KEY)
    if (saved === 'dark' || saved === 'light' || saved === 'system') {
      restoredMode = saved
    }
  } catch {
    // 忽略受限存储读取错误
  }

  if (restoredMode === 'dark') {
    return { themeMode: 'dark', theme: prefs.darkTheme?.trim() || 'obsidian' }
  }
  if (restoredMode === 'light') {
    return { themeMode: 'light', theme: prefs.lightTheme?.trim() || 'paper-light' }
  }
  const sysTheme =
    getSystemPreferredMode() === 'light'
      ? prefs.lightTheme?.trim() || 'paper-light'
      : prefs.darkTheme?.trim() || 'obsidian'
  return { themeMode: 'system', theme: sysTheme }
}
