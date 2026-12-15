import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState
} from 'react'
import { toast } from 'sonner'
import {
  HighlightStyle,
  StreamLanguage,
  bracketMatching,
  indentOnInput,
  indentUnit,
  syntaxHighlighting
} from '@codemirror/language'
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
  redo,
  redoDepth,
  undo,
  undoDepth
} from '@codemirror/commands'
import { selectNextOccurrence, selectSelectionMatches } from '@codemirror/search'
import { Compartment, EditorSelection, EditorState, StateEffect, StateField, type Extension, type Text } from '@codemirror/state'
import {
  Decoration,
  type DecorationSet,
  EditorView,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers
} from '@codemirror/view'
import { tags } from '@lezer/highlight'
import {
  AlertTriangle,
  FileWarning,
  GitCompareArrows,
  Lock,
  LockOpen,
  Settings
} from '@/components/icons'
import { backendApi } from '@/api/backend'
import { resolveCachedServerPath } from '@/components/sftp/sftpCache'
import { useShallow } from 'zustand/react/shallow'
import { resolveEffectiveShellTheme } from '@/lib/themes'
import { cn } from '@/lib/utils'
import { useHostsStore } from '@/stores/hostsStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { registerEditorSaver, useUiStore, type ViewerOpenMode } from '@/stores/uiStore'
import type {
  EditableFile,
  EditorTabSize,
  FileChunkResponse,
  LargeFileMeta,
  SftpSaveEditableResult
} from '@/types/arcssh'
import {
  EditorFindReplaceBar,
  type EditorFindBarMode,
  type EditorFindReplaceBarHandle,
  EditorGotoLineBar,
  type GotoLineTarget
} from '@/components/sftp/EditorFindReplaceBar'
import {
  applyEditorViewChanges,
  clearEditorSearchHighlight,
  computeReplacementText,
  dispatchEditorSearchHighlight,
  editorSearchHighlightExtension,
  findNextMatchIndex,
  findSearchMatches,
  replaceAllMatches,
  scrollEditorToMatch,
  type EditorSearchMatch,
  type EditorSearchOptions,
  type SearchTextRange
} from '@/components/sftp/editorSearchEngine'
import {
  LARGE_FILE_INITIAL_WINDOW_BYTES,
  inspectLargeFile,
  openFileSmart
} from '@/components/sftp/largeFileApi'
import { LargeFileViewer, type LargeFileViewerHandle } from '@/components/sftp/LargeFileViewer'
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'

const SFTP_ENTRY_UPDATED_EVENT = 'arcssh:sftp-entry-updated'
const LARGE_FILE_BRACKET_THRESHOLD = 1024 * 1024
const UNDO_CLEAN_CHECK_MAX_CHARS = 256 * 1024

export type FileEncoding = 'utf-8' | 'gbk'
export type LineEnding = 'LF' | 'CRLF'

export interface LanguageSpec {
  key: string
  label: string
  load: (() => Promise<Extension>) | null
}

const languageCache = new Map<string, Promise<Extension>>()

const BINARY_PREVIEW_EXTS = new Set([
  '.gz', '.tgz', '.tar', '.zip', '.xz', '.bz2', '.7z', '.rar', '.jar', '.war', '.ear', '.deb', '.rpm',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.avif', '.tiff', '.psd',
  '.mp3', '.wav', '.flac', '.ogg', '.mp4', '.mkv', '.avi', '.mov', '.webm',
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.o', '.a', '.class', '.pyc', '.wasm',
  '.db', '.sqlite', '.sqlite3', '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.iso', '.img', '.dmg', '.apk', '.ipa'
])

export function isLikelyPreviewableTextFile(
  fileName: string,
  _sizeBytes?: number,
  _maxEditFileSizeMB?: number
): boolean {
  const lower = fileName.toLowerCase()
  const dotIdx = lower.lastIndexOf('.')
  const ext = dotIdx > 0 ? lower.slice(dotIdx) : ''
  if (ext && BINARY_PREVIEW_EXTS.has(ext)) return false
  return !(lower.endsWith('.tar.gz') || lower.endsWith('.tar.xz') || lower.endsWith('.tar.bz2'))
}

const darkHighlight = HighlightStyle.define([
  { tag: [tags.keyword, tags.operatorKeyword, tags.modifier], color: '#c678dd' },
  { tag: [tags.string, tags.special(tags.string)], color: '#98c379' },
  { tag: [tags.number, tags.bool, tags.atom, tags.null], color: '#d19a66' },
  { tag: [tags.comment, tags.lineComment, tags.blockComment], color: '#6b7280', fontStyle: 'italic' },
  { tag: [tags.propertyName, tags.attributeName, tags.variableName], color: '#61afef' },
  { tag: [tags.function(tags.variableName), tags.labelName], color: '#e5c07b' },
  { tag: [tags.typeName, tags.className, tags.tagName], color: '#e06c75' },
  { tag: [tags.punctuation, tags.bracket], color: '#9ca3af' }
])

const lightHighlight = HighlightStyle.define([
  { tag: [tags.keyword, tags.operatorKeyword, tags.modifier], color: '#7c3aed' },
  { tag: [tags.string, tags.special(tags.string)], color: '#15803d' },
  { tag: [tags.number, tags.bool, tags.atom, tags.null], color: '#b45309' },
  { tag: [tags.comment, tags.lineComment, tags.blockComment], color: '#64748b', fontStyle: 'italic' },
  { tag: [tags.propertyName, tags.attributeName, tags.variableName], color: '#1d4ed8' },
  { tag: [tags.function(tags.variableName), tags.labelName], color: '#0f766e' },
  { tag: [tags.typeName, tags.className, tags.tagName], color: '#be123c' },
  { tag: [tags.punctuation, tags.bracket], color: '#475569' }
])

type LegacyStreamParser = Parameters<typeof StreamLanguage.define>[0]

function legacyLang(loader: () => Promise<LegacyStreamParser>): () => Promise<Extension> {
  return () => loader().then((parser) => StreamLanguage.define(parser))
}

const PLAIN_LANG_SPEC: LanguageSpec = { key: 'plain', label: '纯文本', load: null }

/** 轻量级日志流式高亮：识别时间戳、日志级别、IP/路径、键值对、数字与引号串 */
const logStreamParser: LegacyStreamParser = {
  token(stream) {
    if (stream.eatSpace()) return null

    if (
      stream.match(
        /^\d{4}[-/]\d{2}[-/]\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})?)?/
      )
    ) {
      return 'labelName'
    }
    if (stream.match(/^\d{2}:\d{2}:\d{2}(?:[.,]\d{1,6})?/)) {
      return 'labelName'
    }
    if (
      stream.match(
        /^(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}/
      )
    ) {
      return 'labelName'
    }
    if (stream.match(/^[\[\](){}]+/)) {
      return 'bracket'
    }
    if (stream.match(/^"(?:[^"\\]|\\.)*"?/) || stream.match(/^'(?:[^'\\]|\\.)*'?/)) {
      return 'string'
    }
    if (
      stream.match(
        /^(?:FATAL|PANIC|CRITICAL|CRIT|ERROR|ERR|FAIL|FAILED|EXCEPTION|ALERT|EMERG)(?![A-Za-z0-9_])/i
      )
    ) {
      return 'typeName'
    }
    if (stream.match(/^(?:WARN|WARNING|DEPRECATED)(?![A-Za-z0-9_])/i)) {
      return 'number'
    }
    if (stream.match(/^(?:INFO|NOTICE|SUCCESS|OK)(?![A-Za-z0-9_])/i)) {
      return 'propertyName'
    }
    if (stream.match(/^(?:DEBUG|TRACE)(?![A-Za-z0-9_])/i)) {
      return 'comment'
    }
    if (
      stream.match(/^https?:\/\/[^\s"']+/) ||
      stream.match(/^\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]*/)
    ) {
      return 'keyword'
    }
    if (stream.match(/^\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?(?![0-9.])/)) {
      return 'propertyName'
    }
    if (stream.match(/^[A-Za-z_][A-Za-z0-9_.-]*(?==)/)) {
      return 'propertyName'
    }
    if (stream.match(/^-?\d+(?:\.\d+)?(?:ms|us|ns|s|m|h|KB|MB|GB|B|%)?(?![A-Za-z0-9_])/i)) {
      return 'number'
    }
    if (stream.match(/^[A-Za-z_][A-Za-z0-9_]*/)) {
      return null
    }
    stream.next()
    return null
  }
}

const LANG_SPECS: Record<string, LanguageSpec> = {
  log: {
    key: 'log',
    label: '日志',
    load: () => Promise.resolve(StreamLanguage.define(logStreamParser))
  },
  // 容器、Web 服务器与基础设施配置
  dockerfile: {
    key: 'dockerfile',
    label: 'Dockerfile',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/dockerfile').then((m) => m.dockerFile))
  },
  nginx: {
    key: 'nginx',
    label: 'Nginx',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/nginx').then((m) => m.nginx))
  },
  caddyfile: {
    key: 'caddyfile',
    label: 'Caddyfile',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/nginx').then((m) => m.nginx))
  },
  systemd: {
    key: 'systemd',
    label: 'Systemd',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/properties').then((m) => m.properties))
  },
  makefile: {
    key: 'makefile',
    label: 'Makefile',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/shell').then((m) => m.shell))
  },
  cmake: {
    key: 'cmake',
    label: 'CMake',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/cmake').then((m) => m.cmake))
  },
  puppet: {
    key: 'puppet',
    label: 'Puppet',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/puppet').then((m) => m.puppet))
  },
  jinja2: {
    key: 'jinja2',
    label: 'Jinja2',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/jinja2').then((m) => m.jinja2))
  },
  rpm: {
    key: 'rpm',
    label: 'RPM Spec',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/rpm').then((m) => m.rpmSpec))
  },

  // Shell 与自动化脚本
  shell: {
    key: 'shell',
    label: 'Shell',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/shell').then((m) => m.shell))
  },
  powershell: {
    key: 'powershell',
    label: 'PowerShell',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/powershell').then((m) => m.powerShell))
  },

  // 配置、数据序列化与文档
  json: { key: 'json', label: 'JSON', load: () => import('@codemirror/lang-json').then((m) => m.json()) },
  json5: { key: 'json5', label: 'JSON5', load: () => import('@codemirror/lang-javascript').then((m) => m.javascript()) },
  jsonc: { key: 'jsonc', label: 'JSONC', load: () => import('@codemirror/lang-javascript').then((m) => m.javascript()) },
  yaml: { key: 'yaml', label: 'YAML', load: () => import('@codemirror/lang-yaml').then((m) => m.yaml()) },
  toml: {
    key: 'toml',
    label: 'TOML',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/toml').then((m) => m.toml))
  },
  properties: {
    key: 'properties',
    label: '配置',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/properties').then((m) => m.properties))
  },
  xml: { key: 'xml', label: 'XML', load: () => import('@codemirror/lang-xml').then((m) => m.xml()) },
  svg: { key: 'svg', label: 'SVG', load: () => import('@codemirror/lang-xml').then((m) => m.xml()) },
  dtd: {
    key: 'dtd',
    label: 'DTD',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/dtd').then((m) => m.dtd))
  },
  xquery: {
    key: 'xquery',
    label: 'XQuery',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/xquery').then((m) => m.xQuery))
  },
  markdown: { key: 'markdown', label: 'Markdown', load: () => import('@codemirror/lang-markdown').then((m) => m.markdown()) },
  latex: {
    key: 'latex',
    label: 'LaTeX',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/stex').then((m) => m.stex))
  },

  // 网络协议、接口契约、差异补丁与证书
  protobuf: {
    key: 'protobuf',
    label: 'Protobuf',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/protobuf').then((m) => m.protobuf))
  },
  diff: {
    key: 'diff',
    label: 'Diff / Patch',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/diff').then((m) => m.diff))
  },
  http: {
    key: 'http',
    label: 'HTTP',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/http').then((m) => m.http))
  },
  pem: {
    key: 'pem',
    label: 'PEM / 证书',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/asciiarmor').then((m) => m.asciiArmor))
  },

  // 前端与 Web 模板样式
  html: { key: 'html', label: 'HTML', load: () => import('@codemirror/lang-html').then((m) => m.html()) },
  vue: {
    key: 'vue',
    label: 'Vue',
    load: () => import('@codemirror/lang-html').then((m) => m.html({ matchClosingTags: false, selfClosingTags: true }))
  },
  svelte: {
    key: 'svelte',
    label: 'Svelte',
    load: () => import('@codemirror/lang-html').then((m) => m.html({ matchClosingTags: false, selfClosingTags: true }))
  },
  astro: {
    key: 'astro',
    label: 'Astro',
    load: () => import('@codemirror/lang-html').then((m) => m.html({ matchClosingTags: false, selfClosingTags: true }))
  },
  php: {
    key: 'php',
    label: 'PHP',
    load: () => import('@codemirror/lang-html').then((m) => m.html({ matchClosingTags: false, selfClosingTags: true }))
  },
  pug: {
    key: 'pug',
    label: 'Pug',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/pug').then((m) => m.pug))
  },
  velocity: {
    key: 'velocity',
    label: 'Velocity',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/velocity').then((m) => m.velocity))
  },
  css: { key: 'css', label: 'CSS', load: () => import('@codemirror/lang-css').then((m) => m.css()) },
  scss: {
    key: 'scss',
    label: 'SCSS',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/css').then((m) => m.sCSS))
  },
  sass: {
    key: 'sass',
    label: 'Sass',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/sass').then((m) => m.sass))
  },
  less: {
    key: 'less',
    label: 'Less',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/css').then((m) => m.less))
  },
  stylus: {
    key: 'stylus',
    label: 'Stylus',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/stylus').then((m) => m.stylus))
  },
  javascript: {
    key: 'javascript',
    label: 'JavaScript',
    load: () => import('@codemirror/lang-javascript').then((m) => m.javascript())
  },
  jsx: {
    key: 'jsx',
    label: 'JSX',
    load: () => import('@codemirror/lang-javascript').then((m) => m.javascript({ jsx: true }))
  },
  typescript: {
    key: 'typescript',
    label: 'TypeScript',
    load: () => import('@codemirror/lang-javascript').then((m) => m.javascript({ typescript: true }))
  },
  tsx: {
    key: 'tsx',
    label: 'TSX',
    load: () => import('@codemirror/lang-javascript').then((m) => m.javascript({ typescript: true, jsx: true }))
  },
  coffeescript: {
    key: 'coffeescript',
    label: 'CoffeeScript',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/coffeescript').then((m) => m.coffeeScript))
  },

  // 数据库与查询语言
  sql: { key: 'sql', label: 'SQL', load: () => import('@codemirror/lang-sql').then((m) => m.sql()) },
  mysql: {
    key: 'mysql',
    label: 'MySQL',
    load: () => import('@codemirror/lang-sql').then((m) => m.sql({ dialect: m.MySQL }))
  },
  pgsql: {
    key: 'pgsql',
    label: 'PostgreSQL',
    load: () => import('@codemirror/lang-sql').then((m) => m.sql({ dialect: m.PostgreSQL }))
  },
  plsql: {
    key: 'plsql',
    label: 'PL/SQL',
    load: () => import('@codemirror/lang-sql').then((m) => m.sql({ dialect: m.PLSQL }))
  },
  cypher: {
    key: 'cypher',
    label: 'Cypher',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/cypher').then((m) => m.cypher))
  },
  sparql: {
    key: 'sparql',
    label: 'SPARQL',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/sparql').then((m) => m.sparql))
  },
  turtle: {
    key: 'turtle',
    label: 'Turtle',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/turtle').then((m) => m.turtle))
  },

  // 后端、系统与主流编程语言
  go: {
    key: 'go',
    label: 'Go',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/go').then((m) => m.go))
  },
  rust: {
    key: 'rust',
    label: 'Rust',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/rust').then((m) => m.rust))
  },
  c: {
    key: 'c',
    label: 'C',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/clike').then((m) => m.c))
  },
  cpp: {
    key: 'cpp',
    label: 'C++',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/clike').then((m) => m.cpp))
  },
  csharp: {
    key: 'csharp',
    label: 'C#',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/clike').then((m) => m.csharp))
  },
  objc: {
    key: 'objc',
    label: 'Objective-C',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/clike').then((m) => m.objectiveC))
  },
  objcpp: {
    key: 'objcpp',
    label: 'Objective-C++',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/clike').then((m) => m.objectiveCpp))
  },
  java: { key: 'java', label: 'Java', load: () => import('@codemirror/lang-java').then((m) => m.java()) },
  kotlin: {
    key: 'kotlin',
    label: 'Kotlin',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/clike').then((m) => m.kotlin))
  },
  scala: {
    key: 'scala',
    label: 'Scala',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/clike').then((m) => m.scala))
  },
  groovy: {
    key: 'groovy',
    label: 'Groovy',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/groovy').then((m) => m.groovy))
  },
  python: { key: 'python', label: 'Python', load: () => import('@codemirror/lang-python').then((m) => m.python()) },
  ruby: {
    key: 'ruby',
    label: 'Ruby',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/ruby').then((m) => m.ruby))
  },
  perl: {
    key: 'perl',
    label: 'Perl',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/perl').then((m) => m.perl))
  },
  lua: {
    key: 'lua',
    label: 'Lua',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/lua').then((m) => m.lua))
  },
  r: {
    key: 'r',
    label: 'R',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/r').then((m) => m.r))
  },
  julia: {
    key: 'julia',
    label: 'Julia',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/julia').then((m) => m.julia))
  },
  swift: {
    key: 'swift',
    label: 'Swift',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/swift').then((m) => m.swift))
  },
  dart: {
    key: 'dart',
    label: 'Dart',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/clike').then((m) => m.dart))
  },
  haskell: {
    key: 'haskell',
    label: 'Haskell',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/haskell').then((m) => m.haskell))
  },
  erlang: {
    key: 'erlang',
    label: 'Erlang',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/erlang').then((m) => m.erlang))
  },
  clojure: {
    key: 'clojure',
    label: 'Clojure',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/clojure').then((m) => m.clojure))
  },
  elm: {
    key: 'elm',
    label: 'Elm',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/elm').then((m) => m.elm))
  },
  crystal: {
    key: 'crystal',
    label: 'Crystal',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/crystal').then((m) => m.crystal))
  },
  d: {
    key: 'd',
    label: 'D',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/d').then((m) => m.d))
  },
  pascal: {
    key: 'pascal',
    label: 'Pascal',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/pascal').then((m) => m.pascal))
  },
  fortran: {
    key: 'fortran',
    label: 'Fortran',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/fortran').then((m) => m.fortran))
  },
  verilog: {
    key: 'verilog',
    label: 'Verilog',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/verilog').then((m) => m.verilog))
  },
  vhdl: {
    key: 'vhdl',
    label: 'VHDL',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/vhdl').then((m) => m.vhdl))
  },
  tcl: {
    key: 'tcl',
    label: 'Tcl',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/tcl').then((m) => m.tcl))
  },
  scheme: {
    key: 'scheme',
    label: 'Scheme',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/scheme').then((m) => m.scheme))
  },
  commonlisp: {
    key: 'commonlisp',
    label: 'Common Lisp',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/commonlisp').then((m) => m.commonLisp))
  },
  fsharp: {
    key: 'fsharp',
    label: 'F#',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/mllike').then((m) => m.fSharp))
  },
  ocaml: {
    key: 'ocaml',
    label: 'OCaml',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/mllike').then((m) => m.oCaml))
  },
  gherkin: {
    key: 'gherkin',
    label: 'Gherkin',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/gherkin').then((m) => m.gherkin))
  },
  asm: {
    key: 'asm',
    label: 'Assembly',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/gas').then((m) => m.gas))
  },
  wast: {
    key: 'wast',
    label: 'WebAssembly',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/wast').then((m) => m.wast))
  },
  vb: {
    key: 'vb',
    label: 'Visual Basic',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/vb').then((m) => m.vb))
  },
  vbscript: {
    key: 'vbscript',
    label: 'VBScript',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/vbscript').then((m) => m.vbScript))
  },
  octave: {
    key: 'octave',
    label: 'Octave / MATLAB',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/octave').then((m) => m.octave))
  },
  nsis: {
    key: 'nsis',
    label: 'NSIS',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/nsis').then((m) => m.nsis))
  },
  troff: {
    key: 'troff',
    label: 'Troff / Man',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/troff').then((m) => m.troff))
  },
  asn1: {
    key: 'asn1',
    label: 'ASN.1',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/asn1').then((m) => m.asn1({})))
  },
  mbox: {
    key: 'mbox',
    label: 'Mbox / Email',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/mbox').then((m) => m.mbox))
  },
  sieve: {
    key: 'sieve',
    label: 'Sieve',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/sieve').then((m) => m.sieve))
  },
  ebnf: {
    key: 'ebnf',
    label: 'EBNF',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/ebnf').then((m) => m.ebnf))
  },
  haxe: {
    key: 'haxe',
    label: 'Haxe',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/haxe').then((m) => m.haxe))
  },
  hxml: {
    key: 'hxml',
    label: 'HXML',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/haxe').then((m) => m.hxml))
  },
  webidl: {
    key: 'webidl',
    label: 'WebIDL',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/webidl').then((m) => m.webIDL))
  },
  idl: {
    key: 'idl',
    label: 'IDL',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/idl').then((m) => m.idl))
  },
  asterisk: {
    key: 'asterisk',
    label: 'Asterisk',
    load: legacyLang(() => import('@codemirror/legacy-modes/mode/asterisk').then((m) => m.asterisk))
  }
}

const EXACT_NAME_TO_LANG: Record<string, string> = {
  dockerfile: 'dockerfile',
  containerfile: 'dockerfile',
  makefile: 'makefile',
  gnumakefile: 'makefile',
  'makefile.am': 'makefile',
  'makefile.in': 'makefile',
  justfile: 'makefile',
  '.justfile': 'makefile',
  'cmakelists.txt': 'cmake',
  jenkinsfile: 'groovy',
  'build.gradle': 'groovy',
  'settings.gradle': 'groovy',
  'build.gradle.kts': 'kotlin',
  'settings.gradle.kts': 'kotlin',
  'gradle.properties': 'properties',
  vagrantfile: 'ruby',
  brewfile: 'ruby',
  rakefile: 'ruby',
  gemfile: 'ruby',
  podfile: 'ruby',
  fastfile: 'ruby',
  guardfile: 'ruby',
  berksfile: 'ruby',
  capfile: 'ruby',
  dangerfile: 'ruby',
  caddyfile: 'caddyfile',
  'nginx.conf': 'nginx',
  'haproxy.cfg': 'properties',
  'supervisord.conf': 'properties',
  'redis.conf': 'properties',
  'sentinel.conf': 'properties',
  'my.cnf': 'properties',
  'sysctl.conf': 'properties',
  'resolv.conf': 'properties',
  'limits.conf': 'properties',
  'nsswitch.conf': 'properties',
  'ld.so.conf': 'properties',
  'logrotate.conf': 'properties',
  sshd_config: 'properties',
  ssh_config: 'properties',
  authorized_keys: 'properties',
  authorized_keys2: 'properties',
  known_hosts: 'properties',
  'known_hosts.old': 'properties',
  hosts: 'properties',
  'hosts.allow': 'properties',
  'hosts.deny': 'properties',
  exports: 'properties',
  fstab: 'properties',
  crontab: 'properties',
  sudoers: 'properties',
  procfile: 'properties',
  '.gitignore': 'properties',
  '.dockerignore': 'properties',
  '.npmignore': 'properties',
  '.hgignore': 'properties',
  '.eslintignore': 'properties',
  '.prettierignore': 'properties',
  '.gitconfig': 'properties',
  '.gitmodules': 'properties',
  '.gitattributes': 'properties',
  '.editorconfig': 'properties',
  '.npmrc': 'properties',
  '.yarnrc': 'properties',
  '.pypirc': 'properties',
  '.curlrc': 'properties',
  '.wgetrc': 'properties',
  '.htaccess': 'properties',
  '.babelrc': 'jsonc',
  '.eslintrc': 'jsonc',
  '.prettierrc': 'jsonc',
  '.swcrc': 'jsonc',
  '.stylelintrc': 'jsonc',
  '.commitlintrc': 'jsonc',
  '.lintstagedrc': 'jsonc',
  '.jshintrc': 'jsonc',
  '.envrc': 'shell',
  '.bashrc': 'shell',
  '.bash_profile': 'shell',
  '.bash_logout': 'shell',
  '.bash_aliases': 'shell',
  '.zshrc': 'shell',
  '.zshenv': 'shell',
  '.zprofile': 'shell',
  '.zlogin': 'shell',
  '.profile': 'shell',
  '.kshrc': 'shell',
  '.cshrc': 'shell',
  '.tcshrc': 'shell',
  '.aliases': 'shell',
  bashrc: 'shell',
  zshrc: 'shell',
  profile: 'shell',
  'cargo.toml': 'toml',
  'pyproject.toml': 'toml',
  'rust-toolchain.toml': 'toml',
  'cargo.lock': 'toml',
  'poetry.lock': 'toml',
  'pdm.lock': 'toml',
  'uv.lock': 'toml',
  pipfile: 'toml',
  'pipfile.lock': 'json',
  'package.json': 'json',
  'package-lock.json': 'json',
  'bun.lock': 'jsonc',
  'tsconfig.json': 'jsonc',
  'jsconfig.json': 'jsonc',
  'devcontainer.json': 'jsonc',
  '.devcontainer.json': 'jsonc',
  'composer.json': 'json',
  'composer.lock': 'json',
  'yarn.lock': 'yaml',
  'docker-compose.yml': 'yaml',
  'docker-compose.yaml': 'yaml',
  'compose.yml': 'yaml',
  'compose.yaml': 'yaml',
  'go.mod': 'go',
  'go.work': 'go',
  'go.sum': 'properties',
  'go.work.sum': 'properties',
  'pom.xml': 'xml',
  syslog: 'log',
  messages: 'log',
  dmesg: 'log',
  'catalina.out': 'log',
  'kern.log': 'log',
  'auth.log': 'log',
  'daemon.log': 'log'
}

const EXT_TO_LANG: Record<string, string> = {
  // Go / Rust / 系统与 JVM 语言
  '.go': 'go',
  '.rs': 'rust',
  '.c': 'c',
  '.h': 'c',
  '.cpp': 'cpp',
  '.cc': 'cpp',
  '.cxx': 'cpp',
  '.hpp': 'cpp',
  '.hh': 'cpp',
  '.hxx': 'cpp',
  '.ipp': 'cpp',
  '.tpp': 'cpp',
  '.cs': 'csharp',
  '.csx': 'csharp',
  '.m': 'objc',
  '.mm': 'objcpp',
  '.java': 'java',
  '.kt': 'kotlin',
  '.kts': 'kotlin',
  '.scala': 'scala',
  '.sc': 'scala',
  '.sbt': 'scala',
  '.groovy': 'groovy',
  '.gvy': 'groovy',
  '.gy': 'groovy',
  '.gsh': 'groovy',
  '.gradle': 'groovy',
  '.swift': 'swift',
  '.dart': 'dart',

  // 脚本、函数式与科学计算语言
  '.py': 'python',
  '.pyw': 'python',
  '.pyi': 'python',
  '.pyx': 'python',
  '.pxd': 'python',
  '.php': 'php',
  '.phtml': 'php',
  '.php5': 'php',
  '.php7': 'php',
  '.php8': 'php',
  '.phps': 'php',
  '.rb': 'ruby',
  '.rake': 'ruby',
  '.gemspec': 'ruby',
  '.podspec': 'ruby',
  '.ru': 'ruby',
  '.pl': 'perl',
  '.pm': 'perl',
  '.t': 'perl',
  '.pod': 'perl',
  '.lua': 'lua',
  '.r': 'r',
  '.rmd': 'r',
  '.jl': 'julia',
  '.hs': 'haskell',
  '.lhs': 'haskell',
  '.erl': 'erlang',
  '.hrl': 'erlang',
  '.escript': 'erlang',
  '.clj': 'clojure',
  '.cljs': 'clojure',
  '.cljc': 'clojure',
  '.edn': 'clojure',
  '.elm': 'elm',
  '.cr': 'crystal',
  '.d': 'd',
  '.pas': 'pascal',
  '.dpr': 'pascal',
  '.lpr': 'pascal',
  '.f': 'fortran',
  '.f90': 'fortran',
  '.f95': 'fortran',
  '.for': 'fortran',
  '.v': 'verilog',
  '.sv': 'verilog',
  '.vhd': 'vhdl',
  '.vhdl': 'vhdl',
  '.tcl': 'tcl',
  '.scm': 'scheme',
  '.ss': 'scheme',
  '.rkt': 'scheme',
  '.lisp': 'commonlisp',
  '.lsp': 'commonlisp',
  '.cl': 'commonlisp',
  '.fs': 'fsharp',
  '.fsx': 'fsharp',
  '.ml': 'ocaml',
  '.mli': 'ocaml',
  '.s': 'asm',
  '.asm': 'asm',
  '.wat': 'wast',
  '.wast': 'wast',
  '.vb': 'vb',
  '.vbs': 'vbscript',
  '.hx': 'haxe',
  '.hxml': 'hxml',
  '.webidl': 'webidl',
  '.idl': 'idl',
  '.ebnf': 'ebnf',

  // 前端 JS/TS 与模板样式
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.jsx': 'jsx',
  '.ts': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.tsx': 'tsx',
  '.coffee': 'coffeescript',
  '.vue': 'vue',
  '.svelte': 'svelte',
  '.astro': 'astro',
  '.html': 'html',
  '.htm': 'html',
  '.xhtml': 'html',
  '.ejs': 'html',
  '.hbs': 'html',
  '.handlebars': 'html',
  '.jsp': 'html',
  '.asp': 'html',
  '.erb': 'html',
  '.pug': 'pug',
  '.jade': 'pug',
  '.vm': 'velocity',
  '.vtl': 'velocity',
  '.css': 'css',
  '.scss': 'scss',
  '.sass': 'sass',
  '.less': 'less',
  '.styl': 'stylus',
  '.stylus': 'stylus',

  // 数据库与查询
  '.sql': 'sql',
  '.ddl': 'sql',
  '.dml': 'sql',
  '.mysql': 'mysql',
  '.psql': 'pgsql',
  '.pgsql': 'pgsql',
  '.plsql': 'plsql',
  '.pls': 'plsql',
  '.cypher': 'cypher',
  '.cql': 'cypher',
  '.rq': 'sparql',
  '.sparql': 'sparql',
  '.ttl': 'turtle',

  // 文档、接口契约、补丁与证书
  '.md': 'markdown',
  '.markdown': 'markdown',
  '.mdx': 'markdown',
  '.mkd': 'markdown',
  '.tex': 'latex',
  '.sty': 'latex',
  '.cls': 'latex',
  '.bib': 'latex',
  '.feature': 'gherkin',
  '.proto': 'protobuf',
  '.diff': 'diff',
  '.patch': 'diff',
  '.http': 'http',
  '.rest': 'http',
  '.pem': 'pem',
  '.crt': 'pem',
  '.cer': 'pem',
  '.der': 'pem',
  '.csr': 'pem',
  '.key': 'pem',
  '.pub': 'pem',
  '.asc': 'pem',
  '.gpg': 'pem',
  '.pgp': 'pem',
  '.crl': 'pem',
  '.asn': 'asn1',
  '.asn1': 'asn1',
  '.mbox': 'mbox',
  '.eml': 'mbox',
  '.sieve': 'sieve',
  '.1': 'troff',
  '.2': 'troff',
  '.3': 'troff',
  '.4': 'troff',
  '.5': 'troff',
  '.6': 'troff',
  '.7': 'troff',
  '.8': 'troff',
  '.9': 'troff',
  '.man': 'troff',
  '.roff': 'troff',
  '.tr': 'troff',

  // 运维构建、配置、XML/JSON/YAML/TOML
  '.dockerfile': 'dockerfile',
  '.containerfile': 'dockerfile',
  '.mk': 'makefile',
  '.mak': 'makefile',
  '.cmake': 'cmake',
  '.j2': 'jinja2',
  '.jinja': 'jinja2',
  '.jinja2': 'jinja2',
  '.pp': 'puppet',
  '.spec': 'rpm',
  '.nsi': 'nsis',
  '.nsh': 'nsis',
  '.sh': 'shell',
  '.bash': 'shell',
  '.zsh': 'shell',
  '.fish': 'shell',
  '.ksh': 'shell',
  '.ash': 'shell',
  '.dash': 'shell',
  '.bat': 'shell',
  '.cmd': 'shell',
  '.ps1': 'powershell',
  '.psm1': 'powershell',
  '.psd1': 'powershell',
  '.ps1xml': 'powershell',
  '.toml': 'toml',
  '.yml': 'yaml',
  '.yaml': 'yaml',
  '.json': 'json',
  '.tfstate': 'json',
  '.webmanifest': 'json',
  '.geojson': 'json',
  '.map': 'json',
  '.har': 'json',
  '.json5': 'json5',
  '.jsonc': 'jsonc',
  '.xml': 'xml',
  '.svg': 'svg',
  '.plist': 'xml',
  '.xsd': 'xml',
  '.xsl': 'xml',
  '.xslt': 'xml',
  '.wsdl': 'xml',
  '.csproj': 'xml',
  '.vbproj': 'xml',
  '.vcxproj': 'xml',
  '.nuspec': 'xml',
  '.resx': 'xml',
  '.dtd': 'dtd',
  '.xq': 'xquery',
  '.xquery': 'xquery',
  '.service': 'systemd',
  '.timer': 'systemd',
  '.socket': 'systemd',
  '.mount': 'systemd',
  '.automount': 'systemd',
  '.target': 'systemd',
  '.path': 'systemd',
  '.slice': 'systemd',
  '.scope': 'systemd',
  '.swap': 'systemd',
  '.network': 'systemd',
  '.netdev': 'systemd',
  '.link': 'systemd',
  '.conf': 'properties',
  '.ini': 'properties',
  '.cfg': 'properties',
  '.cnf': 'properties',
  '.properties': 'properties',
  '.env': 'properties',
  '.inf': 'properties',
  '.reg': 'properties',
  '.dosini': 'properties',
  '.repo': 'properties',
  '.tf': 'properties',
  '.tfvars': 'properties',
  '.tfbackend': 'properties',
  '.hcl': 'properties',
  '.nomad': 'properties',
  '.log': 'log',
  '.out': 'log',
  '.err': 'log'
}

const SHEBANG_BIN_TO_LANG: Record<string, string> = {
  python: 'python',
  pypy: 'python',
  uv: 'python',
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  dash: 'shell',
  ash: 'shell',
  ksh: 'shell',
  mksh: 'shell',
  fish: 'shell',
  csh: 'shell',
  tcsh: 'shell',
  busybox: 'shell',
  awk: 'shell',
  gawk: 'shell',
  mawk: 'shell',
  node: 'javascript',
  nodejs: 'javascript',
  bun: 'javascript',
  deno: 'javascript',
  'ts-node': 'typescript',
  tsx: 'typescript',
  ruby: 'ruby',
  jruby: 'ruby',
  rake: 'ruby',
  perl: 'perl',
  pwsh: 'powershell',
  powershell: 'powershell',
  go: 'go',
  gorun: 'go',
  lua: 'lua',
  luajit: 'lua',
  php: 'php',
  rscript: 'r',
  julia: 'julia',
  swift: 'swift',
  tclsh: 'tcl',
  wish: 'tcl',
  expect: 'tcl',
  groovy: 'groovy',
  runhaskell: 'haskell',
  ghci: 'haskell',
  escript: 'erlang',
  make: 'makefile',
  gmake: 'makefile'
}

function detectLanguageFromContent(content?: string): LanguageSpec | null {
  if (!content) return null
  const head = content.replace(/^\uFEFF/, '').slice(0, 1024)
  if (!head) return null

  const nlIdx = head.indexOf('\n')
  const firstLine = (nlIdx >= 0 ? head.slice(0, nlIdx) : head).trim()

  if (firstLine.startsWith('#!')) {
    const tokens = firstLine.slice(2).trim().split(/\s+/).filter(Boolean)
    if (tokens.length > 0) {
      let cmd = (tokens[0].split('/').pop() || tokens[0]).toLowerCase()
      if (cmd === 'env') {
        cmd = ''
        for (let i = 1; i < tokens.length; i += 1) {
          const tok = tokens[i]
          if (tok.startsWith('-') || tok.includes('=')) continue
          cmd = (tok.split('/').pop() || tok).toLowerCase()
          break
        }
      }
      const normalizedBin = cmd.replace(/\d+(?:\.\d+)*$/, '')
      const mapped = SHEBANG_BIN_TO_LANG[cmd] ?? SHEBANG_BIN_TO_LANG[normalizedBin]
      if (mapped && LANG_SPECS[mapped]) return LANG_SPECS[mapped]
    }
  }

  if (/^-----BEGIN [A-Z0-9 ]+-----/m.test(head)) return LANG_SPECS.pem
  if (/^<\?php\b/i.test(head.trimStart())) return LANG_SPECS.php
  if (/^<\?xml\b/i.test(head.trimStart())) return LANG_SPECS.xml
  if (/^(?:<!DOCTYPE html\b|<html[\s>])/i.test(head.trimStart())) return LANG_SPECS.html
  if (/^(?:diff --git |Index: |\*\*\* |\-\-\- .+\r?\n\+\+\+ )/m.test(head)) return LANG_SPECS.diff
  if (
    /^(?:GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS|CONNECT|TRACE)\s+\S+\s+HTTP\/\d/i.test(firstLine) ||
    /^HTTP\/\d(?:\.\d)?\s+\d{3}\b/.test(firstLine)
  ) {
    return LANG_SPECS.http
  }
  if (/^\s*(?:\{\s*"[^"]+"\s*:|\[\s*\{)/.test(head)) return LANG_SPECS.json
  if (/^\[(?:Unit|Service|Install|Socket|Timer|Mount|Automount)\]\s*$/m.test(head)) {
    return LANG_SPECS.systemd
  }
  if (/^(?:FROM\s+\S+|ARG\s+\w+)/m.test(head) && /^(?:RUN|COPY|ADD|WORKDIR|EXPOSE|CMD|ENTRYPOINT)\s+/m.test(head)) {
    return LANG_SPECS.dockerfile
  }
  if (/(?:^|\n)\s*(?:server|http|events|upstream|location)\s*\{/.test(head)) {
    return LANG_SPECS.nginx
  }

  return null
}

export function detectLanguageSpec(remotePath: string, content?: string): LanguageSpec {
  const normalized = remotePath.replace(/\\/g, '/').trim()
  const normalizedLower = normalized.toLowerCase()
  const base = (normalizedLower.split('/').pop() || normalizedLower).trim()
  const dotIdx = base.lastIndexOf('.')
  const ext = dotIdx >= 0 ? base.slice(dotIdx) : ''
  const hasShebang = Boolean(content && content.replace(/^\uFEFF/, '').trimStart().startsWith('#!'))

  // 1. 精确文件名与特殊无后缀运维文件名
  const exactKey = EXACT_NAME_TO_LANG[base]
  if (exactKey && LANG_SPECS[exactKey]) return LANG_SPECS[exactKey]

  // 2. 常见前缀/目录上下文匹配（Dockerfile.*, Containerfile.*, Jenkinsfile.*, Caddyfile.*, Makefile.*, tsconfig.*, nginx, sshd_config.d, .env.*）
  if (
    base.startsWith('dockerfile.') ||
    base.endsWith('.dockerfile') ||
    base.startsWith('containerfile.') ||
    base.endsWith('.containerfile')
  ) {
    return LANG_SPECS.dockerfile
  }
  if (base.startsWith('jenkinsfile.')) return LANG_SPECS.groovy
  if (base.startsWith('caddyfile.')) return LANG_SPECS.caddyfile
  if (base.startsWith('makefile.') || base.startsWith('justfile.')) return LANG_SPECS.makefile
  if (
    (base.startsWith('tsconfig.') ||
      base.startsWith('jsconfig.') ||
      base.startsWith('.eslintrc.') ||
      base.startsWith('.prettierrc.') ||
      base.startsWith('.babelrc.') ||
      base.startsWith('.stylelintrc.') ||
      base.startsWith('.commitlintrc.')) &&
    ext === '.json'
  ) {
    return LANG_SPECS.jsonc
  }
  if (
    (base.includes('nginx') && ext === '.conf') ||
    (normalizedLower.includes('/nginx/') &&
      (ext === '.conf' || normalizedLower.includes('/sites-') || normalizedLower.includes('/conf.d/')) &&
      !hasShebang)
  ) {
    return LANG_SPECS.nginx
  }
  if (normalizedLower.includes('/systemd/') && ext === '.conf' && !hasShebang) {
    return LANG_SPECS.systemd
  }
  if (normalizedLower.includes('/asterisk/') && ext === '.conf' && !hasShebang) {
    return LANG_SPECS.asterisk
  }
  if (
    (normalizedLower.includes('/sshd_config.d/') || normalizedLower.includes('/ssh_config.d/')) &&
    ext === '.conf'
  ) {
    return LANG_SPECS.properties
  }
  if (base === '.env' || (base.startsWith('.env.') && !(ext && EXT_TO_LANG[ext]))) {
    return LANG_SPECS.properties
  }

  // 3. 双扩展名识别（优先级高于单后缀）
  if (base.endsWith('.d.ts') || base.endsWith('.d.mts') || base.endsWith('.d.cts')) return LANG_SPECS.typescript
  if (base.endsWith('.gradle.kts')) return LANG_SPECS.kotlin
  if (base.endsWith('.blade.php')) return LANG_SPECS.php
  if (base.endsWith('.j2') || base.endsWith('.jinja') || base.endsWith('.jinja2')) return LANG_SPECS.jinja2
  if (/(?:^|\.)log\.\d[\w.-]*$/.test(base) || /\.log\.(?:bak|old|prev)$/.test(base)) {
    return LANG_SPECS.log
  }

  // 4. 标准扩展名映射（兼容对 .m 文件做内容消歧以识别 Octave/MATLAB 与 Objective-C）
  if (ext === '.m' && content && /(?:^|\n)\s*(?:function\b|%)/.test(content.slice(0, 512))) {
    return LANG_SPECS.octave
  }
  const mappedKey = EXT_TO_LANG[ext]
  if (mappedKey && LANG_SPECS[mappedKey]) {
    // 对通用 .conf / .cfg，如内容里出现明显 Nginx 块指令则提升为 Nginx 高亮
    if (
      (ext === '.conf' || ext === '.cfg') &&
      content &&
      /(?:^|\n)\s*(?:server|http|events|upstream|location)\s*\{/.test(content.slice(0, 1024))
    ) {
      return LANG_SPECS.nginx
    }
    return LANG_SPECS[mappedKey]
  }

  // 5. 首行 Shebang 与文本特征兜底嗅探
  const sniffed = detectLanguageFromContent(content)
  if (sniffed) return sniffed

  return PLAIN_LANG_SPEC
}

function loadLanguageCached(spec: LanguageSpec): Promise<Extension> {
  if (!spec.load) return Promise.resolve([])
  const existing = languageCache.get(spec.key)
  if (existing) return existing
  const promise = spec.load().catch(() => [])
  languageCache.set(spec.key, promise)
  return promise
}

export function normalizeFileEncoding(raw?: string): FileEncoding {
  const lower = (raw || '').trim().toLowerCase()
  return lower === 'gbk' || lower === 'gb18030' || lower === 'gb2312' ? 'gbk' : 'utf-8'
}

export function formatEditorFileSize(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B'
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${bytes} B`
}

function detectLineEnding(text: string): LineEnding {
  return text.includes('\r\n') ? 'CRLF' : 'LF'
}

function applyLineEnding(text: string, ending: LineEnding): string {
  const normalized = text.replace(/\r\n/g, '\n')
  return ending === 'CRLF' ? normalized.replace(/\n/g, '\r\n') : normalized
}

function formatModTimeFull(tsMs: number): string {
  if (!tsMs || tsMs <= 0) return '未知时间'
  const d = new Date(tsMs)
  if (Number.isNaN(d.getTime())) return '未知时间'
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

const SYSTEM_PROTECTED_PREFIXES = ['/etc/', '/usr/', '/lib/', '/lib64/', '/bin/', '/sbin/', '/boot/', '/sys/', '/proc/']

function detectReadOnlyReason(sessionId: string, remotePath: string, permOctal?: string): string | null {
  const session = useSessionsStore.getState().sessionById[sessionId]
  const hostId = session?.hostId
  if (hostId && useHostsStore.getState().hosts.find((h) => h.id === hostId)?.readOnly) {
    return '当前主机已开启只读保护'
  }
  const octalStr = (permOctal || '').trim()
  if (!/^[0-7]{3,4}$/.test(octalStr)) return null
  if ((session?.username || '').trim().toLowerCase() === 'root') return null
  const bits = Number.parseInt(octalStr, 8)
  if ((bits & 0o222) === 0) return `文件权限 ${octalStr} 只读`
  if (SYSTEM_PROTECTED_PREFIXES.some((prefix) => remotePath.startsWith(prefix)) && (bits & 0o002) === 0) {
    return `系统路径权限 ${octalStr} 只读`
  }
  return null
}

function isMissingSaveMethodError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase()
  return msg.includes('not found') || msg.includes('unknown') || msg.includes('404') || msg.includes('is not a function')
}

export interface DiffLineItem {
  type: 'same' | 'remove' | 'add' | 'gap'
  lineNo?: string
  oldLineNo?: number
  newLineNo?: number
  text?: string
  hiddenCount?: number
}

function buildSimpleLineDiff(remoteText: string, localText: string): DiffLineItem[] {
  const remoteLines = remoteText.replace(/\r\n/g, '\n').split('\n')
  const localLines = localText.replace(/\r\n/g, '\n').split('\n')
  const maxLines = Math.min(Math.max(remoteLines.length, localLines.length), 300)
  const items: DiffLineItem[] = []
  for (let i = 0; i < maxLines; i += 1) {
    const r = remoteLines[i]
    const l = localLines[i]
    if (r === l) {
      if (r !== undefined) items.push({ type: 'same', lineNo: String(i + 1), oldLineNo: i + 1, newLineNo: i + 1, text: r })
    } else {
      if (r !== undefined) items.push({ type: 'remove', lineNo: `远${i + 1}`, oldLineNo: i + 1, text: r })
      if (l !== undefined) items.push({ type: 'add', lineNo: `本${i + 1}`, newLineNo: i + 1, text: l })
    }
  }
  return items
}

export function buildUnsavedLineDiff(
  savedText: string,
  currentText: string
): { lines: DiffLineItem[]; added: number; removed: number } {
  const oldLines = savedText.replace(/\r\n/g, '\n').split('\n')
  const newLines = currentText.replace(/\r\n/g, '\n').split('\n')
  if (oldLines.length > 500 || newLines.length > 500) {
    const fallback = buildSimpleLineDiff(savedText, currentText)
    let added = 0
    let removed = 0
    for (const item of fallback) {
      if (item.type === 'add') added += 1
      else if (item.type === 'remove') removed += 1
    }
    return { lines: fallback, added, removed }
  }
  const m = oldLines.length
  const n = newLines.length
  const stride = n + 1
  const dp = new Uint16Array((m + 1) * stride)
  for (let i = m - 1; i >= 0; i -= 1) {
    const rowOff = i * stride
    const nextRowOff = (i + 1) * stride
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[rowOff + j] =
        oldLines[i] === newLines[j]
          ? dp[nextRowOff + j + 1] + 1
          : Math.max(dp[nextRowOff + j], dp[rowOff + j + 1])
    }
  }
  const lines: DiffLineItem[] = []
  let i = 0
  let j = 0
  let added = 0
  let removed = 0
  while (i < m && j < n) {
    if (oldLines[i] === newLines[j]) {
      lines.push({ type: 'same', oldLineNo: i + 1, newLineNo: j + 1, text: newLines[j] })
      i += 1
      j += 1
    } else if (dp[(i + 1) * stride + j] >= dp[i * stride + j + 1]) {
      lines.push({ type: 'remove', oldLineNo: i + 1, text: oldLines[i] })
      removed += 1
      i += 1
    } else {
      lines.push({ type: 'add', newLineNo: j + 1, text: newLines[j] })
      added += 1
      j += 1
    }
  }
  while (i < m) {
    lines.push({ type: 'remove', oldLineNo: i + 1, text: oldLines[i] })
    removed += 1
    i += 1
  }
  while (j < n) {
    lines.push({ type: 'add', newLineNo: j + 1, text: newLines[j] })
    added += 1
    j += 1
  }
  return { lines, added, removed }
}

export function LineDiffViewer({ lines, dualLineCols = false }: { lines: DiffLineItem[]; dualLineCols?: boolean }) {
  return (
    <>
      {lines.map((row, idx) =>
        row.type === 'gap' ? (
          <div
            key={`gap-${idx}`}
            className="border-y border-line-subtle bg-surface-1 px-3 py-0.5 text-center text-xs text-subtle-foreground"
          >
            ⋯ 省略 {row.hiddenCount} 行 ⋯
          </div>
        ) : (
          <div
            key={idx}
            className={cn(
              'flex gap-2 px-2 py-0.5 leading-5 whitespace-pre-wrap break-all',
              row.type === 'remove' && 'bg-[var(--status-danger-bg)] text-danger',
              row.type === 'add' && 'bg-[var(--status-success-bg)] text-success',
              row.type === 'same' && 'text-muted-foreground'
            )}
          >
            {dualLineCols ? (
              <>
                <span className="w-8 shrink-0 select-none text-right text-subtle-foreground tabular-nums">
                  {row.oldLineNo ?? ''}
                </span>
                <span className="w-8 shrink-0 select-none text-right text-subtle-foreground tabular-nums">
                  {row.newLineNo ?? ''}
                </span>
              </>
            ) : (
              <span className="w-10 shrink-0 select-none text-right opacity-70 tabular-nums">
                {row.lineNo}
              </span>
            )}
            <span className="w-3 shrink-0 select-none font-semibold">
              {row.type === 'remove' ? '-' : row.type === 'add' ? '+' : ' '}
            </span>
            <span className="min-w-0 flex-1">{row.text || ' '}</span>
          </div>
        )
      )}
    </>
  )
}

export interface DocumentDiffSnapshot {
  savedText: string
  currentText: string
  savedLineEnding: LineEnding
  currentLineEnding: LineEnding
}

export interface CodeMirrorDocumentStatus {
  loading: boolean
  saving: boolean
  dirty: boolean
  encoding: FileEncoding
  lineEnding: LineEnding
  fileSize: number
  langLabel: string
  readOnly: boolean
  readOnlyReason: string
  binaryGuard: boolean
  loadError: string
  editorReady: boolean
  cursorLine: number
  cursorCol: number
  isLargeFile: boolean
  canUndo?: boolean
  canRedo?: boolean
  viewerMode?: 'edit' | 'large'
  canSwitchToEdit?: boolean
  followingTail?: boolean
  byteProgressPct?: number
  isLikelyLog?: boolean
  lineCount?: number
  startLine?: number
}

export interface CodeMirrorDocumentHandle {
  focus: () => void
  save: (options?: { skipConflictCheck?: boolean }) => Promise<boolean>
  reload: () => void
  openSearch: () => void
  openReplace?: () => void
  openGotoLine?: () => void
  switchViewerMode?: (mode: 'edit' | 'large') => void
  toggleFollowTail?: () => void
  jumpToPercent?: (pct: number) => void
  changeEncoding: (nextEncoding: FileEncoding) => void
  unlockReadOnly: () => void
  isDirty: () => boolean
  undo: () => void
  redo: () => void
  revert: () => void
  toggleLineEnding: () => void
  getDiffData: () => DocumentDiffSnapshot | null
}

export interface CodeMirrorDocumentProps {
  sessionId: string
  remotePath: string
  fileName: string
  active?: boolean
  viewerMode?: ViewerOpenMode
  onViewerModeChange?: (next: 'edit' | 'large') => void
  onStatusChange?: (status: CodeMirrorDocumentStatus) => void
  onRequestClose?: () => void
  onCancelBinary?: () => void
}

interface ConflictState {
  remoteModTime: number
  remoteSize: number
  remoteContent: string | null
  loadingDiff: boolean
  showDiff: boolean
}

const SEARCH_DEBOUNCE_THRESHOLD_BYTES = 512 * 1024
const SEARCH_DEBOUNCE_MS = 45

const jumpFlashEffect = StateEffect.define<number | null>()
const jumpFlashLineDeco = Decoration.line({ class: 'arc-line-flash' })

const jumpFlashField = StateField.define<DecorationSet>({
  create() {
    return Decoration.none
  },
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(jumpFlashEffect)) {
        if (effect.value === null) return Decoration.none
        const pos = Math.max(0, Math.min(tr.state.doc.length, effect.value))
        const line = tr.state.doc.lineAt(pos)
        return Decoration.set([jumpFlashLineDeco.range(line.from)])
      }
    }
    if (tr.docChanged && value !== Decoration.none) {
      return value.map(tr.changes)
    }
    return value
  },
  provide(field) {
    return EditorView.decorations.from(field)
  }
})

function isLikelyLogPath(remotePath: string): boolean {
  const lower = remotePath.replace(/\\/g, '/').toLowerCase()
  const base = lower.split('/').pop() || lower
  if (lower.includes('/log/') || lower.includes('/logs/')) return true
  if (base.endsWith('.log') || base.endsWith('.out') || base.endsWith('.err')) return true
  if (/(?:^|\.)log\.\d[\w.-]*$/.test(base) || /\.log\.(?:bak|old|prev)$/.test(base)) return true
  return base === 'syslog' || base === 'messages' || base === 'dmesg' || base === 'catalina.out'
}

function isMissingLargeInspectMethod(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase()
  return (
    msg.includes('not found') ||
    msg.includes('unknown') ||
    msg.includes('404') ||
    msg.includes('尚未绑定') ||
    msg.includes('is not a function')
  )
}

export const CodeMirrorDocument = forwardRef<CodeMirrorDocumentHandle, CodeMirrorDocumentProps>(
  function CodeMirrorDocument(
    {
      sessionId,
      remotePath,
      fileName,
      active = true,
      viewerMode = 'auto',
      onViewerModeChange,
      onStatusChange,
      onRequestClose,
      onCancelBinary
    },
    ref
  ) {
    const appearancePrefs = useHostsStore(
      useShallow((s) => ({
        theme: s.prefs.theme,
        themeMode: s.prefs.themeMode,
        darkTheme: s.prefs.darkTheme,
        lightTheme: s.prefs.lightTheme,
        eyeCareTheme: s.prefs.eyeCareTheme
      }))
    )
    const fontFamily = useHostsStore((s) => s.prefs.fontFamily)
    const editorFontSize = useHostsStore((s) => s.prefs.editorFontSize)
    const editorWordWrap = useHostsStore((s) => s.prefs.editorWordWrap)
    const editorTabSize = useHostsStore((s) => s.prefs.editorTabSize)
    const maxEditFileSizeMB = useHostsStore((s) => s.prefs.maxEditFileSizeMB)
    const themeDef = useMemo(() => resolveEffectiveShellTheme(appearancePrefs), [appearancePrefs])

    const [activeViewerMode, setActiveViewerMode] = useState<'detecting' | 'edit' | 'large'>(() =>
      viewerMode === 'large' ? 'large' : viewerMode === 'edit' ? 'edit' : 'detecting'
    )
    const [inspectedMeta, setInspectedMeta] = useState<LargeFileMeta | null>(null)
    const [initialLargeChunk, setInitialLargeChunk] = useState<FileChunkResponse | null>(null)
    const [loading, setLoading] = useState(true)
    const [saving, setSaving] = useState(false)
    const [dirty, setDirty] = useState(false)
    const [encoding, setEncoding] = useState<FileEncoding>('utf-8')
    const [lineEnding, setLineEnding] = useState<LineEnding>('LF')
    const [fileSize, setFileSize] = useState(0)
    const [binaryGuard, setBinaryGuard] = useState(false)
    const [loadError, setLoadError] = useState('')
    const [readOnlyReason, setReadOnlyReason] = useState('')
    const [readOnlyUnlocked, setReadOnlyUnlocked] = useState(false)
    const [docVersion, setDocVersion] = useState(0)
    const [docRevision, setDocRevision] = useState(0)
    const [docLineCount, setDocLineCount] = useState(1)
    const [contentHeader, setContentHeader] = useState('')
    const [editorReady, setEditorReady] = useState(false)
    const [canUndo, setCanUndo] = useState(false)
    const [canRedo, setCanRedo] = useState(false)
    const [cursorPos, setCursorPos] = useState<{ line: number; col: number }>({ line: 1, col: 1 })
    const [conflict, setConflict] = useState<ConflictState | null>(null)

    const [findOpen, setFindOpen] = useState(false)
    const [findMode, setFindMode] = useState<EditorFindBarMode>('find')
    const [searchOptions, setSearchOptions] = useState<EditorSearchOptions>({
      query: '',
      isRegex: false,
      caseSensitive: false,
      wholeWord: false,
      preserveCase: false,
      inSelectionOnly: false
    })
    const [replaceText, setReplaceText] = useState('')
    const [searchMatches, setSearchMatches] = useState<EditorSearchMatch[]>([])
    const [searchTruncated, setSearchTruncated] = useState(false)
    const [searchError, setSearchError] = useState<string | null>(null)
    const [activeMatchIndex, setActiveMatchIndex] = useState(-1)
    const [canSearchInSelection, setCanSearchInSelection] = useState(false)
    const [gotoOpen, setGotoOpen] = useState(false)

    const hostRef = useRef<HTMLDivElement | null>(null)
    const viewRef = useRef<EditorView | null>(null)
    const largeViewerRef = useRef<LargeFileViewerHandle | null>(null)
    const findBarRef = useRef<EditorFindReplaceBarHandle | null>(null)
    const searchScopeSelectionRef = useRef<SearchTextRange[] | null>(null)
    const searchInSelectionOnlyRef = useRef(false)
    const searchDebounceRef = useRef<number | null>(null)
    const prevDocRevisionRef = useRef(docRevision)
    const searchMatchesRef = useRef<EditorSearchMatch[]>([])
    const activeMatchIndexRef = useRef(-1)
    const searchErrorRef = useRef<string | null>(null)
    const jumpFlashTimerRef = useRef<number | null>(null)
    const cursorRafRef = useRef(0)
    const loadedDocRef = useRef('')
    const docTextCacheRef = useRef<{ doc: Text; text: string } | null>(null)
    const savedTextRef = useRef('')
    const savedLineEndingRef = useRef<LineEnding>('LF')
    const lineEndingRef = useRef<LineEnding>('LF')
    const dirtyRef = useRef(false)
    const forcedBinaryRef = useRef(false)
    const explicitEncodingRef = useRef<'' | FileEncoding>('')
    const loadSeqRef = useRef(0)
    const inspectSeqRef = useRef(0)
    const inspectAbortRef = useRef<AbortController | null>(null)
    const activeViewerModeRef = useRef(activeViewerMode)
    const inspectedMetaRef = useRef<LargeFileMeta | null>(inspectedMeta)
    const viewerModePropRef = useRef<ViewerOpenMode>(viewerMode)
    const prevViewerModePropRef = useRef<ViewerOpenMode>(viewerMode)
    const remoteBaselineRef = useRef<{ modTime: number; size: number } | null>(null)

    activeViewerModeRef.current = activeViewerMode
    inspectedMetaRef.current = inspectedMeta
    viewerModePropRef.current = viewerMode
    searchInSelectionOnlyRef.current = Boolean(searchOptions.inSelectionOnly)

    const wrapCompartmentRef = useRef(new Compartment())
    const tabCompartmentRef = useRef(new Compartment())
    const themeCompartmentRef = useRef(new Compartment())
    const langCompartmentRef = useRef(new Compartment())
    const readOnlyCompartmentRef = useRef(new Compartment())
    const saveActionRef = useRef<() => void>(() => {})
    const closeActionRef = useRef<() => void>(() => {})
    const openFindActionRef = useRef<(replaceMode: boolean) => void>(() => {})
    const openGotoActionRef = useRef<() => void>(() => {})
    const stepMatchActionRef = useRef<(dir: 'next' | 'prev') => void>(() => {})
    const closeBarsActionRef = useRef<() => boolean>(() => false)

    const langSpec = useMemo(() => detectLanguageSpec(remotePath, contentHeader), [remotePath, contentHeader])
    const effectiveReadOnly = Boolean(readOnlyReason) && !readOnlyUnlocked
    const isLargeFile = fileSize > LARGE_FILE_BRACKET_THRESHOLD
    const isLikelyLog = langSpec.key === 'log' || Boolean(inspectedMeta?.isLikelyLog) || isLikelyLogPath(remotePath)
    const effectiveTabSize: EditorTabSize = editorTabSize === 4 || editorTabSize === 8 ? editorTabSize : 2
    const effectiveFontSize =
      typeof editorFontSize === 'number' && editorFontSize >= 11 && editorFontSize <= 20
        ? editorFontSize
        : 13

    useEffect(() => {
      if (activeViewerMode === 'large') return
      onStatusChange?.({
        loading: activeViewerMode === 'detecting' ? true : loading,
        saving,
        dirty,
        encoding,
        lineEnding,
        fileSize: fileSize || inspectedMeta?.size || 0,
        langLabel: langSpec.label,
        readOnly: effectiveReadOnly,
        readOnlyReason,
        binaryGuard,
        loadError,
        editorReady: activeViewerMode === 'edit' && editorReady,
        cursorLine: cursorPos.line,
        cursorCol: cursorPos.col,
        isLargeFile,
        canUndo,
        canRedo,
        viewerMode: 'edit',
        canSwitchToEdit: false,
        isLikelyLog,
        lineCount: docLineCount
      })
    }, [
      activeViewerMode, onStatusChange, loading, saving, dirty, encoding, lineEnding,
      fileSize, inspectedMeta?.size, langSpec.label, effectiveReadOnly, readOnlyReason,
      binaryGuard, loadError, editorReady, cursorPos.line, cursorPos.col, isLargeFile,
      canUndo, canRedo, isLikelyLog, docLineCount
    ])

    const handleLargeStatusChange = useCallback(
      (st: CodeMirrorDocumentStatus) => {
        if (activeViewerModeRef.current !== 'large') return
        const meta = inspectedMetaRef.current
        const effectiveSize = st.fileSize || meta?.size || 0
        const canSwitchToEdit = Boolean(
          meta &&
            !meta.isBinary &&
            meta.editableLimitBytes > 0 &&
            effectiveSize <= meta.editableLimitBytes
        )
        onStatusChange?.({
          ...st,
          viewerMode: 'large',
          canSwitchToEdit,
          isLikelyLog: meta?.isLikelyLog ?? isLikelyLogPath(remotePath),
          startLine: st.cursorLine
        })
      },
      [onStatusChange, remotePath]
    )

    const getCachedDocText = useCallback((view: EditorView): string => {
      const doc = view.state.doc
      const cached = docTextCacheRef.current
      if (cached && cached.doc === doc) {
        return cached.text
      }
      const text = doc.toString()
      docTextCacheRef.current = { doc, text }
      return text
    }, [])

    const applyEditableFilePayload = useCallback(
      (file: EditableFile, force: boolean, explicitEncoding: '' | FileEncoding) => {
        docTextCacheRef.current = null
        forcedBinaryRef.current = force
        explicitEncodingRef.current = explicitEncoding
        setFileSize(file.size)
        setEncoding(normalizeFileEncoding(file.encoding))

        const modTime = typeof file.modTime === 'number' && file.modTime > 0 ? file.modTime : 0
        remoteBaselineRef.current = modTime > 0 ? { modTime, size: file.size } : null

        const roReason = detectReadOnlyReason(sessionId, remotePath, file.permOctal)
        setReadOnlyReason(roReason ?? '')
        if (!roReason) setReadOnlyUnlocked(false)

        if (file.isBinary && !force) {
          setBinaryGuard(true)
          loadedDocRef.current = ''
          savedTextRef.current = ''
          dirtyRef.current = false
          setDirty(false)
          return
        }

        const text = file.content ?? ''
        const detectedEol = detectLineEnding(text)
        const normalizedLf = text.replace(/\r\n/g, '\n')
        loadedDocRef.current = normalizedLf
        savedTextRef.current = text
        savedLineEndingRef.current = detectedEol
        lineEndingRef.current = detectedEol
        dirtyRef.current = false
        setDirty(false)
        setCanUndo(false)
        setCanRedo(false)
        setLineEnding(detectedEol)
        setCursorPos({ line: 1, col: 1 })
        setDocLineCount(normalizedLf.split('\n').length)
        setContentHeader(text.slice(0, 1024))
        setDocVersion((v) => v + 1)
      },
      [sessionId, remotePath]
    )

    const loadRemoteFile = useCallback(
      async (
        force: boolean,
        explicitEncoding: '' | FileEncoding = '',
        options?: { keepCurrentOnError?: boolean }
      ): Promise<boolean> => {
        const seq = ++loadSeqRef.current
        const keepOnErr = Boolean(options?.keepCurrentOnError)
        if (!keepOnErr) {
          setLoading(true)
          setBinaryGuard(false)
          setLoadError('')
        }
        try {
          const serverPath = resolveCachedServerPath(sessionId, remotePath)
          const file = await backendApi.sftpReadEditableFileWithEncoding(
            sessionId,
            serverPath,
            force,
            explicitEncoding
          )
          if (seq !== loadSeqRef.current) return false

          applyEditableFilePayload(file, force, explicitEncoding)
          return true
        } catch (err) {
          if (seq !== loadSeqRef.current) return false
          const msg = err instanceof Error ? err.message : String(err)
          if (keepOnErr) {
            toast.error(`按 ${explicitEncoding.toUpperCase()} 解码失败：${msg}`)
          } else {
            setLoadError(msg)
            loadedDocRef.current = ''
            savedTextRef.current = ''
            dirtyRef.current = false
            setDirty(false)
          }
          return false
        } finally {
          if (!keepOnErr && seq === loadSeqRef.current) setLoading(false)
        }
      },
      [sessionId, remotePath, applyEditableFilePayload]
    )

    useEffect(() => {
      inspectAbortRef.current?.abort()
      const seq = ++inspectSeqRef.current
      loadSeqRef.current += 1
      docTextCacheRef.current = null
      explicitEncodingRef.current = ''
      searchScopeSelectionRef.current = null
      prevViewerModePropRef.current = viewerModePropRef.current

      setContentHeader('')
      setReadOnlyUnlocked(false)
      setInspectedMeta(null)
      setInitialLargeChunk(null)
      setFileSize(0)
      setLoadError('')
      setBinaryGuard(false)
      setDirty(false)
      dirtyRef.current = false
      setFindOpen(false)
      setGotoOpen(false)
      setSearchMatches([])
      setSearchTruncated(false)
      setSearchError(null)
      setActiveMatchIndex(-1)
      setDocLineCount(1)

      const requested = viewerModePropRef.current ?? 'auto'
      if (requested === 'large') {
        setActiveViewerMode('large')
        return
      }
      if (requested === 'edit') {
        setActiveViewerMode('edit')
        void loadRemoteFile(false, '')
        return
      }

      setActiveViewerMode('detecting')
      const controller = new AbortController()
      inspectAbortRef.current = controller

      void (async () => {
        try {
          const smart = await openFileSmart(
            sessionId,
            remotePath,
            {
              modeHint: 'auto',
              initialWindowBytes: LARGE_FILE_INITIAL_WINDOW_BYTES
            },
            controller.signal
          )
          if (seq !== inspectSeqRef.current || controller.signal.aborted) return
          setInspectedMeta(smart.meta)
          setFileSize(smart.meta.size)

          if (smart.mode === 'edit' && smart.editable) {
            setLoadError('')
            setBinaryGuard(false)
            applyEditableFilePayload(smart.editable, false, '')
            setLoading(false)
            setActiveViewerMode('edit')
            return
          }

          if (smart.mode === 'large' || smart.meta.recommendLargeMode) {
            setInitialLargeChunk(smart.chunk ?? null)
            setActiveViewerMode('large')
            return
          }

          setActiveViewerMode('edit')
          void loadRemoteFile(false, '')
        } catch (err) {
          if (seq !== inspectSeqRef.current || controller.signal.aborted) return
          if (err instanceof DOMException && err.name === 'AbortError') return
          if (isMissingLargeInspectMethod(err)) {
            try {
              const meta = await inspectLargeFile(sessionId, remotePath, controller.signal)
              if (seq !== inspectSeqRef.current || controller.signal.aborted) return
              setInspectedMeta(meta)
              setFileSize(meta.size)
              if (meta.recommendLargeMode) {
                setActiveViewerMode('large')
              } else {
                setActiveViewerMode('edit')
                void loadRemoteFile(false, '')
              }
              return
            } catch (fallbackErr) {
              if (seq !== inspectSeqRef.current || controller.signal.aborted) return
              if (fallbackErr instanceof DOMException && fallbackErr.name === 'AbortError') return
            }
          }
          setActiveViewerMode('edit')
          void loadRemoteFile(false, '')
        }
      })()

      return () => {
        controller.abort()
      }
    }, [sessionId, remotePath, loadRemoteFile, applyEditableFilePayload])

    const switchViewerMode = useCallback(
      (nextMode: 'edit' | 'large') => {
        const curMode = activeViewerModeRef.current
        if (curMode === nextMode) return

        if (nextMode === 'large') {
          if (dirtyRef.current) {
            toast.warning('存在未保存修改，请先保存或放弃后再切到极速阅读模式')
            onViewerModeChange?.('edit')
            return
          }
          setFindOpen(false)
          setGotoOpen(false)
          setInitialLargeChunk(null)
          if (viewRef.current) clearEditorSearchHighlight(viewRef.current)
          setActiveViewerMode('large')
          onViewerModeChange?.('large')
          return
        }

        const meta = inspectedMetaRef.current
        if (meta && meta.editableLimitBytes > 0 && meta.size > meta.editableLimitBytes) {
          toast.warning('文件超出在线编辑大小上限，请使用极速阅读模式')
          onViewerModeChange?.('large')
          return
        }
        setActiveViewerMode('edit')
        onViewerModeChange?.('edit')
        void loadRemoteFile(forcedBinaryRef.current, explicitEncodingRef.current)
      },
      [loadRemoteFile, onViewerModeChange]
    )

    useEffect(() => {
      const prev = prevViewerModePropRef.current
      prevViewerModePropRef.current = viewerMode
      if (prev === viewerMode) return
      if (viewerMode === 'large' || viewerMode === 'edit') {
        switchViewerMode(viewerMode)
      }
    }, [viewerMode, switchViewerMode])

    const handleSave = useCallback(
      async (options?: { skipConflictCheck?: boolean }): Promise<boolean> => {
        if (activeViewerModeRef.current !== 'edit' || saving || loading || binaryGuard || loadError) {
          return false
        }
        if (effectiveReadOnly) {
          toast.warning('当前文件为只读，请先解锁后再保存')
          return false
        }
        const view = viewRef.current
        if (!view) return false

        const finalText = applyLineEnding(view.state.doc.toString(), lineEndingRef.current)
        const baseline = !options?.skipConflictCheck ? remoteBaselineRef.current : null
        const expectedModTime = baseline ? baseline.modTime : 0
        const expectedSize = baseline ? baseline.size : -1

        setSaving(true)
        try {
          const serverPath = resolveCachedServerPath(sessionId, remotePath)
          if (
            useHostsStore.getState().prefs.editorBackupBeforeSave &&
            !remotePath.endsWith('.bak') &&
            savedTextRef.current.length > 0
          ) {
            try {
              await backendApi.sftpSaveEditableFile(sessionId, `${serverPath}.bak`, savedTextRef.current, encoding, 0, -1)
            } catch (bakErr) {
              if (isMissingSaveMethodError(bakErr)) {
                await backendApi
                  .sftpWriteEditableFile(sessionId, `${serverPath}.bak`, savedTextRef.current, encoding)
                  .catch(() => {})
              } else {
                toast.warning(`备份 ${fileName}.bak 失败，继续保存原文件`)
              }
            }
          }

          let saveRes: SftpSaveEditableResult
          try {
            saveRes = await backendApi.sftpSaveEditableFile(
              sessionId,
              serverPath,
              finalText,
              encoding,
              expectedModTime,
              expectedSize
            )
          } catch (saveErr) {
            if (!isMissingSaveMethodError(saveErr)) throw saveErr
            await backendApi.sftpWriteEditableFile(sessionId, serverPath, finalText, encoding)
            saveRes = {
              saved: true,
              conflict: false,
              modTime: Date.now(),
              size: new TextEncoder().encode(finalText).length,
              mode: '',
              permOctal: ''
            }
          }

          if (saveRes.conflict && !saveRes.saved) {
            setConflict({
              remoteModTime: saveRes.modTime,
              remoteSize: saveRes.size,
              remoteContent: null,
              loadingDiff: false,
              showDiff: false
            })
            return false
          }

          savedTextRef.current = finalText
          loadedDocRef.current = view.state.doc.toString()
          savedLineEndingRef.current = lineEndingRef.current
          dirtyRef.current = false
          setDirty(false)
          const nextSize = saveRes.size >= 0 ? saveRes.size : new TextEncoder().encode(finalText).length
          setFileSize(nextSize)
          setLineEnding(lineEndingRef.current)
          if (saveRes.modTime > 0) {
            remoteBaselineRef.current = { modTime: saveRes.modTime, size: nextSize }
          }

          window.dispatchEvent(
            new CustomEvent(SFTP_ENTRY_UPDATED_EVENT, {
              detail: {
                sessionId,
                path: remotePath,
                size: nextSize,
                modTime: saveRes.modTime,
                mode: saveRes.mode,
                permOctal: saveRes.permOctal
              }
            })
          )
          toast.success(`已保存 ${fileName} (${encoding.toUpperCase()})`)
          return true
        } catch (err) {
          toast.error(err instanceof Error ? err.message : String(err))
          return false
        } finally {
          setSaving(false)
        }
      },
      [saving, loading, binaryGuard, loadError, effectiveReadOnly, sessionId, remotePath, encoding, fileName]
    )

    const savePromiseRef = useRef<() => Promise<boolean>>(async () => false)
    savePromiseRef.current = () => handleSave()

    useEffect(() => registerEditorSaver(sessionId, remotePath, () => savePromiseRef.current()), [sessionId, remotePath])
    saveActionRef.current = () => void handleSave()
    closeActionRef.current = () => onRequestClose?.()

    const handleChangeEncoding = useCallback(
      (nextEnc: FileEncoding) => {
        if (activeViewerModeRef.current === 'large') {
          largeViewerRef.current?.changeEncoding(nextEnc)
          return
        }
        if (nextEnc === encoding) return
        if (dirtyRef.current) {
          setEncoding(nextEnc)
          explicitEncodingRef.current = nextEnc
          toast.info(`已切换保存编码为 ${nextEnc.toUpperCase()}`)
          return
        }
        void loadRemoteFile(forcedBinaryRef.current, nextEnc, { keepCurrentOnError: true }).then((ok) => {
          if (ok) toast.success(`已按 ${nextEnc.toUpperCase()} 重新加载`)
        })
      },
      [encoding, loadRemoteFile]
    )

    const handleReload = useCallback(() => {
      if (activeViewerModeRef.current === 'large') {
        largeViewerRef.current?.reload()
        return
      }
      if (dirtyRef.current) {
        toast.warning('存在未保存修改，请先保存或放弃后再重载')
        return
      }
      void loadRemoteFile(forcedBinaryRef.current, explicitEncodingRef.current)
    }, [loadRemoteFile])

    const handleUndo = useCallback(() => {
      const view = viewRef.current
      if (!view || effectiveReadOnly) return
      undo(view)
      view.focus()
    }, [effectiveReadOnly])

    const handleRedo = useCallback(() => {
      const view = viewRef.current
      if (!view || effectiveReadOnly) return
      redo(view)
      view.focus()
    }, [effectiveReadOnly])

    const handleRevert = useCallback(() => {
      const view = viewRef.current
      if (!view || effectiveReadOnly) return
      const restoredEol = savedLineEndingRef.current
      lineEndingRef.current = restoredEol
      setLineEnding(restoredEol)
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: savedTextRef.current.replace(/\r\n/g, '\n') }
      })
      dirtyRef.current = false
      setDirty(false)
      setFileSize(new TextEncoder().encode(savedTextRef.current).length)
      view.focus()
      toast.success('已复原为上次保存内容')
    }, [effectiveReadOnly])

    const handleToggleLineEnding = useCallback(() => {
      const view = viewRef.current
      if (!view || loading || saving) return
      if (effectiveReadOnly) {
        toast.warning('当前文件为只读，请先解锁后再切换')
        return
      }
      const nextEol: LineEnding = lineEndingRef.current === 'LF' ? 'CRLF' : 'LF'
      lineEndingRef.current = nextEol
      setLineEnding(nextEol)
      const currentNormalized = applyLineEnding(view.state.doc.toString(), nextEol)
      const isNowDirty =
        nextEol !== savedLineEndingRef.current || currentNormalized !== savedTextRef.current
      dirtyRef.current = isNowDirty
      setDirty(isNowDirty)
      setFileSize(new TextEncoder().encode(currentNormalized).length)
      toast.info(`已切换换行符为 ${nextEol}`)
    }, [effectiveReadOnly, loading, saving])

    const handleGetDiffData = useCallback((): DocumentDiffSnapshot | null => {
      const view = viewRef.current
      if (!view) return null
      return {
        savedText: savedTextRef.current,
        currentText: applyLineEnding(view.state.doc.toString(), lineEndingRef.current),
        savedLineEnding: savedLineEndingRef.current,
        currentLineEnding: lineEndingRef.current
      }
    }, [])

    const runSearchCalculation = useCallback(
      (
        view: EditorView,
        opts: EditorSearchOptions,
        scopeSelection: SearchTextRange[] | null,
        scrollToNearest: boolean
      ) => {
        if (!opts.query) {
          clearEditorSearchHighlight(view)
          searchMatchesRef.current = []
          activeMatchIndexRef.current = -1
          searchErrorRef.current = null
          setSearchMatches([])
          setSearchTruncated(false)
          setSearchError(null)
          setActiveMatchIndex(-1)
          return
        }
        const res = findSearchMatches(getCachedDocText(view), opts, {
          selection: scopeSelection
        })
        searchMatchesRef.current = res.matches
        searchErrorRef.current = res.error
        setSearchMatches(res.matches)
        setSearchTruncated(res.truncated)
        setSearchError(res.error)
        if (res.error || res.matches.length === 0) {
          clearEditorSearchHighlight(view)
          activeMatchIndexRef.current = -1
          setActiveMatchIndex(-1)
          return
        }
        const main = view.state.selection.main
        const nearest = findNextMatchIndex(res.matches, main.from, main.from, 'next')
        const idx = nearest.index >= 0 ? nearest.index : 0
        activeMatchIndexRef.current = idx
        setActiveMatchIndex(idx)
        dispatchEditorSearchHighlight(view, res.matches, idx)
        if (scrollToNearest) {
          const m = res.matches[idx]
          const sel = EditorSelection.range(m.from, m.to)
          view.dispatch({ effects: EditorView.scrollIntoView(sel, { y: 'center' }) })
        }
      },
      [getCachedDocText]
    )

    useEffect(() => {
      if (searchDebounceRef.current !== null) {
        window.clearTimeout(searchDebounceRef.current)
        searchDebounceRef.current = null
      }
      const docChangedSinceLast = prevDocRevisionRef.current !== docRevision
      prevDocRevisionRef.current = docRevision

      if (activeViewerMode !== 'edit' || !editorReady) return
      const view = viewRef.current
      if (!view) return

      if (!findOpen) {
        clearEditorSearchHighlight(view)
        searchMatchesRef.current = []
        activeMatchIndexRef.current = -1
        searchErrorRef.current = null
        setSearchMatches([])
        setSearchTruncated(false)
        setSearchError(null)
        setActiveMatchIndex(-1)
        return
      }

      const scopeSel = searchOptions.inSelectionOnly ? searchScopeSelectionRef.current : null
      // 文档编辑/替换触发的重算立即同步刷新，避免防抖期内连按替换造成旧坐标错位；仅查询条件变更且超 512KB 时微防抖
      if (!docChangedSinceLast && view.state.doc.length > SEARCH_DEBOUNCE_THRESHOLD_BYTES) {
        searchDebounceRef.current = window.setTimeout(() => {
          searchDebounceRef.current = null
          const activeView = viewRef.current
          if (activeView) runSearchCalculation(activeView, searchOptions, scopeSel, false)
        }, SEARCH_DEBOUNCE_MS)
        return () => {
          if (searchDebounceRef.current !== null) {
            window.clearTimeout(searchDebounceRef.current)
            searchDebounceRef.current = null
          }
        }
      }

      runSearchCalculation(view, searchOptions, scopeSel, false)
      return undefined
    }, [activeViewerMode, editorReady, findOpen, searchOptions, docRevision, runSearchCalculation])

    const openFindPanel = useCallback(
      (preferReplace: boolean) => {
        if (activeViewerModeRef.current === 'large') {
          largeViewerRef.current?.openSearch()
          return
        }
        const view = viewRef.current
        let nextQuery = searchOptions.query
        let nextInSelection = searchOptions.inSelectionOnly

        if (view) {
          const nonEmptyRanges = view.state.selection.ranges
            .filter((r) => !r.empty)
            .map((r) => ({ from: r.from, to: r.to }))
          const main = view.state.selection.main
          if (!main.empty) {
            const selected = view.state.doc.sliceString(main.from, main.to)
            if (!selected.includes('\n') && selected.length <= 160) {
              nextQuery = selected
              if (nextInSelection) {
                nextInSelection = false
                searchScopeSelectionRef.current = null
              }
            } else if (nextInSelection) {
              searchScopeSelectionRef.current = nonEmptyRanges
            }
          }
          setCanSearchInSelection(nonEmptyRanges.length > 0 || Boolean(nextInSelection))
        }

        if (nextQuery !== searchOptions.query || nextInSelection !== searchOptions.inSelectionOnly) {
          setSearchOptions((prev) => ({
            ...prev,
            query: nextQuery,
            inSelectionOnly: nextInSelection
          }))
        }

        setGotoOpen(false)
        setFindOpen(true)
        const targetMode: EditorFindBarMode = preferReplace && !effectiveReadOnly ? 'replace' : 'find'
        setFindMode(targetMode)
        if (targetMode === 'replace' && nextQuery.length > 0) {
          findBarRef.current?.focusReplace(true)
        } else {
          findBarRef.current?.focusFind(true)
        }
      },
      [effectiveReadOnly, searchOptions.inSelectionOnly, searchOptions.query]
    )

    const openGotoPanel = useCallback(() => {
      if (activeViewerModeRef.current === 'large') {
        largeViewerRef.current?.openGotoLine?.()
        return
      }
      if (!editorReady) return
      setFindOpen(false)
      setGotoOpen(true)
    }, [editorReady])

    const handleSearchOptionsChange = useCallback(
      (next: EditorSearchOptions) => {
        if (!searchOptions.inSelectionOnly && next.inSelectionOnly) {
          const view = viewRef.current
          const ranges = view
            ? view.state.selection.ranges.filter((r) => !r.empty).map((r) => ({ from: r.from, to: r.to }))
            : []
          searchScopeSelectionRef.current = ranges
        } else if (!next.inSelectionOnly) {
          searchScopeSelectionRef.current = null
        }
        setSearchOptions(next)
      },
      [searchOptions.inSelectionOnly]
    )

    const stepMatch = useCallback(
      (direction: 'next' | 'prev') => {
        const view = viewRef.current
        if (!view || !editorReady) return
        if (!findOpen) {
          if (!searchOptions.query) {
            openFindPanel(false)
            return
          }
          setGotoOpen(false)
          setFindOpen(true)
        }
        const latestMatches = searchMatchesRef.current
        const latestIdx = activeMatchIndexRef.current
        if (searchErrorRef.current || latestMatches.length === 0) return

        const main = view.state.selection.main
        const curMatch =
          latestIdx >= 0 && latestIdx < latestMatches.length ? latestMatches[latestIdx] : null

        let nextIdx: number
        if (curMatch && main.from === curMatch.from && main.to === curMatch.to) {
          const len = latestMatches.length
          nextIdx =
            direction === 'next' ? (latestIdx + 1) % len : (latestIdx - 1 + len) % len
        } else {
          nextIdx = findNextMatchIndex(latestMatches, main.from, main.to, direction).index
        }
        if (nextIdx < 0) return
        activeMatchIndexRef.current = nextIdx
        setActiveMatchIndex(nextIdx)
        dispatchEditorSearchHighlight(view, latestMatches, nextIdx)
        scrollEditorToMatch(view, latestMatches[nextIdx], { selectMatch: true })
      },
      [editorReady, findOpen, openFindPanel, searchOptions.query]
    )

    const handleReplaceCurrent = useCallback(() => {
      const view = viewRef.current
      const latestMatches = searchMatchesRef.current
      if (!view || effectiveReadOnly || searchErrorRef.current || latestMatches.length === 0) return

      const curIdx = activeMatchIndexRef.current
      const idx = curIdx >= 0 && curIdx < latestMatches.length ? curIdx : 0
      const target = latestMatches[idx]
      const docText = getCachedDocText(view)
      const insert = computeReplacementText(docText, target, replaceText, searchOptions)
      const delta = insert.length - (target.to - target.from)

      if (searchOptions.inSelectionOnly && searchScopeSelectionRef.current) {
        searchScopeSelectionRef.current = searchScopeSelectionRef.current.map((r) => {
          if (r.to <= target.from) return r
          if (r.from >= target.to) return { from: r.from + delta, to: r.to + delta }
          return { from: r.from, to: Math.max(r.from, r.to + delta) }
        })
      }

      const insertEnd = target.from + insert.length
      applyEditorViewChanges(
        view,
        [{ from: target.from, to: target.to, insert }],
        { from: insertEnd, to: insertEnd }
      )
      const nextScope = searchOptions.inSelectionOnly ? searchScopeSelectionRef.current : null
      runSearchCalculation(view, searchOptions, nextScope, true)
    }, [effectiveReadOnly, getCachedDocText, replaceText, runSearchCalculation, searchOptions])

    const handleReplaceAll = useCallback(() => {
      const view = viewRef.current
      if (!view || effectiveReadOnly || !searchOptions.query || searchError) return

      const scope = searchOptions.inSelectionOnly ? searchScopeSelectionRef.current : null
      const res = replaceAllMatches(getCachedDocText(view), searchOptions, replaceText, scope)
      if (res.error) {
        toast.error(res.error)
        return
      }
      if (res.replacedCount === 0) {
        toast.info('未找到可替换的匹配项')
        return
      }
      if (searchOptions.inSelectionOnly && searchScopeSelectionRef.current) {
        let totalDelta = 0
        for (const c of res.changes) totalDelta += c.insert.length - (c.to - c.from)
        if (searchScopeSelectionRef.current.length > 0) {
          const lastIdx = searchScopeSelectionRef.current.length - 1
          searchScopeSelectionRef.current = searchScopeSelectionRef.current.map((r, i) =>
            i === lastIdx ? { from: r.from, to: Math.max(r.from, r.to + totalDelta) } : r
          )
        }
      }
      applyEditorViewChanges(view, res.changes)
      const nextScope = searchOptions.inSelectionOnly ? searchScopeSelectionRef.current : null
      runSearchCalculation(view, searchOptions, nextScope, false)
      toast.success(`已替换 ${res.replacedCount} 处`)
    }, [effectiveReadOnly, getCachedDocText, replaceText, runSearchCalculation, searchError, searchOptions])

    const handleGotoSubmit = useCallback((target: GotoLineTarget) => {
      const view = viewRef.current
      if (!view || target.type !== 'line') return
      const doc = view.state.doc
      const lineNo = Math.max(1, Math.min(doc.lines, target.line))
      const lineObj = doc.line(lineNo)
      const col = Math.max(1, Math.min(lineObj.length + 1, target.col ?? 1))
      const pos = lineObj.from + col - 1

      if (jumpFlashTimerRef.current !== null) {
        window.clearTimeout(jumpFlashTimerRef.current)
        jumpFlashTimerRef.current = null
      }
      view.dispatch({
        selection: EditorSelection.cursor(pos),
        effects: [
          EditorView.scrollIntoView(pos, { y: 'center' }),
          jumpFlashEffect.of(lineObj.from)
        ]
      })
      view.focus()
      jumpFlashTimerRef.current = window.setTimeout(() => {
        jumpFlashTimerRef.current = null
        if (viewRef.current === view) {
          view.dispatch({ effects: jumpFlashEffect.of(null) })
        }
      }, 1450)
    }, [])

    const handleCloseFind = useCallback(() => {
      setFindOpen(false)
      searchScopeSelectionRef.current = null
      const view = viewRef.current
      if (view) {
        clearEditorSearchHighlight(view)
        requestAnimationFrame(() => view.focus())
      }
    }, [])

    const handleCloseGoto = useCallback(() => {
      setGotoOpen(false)
      requestAnimationFrame(() => viewRef.current?.focus())
    }, [])

    openFindActionRef.current = openFindPanel
    openGotoActionRef.current = openGotoPanel
    stepMatchActionRef.current = stepMatch
    closeBarsActionRef.current = () => {
      if (gotoOpen) {
        handleCloseGoto()
        return true
      }
      if (findOpen) {
        handleCloseFind()
        return true
      }
      return false
    }

    useImperativeHandle(
      ref,
      () => ({
        focus: () => {
          if (activeViewerModeRef.current === 'large') largeViewerRef.current?.focus()
          else viewRef.current?.focus()
        },
        save: (opts) => handleSave(opts),
        reload: handleReload,
        openSearch: () => openFindPanel(false),
        openReplace: () => openFindPanel(true),
        openGotoLine: openGotoPanel,
        switchViewerMode,
        toggleFollowTail: () => {
          if (activeViewerModeRef.current === 'large') largeViewerRef.current?.toggleFollowTail()
        },
        jumpToPercent: (pct) => {
          if (activeViewerModeRef.current === 'large') largeViewerRef.current?.jumpToPercent(pct)
        },
        changeEncoding: handleChangeEncoding,
        unlockReadOnly: () => {
          setReadOnlyUnlocked(true)
          requestAnimationFrame(() => viewRef.current?.focus())
        },
        isDirty: () => (activeViewerModeRef.current === 'large' ? false : dirtyRef.current),
        undo: handleUndo,
        redo: handleRedo,
        revert: handleRevert,
        toggleLineEnding: handleToggleLineEnding,
        getDiffData: () => (activeViewerModeRef.current === 'large' ? null : handleGetDiffData())
      }),
      [
        handleSave,
        handleReload,
        openFindPanel,
        openGotoPanel,
        switchViewerMode,
        handleChangeEncoding,
        handleUndo,
        handleRedo,
        handleRevert,
        handleToggleLineEnding,
        handleGetDiffData
      ]
    )

    const buildThemeExtension = useCallback((): Extension => {
      const isDark = themeDef.mode === 'dark'
      return [
        EditorView.theme(
          {
            '&': {
              height: '100%',
              backgroundColor: 'var(--terminal-bg)',
              color: 'var(--foreground)',
              fontFamily: fontFamily || 'var(--font-mono)',
              fontSize: `${effectiveFontSize}px`
            },
            '.cm-scroller': { overflow: 'auto', fontFamily: 'inherit', lineHeight: '1.6' },
            '.cm-content': { padding: '8px 0' },
            '.cm-gutters': {
              backgroundColor: 'var(--terminal-bg)',
              color: 'var(--subtle-foreground)',
              borderRight: '1px solid color-mix(in srgb, var(--foreground) 6%, transparent)'
            },
            '.cm-lineNumbers .cm-gutterElement': {
              padding: '0 10px 0 12px',
              minWidth: '38px',
              fontVariantNumeric: 'tabular-nums'
            },
            '.cm-activeLineGutter': {
              backgroundColor: 'transparent',
              color: 'var(--foreground)',
              fontWeight: '600'
            },
            '.cm-activeLine': {
              backgroundColor: 'color-mix(in srgb, var(--foreground) 3.5%, transparent)'
            },
            '.cm-cursor': { borderLeftColor: 'var(--foreground)', borderLeftWidth: '2px' },
            '.cm-selectionBackground, ::selection': {
              backgroundColor: 'color-mix(in srgb, var(--brand) 26%, transparent)'
            }
          },
          { dark: isDark }
        ),
        syntaxHighlighting(isDark ? darkHighlight : lightHighlight)
      ]
    }, [themeDef.mode, fontFamily, effectiveFontSize])

    const buildTabExtension = useCallback(
      (): Extension => [EditorState.tabSize.of(effectiveTabSize), indentUnit.of(' '.repeat(effectiveTabSize))],
      [effectiveTabSize]
    )

    const buildReadOnlyExtension = useCallback(
      (): Extension => (effectiveReadOnly ? [EditorState.readOnly.of(true), EditorView.editable.of(false)] : []),
      [effectiveReadOnly]
    )

    useEffect(() => {
      const container = hostRef.current
      if (
        activeViewerMode !== 'edit' ||
        docVersion === 0 ||
        loading ||
        binaryGuard ||
        Boolean(loadError) ||
        !container
      ) {
        setEditorReady(false)
        return
      }
      let cancelled = false
      const disableBracket = fileSize > LARGE_FILE_BRACKET_THRESHOLD
      const view = new EditorView({
        state: EditorState.create({
          doc: loadedDocRef.current,
          extensions: [
            lineNumbers(),
            highlightActiveLine(),
            highlightActiveLineGutter(),
            indentOnInput(),
            EditorState.allowMultipleSelections.of(true),
            drawSelection(),
            ...(disableBracket ? [] : [bracketMatching()]),
            history(),
            jumpFlashField,
            editorSearchHighlightExtension(),
            keymap.of([
              { key: 'Mod-s', run: () => { saveActionRef.current(); return true } },
              { key: 'Mod-w', run: () => { closeActionRef.current(); return true } },
              { key: 'Mod-f', run: () => { openFindActionRef.current(false); return true } },
              { key: 'Mod-r', run: () => { openFindActionRef.current(true); return true } },
              { key: 'Ctrl-h', run: () => { openFindActionRef.current(true); return true } },
              { key: 'Mod-Alt-f', run: () => { openFindActionRef.current(true); return true } },
              { key: 'Mod-g', run: () => { openGotoActionRef.current(); return true } },
              { key: 'Alt-j', run: selectNextOccurrence },
              { key: 'Mod-d', run: selectNextOccurrence },
              { key: 'Mod-Shift-l', run: selectSelectionMatches },
              { key: 'F3', run: () => { stepMatchActionRef.current('next'); return true } },
              { key: 'Shift-F3', run: () => { stepMatchActionRef.current('prev'); return true } },
              { key: 'Escape', run: () => closeBarsActionRef.current() },
              indentWithTab,
              ...defaultKeymap,
              ...historyKeymap
            ]),
            langCompartmentRef.current.of([]),
            wrapCompartmentRef.current.of(editorWordWrap ? EditorView.lineWrapping : []),
            tabCompartmentRef.current.of(buildTabExtension()),
            readOnlyCompartmentRef.current.of(buildReadOnlyExtension()),
            themeCompartmentRef.current.of(buildThemeExtension()),
            EditorView.updateListener.of((update) => {
              if (update.docChanged) {
                setDocLineCount(update.state.doc.lines)
                setDocRevision((r) => r + 1)
                setCanUndo(undoDepth(update.state) > 0)
                setCanRedo(redoDepth(update.state) > 0)
                const eolChanged = lineEndingRef.current !== savedLineEndingRef.current
                if (eolChanged) {
                  if (!dirtyRef.current) {
                    dirtyRef.current = true
                    setDirty(true)
                  }
                } else {
                  const savedDocLf = savedTextRef.current.replace(/\r\n/g, '\n')
                  if (
                    update.state.doc.length === savedDocLf.length &&
                    update.state.doc.length <= UNDO_CLEAN_CHECK_MAX_CHARS &&
                    update.state.doc.toString() === savedDocLf
                  ) {
                    if (dirtyRef.current) {
                      dirtyRef.current = false
                      setDirty(false)
                    }
                  } else if (!dirtyRef.current) {
                    dirtyRef.current = true
                    setDirty(true)
                  }
                }
              }
              if (update.selectionSet || update.docChanged) {
                const hasSelection = update.state.selection.ranges.some((r) => !r.empty)
                setCanSearchInSelection((prev) =>
                  searchInSelectionOnlyRef.current ? true : hasSelection !== prev ? hasSelection : prev
                )
              }
              if ((update.selectionSet || update.docChanged) && !cursorRafRef.current) {
                cursorRafRef.current = requestAnimationFrame(() => {
                  cursorRafRef.current = 0
                  const activeView = viewRef.current
                  if (!activeView) return
                  const head = activeView.state.selection.main.head
                  const line = activeView.state.doc.lineAt(head)
                  setCursorPos({ line: line.number, col: head - line.from + 1 })
                })
              }
            })
          ]
        }),
        parent: container
      })
      viewRef.current = view
      setDocLineCount(view.state.doc.lines)
      setEditorReady(true)

      if (langSpec.load) {
        void loadLanguageCached(langSpec).then((langExt) => {
          if (!cancelled && viewRef.current === view) {
            view.dispatch({ effects: langCompartmentRef.current.reconfigure(langExt) })
          }
        })
      }

      return () => {
        cancelled = true
        if (jumpFlashTimerRef.current !== null) {
          window.clearTimeout(jumpFlashTimerRef.current)
          jumpFlashTimerRef.current = null
        }
        if (cursorRafRef.current) {
          cancelAnimationFrame(cursorRafRef.current)
          cursorRafRef.current = 0
        }
        view.destroy()
        if (viewRef.current === view) viewRef.current = null
        setEditorReady(false)
      }
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [activeViewerMode, docVersion, loading, binaryGuard, loadError, langSpec])

    useEffect(() => {
      viewRef.current?.dispatch({
        effects: wrapCompartmentRef.current.reconfigure(editorWordWrap ? EditorView.lineWrapping : [])
      })
    }, [editorWordWrap])

    useEffect(() => {
      viewRef.current?.dispatch({ effects: tabCompartmentRef.current.reconfigure(buildTabExtension()) })
    }, [buildTabExtension])

    useEffect(() => {
      viewRef.current?.dispatch({ effects: readOnlyCompartmentRef.current.reconfigure(buildReadOnlyExtension()) })
    }, [buildReadOnlyExtension])

    useEffect(() => {
      viewRef.current?.dispatch({ effects: themeCompartmentRef.current.reconfigure(buildThemeExtension()) })
    }, [buildThemeExtension])

    useEffect(() => {
      if (!active) return
      const raf = requestAnimationFrame(() => viewRef.current?.requestMeasure())
      return () => cancelAnimationFrame(raf)
    }, [active])

    const handleShowConflictDiff = async () => {
      if (!conflict) return
      if (conflict.remoteContent !== null) {
        setConflict((prev) => (prev ? { ...prev, showDiff: !prev.showDiff } : null))
        return
      }
      setConflict((prev) => (prev ? { ...prev, loadingDiff: true, showDiff: true } : null))
      try {
        const latest = await backendApi.sftpReadEditableFileWithEncoding(
          sessionId,
          resolveCachedServerPath(sessionId, remotePath),
          forcedBinaryRef.current,
          explicitEncodingRef.current || encoding
        )
        setConflict((prev) =>
          prev ? { ...prev, remoteContent: latest.content ?? '', loadingDiff: false, showDiff: true } : null
        )
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err))
        setConflict((prev) => (prev ? { ...prev, loadingDiff: false } : null))
      }
    }

    const diffLines = useMemo(() => {
      if (!conflict?.showDiff || conflict.remoteContent === null) return []
      return buildSimpleLineDiff(conflict.remoteContent, viewRef.current?.state.doc.toString() ?? '')
    }, [conflict?.showDiff, conflict?.remoteContent])

    if (activeViewerMode === 'large') {
      return (
        <LargeFileViewer
          ref={largeViewerRef}
          sessionId={sessionId}
          remotePath={remotePath}
          fileName={fileName}
          active={active}
          initialMeta={inspectedMeta}
          initialChunk={initialLargeChunk}
          onStatusChange={handleLargeStatusChange}
          onLargeFileMeta={setInspectedMeta}
          onSwitchToEditMode={() => switchViewerMode('edit')}
          onCancelBinary={onCancelBinary}
          onRequestClose={onRequestClose}
        />
      )
    }

    return (
      <div
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.defaultPrevented) return
          const mod = e.ctrlKey || e.metaKey
          const lower = e.key.toLowerCase()
          if (mod && !e.altKey && !e.shiftKey && lower === 'f') {
            e.preventDefault()
            e.stopPropagation()
            openFindPanel(false)
            return
          }
          if (
            mod &&
            !e.altKey &&
            !e.shiftKey &&
            (lower === 'r' || (!e.metaKey && lower === 'h'))
          ) {
            e.preventDefault()
            e.stopPropagation()
            openFindPanel(true)
            return
          }
          if (mod && !e.altKey && !e.shiftKey && lower === 'g') {
            e.preventDefault()
            e.stopPropagation()
            openGotoPanel()
            return
          }
          if (e.key === 'Escape' && (gotoOpen || findOpen)) {
            e.preventDefault()
            e.stopPropagation()
            closeBarsActionRef.current()
          }
        }}
        className={cn('relative flex h-full min-h-0 w-full flex-col bg-terminal', !active && 'hidden')}
      >
        {effectiveReadOnly && activeViewerMode === 'edit' && !loading && !loadError && !binaryGuard && (
          <div className="flex h-7 shrink-0 items-center justify-between gap-2 border-b border-line-subtle bg-[var(--status-warning-bg)] px-2.5 text-sm text-warning">
            <span className="flex min-w-0 items-center gap-1.5">
              <Lock className="size-3.5 shrink-0" />
              <span className="truncate">{readOnlyReason}</span>
            </span>
            <Button
              variant="ghost"
              size="xs"
              className="text-warning hover:text-warning"
              onClick={() => {
                setReadOnlyUnlocked(true)
                requestAnimationFrame(() => viewRef.current?.focus())
              }}
            >
              <LockOpen className="size-3.5" />
              <span>解锁编辑</span>
            </Button>
          </div>
        )}

        <div className="relative min-h-0 flex-1 bg-terminal">
          {activeViewerMode === 'edit' && editorReady && !loading && !loadError && !binaryGuard && (
            <>
              <EditorFindReplaceBar
                ref={findBarRef}
                open={findOpen}
                mode={findMode}
                onModeChange={setFindMode}
                readOnly={effectiveReadOnly}
                query={searchOptions.query}
                onQueryChange={(q) => setSearchOptions((prev) => ({ ...prev, query: q }))}
                replaceText={replaceText}
                onReplaceTextChange={setReplaceText}
                options={searchOptions}
                onOptionsChange={handleSearchOptionsChange}
                activeIndex={activeMatchIndex}
                totalMatches={searchMatches.length}
                truncated={searchTruncated}
                regexError={searchError}
                canSearchInSelection={canSearchInSelection}
                onFindNext={() => stepMatch('next')}
                onFindPrev={() => stepMatch('prev')}
                onReplaceCurrent={handleReplaceCurrent}
                onReplaceAll={handleReplaceAll}
                onClose={handleCloseFind}
              />

              <EditorGotoLineBar
                open={gotoOpen}
                currentLine={cursorPos.line}
                currentCol={cursorPos.col}
                totalLines={docLineCount}
                onJump={handleGotoSubmit}
                onClose={handleCloseGoto}
              />
            </>
          )}

          {activeViewerMode === 'detecting' || loading ? (
            <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
              读取文件中...
            </div>
          ) : loadError ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
              <FileWarning className="size-4 text-danger" />
              <div className="max-w-md space-y-1">
                <div className="text-base font-medium text-foreground">无法打开文件</div>
                <div className="break-words text-sm text-muted-foreground">{loadError}</div>
              </div>
              <Button size="md" variant="secondary" onClick={() => useUiStore.getState().openSettingsModal('files')}>
                <Settings className="size-3.5" />
                <span>调整大小上限 ({maxEditFileSizeMB || 5} MB)</span>
              </Button>
            </div>
          ) : binaryGuard ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
              <AlertTriangle className="size-4 text-warning" />
              <div className="max-w-md space-y-1">
                <div className="text-base font-medium text-foreground">二进制文件 ({formatEditorFileSize(fileSize)})</div>
                <div className="text-sm text-muted-foreground">强行保存可能损坏内容</div>
              </div>
              <div className="flex items-center gap-2">
                {onCancelBinary && (
                  <Button size="md" variant="secondary" onClick={onCancelBinary}>
                    取消
                  </Button>
                )}
                <Button size="md" onClick={() => void loadRemoteFile(true)}>
                  仍以文本打开
                </Button>
              </div>
            </div>
          ) : (
            <div ref={hostRef} className="selectable h-full w-full overflow-hidden" />
          )}
        </div>

        <AlertDialog open={conflict !== null} onOpenChange={(open) => !open && setConflict(null)}>
          <AlertDialogContent className="flex flex-col gap-0 overflow-hidden border border-line bg-surface-3 p-0 shadow-[var(--shadow-dialog)] sm:max-w-[540px]">
            <AlertDialogHeader className="border-b border-line-subtle px-4 py-3">
              <AlertDialogTitle className="flex items-center gap-2 text-md font-semibold">
                <AlertTriangle className="size-4 text-warning" />
                <span>远端文件已被修改</span>
              </AlertDialogTitle>
              <AlertDialogDescription className="mt-1 text-sm text-muted-foreground">
                「{fileName}」最新：{conflict ? formatModTimeFull(conflict.remoteModTime) : ''}，
                {conflict ? formatEditorFileSize(conflict.remoteSize) : ''}
              </AlertDialogDescription>
            </AlertDialogHeader>

            {conflict?.showDiff && (
              <div className="max-h-64 overflow-auto border-b border-line-subtle bg-terminal p-2 font-mono text-xs">
                {conflict.loadingDiff ? (
                  <div className="py-6 text-center text-muted-foreground">拉取远端对比中...</div>
                ) : diffLines.length === 0 ? (
                  <div className="py-6 text-center text-muted-foreground">内容无差异</div>
                ) : (
                  <LineDiffViewer lines={diffLines} />
                )}
              </div>
            )}

            <AlertDialogFooter className="flex items-center justify-between gap-2 px-4 py-2.5 sm:justify-between">
              <Button variant="ghost" size="lg" disabled={saving} onClick={() => void handleShowConflictDiff()}>
                <GitCompareArrows className="size-4" />
                <span>{conflict?.showDiff ? '收起对比' : '对比差异'}</span>
              </Button>
              <div className="flex items-center gap-2">
                <Button
                  variant="secondary"
                  size="lg"
                  disabled={saving}
                  onClick={() => {
                    setConflict(null)
                    void loadRemoteFile(forcedBinaryRef.current, explicitEncodingRef.current)
                  }}
                >
                  重新载入
                </Button>
                <Button
                  variant="destructive"
                  size="lg"
                  disabled={saving}
                  onClick={() => {
                    setConflict(null)
                    void handleSave({ skipConflictCheck: true })
                  }}
                >
                  仍要覆盖
                </Button>
              </div>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    )
  }
)
