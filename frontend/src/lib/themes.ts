import type { ITheme } from '@xterm/xterm'
import { syncNativeThemeBars } from './platform'
import type { AppPrefs } from '@/types/arcssh'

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

export interface ArcThemeDefinition {
  id: ThemeId
  name: string
  subtitle: string
  mode: 'dark' | 'light'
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
      "'Inter Variable', 'Inter', 'HarmonyOS Sans SC', 'MiSans', 'PingFang SC', 'Segoe UI Variable Text', 'Microsoft YaHei UI', 'Noto Sans SC', system-ui, sans-serif"
  },
  {
    label: 'MiSans / 思源黑体',
    value:
      "'Inter Variable', 'MiSans', 'Noto Sans SC', -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Microsoft YaHei UI', sans-serif"
  },
  {
    label: '系统原生（Segoe UI / SF Pro）',
    value:
      "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Segoe UI Variable Text', 'Segoe UI', 'PingFang SC', 'Microsoft YaHei UI', sans-serif"
  }
]

export const MONO_FONT_PRESETS: Array<{ label: string; value: string }> = [
  {
    label: 'JetBrains Mono（默认）',
    value:
      "'JetBrains Mono Variable', 'JetBrains Mono', 'Cascadia Code', 'Cascadia Mono', 'SF Mono', Menlo, Consolas, 'Sarasa Mono SC', monospace"
  },
  {
    label: 'Cascadia Mono + SF Mono',
    value:
      "'Cascadia Mono', 'SF Mono', 'JetBrains Mono', Menlo, Consolas, 'Roboto Mono', monospace"
  },
  {
    label: 'SF Mono / Menlo',
    value: "'SF Mono', Menlo, Monaco, 'Roboto Mono', Consolas, 'DejaVu Sans Mono', monospace"
  },
  {
    label: 'Consolas',
    value: "Consolas, 'Cascadia Mono', 'SF Mono', Menlo, 'DejaVu Sans Mono', monospace"
  },
  {
    label: 'Sarasa Term SC (更纱黑体)',
    value:
      "'Sarasa Term SC', 'JetBrains Mono', 'Cascadia Mono', 'SF Mono', Menlo, Consolas, monospace"
  }
]

export const ARC_THEMES: ArcThemeDefinition[] = [
  {
    id: 'obsidian',
    name: '曜石石墨',
    subtitle: '温润中性炭灰暗色',
    mode: 'dark',
    bgRgb: [24, 24, 24],
    previewColors: ['#212121', '#181818', '#3b82f6', '#ececec'],
    cssVars: {
      '--surface-0': '#121212',
      '--surface-1': '#181818',
      '--surface-2': '#212121',
      '--surface-3': '#2a2a2a',
      '--foreground': '#ececec',
      '--muted-foreground': '#b4b4b4',
      '--subtle-foreground': '#858585',
      '--primary': '#f3f3f3',
      '--primary-foreground': '#171717',
      '--brand': '#3b82f6',
      '--brand-foreground': '#ffffff',
      '--destructive': '#e5535e',
      '--destructive-foreground': '#ffffff',
      '--terminal-bg': '#151517'
    },
    terminal: {
      background: '#151517',
      foreground: '#e8e8ec',
      cursor: '#e8e8ec',
      cursorAccent: '#151517',
      selectionBackground: 'rgba(96, 165, 250, 0.24)',
      overviewRulerBorder: '#151517',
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
      '--primary': '#c0caf5',
      '--primary-foreground': '#16161e',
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
      '--primary': '#cdd6f4',
      '--primary-foreground': '#181825',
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
      '--primary': '#eceff4',
      '--primary-foreground': '#20242d',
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
      '--primary': '#e0def4',
      '--primary-foreground': '#15131f',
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
      '--primary': '#ebdbb2',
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
      '--primary': '#dce0e8',
      '--primary-foreground': '#1a1d23',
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
      '--primary': '#f4f4f5',
      '--primary-foreground': '#0d0d10',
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
    subtitle: '柔和米灰浅色主题，日间不刺眼',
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
      '--primary': '#3c3f57',
      '--primary-foreground': '#ffffff',
      '--brand': '#1e66f5',
      '--brand-foreground': '#ffffff',
      '--destructive': '#d20f39',
      '--destructive-foreground': '#ffffff',
      '--terminal-bg': '#fafbfe'
    },
    terminal: {
      background: '#fafbfe',
      foreground: '#3c3f57',
      cursor: '#1e66f5',
      cursorAccent: '#fafbfe',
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
    subtitle: '温润纸感浅色工作台',
    mode: 'light',
    bgRgb: [248, 248, 247],
    previewColors: ['#ffffff', '#f8f8f7', '#2563eb', '#1d1d1f'],
    cssVars: {
      '--surface-0': '#f0f0ef',
      '--surface-1': '#f8f8f7',
      '--surface-2': '#ffffff',
      '--surface-3': '#ffffff',
      '--foreground': '#1d1d1f',
      '--muted-foreground': '#52525b',
      '--subtle-foreground': '#7c7c85',
      '--primary': '#1d1d1f',
      '--primary-foreground': '#ffffff',
      '--brand': '#2563eb',
      '--brand-foreground': '#ffffff',
      '--destructive': '#dc2626',
      '--destructive-foreground': '#ffffff',
      '--terminal-bg': '#ffffff'
    },
    terminal: {
      background: '#ffffff',
      foreground: '#1d1d1f',
      cursor: '#2563eb',
      cursorAccent: '#ffffff',
      selectionBackground: 'rgba(37, 99, 235, 0.14)',
      overviewRulerBorder: '#ffffff',
      black: '#1d1d1f',
      red: '#dc2626',
      green: '#15803d',
      yellow: '#b45309',
      blue: '#2563eb',
      magenta: '#7c3aed',
      cyan: '#0284c7',
      white: '#d4d4d8',
      brightBlack: '#71717a',
      brightRed: '#ef4444',
      brightGreen: '#16a34a',
      brightYellow: '#d97706',
      brightBlue: '#3b82f6',
      brightMagenta: '#8b5cf6',
      brightCyan: '#0ea5e9',
      brightWhite: '#09090b'
    }
  },
  {
    id: 'github-light',
    name: 'GitHub 亮白',
    subtitle: '纯白清爽的无框经典浅色',
    mode: 'light',
    bgRgb: [246, 248, 250],
    previewColors: ['#ffffff', '#f6f8fa', '#0969da', '#1f2328'],
    cssVars: {
      '--surface-0': '#eaeef2',
      '--surface-1': '#f6f8fa',
      '--surface-2': '#ffffff',
      '--surface-3': '#ffffff',
      '--foreground': '#1f2328',
      '--muted-foreground': '#59636e',
      '--subtle-foreground': '#818b98',
      '--primary': '#1f2328',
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

// Compute readable foreground contrast against an arbitrary custom hex accent color.
export function contrastingTextColor(hex: string): string {
  const rgb = parseHexColor(hex)
  if (!rgb) return '#ffffff'
  const toLinear = (c: number) => {
    const s = c / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  const L = 0.2126 * toLinear(rgb[0]) + 0.7152 * toLinear(rgb[1]) + 0.0722 * toLinear(rgb[2])
  return L > 0.42 ? '#09090b' : '#ffffff'
}

export function resolveEffectiveTerminalTheme(prefs: Pick<AppPrefs, 'theme' | 'accentColor'>): {
  mode: 'dark' | 'light'
  terminal: ITheme
} {
  const def = getThemeDefinition(prefs.theme)
  const custom = prefs.accentColor?.trim()
  if (custom && parseHexColor(custom)) {
    return {
      mode: def.mode,
      terminal: {
        ...def.terminal,
        cursor: custom
      }
    }
  }
  return { mode: def.mode, terminal: def.terminal }
}

/** 旧版本默认界面字体栈：用户未主动更改时升级为新默认栈 */
const LEGACY_DEFAULT_UI_FONTS = new Set([
  "'Inter', 'PingFang SC', 'Microsoft YaHei UI', system-ui, sans-serif",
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

export function applyAppearancePrefs(prefs: AppPrefs): ArcThemeDefinition {
  const def = getThemeDefinition(prefs.theme)
  const root = document.documentElement

  root.classList.remove('dark', 'light')
  root.classList.add(def.mode)
  root.dataset.theme = def.id
  root.dataset.density = prefs.uiDensity || 'compact'

  for (const key of DERIVED_VARS) {
    root.style.removeProperty(key)
  }
  for (const [key, val] of Object.entries(def.cssVars)) {
    root.style.setProperty(key, val)
  }

  // 自定义强调色只替换品牌色（焦点、选中、开关、进度），主按钮保持中性
  const customAccent = prefs.accentColor?.trim()
  if (customAccent && parseHexColor(customAccent)) {
    root.style.setProperty('--brand', customAccent)
    root.style.setProperty('--brand-foreground', contrastingTextColor(customAccent))
  }

  const uiFont = prefs.uiFontFamily?.trim()
  root.style.setProperty(
    '--font-sans',
    uiFont && !LEGACY_DEFAULT_UI_FONTS.has(uiFont) ? uiFont : UI_FONT_PRESETS[0].value
  )

  if (prefs.fontFamily?.trim()) {
    root.style.setProperty('--font-mono', prefs.fontFamily.trim())
  } else {
    root.style.setProperty('--font-mono', MONO_FONT_PRESETS[0].value)
  }

  // 界面字号偏好只缩放字阶与行高，不改 html 根字号（间距和控件尺寸保持固定像素）
  const uiSize = Math.min(18, Math.max(11, prefs.uiFontSize || 13))
  const scale = Math.min(1.25, Math.max(0.85, uiSize / 13))
  root.style.setProperty('--ui-font-size', `${uiSize}px`)
  root.style.setProperty('--ui-font-scale', scale.toFixed(4))
  root.style.removeProperty('font-size')

  // 同步 Android 原生状态栏与导航栏深浅色图标
  syncNativeThemeBars(def.mode)

  // 持久化当前主题窗口底色与深浅模式，供 index.html 首帧内联脚本读取消除启动白闪
  try {
    window.localStorage.setItem('arcssh.bootBg', def.cssVars['--surface-1'])
    window.localStorage.setItem('arcssh.bootMode', def.mode)
  } catch {
    // 忽略受限存储环境错误
  }

  return def
}
