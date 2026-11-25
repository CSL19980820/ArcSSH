import type { ITheme } from '@xterm/xterm'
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

export interface ArcThemeDefinition {
  id: ThemeId
  name: string
  subtitle: string
  mode: 'dark' | 'light'
  bgRgb: [number, number, number]
  previewColors: [string, string, string, string]
  cssVars: {
    '--background': string
    '--foreground': string
    '--card': string
    '--card-foreground': string
    '--popover': string
    '--popover-foreground': string
    '--primary': string
    '--primary-foreground': string
    '--secondary': string
    '--secondary-foreground': string
    '--muted': string
    '--muted-foreground': string
    '--accent': string
    '--accent-foreground': string
    '--destructive': string
    '--destructive-foreground': string
    '--border': string
    '--input': string
    '--ring': string
    '--surface-titlebar': string
    '--surface-rail': string
    '--terminal-bg': string
    '--scrollbar-thumb': string
  }
  terminal: ITheme
}

export const ACCENT_PRESETS: Array<{ label: string; color: string }> = [
  { label: '跟随主题', color: '' },
  { label: '翡翠绿', color: '#22c55e' },
  { label: '钴蓝', color: '#3b82f6' },
  { label: '靛青', color: '#6366f1' },
  { label: '青碧', color: '#14b8a6' },
  { label: '琥珀金', color: '#f59e0b' },
  { label: '绯红', color: '#ef4444' },
  { label: '丁香紫', color: '#a855f7' }
]

export const UI_FONT_PRESETS: Array<{ label: string; value: string }> = [
  {
    label: '系统默认（Inter / 微软雅黑）',
    value: "'Inter', 'PingFang SC', 'Microsoft YaHei UI', system-ui, sans-serif"
  },
  {
    label: 'MiSans / 思源黑体',
    value: "'MiSans', 'Noto Sans SC', 'PingFang SC', 'Microsoft YaHei UI', sans-serif"
  },
  {
    label: 'Segoe UI Variable / 系统原生',
    value: "'Segoe UI Variable', 'Segoe UI', 'Microsoft YaHei UI', sans-serif"
  }
]

export const MONO_FONT_PRESETS: Array<{ label: string; value: string }> = [
  {
    label: 'Cascadia Mono + JetBrains Mono',
    value: "'Cascadia Mono', 'JetBrains Mono', Consolas, monospace"
  },
  {
    label: 'JetBrains Mono',
    value: "'JetBrains Mono', 'Cascadia Mono', Consolas, monospace"
  },
  {
    label: 'Consolas',
    value: "Consolas, 'Cascadia Mono', monospace"
  },
  {
    label: 'Sarasa Term SC (更纱黑体)',
    value: "'Sarasa Term SC', 'Cascadia Mono', Consolas, monospace"
  }
]

export const ARC_THEMES: ArcThemeDefinition[] = [
  {
    id: 'obsidian',
    name: '曜石深灰',
    subtitle: '高对比工程默认暗色',
    mode: 'dark',
    bgRgb: [17, 19, 23],
    previewColors: ['#111317', '#181b21', '#22c55e', '#eef2f6'],
    cssVars: {
      '--background': '#111317',
      '--foreground': '#ebeef4',
      '--card': '#171a20',
      '--card-foreground': '#ebeef4',
      '--popover': '#1c2028',
      '--popover-foreground': '#ebeef4',
      '--primary': '#22c55e',
      '--primary-foreground': '#052e16',
      '--secondary': '#22262f',
      '--secondary-foreground': '#d8dee9',
      '--muted': '#1d212a',
      '--muted-foreground': '#8b95a5',
      '--accent': '#242934',
      '--accent-foreground': '#f3f6fc',
      '--destructive': '#ef4444',
      '--destructive-foreground': '#fafafa',
      '--border': '#292e3a',
      '--input': '#242934',
      '--ring': '#22c55e',
      '--surface-titlebar': '#0d0f13',
      '--surface-rail': '#0f1115',
      '--terminal-bg': '#0c0e12',
      '--scrollbar-thumb': '#343b4a'
    },
    terminal: {
      background: '#0c0e12',
      foreground: '#e6edf3',
      cursor: '#3fb950',
      cursorAccent: '#0c0e12',
      selectionBackground: 'rgba(63, 185, 80, 0.28)',
      black: '#1f2328',
      red: '#f85149',
      green: '#3fb950',
      yellow: '#d29922',
      blue: '#58a6ff',
      magenta: '#bc8cff',
      cyan: '#39c5cf',
      white: '#d0d7de',
      brightBlack: '#6e7681',
      brightRed: '#ff7b72',
      brightGreen: '#56d364',
      brightYellow: '#e3b341',
      brightBlue: '#79c0ff',
      brightMagenta: '#d2a8ff',
      brightCyan: '#56d4dd',
      brightWhite: '#ffffff'
    }
  },
  {
    id: 'tokyo-night',
    name: 'Tokyo Night',
    subtitle: '深邃夜蓝与霓虹青蓝',
    mode: 'dark',
    bgRgb: [26, 27, 38],
    previewColors: ['#1a1b26', '#24283b', '#7aa2f7', '#c0caf5'],
    cssVars: {
      '--background': '#1a1b26',
      '--foreground': '#c0caf5',
      '--card': '#202331',
      '--card-foreground': '#c0caf5',
      '--popover': '#24283b',
      '--popover-foreground': '#c0caf5',
      '--primary': '#7aa2f7',
      '--primary-foreground': '#0f1320',
      '--secondary': '#292e42',
      '--secondary-foreground': '#c0caf5',
      '--muted': '#24283b',
      '--muted-foreground': '#7982a9',
      '--accent': '#2f3549',
      '--accent-foreground': '#dce4ff',
      '--destructive': '#f7768e',
      '--destructive-foreground': '#1a1b26',
      '--border': '#32384f',
      '--input': '#2a3044',
      '--ring': '#7aa2f7',
      '--surface-titlebar': '#161720',
      '--surface-rail': '#171923',
      '--terminal-bg': '#15161e',
      '--scrollbar-thumb': '#3b4261'
    },
    terminal: {
      background: '#15161e',
      foreground: '#c0caf5',
      cursor: '#7aa2f7',
      cursorAccent: '#15161e',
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
    bgRgb: [30, 30, 46],
    previewColors: ['#1e1e2e', '#26273a', '#cba6f7', '#cdd6f4'],
    cssVars: {
      '--background': '#1e1e2e',
      '--foreground': '#cdd6f4',
      '--card': '#252637',
      '--card-foreground': '#cdd6f4',
      '--popover': '#2a2b3d',
      '--popover-foreground': '#cdd6f4',
      '--primary': '#cba6f7',
      '--primary-foreground': '#181825',
      '--secondary': '#313244',
      '--secondary-foreground': '#cdd6f4',
      '--muted': '#2a2b3c',
      '--muted-foreground': '#9399b2',
      '--accent': '#383a4f',
      '--accent-foreground': '#f5e0dc',
      '--destructive': '#f38ba8',
      '--destructive-foreground': '#181825',
      '--border': '#3c3e54',
      '--input': '#313244',
      '--ring': '#cba6f7',
      '--surface-titlebar': '#181825',
      '--surface-rail': '#1a1a28',
      '--terminal-bg': '#181825',
      '--scrollbar-thumb': '#45475a'
    },
    terminal: {
      background: '#181825',
      foreground: '#cdd6f4',
      cursor: '#f5e0dc',
      cursorAccent: '#181825',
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
    bgRgb: [36, 41, 51],
    previewColors: ['#242933', '#2e3440', '#88c0d0', '#eceff4'],
    cssVars: {
      '--background': '#242933',
      '--foreground': '#eceff4',
      '--card': '#2b313d',
      '--card-foreground': '#eceff4',
      '--popover': '#2e3440',
      '--popover-foreground': '#eceff4',
      '--primary': '#88c0d0',
      '--primary-foreground': '#182029',
      '--secondary': '#3b4252',
      '--secondary-foreground': '#e5e9f0',
      '--muted': '#323846',
      '--muted-foreground': '#9aa5b8',
      '--accent': '#434c5e',
      '--accent-foreground': '#eceff4',
      '--destructive': '#bf616a',
      '--destructive-foreground': '#eceff4',
      '--border': '#404859',
      '--input': '#363d4d',
      '--ring': '#88c0d0',
      '--surface-titlebar': '#1e222a',
      '--surface-rail': '#21262f',
      '--terminal-bg': '#1d222b',
      '--scrollbar-thumb': '#4c566a'
    },
    terminal: {
      background: '#1d222b',
      foreground: '#eceff4',
      cursor: '#88c0d0',
      cursorAccent: '#1d222b',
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
    bgRgb: [25, 23, 36],
    previewColors: ['#191724', '#1f1d2e', '#ebbcba', '#e0def4'],
    cssVars: {
      '--background': '#191724',
      '--foreground': '#e0def4',
      '--card': '#1f1d2e',
      '--card-foreground': '#e0def4',
      '--popover': '#26233a',
      '--popover-foreground': '#e0def4',
      '--primary': '#ebbcba',
      '--primary-foreground': '#191724',
      '--secondary': '#2a273f',
      '--secondary-foreground': '#e0def4',
      '--muted': '#232136',
      '--muted-foreground': '#908caa',
      '--accent': '#312e47',
      '--accent-foreground': '#f2e9e1',
      '--destructive': '#eb6f92',
      '--destructive-foreground': '#191724',
      '--border': '#393552',
      '--input': '#2a273f',
      '--ring': '#ebbcba',
      '--surface-titlebar': '#15131f',
      '--surface-rail': '#171522',
      '--terminal-bg': '#151320',
      '--scrollbar-thumb': '#44415a'
    },
    terminal: {
      background: '#151320',
      foreground: '#e0def4',
      cursor: '#ebbcba',
      cursorAccent: '#151320',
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
    bgRgb: [29, 32, 33],
    previewColors: ['#1d2021', '#282828', '#d79921', '#ebdbb2'],
    cssVars: {
      '--background': '#1d2021',
      '--foreground': '#ebdbb2',
      '--card': '#262626',
      '--card-foreground': '#ebdbb2',
      '--popover': '#2d2d2d',
      '--popover-foreground': '#ebdbb2',
      '--primary': '#fabd2f',
      '--primary-foreground': '#1d2021',
      '--secondary': '#3c3836',
      '--secondary-foreground': '#ebdbb2',
      '--muted': '#32302f',
      '--muted-foreground': '#a89984',
      '--accent': '#443f3c',
      '--accent-foreground': '#fbf1c7',
      '--destructive': '#fb4934',
      '--destructive-foreground': '#1d2021',
      '--border': '#46413e',
      '--input': '#383533',
      '--ring': '#fabd2f',
      '--surface-titlebar': '#181a1b',
      '--surface-rail': '#1b1d1e',
      '--terminal-bg': '#191b1c',
      '--scrollbar-thumb': '#504945'
    },
    terminal: {
      background: '#191b1c',
      foreground: '#ebdbb2',
      cursor: '#fabd2f',
      cursorAccent: '#191b1c',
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
    bgRgb: [30, 34, 42],
    previewColors: ['#1e222a', '#262b35', '#61afef', '#abb2bf'],
    cssVars: {
      '--background': '#1e222a',
      '--foreground': '#dce0e8',
      '--card': '#252a34',
      '--card-foreground': '#dce0e8',
      '--popover': '#2a303c',
      '--popover-foreground': '#dce0e8',
      '--primary': '#61afef',
      '--primary-foreground': '#0e141c',
      '--secondary': '#313744',
      '--secondary-foreground': '#dce0e8',
      '--muted': '#2b313c',
      '--muted-foreground': '#8b93a6',
      '--accent': '#373e4c',
      '--accent-foreground': '#eef2f7',
      '--destructive': '#e06c75',
      '--destructive-foreground': '#181a1f',
      '--border': '#39404f',
      '--input': '#303643',
      '--ring': '#61afef',
      '--surface-titlebar': '#191c23',
      '--surface-rail': '#1c2028',
      '--terminal-bg': '#181a20',
      '--scrollbar-thumb': '#434b5b'
    },
    terminal: {
      background: '#181a20',
      foreground: '#abb2bf',
      cursor: '#61afef',
      cursorAccent: '#181a20',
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
    bgRgb: [15, 15, 17],
    previewColors: ['#0f0f11', '#18181b', '#38bdf8', '#f4f4f5'],
    cssVars: {
      '--background': '#0f0f11',
      '--foreground': '#f4f4f5',
      '--card': '#161619',
      '--card-foreground': '#f4f4f5',
      '--popover': '#1c1c20',
      '--popover-foreground': '#f4f4f5',
      '--primary': '#38bdf8',
      '--primary-foreground': '#082f49',
      '--secondary': '#232328',
      '--secondary-foreground': '#e4e4e7',
      '--muted': '#1d1d21',
      '--muted-foreground': '#91919c',
      '--accent': '#27272d',
      '--accent-foreground': '#fafafa',
      '--destructive': '#f43f5e',
      '--destructive-foreground': '#fafafa',
      '--border': '#292930',
      '--input': '#222228',
      '--ring': '#38bdf8',
      '--surface-titlebar': '#0a0a0c',
      '--surface-rail': '#0d0d0f',
      '--terminal-bg': '#09090b',
      '--scrollbar-thumb': '#373740'
    },
    terminal: {
      background: '#09090b',
      foreground: '#e4e4e7',
      cursor: '#38bdf8',
      cursorAccent: '#09090b',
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
    bgRgb: [239, 241, 245],
    previewColors: ['#eff1f5', '#ffffff', '#1e66f5', '#4c4f69'],
    cssVars: {
      '--background': '#eff1f5',
      '--foreground': '#3c3f57',
      '--card': '#ffffff',
      '--card-foreground': '#3c3f57',
      '--popover': '#ffffff',
      '--popover-foreground': '#3c3f57',
      '--primary': '#1e66f5',
      '--primary-foreground': '#ffffff',
      '--secondary': '#e2e5ed',
      '--secondary-foreground': '#3c3f57',
      '--muted': '#e6e9ef',
      '--muted-foreground': '#6c6f85',
      '--accent': '#dce0e8',
      '--accent-foreground': '#2d3047',
      '--destructive': '#d20f39',
      '--destructive-foreground': '#ffffff',
      '--border': '#cfd5e2',
      '--input': '#dce0e8',
      '--ring': '#1e66f5',
      '--surface-titlebar': '#e4e7ef',
      '--surface-rail': '#e8ebf2',
      '--terminal-bg': '#f8f9fc',
      '--scrollbar-thumb': '#bcc0cc'
    },
    terminal: {
      background: '#f8f9fc',
      foreground: '#3c3f57',
      cursor: '#1e66f5',
      cursorAccent: '#f8f9fc',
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
    subtitle: '干净素雅的高可读浅色工作台',
    mode: 'light',
    bgRgb: [247, 248, 250],
    previewColors: ['#f7f8fa', '#ffffff', '#0f766e', '#18181b'],
    cssVars: {
      '--background': '#f7f8fa',
      '--foreground': '#18181b',
      '--card': '#ffffff',
      '--card-foreground': '#18181b',
      '--popover': '#ffffff',
      '--popover-foreground': '#18181b',
      '--primary': '#0f766e',
      '--primary-foreground': '#ffffff',
      '--secondary': '#eceef2',
      '--secondary-foreground': '#27272a',
      '--muted': '#f1f3f6',
      '--muted-foreground': '#64748b',
      '--accent': '#e7ebf0',
      '--accent-foreground': '#09090b',
      '--destructive': '#dc2626',
      '--destructive-foreground': '#ffffff',
      '--border': '#dde1e8',
      '--input': '#e4e7ec',
      '--ring': '#0f766e',
      '--surface-titlebar': '#eef0f4',
      '--surface-rail': '#f1f3f6',
      '--terminal-bg': '#ffffff',
      '--scrollbar-thumb': '#cbd5e1'
    },
    terminal: {
      background: '#ffffff',
      foreground: '#1e293b',
      cursor: '#0f766e',
      cursorAccent: '#ffffff',
      selectionBackground: 'rgba(15, 118, 110, 0.16)',
      black: '#1e293b',
      red: '#dc2626',
      green: '#15803d',
      yellow: '#b45309',
      blue: '#2563eb',
      magenta: '#9333ea',
      cyan: '#0891b2',
      white: '#cbd5e1',
      brightBlack: '#64748b',
      brightRed: '#ef4444',
      brightGreen: '#16a34a',
      brightYellow: '#d97706',
      brightBlue: '#3b82f6',
      brightMagenta: '#a855f7',
      brightCyan: '#06b6d4',
      brightWhite: '#0f172a'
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
  return L > 0.36 ? '#09090b' : '#ffffff'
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

export function applyAppearancePrefs(prefs: AppPrefs): ArcThemeDefinition {
  const def = getThemeDefinition(prefs.theme)
  const root = document.documentElement

  root.classList.remove('dark', 'light')
  root.classList.add(def.mode)
  root.dataset.theme = def.id
  root.dataset.density = prefs.uiDensity || 'compact'

  for (const [key, val] of Object.entries(def.cssVars)) {
    root.style.setProperty(key, val)
  }

  const customAccent = prefs.accentColor?.trim()
  if (customAccent && parseHexColor(customAccent)) {
    root.style.setProperty('--primary', customAccent)
    root.style.setProperty('--ring', customAccent)
    root.style.setProperty('--primary-foreground', contrastingTextColor(customAccent))
  }

  if (prefs.uiFontFamily?.trim()) {
    root.style.setProperty('--font-sans', prefs.uiFontFamily.trim())
  } else {
    root.style.setProperty(
      '--font-sans',
      "'Inter', 'PingFang SC', 'Microsoft YaHei UI', system-ui, sans-serif"
    )
  }

  if (prefs.fontFamily?.trim()) {
    root.style.setProperty('--font-mono', prefs.fontFamily.trim())
  }

  const uiSize = Math.min(18, Math.max(11, prefs.uiFontSize || 13))
  root.style.setProperty('--ui-font-size', `${uiSize}px`)
  root.style.fontSize = `${uiSize}px`

  return def
}
