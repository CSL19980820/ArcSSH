import type { ITheme } from '@xterm/xterm'
import type { CustomTerminalTheme } from '@/types/arcssh'

/**
 * 21 色槽终端配色定义（与后端 CustomTerminalTheme 结构完全对齐）
 */
export interface TerminalThemeColors {
  background: string
  foreground: string
  cursor: string
  cursorAccent?: string
  selectionBackground: string
  black: string
  red: string
  green: string
  yellow: string
  blue: string
  magenta: string
  cyan: string
  white: string
  brightBlack: string
  brightRed: string
  brightGreen: string
  brightYellow: string
  brightBlue: string
  brightMagenta: string
  brightCyan: string
  brightWhite: string
}

export interface TerminalThemePreset {
  id: string
  name: string
  mode: 'dark' | 'light'
  category: 'classic' | 'modern' | 'light' | 'custom'
  colors: TerminalThemeColors
}

export const TERMINAL_COLOR_SLOT_META: Array<{
  key: keyof TerminalThemeColors
  label: string
  labelEn: string
  group: 'core' | 'ansi' | 'bright'
}> = [
  { key: 'background', label: '背景色', labelEn: 'Background', group: 'core' },
  { key: 'foreground', label: '前景色', labelEn: 'Foreground', group: 'core' },
  { key: 'cursor', label: '光标色', labelEn: 'Cursor', group: 'core' },
  { key: 'cursorAccent', label: '光标字色', labelEn: 'Cursor Text', group: 'core' },
  { key: 'selectionBackground', label: '选区背景', labelEn: 'Selection', group: 'core' },
  { key: 'black', label: '黑 (0)', labelEn: 'Black', group: 'ansi' },
  { key: 'red', label: '红 (1)', labelEn: 'Red', group: 'ansi' },
  { key: 'green', label: '绿 (2)', labelEn: 'Green', group: 'ansi' },
  { key: 'yellow', label: '黄 (3)', labelEn: 'Yellow', group: 'ansi' },
  { key: 'blue', label: '蓝 (4)', labelEn: 'Blue', group: 'ansi' },
  { key: 'magenta', label: '洋红 (5)', labelEn: 'Magenta', group: 'ansi' },
  { key: 'cyan', label: '青 (6)', labelEn: 'Cyan', group: 'ansi' },
  { key: 'white', label: '白 (7)', labelEn: 'White', group: 'ansi' },
  { key: 'brightBlack', label: '亮黑 (8)', labelEn: 'Bright Black', group: 'bright' },
  { key: 'brightRed', label: '亮红 (9)', labelEn: 'Bright Red', group: 'bright' },
  { key: 'brightGreen', label: '亮绿 (10)', labelEn: 'Bright Green', group: 'bright' },
  { key: 'brightYellow', label: '亮黄 (11)', labelEn: 'Bright Yellow', group: 'bright' },
  { key: 'brightBlue', label: '亮蓝 (12)', labelEn: 'Bright Blue', group: 'bright' },
  { key: 'brightMagenta', label: '亮洋红 (13)', labelEn: 'Bright Magenta', group: 'bright' },
  { key: 'brightCyan', label: '亮青 (14)', labelEn: 'Bright Cyan', group: 'bright' },
  { key: 'brightWhite', label: '亮白 (15)', labelEn: 'Bright White', group: 'bright' }
]

/** 精选 24 套高质量终端配色方案（19 深 + 5 浅，支持与壳体主题解耦） */
export const BUILTIN_TERMINAL_THEMES: TerminalThemePreset[] = [
  {
    id: 'obsidian-dark',
    name: 'Obsidian Graphite',
    mode: 'dark',
    category: 'modern',
    colors: {
      background: '#15171c',
      foreground: '#e5e7eb',
      cursor: '#3b82f6',
      cursorAccent: '#15171c',
      selectionBackground: '#3b82f645',
      black: '#1e2028',
      red: '#f26d78',
      green: '#34d399',
      yellow: '#f5b942',
      blue: '#60a5fa',
      magenta: '#c084fc',
      cyan: '#22d3ee',
      white: '#d1d5db',
      brightBlack: '#6b7280',
      brightRed: '#fb7185',
      brightGreen: '#6ee7b7',
      brightYellow: '#fcd34d',
      brightBlue: '#93c5fd',
      brightMagenta: '#d8b4fe',
      brightCyan: '#67e8f9',
      brightWhite: '#f9fafb'
    }
  },
  {
    id: 'tokyo-night',
    name: 'Tokyo Night',
    mode: 'dark',
    category: 'modern',
    colors: {
      background: '#1a1b26',
      foreground: '#c0caf5',
      cursor: '#7aa2f7',
      cursorAccent: '#1a1b26',
      selectionBackground: '#33467c80',
      black: '#15161e',
      red: '#f7768e',
      green: '#9ece6a',
      yellow: '#e0af68',
      blue: '#7aa2f7',
      magenta: '#bb9af7',
      cyan: '#7dcfff',
      white: '#a9b1d6',
      brightBlack: '#414868',
      brightRed: '#f7768e',
      brightGreen: '#9ece6a',
      brightYellow: '#e0af68',
      brightBlue: '#7aa2f7',
      brightMagenta: '#bb9af7',
      brightCyan: '#7dcfff',
      brightWhite: '#c0caf5'
    }
  },
  {
    id: 'catppuccin-mocha',
    name: 'Catppuccin Mocha',
    mode: 'dark',
    category: 'modern',
    colors: {
      background: '#1e1e2e',
      foreground: '#cdd6f4',
      cursor: '#f5e0dc',
      cursorAccent: '#1e1e2e',
      selectionBackground: '#585b7080',
      black: '#45475a',
      red: '#f38ba8',
      green: '#a6e3a1',
      yellow: '#f9e2af',
      blue: '#89b4fa',
      magenta: '#f5c2e7',
      cyan: '#94e2d5',
      white: '#bac2de',
      brightBlack: '#585b70',
      brightRed: '#f38ba8',
      brightGreen: '#a6e3a1',
      brightYellow: '#f9e2af',
      brightBlue: '#89b4fa',
      brightMagenta: '#f5c2e7',
      brightCyan: '#94e2d5',
      brightWhite: '#a6adc8'
    }
  },
  {
    id: 'dracula',
    name: 'Dracula',
    mode: 'dark',
    category: 'classic',
    colors: {
      background: '#282a36',
      foreground: '#f8f8f2',
      cursor: '#f8f8f2',
      cursorAccent: '#282a36',
      selectionBackground: '#44475a99',
      black: '#21222c',
      red: '#ff5555',
      green: '#50fa7b',
      yellow: '#f1fa8c',
      blue: '#bd93f9',
      magenta: '#ff79c6',
      cyan: '#8be9fd',
      white: '#f8f8f2',
      brightBlack: '#6272a4',
      brightRed: '#ff6e6e',
      brightGreen: '#69ff94',
      brightYellow: '#ffffa5',
      brightBlue: '#d6acff',
      brightMagenta: '#ff92df',
      brightCyan: '#a4ffff',
      brightWhite: '#ffffff'
    }
  },
  {
    id: 'nord',
    name: 'Nord Polar',
    mode: 'dark',
    category: 'classic',
    colors: {
      background: '#2e3440',
      foreground: '#d8dee9',
      cursor: '#88c0d0',
      cursorAccent: '#2e3440',
      selectionBackground: '#434c5e99',
      black: '#3b4252',
      red: '#bf616a',
      green: '#a3be8c',
      yellow: '#ebcb8b',
      blue: '#81a1c1',
      magenta: '#b48ead',
      cyan: '#88c0d0',
      white: '#e5e9f0',
      brightBlack: '#4c566a',
      brightRed: '#bf616a',
      brightGreen: '#a3be8c',
      brightYellow: '#ebcb8b',
      brightBlue: '#81a1c1',
      brightMagenta: '#b48ead',
      brightCyan: '#8fbcbb',
      brightWhite: '#eceff4'
    }
  },
  {
    id: 'one-dark-pro',
    name: 'One Dark Pro',
    mode: 'dark',
    category: 'classic',
    colors: {
      background: '#21252b',
      foreground: '#abb2bf',
      cursor: '#528bff',
      cursorAccent: '#21252b',
      selectionBackground: '#3e445199',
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
    id: 'gruvbox-dark',
    name: 'Gruvbox Dark',
    mode: 'dark',
    category: 'classic',
    colors: {
      background: '#282828',
      foreground: '#ebdbb2',
      cursor: '#fe8019',
      cursorAccent: '#282828',
      selectionBackground: '#50494599',
      black: '#282828',
      red: '#cc241d',
      green: '#98971a',
      yellow: '#d79921',
      blue: '#458588',
      magenta: '#b16286',
      cyan: '#689d6a',
      white: '#a89984',
      brightBlack: '#928374',
      brightRed: '#fb4934',
      brightGreen: '#b8bb26',
      brightYellow: '#fabd2f',
      brightBlue: '#83a598',
      brightMagenta: '#d3869b',
      brightCyan: '#8ec07c',
      brightWhite: '#ebdbb2'
    }
  },
  {
    id: 'rose-pine',
    name: 'Rosé Pine',
    mode: 'dark',
    category: 'modern',
    colors: {
      background: '#191724',
      foreground: '#e0def4',
      cursor: '#ebbcba',
      cursorAccent: '#191724',
      selectionBackground: '#403d5299',
      black: '#26233a',
      red: '#eb6f92',
      green: '#31748f',
      yellow: '#f6c177',
      blue: '#9ccfd8',
      magenta: '#c4a7e7',
      cyan: '#ebbcba',
      white: '#e0def4',
      brightBlack: '#6e6a86',
      brightRed: '#eb6f92',
      brightGreen: '#31748f',
      brightYellow: '#f6c177',
      brightBlue: '#9ccfd8',
      brightMagenta: '#c4a7e7',
      brightCyan: '#ebbcba',
      brightWhite: '#e0def4'
    }
  },
  {
    id: 'solarized-dark',
    name: 'Solarized Dark',
    mode: 'dark',
    category: 'classic',
    colors: {
      background: '#002b36',
      foreground: '#839496',
      cursor: '#93a1a1',
      cursorAccent: '#002b36',
      selectionBackground: '#073642cc',
      black: '#073642',
      red: '#dc322f',
      green: '#859900',
      yellow: '#b58900',
      blue: '#268bd2',
      magenta: '#d33682',
      cyan: '#2aa198',
      white: '#eee8d5',
      brightBlack: '#586e75',
      brightRed: '#cb4b16',
      brightGreen: '#586e75',
      brightYellow: '#657b83',
      brightBlue: '#839496',
      brightMagenta: '#6c71c4',
      brightCyan: '#93a1a1',
      brightWhite: '#fdf6e3'
    }
  },
  {
    id: 'monokai-pro',
    name: 'Monokai Pro',
    mode: 'dark',
    category: 'classic',
    colors: {
      background: '#2d2a2e',
      foreground: '#fcfcfa',
      cursor: '#ffd866',
      cursorAccent: '#2d2a2e',
      selectionBackground: '#5b595c88',
      black: '#403e41',
      red: '#ff6188',
      green: '#a9dc76',
      yellow: '#ffd866',
      blue: '#fc9867',
      magenta: '#ab9df2',
      cyan: '#78dce8',
      white: '#fcfcfa',
      brightBlack: '#727072',
      brightRed: '#ff6188',
      brightGreen: '#a9dc76',
      brightYellow: '#ffd866',
      brightBlue: '#fc9867',
      brightMagenta: '#ab9df2',
      brightCyan: '#78dce8',
      brightWhite: '#fcfcfa'
    }
  },
  {
    id: 'ayu-dark',
    name: 'Ayu Dark',
    mode: 'dark',
    category: 'modern',
    colors: {
      background: '#0b0e14',
      foreground: '#bfbdb6',
      cursor: '#e6b450',
      cursorAccent: '#0b0e14',
      selectionBackground: '#27374799',
      black: '#11151c',
      red: '#ea6c73',
      green: '#7fd962',
      yellow: '#f9af4f',
      blue: '#53bdfa',
      magenta: '#cda1fa',
      cyan: '#90e1c6',
      white: '#c7c7c7',
      brightBlack: '#686868',
      brightRed: '#f07178',
      brightGreen: '#aad94c',
      brightYellow: '#ffb454',
      brightBlue: '#59c2ff',
      brightMagenta: '#d2a6ff',
      brightCyan: '#95e6cb',
      brightWhite: '#ffffff'
    }
  },
  {
    id: 'ayu-mirage',
    name: 'Ayu Mirage',
    mode: 'dark',
    category: 'modern',
    colors: {
      background: '#1f2430',
      foreground: '#cccac2',
      cursor: '#ffcc66',
      cursorAccent: '#1f2430',
      selectionBackground: '#33415e99',
      black: '#191e2a',
      red: '#ed8274',
      green: '#a6cc70',
      yellow: '#fad07b',
      blue: '#6dcbfa',
      magenta: '#cfbafa',
      cyan: '#90e1c6',
      white: '#c7c7c7',
      brightBlack: '#686868',
      brightRed: '#f28779',
      brightGreen: '#bae67e',
      brightYellow: '#ffd580',
      brightBlue: '#73d0ff',
      brightMagenta: '#d4bfff',
      brightCyan: '#95e6cb',
      brightWhite: '#ffffff'
    }
  },
  {
    id: 'everforest-dark',
    name: 'Everforest Dark',
    mode: 'dark',
    category: 'modern',
    colors: {
      background: '#272e33',
      foreground: '#d3c6aa',
      cursor: '#a7c080',
      cursorAccent: '#272e33',
      selectionBackground: '#414b5099',
      black: '#374145',
      red: '#e67e80',
      green: '#a7c080',
      yellow: '#dbbc7f',
      blue: '#7fbbb3',
      magenta: '#d699b6',
      cyan: '#83c092',
      white: '#d3c6aa',
      brightBlack: '#5c6a72',
      brightRed: '#e67e80',
      brightGreen: '#a7c080',
      brightYellow: '#dbbc7f',
      brightBlue: '#7fbbb3',
      brightMagenta: '#d699b6',
      brightCyan: '#83c092',
      brightWhite: '#e6dec9'
    }
  },
  {
    id: 'kanagawa-wave',
    name: 'Kanagawa Wave',
    mode: 'dark',
    category: 'modern',
    colors: {
      background: '#1f1f28',
      foreground: '#dcd7ba',
      cursor: '#c8c093',
      cursorAccent: '#1f1f28',
      selectionBackground: '#2d4f6799',
      black: '#090618',
      red: '#c34043',
      green: '#76946a',
      yellow: '#c0a36e',
      blue: '#7e9cd8',
      magenta: '#957fb8',
      cyan: '#6a9589',
      white: '#c8c093',
      brightBlack: '#727169',
      brightRed: '#e82424',
      brightGreen: '#98bb6c',
      brightYellow: '#e6c384',
      brightBlue: '#7fb4ca',
      brightMagenta: '#938aa9',
      brightCyan: '#7aa89f',
      brightWhite: '#dcd7ba'
    }
  },
  {
    id: 'material-ocean',
    name: 'Material Ocean',
    mode: 'dark',
    category: 'modern',
    colors: {
      background: '#0f111a',
      foreground: '#8f93a2',
      cursor: '#ffcc00',
      cursorAccent: '#0f111a',
      selectionBackground: '#1f2233aa',
      black: '#0f111a',
      red: '#ff5370',
      green: '#c3e88d',
      yellow: '#ffcb6b',
      blue: '#82aaff',
      magenta: '#c792ea',
      cyan: '#89ddff',
      white: '#eeffff',
      brightBlack: '#464b5d',
      brightRed: '#ff5370',
      brightGreen: '#c3e88d',
      brightYellow: '#ffcb6b',
      brightBlue: '#82aaff',
      brightMagenta: '#c792ea',
      brightCyan: '#89ddff',
      brightWhite: '#ffffff'
    }
  },
  {
    id: 'night-owl',
    name: 'Night Owl',
    mode: 'dark',
    category: 'modern',
    colors: {
      background: '#011627',
      foreground: '#d6deeb',
      cursor: '#80a4c2',
      cursorAccent: '#011627',
      selectionBackground: '#1d3b5399',
      black: '#011627',
      red: '#ef5350',
      green: '#22da6e',
      yellow: '#addb67',
      blue: '#82aaff',
      magenta: '#c792ea',
      cyan: '#21c7a8',
      white: '#ffffff',
      brightBlack: '#575656',
      brightRed: '#ef5350',
      brightGreen: '#22da6e',
      brightYellow: '#ffeb95',
      brightBlue: '#82aaff',
      brightMagenta: '#c792ea',
      brightCyan: '#7fdbca',
      brightWhite: '#ffffff'
    }
  },
  {
    id: 'github-dark-dimmed',
    name: 'GitHub Dark',
    mode: 'dark',
    category: 'classic',
    colors: {
      background: '#0d1117',
      foreground: '#c9d1d9',
      cursor: '#58a6ff',
      cursorAccent: '#0d1117',
      selectionBackground: '#388bfd55',
      black: '#484f58',
      red: '#ff7b72',
      green: '#3fb950',
      yellow: '#d29922',
      blue: '#58a6ff',
      magenta: '#bc8cff',
      cyan: '#39c5cf',
      white: '#b1bac4',
      brightBlack: '#6e7681',
      brightRed: '#ffa198',
      brightGreen: '#56d364',
      brightYellow: '#e3b341',
      brightBlue: '#79c0ff',
      brightMagenta: '#d2a8ff',
      brightCyan: '#56d4dd',
      brightWhite: '#f0f6fc'
    }
  },
  {
    id: 'synthwave-84',
    name: 'SynthWave 84',
    mode: 'dark',
    category: 'modern',
    colors: {
      background: '#1e162e',
      foreground: '#f0ecfe',
      cursor: '#ff7edb',
      cursorAccent: '#1e162e',
      selectionBackground: '#46346599',
      black: '#262335',
      red: '#fe4450',
      green: '#72f1b8',
      yellow: '#fede5d',
      blue: '#03edf9',
      magenta: '#ff7edb',
      cyan: '#36f9f6',
      white: '#f0ecfe',
      brightBlack: '#614d85',
      brightRed: '#fe4450',
      brightGreen: '#72f1b8',
      brightYellow: '#fede5d',
      brightBlue: '#03edf9',
      brightMagenta: '#ff7edb',
      brightCyan: '#36f9f6',
      brightWhite: '#ffffff'
    }
  },
  {
    id: 'prod-crimson-guard',
    name: 'Prod Crimson（生产警戒）',
    mode: 'dark',
    category: 'modern',
    colors: {
      background: '#1e1316',
      foreground: '#f3e7e9',
      cursor: '#f43f5e',
      cursorAccent: '#1e1316',
      selectionBackground: '#88133766',
      black: '#2a1a1f',
      red: '#fb7185',
      green: '#4ade80',
      yellow: '#fbbf24',
      blue: '#60a5fa',
      magenta: '#e879f9',
      cyan: '#22d3ee',
      white: '#e7d7da',
      brightBlack: '#7f5b63',
      brightRed: '#fda4af',
      brightGreen: '#86efac',
      brightYellow: '#fde047',
      brightBlue: '#93c5fd',
      brightMagenta: '#f0abfc',
      brightCyan: '#67e8f9',
      brightWhite: '#fff5f7'
    }
  },
  {
    id: 'catppuccin-latte',
    name: 'Catppuccin Latte',
    mode: 'light',
    category: 'light',
    colors: {
      background: '#eff1f5',
      foreground: '#4c4f69',
      cursor: '#dc8a78',
      cursorAccent: '#eff1f5',
      selectionBackground: '#acb0be66',
      black: '#5c5f77',
      red: '#d20f39',
      green: '#40a02b',
      yellow: '#df8e1d',
      blue: '#1e66f5',
      magenta: '#ea76cb',
      cyan: '#179299',
      white: '#acb0be',
      brightBlack: '#6c6f85',
      brightRed: '#d20f39',
      brightGreen: '#40a02b',
      brightYellow: '#df8e1d',
      brightBlue: '#1e66f5',
      brightMagenta: '#ea76cb',
      brightCyan: '#179299',
      brightWhite: '#bcc0cc'
    }
  },
  {
    id: 'github-light',
    name: 'GitHub Light',
    mode: 'light',
    category: 'light',
    colors: {
      background: '#fafbfd',
      foreground: '#1f2328',
      cursor: '#0969da',
      cursorAccent: '#fafbfd',
      selectionBackground: '#0969da28',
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
    id: 'solarized-light',
    name: 'Solarized Light',
    mode: 'light',
    category: 'light',
    colors: {
      background: '#fdf6e3',
      foreground: '#586e75',
      cursor: '#657b83',
      cursorAccent: '#fdf6e3',
      selectionBackground: '#eee8d5cc',
      black: '#073642',
      red: '#dc322f',
      green: '#859900',
      yellow: '#b58900',
      blue: '#268bd2',
      magenta: '#d33682',
      cyan: '#2aa198',
      white: '#eee8d5',
      brightBlack: '#002b36',
      brightRed: '#cb4b16',
      brightGreen: '#586e75',
      brightYellow: '#657b83',
      brightBlue: '#839496',
      brightMagenta: '#6c71c4',
      brightCyan: '#93a1a1',
      brightWhite: '#fdf6e3'
    }
  },
  {
    id: 'paper-light',
    name: 'Paper Clean',
    mode: 'light',
    category: 'light',
    colors: {
      background: '#f8f9fc',
      foreground: '#23293a',
      cursor: '#2f66e8',
      cursorAccent: '#f8f9fc',
      selectionBackground: '#2f66e828',
      black: '#23293a',
      red: '#cf3442',
      green: '#167d53',
      yellow: '#b4620a',
      blue: '#2962d9',
      magenta: '#7c45d4',
      cyan: '#0d8588',
      white: '#64748b',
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
    id: 'rose-pine-dawn',
    name: 'Rosé Pine Dawn',
    mode: 'light',
    category: 'light',
    colors: {
      background: '#faf4ed',
      foreground: '#575279',
      cursor: '#d7827e',
      cursorAccent: '#faf4ed',
      selectionBackground: '#dfdad9aa',
      black: '#f2e9e1',
      red: '#b4637a',
      green: '#286983',
      yellow: '#ea9d34',
      blue: '#56949f',
      magenta: '#907aa9',
      cyan: '#d7827e',
      white: '#575279',
      brightBlack: '#9893a5',
      brightRed: '#b4637a',
      brightGreen: '#286983',
      brightYellow: '#ea9d34',
      brightBlue: '#56949f',
      brightMagenta: '#907aa9',
      brightCyan: '#d7827e',
      brightWhite: '#575279'
    }
  },
  {
    id: 'eye-care-green',
    name: '豆沙护眼绿',
    mode: 'light',
    category: 'light',
    colors: {
      background: '#eff6f0',
      foreground: '#1f2e24',
      cursor: '#2a7d5f',
      cursorAccent: '#eff6f0',
      selectionBackground: '#2a7d5f2e',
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
    mode: 'light',
    category: 'light',
    colors: {
      background: '#f7f2e5',
      foreground: '#2e2820',
      cursor: '#2f745c',
      cursorAccent: '#f7f2e5',
      selectionBackground: '#2f745c2b',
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
  },
  {
    id: 'mist-slate',
    name: '晴雾瓷青',
    mode: 'light',
    category: 'light',
    colors: {
      background: '#f6fafb',
      foreground: '#1b2b30',
      cursor: '#0f766e',
      cursorAccent: '#f6fafb',
      selectionBackground: '#0f766e28',
      black: '#1b2b30',
      red: '#c83e4b',
      green: '#167c5c',
      yellow: '#b06b12',
      blue: '#2563eb',
      magenta: '#7e4dc9',
      cyan: '#0d7c86',
      white: '#607880',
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
    mode: 'light',
    category: 'light',
    colors: {
      background: '#fbf9f4',
      foreground: '#26231f',
      cursor: '#3b5bdb',
      cursorAccent: '#fbf9f4',
      selectionBackground: '#3b5bdb26',
      black: '#26231f',
      red: '#c53c45',
      green: '#1e7856',
      yellow: '#a86414',
      blue: '#3656ce',
      magenta: '#7c4ab8',
      cyan: '#0f7676',
      white: '#6e665b',
      brightBlack: '#6e665b',
      brightRed: '#d94c55',
      brightGreen: '#278f68',
      brightYellow: '#be751e',
      brightBlue: '#4b6ce6',
      brightMagenta: '#915ecd',
      brightCyan: '#158c8c',
      brightWhite: '#171512'
    }
  }
]

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/

export function isValidHexColor(val?: string): boolean {
  return Boolean(val && HEX_COLOR_RE.test(val.trim()))
}

export function normalizeHexColor(val: string | undefined, fallback: string): string {
  const s = val?.trim()
  if (!s || !HEX_COLOR_RE.test(s)) return fallback
  if (s.length === 4) {
    return `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`
  }
  return s.toLowerCase()
}

export function inferTerminalModeFromBg(bgHex: string): 'dark' | 'light' {
  const clean = normalizeHexColor(bgHex, '#15171c').slice(1, 7)
  const r = Number.parseInt(clean.slice(0, 2), 16)
  const g = Number.parseInt(clean.slice(2, 4), 16)
  const b = Number.parseInt(clean.slice(4, 6), 16)
  const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255
  return lum > 0.56 ? 'light' : 'dark'
}

export function validateAndNormalizeTerminalColors(
  partial: Partial<TerminalThemeColors>,
  base: TerminalThemeColors = BUILTIN_TERMINAL_THEMES[0].colors
): TerminalThemeColors {
  return {
    background: normalizeHexColor(partial.background, base.background),
    foreground: normalizeHexColor(partial.foreground, base.foreground),
    cursor: normalizeHexColor(partial.cursor, base.cursor),
    cursorAccent: normalizeHexColor(partial.cursorAccent, base.cursorAccent || base.background),
    selectionBackground: normalizeHexColor(partial.selectionBackground, base.selectionBackground),
    black: normalizeHexColor(partial.black, base.black),
    red: normalizeHexColor(partial.red, base.red),
    green: normalizeHexColor(partial.green, base.green),
    yellow: normalizeHexColor(partial.yellow, base.yellow),
    blue: normalizeHexColor(partial.blue, base.blue),
    magenta: normalizeHexColor(partial.magenta, base.magenta),
    cyan: normalizeHexColor(partial.cyan, base.cyan),
    white: normalizeHexColor(partial.white, base.white),
    brightBlack: normalizeHexColor(partial.brightBlack, base.brightBlack),
    brightRed: normalizeHexColor(partial.brightRed, base.brightRed),
    brightGreen: normalizeHexColor(partial.brightGreen, base.brightGreen),
    brightYellow: normalizeHexColor(partial.brightYellow, base.brightYellow),
    brightBlue: normalizeHexColor(partial.brightBlue, base.brightBlue),
    brightMagenta: normalizeHexColor(partial.brightMagenta, base.brightMagenta),
    brightCyan: normalizeHexColor(partial.brightCyan, base.brightCyan),
    brightWhite: normalizeHexColor(partial.brightWhite, base.brightWhite)
  }
}

export function terminalColorsToXtermTheme(colors: TerminalThemeColors): ITheme {
  return {
    background: colors.background,
    foreground: colors.foreground,
    cursor: colors.cursor,
    cursorAccent: colors.cursorAccent || colors.background,
    selectionBackground: colors.selectionBackground,
    black: colors.black,
    red: colors.red,
    green: colors.green,
    yellow: colors.yellow,
    blue: colors.blue,
    magenta: colors.magenta,
    cyan: colors.cyan,
    white: colors.white,
    brightBlack: colors.brightBlack,
    brightRed: colors.brightRed,
    brightGreen: colors.brightGreen,
    brightYellow: colors.brightYellow,
    brightBlue: colors.brightBlue,
    brightMagenta: colors.brightMagenta,
    brightCyan: colors.brightCyan,
    brightWhite: colors.brightWhite
  }
}

export type CustomTerminalThemeLike =
  | CustomTerminalTheme
  | {
      id: string
      name: string
      mode?: 'dark' | 'light' | string
      colors: Partial<TerminalThemeColors>
    }

function extractCustomThemeColors(item: CustomTerminalThemeLike): Partial<TerminalThemeColors> {
  if ('colors' in item && item.colors && typeof item.colors === 'object') {
    return item.colors
  }
  const flat = item as CustomTerminalTheme
  return {
    background: flat.background,
    foreground: flat.foreground,
    cursor: flat.cursor,
    cursorAccent: flat.cursorAccent,
    selectionBackground: flat.selectionBackground,
    black: flat.black,
    red: flat.red,
    green: flat.green,
    yellow: flat.yellow,
    blue: flat.blue,
    magenta: flat.magenta,
    cyan: flat.cyan,
    white: flat.white,
    brightBlack: flat.brightBlack,
    brightRed: flat.brightRed,
    brightGreen: flat.brightGreen,
    brightYellow: flat.brightYellow,
    brightBlue: flat.brightBlue,
    brightMagenta: flat.brightMagenta,
    brightCyan: flat.brightCyan,
    brightWhite: flat.brightWhite
  }
}

export function toCustomTerminalThemeRecord(
  id: string,
  name: string,
  colors: TerminalThemeColors,
  mode?: 'dark' | 'light'
): CustomTerminalTheme {
  const norm = validateAndNormalizeTerminalColors(colors)
  return {
    id,
    name: name.trim() || 'Custom Theme',
    mode: mode ?? inferTerminalModeFromBg(norm.background),
    foreground: norm.foreground,
    background: norm.background,
    cursor: norm.cursor,
    cursorAccent: norm.cursorAccent,
    selectionBackground: norm.selectionBackground,
    black: norm.black,
    red: norm.red,
    green: norm.green,
    yellow: norm.yellow,
    blue: norm.blue,
    magenta: norm.magenta,
    cyan: norm.cyan,
    white: norm.white,
    brightBlack: norm.brightBlack,
    brightRed: norm.brightRed,
    brightGreen: norm.brightGreen,
    brightYellow: norm.brightYellow,
    brightBlue: norm.brightBlue,
    brightMagenta: norm.brightMagenta,
    brightCyan: norm.brightCyan,
    brightWhite: norm.brightWhite
  }
}

export function findTerminalThemePreset(
  id: string | undefined,
  customThemes?: CustomTerminalThemeLike[]
): TerminalThemePreset | undefined {
  if (!id || id === 'follow-ui') return undefined
  const builtin = BUILTIN_TERMINAL_THEMES.find((t) => t.id === id)
  if (builtin) return builtin
  const custom = customThemes?.find((t) => t.id === id)
  if (!custom) return undefined
  const colors = validateAndNormalizeTerminalColors(extractCustomThemeColors(custom))
  const mode =
    custom.mode === 'light' || custom.mode === 'dark'
      ? custom.mode
      : inferTerminalModeFromBg(colors.background)
  return {
    id: custom.id,
    name: custom.name || 'Custom Theme',
    mode,
    category: 'custom',
    colors
  }
}

export function listAllTerminalThemes(
  customThemes?: CustomTerminalThemeLike[]
): TerminalThemePreset[] {
  const extras: TerminalThemePreset[] = (customThemes || []).map((c) => {
    const colors = validateAndNormalizeTerminalColors(extractCustomThemeColors(c))
    const mode =
      c.mode === 'light' || c.mode === 'dark'
        ? c.mode
        : inferTerminalModeFromBg(colors.background)
    return {
      id: c.id,
      name: c.name || 'Custom Theme',
      mode,
      category: 'custom',
      colors
    }
  })
  return [...extras, ...BUILTIN_TERMINAL_THEMES]
}

const ITERM_KEY_MAP: Record<string, keyof TerminalThemeColors> = {
  'Background Color': 'background',
  'Foreground Color': 'foreground',
  'Cursor Color': 'cursor',
  'Cursor Text Color': 'cursorAccent',
  'Selection Color': 'selectionBackground',
  'Ansi 0 Color': 'black',
  'Ansi 1 Color': 'red',
  'Ansi 2 Color': 'green',
  'Ansi 3 Color': 'yellow',
  'Ansi 4 Color': 'blue',
  'Ansi 5 Color': 'magenta',
  'Ansi 6 Color': 'cyan',
  'Ansi 7 Color': 'white',
  'Ansi 8 Color': 'brightBlack',
  'Ansi 9 Color': 'brightRed',
  'Ansi 10 Color': 'brightGreen',
  'Ansi 11 Color': 'brightYellow',
  'Ansi 12 Color': 'brightBlue',
  'Ansi 13 Color': 'brightMagenta',
  'Ansi 14 Color': 'brightCyan',
  'Ansi 15 Color': 'brightWhite'
}

function componentToHexByte(val: number): string {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(val) ? val : 0))
  return Math.round(clamped * 255)
    .toString(16)
    .padStart(2, '0')
}

/**
 * 轻量零依赖 `.itermcolors` XML Plist 解析器
 */
export function parseItermColorsXml(
  xmlText: string,
  fileName?: string
): { name: string; mode: 'dark' | 'light'; colors: TerminalThemeColors } {
  const parser = new DOMParser()
  const doc = parser.parseFromString(xmlText, 'application/xml')
  const parseErr = doc.querySelector('parsererror')
  if (parseErr) {
    throw new Error('无效的 .itermcolors XML 文件格式')
  }
  const rootDict = doc.querySelector('plist > dict')
  if (!rootDict) {
    throw new Error('未在文件中找到 plist 颜色字典节点')
  }

  const extracted: Partial<TerminalThemeColors> = {}
  const children = Array.from(rootDict.children)
  let matchedSlots = 0

  for (let i = 0; i < children.length - 1; i++) {
    const keyEl = children[i]
    const valEl = children[i + 1]
    if (keyEl.tagName !== 'key' || valEl.tagName !== 'dict') continue
    const slotKey = ITERM_KEY_MAP[keyEl.textContent?.trim() || '']
    if (!slotKey) continue

    const sub = Array.from(valEl.children)
    let r = 0
    let g = 0
    let b = 0
    let a = 1
    let hasChannel = false
    for (let j = 0; j < sub.length - 1; j++) {
      if (sub[j].tagName !== 'key') continue
      const compName = sub[j].textContent?.trim()
      const numVal = Number.parseFloat(sub[j + 1].textContent?.trim() || '')
      if (!Number.isFinite(numVal)) continue
      if (compName === 'Red Component') {
        r = numVal
        hasChannel = true
      } else if (compName === 'Green Component') {
        g = numVal
        hasChannel = true
      } else if (compName === 'Blue Component') {
        b = numVal
        hasChannel = true
      } else if (compName === 'Alpha Component') {
        a = numVal
      }
    }
    if (!hasChannel) continue
    let hex = `#${componentToHexByte(r)}${componentToHexByte(g)}${componentToHexByte(b)}`
    if (slotKey === 'selectionBackground' && a < 0.99) {
      hex += componentToHexByte(a)
    } else if (slotKey === 'selectionBackground') {
      hex += '66'
    }
    extracted[slotKey] = hex
    matchedSlots++
  }

  if (matchedSlots < 2) {
    throw new Error('文件中缺少足够的终端配色色槽（至少需含前景/背景色）')
  }

  const base =
    extracted.background && inferTerminalModeFromBg(extracted.background) === 'light'
      ? BUILTIN_TERMINAL_THEMES.find((t) => t.id === 'paper-light')!.colors
      : BUILTIN_TERMINAL_THEMES[0].colors
  const colors = validateAndNormalizeTerminalColors(extracted, base)
  const cleanName = (fileName || 'Imported Theme')
    .replace(/\.itermcolors$/i, '')
    .replace(/[_-]+/g, ' ')
    .trim()

  return {
    name: cleanName || 'Imported Theme',
    mode: inferTerminalModeFromBg(colors.background),
    colors
  }
}
