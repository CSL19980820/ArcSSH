import React, {
  forwardRef,
  memo,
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
import { openSearchPanel, search, searchKeymap } from '@codemirror/search'
import { Compartment, EditorState, type Extension } from '@codemirror/state'
import {
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers
} from '@codemirror/view'
import { tags } from '@lezer/highlight'
import {
  AlertTriangle,
  CornerLeftUp,
  Download,
  ExternalLink,
  File,
  FileCode2,
  FileWarning,
  Folder,
  GitCompareArrows,
  Lock,
  LockOpen,
  Maximize2,
  Minimize2,
  Minus,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Settings,
  Undo2,
  WrapText,
  X
} from '@/components/icons'
import { backendApi, isWailsRuntime } from '@/api/backend'
import { copyTextCrossPlatform, isMacOS, modKeyLabel } from '@/lib/platform'
import { focusTerminal } from '@/lib/terminalRegistry'
import { getThemeDefinition } from '@/lib/themes'
import { cn } from '@/lib/utils'
import { useHostsStore } from '@/stores/hostsStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { makeShellCwdKey, useTelemetryStore } from '@/stores/telemetryStore'
import { type EditorTabItem, registerEditorSaver, useUiStore } from '@/stores/uiStore'
import type { EditorTabSize, SftpEntry } from '@/types/arcssh'
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from '@/components/ui/alert-dialog'
import { AppModal, ConfirmDialog } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle
} from '@/components/ui/dialog'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'

export const FOCUS_EDITOR_EVENT = 'arcssh:focus-editor'

const EMPTY_EDITOR_TABS: EditorTabItem[] = []

function getParentRemoteDir(remotePath: string): string {
  const trimmed = remotePath.replace(/\/+$/, '')
  const idx = trimmed.lastIndexOf('/')
  if (idx <= 0) return '/'
  return trimmed.slice(0, idx)
}

const LARGE_FILE_BRACKET_THRESHOLD = 1024 * 1024 // 1 MB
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

/**
 * 判断文件树单击时是否应直接预览打开（排除二进制/媒体/压缩包与超过上限的大文件）。
 */
export function isLikelyPreviewableTextFile(
  fileName: string,
  sizeBytes: number,
  maxEditFileSizeMB: number
): boolean {
  const maxBytes = Math.max(1, maxEditFileSizeMB || 5) * 1024 * 1024
  if (sizeBytes > maxBytes) return false
  const lower = fileName.toLowerCase()
  const dotIdx = lower.lastIndexOf('.')
  const ext = dotIdx > 0 ? lower.slice(dotIdx) : ''
  if (ext && BINARY_PREVIEW_EXTS.has(ext)) return false
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tar.xz') || lower.endsWith('.tar.bz2')) {
    return false
  }
  return true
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

/**
 * 16 种语法高亮全部动态异步按需导入，零首屏静态包体积开销。
 */
export function detectLanguageSpec(remotePath: string): LanguageSpec {
  const base = (remotePath.split('/').pop() || remotePath).toLowerCase()
  const ext = base.includes('.') ? base.slice(base.lastIndexOf('.')) : ''

  if (base === 'dockerfile' || base.startsWith('dockerfile.')) {
    return {
      key: 'dockerfile',
      label: 'Dockerfile',
      load: () =>
        import('@codemirror/legacy-modes/mode/dockerfile').then((m) =>
          StreamLanguage.define(m.dockerFile)
        )
    }
  }
  if (base.includes('nginx') && ext === '.conf') {
    return {
      key: 'nginx',
      label: 'Nginx',
      load: () =>
        import('@codemirror/legacy-modes/mode/nginx').then((m) =>
          StreamLanguage.define(m.nginx)
        )
    }
  }

  switch (ext) {
    case '.json':
    case '.jsonc':
      return {
        key: 'json',
        label: 'JSON',
        load: () => import('@codemirror/lang-json').then((m) => m.json())
      }
    case '.yml':
    case '.yaml':
      return {
        key: 'yaml',
        label: 'YAML',
        load: () => import('@codemirror/lang-yaml').then((m) => m.yaml())
      }
    case '.xml':
    case '.plist':
    case '.svg':
      return {
        key: 'xml',
        label: 'XML',
        load: () => import('@codemirror/lang-xml').then((m) => m.xml())
      }
    case '.html':
    case '.htm':
      return {
        key: 'html',
        label: 'HTML',
        load: () => import('@codemirror/lang-html').then((m) => m.html())
      }
    case '.css':
    case '.scss':
      return {
        key: 'css',
        label: 'CSS',
        load: () => import('@codemirror/lang-css').then((m) => m.css())
      }
    case '.sql':
      return {
        key: 'sql',
        label: 'SQL',
        load: () => import('@codemirror/lang-sql').then((m) => m.sql())
      }
    case '.java':
      return {
        key: 'java',
        label: 'Java',
        load: () => import('@codemirror/lang-java').then((m) => m.java())
      }
    case '.py':
      return {
        key: 'python',
        label: 'Python',
        load: () => import('@codemirror/lang-python').then((m) => m.python())
      }
    case '.md':
    case '.markdown':
      return {
        key: 'markdown',
        label: 'Markdown',
        load: () => import('@codemirror/lang-markdown').then((m) => m.markdown())
      }
    case '.js':
    case '.mjs':
    case '.cjs':
      return {
        key: 'javascript',
        label: 'JavaScript',
        load: () => import('@codemirror/lang-javascript').then((m) => m.javascript())
      }
    case '.ts':
    case '.tsx':
    case '.jsx': {
      const typescript = ext.startsWith('.ts')
      const jsx = ext.endsWith('x')
      return {
        key: `js-${typescript ? 'ts' : ''}-${jsx ? 'jsx' : ''}`,
        label: typescript ? (jsx ? 'TSX' : 'TypeScript') : 'JSX',
        load: () =>
          import('@codemirror/lang-javascript').then((m) =>
            m.javascript({ typescript, jsx })
          )
      }
    }
    case '.sh':
    case '.bash':
    case '.zsh':
    case '.service':
      return {
        key: 'shell',
        label: 'Shell',
        load: () =>
          import('@codemirror/legacy-modes/mode/shell').then((m) =>
            StreamLanguage.define(m.shell)
          )
      }
    case '.ps1':
      return {
        key: 'powershell',
        label: 'PowerShell',
        load: () =>
          import('@codemirror/legacy-modes/mode/powershell').then((m) =>
            StreamLanguage.define(m.powerShell)
          )
      }
    case '.toml':
      return {
        key: 'toml',
        label: 'TOML',
        load: () =>
          import('@codemirror/legacy-modes/mode/toml').then((m) =>
            StreamLanguage.define(m.toml)
          )
      }
    case '.conf':
    case '.ini':
    case '.properties':
    case '.env':
    case '.cfg':
      return {
        key: 'properties',
        label: '配置',
        load: () =>
          import('@codemirror/legacy-modes/mode/properties').then((m) =>
            StreamLanguage.define(m.properties)
          )
      }
    default:
      if (
        base.startsWith('.env') ||
        base === '.bashrc' ||
        base === '.zshrc' ||
        base === '.profile'
      ) {
        return {
          key: 'shell',
          label: 'Shell',
          load: () =>
            import('@codemirror/legacy-modes/mode/shell').then((m) =>
              StreamLanguage.define(m.shell)
            )
        }
      }
      return { key: 'plain', label: '纯文本', load: null }
  }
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

function triggerBrowserFileDownload(sessionId: string, remotePath: string, fileName: string) {
  const url = `/api/sftp/download?sessionId=${encodeURIComponent(sessionId)}&path=${encodeURIComponent(remotePath)}`
  const a = document.createElement('a')
  a.href = url
  a.download = fileName
  a.rel = 'noopener'
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
}

function formatModTimeFull(tsMs: number): string {
  if (!tsMs || tsMs <= 0) return '未知时间'
  const d = new Date(tsMs)
  if (Number.isNaN(d.getTime())) return '未知时间'
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

const SYSTEM_PROTECTED_PREFIXES = [
  '/etc/',
  '/usr/',
  '/lib/',
  '/lib64/',
  '/bin/',
  '/sbin/',
  '/boot/',
  '/sys/',
  '/proc/'
]

function detectReadOnlyReason(
  sessionId: string,
  remotePath: string,
  stat: SftpEntry | null
): string | null {
  const session = useSessionsStore.getState().sessionById[sessionId]
  const hostId = session?.hostId
  if (hostId) {
    const host = useHostsStore.getState().hosts.find((h) => h.id === hostId)
    if (host?.readOnly) {
      return '当前主机已开启只读保护'
    }
  }

  if (!stat) return null
  const username = (session?.username || '').trim().toLowerCase()
  if (username === 'root') return null

  const octalStr = (stat.permOctal || '').trim()
  if (!/^[0-7]{3,4}$/.test(octalStr)) return null
  const bits = Number.parseInt(octalStr, 8)

  // 属主、属组、其他均无写权限位（如 0444 / 0400 / 0555）
  if ((bits & 0o222) === 0) {
    return `文件权限为只读 (${octalStr})，当前用户无写权限`
  }

  // 非 root 访问系统目录且 other 无写权限（如 /etc/nginx/nginx.conf 0644）
  if (
    SYSTEM_PROTECTED_PREFIXES.some((prefix) => remotePath.startsWith(prefix)) &&
    (bits & 0o002) === 0
  ) {
    return `系统路径权限为 ${octalStr}，当前用户 (${session?.username || '非 root'}) 可能无写权限`
  }

  return null
}

interface DiffLineItem {
  type: 'same' | 'remove' | 'add'
  lineNo: string
  oldLineNo?: number
  newLineNo?: number
  text: string
}

/**
 * 轻量逐行对比视图生成（用于远端修改冲突检测弹窗，控制行数上限避免大文件卡顿）。
 */
function buildSimpleLineDiff(remoteText: string, localText: string): DiffLineItem[] {
  const remoteLines = remoteText.replace(/\r\n/g, '\n').split('\n')
  const localLines = localText.replace(/\r\n/g, '\n').split('\n')
  const maxLines = Math.min(Math.max(remoteLines.length, localLines.length), 300)
  const items: DiffLineItem[] = []

  for (let i = 0; i < maxLines; i += 1) {
    const r = remoteLines[i]
    const l = localLines[i]
    if (r === l) {
      if (r !== undefined) {
        items.push({ type: 'same', lineNo: String(i + 1), oldLineNo: i + 1, newLineNo: i + 1, text: r })
      }
    } else {
      if (r !== undefined) {
        items.push({ type: 'remove', lineNo: `远${i + 1}`, oldLineNo: i + 1, text: r })
      }
      if (l !== undefined) {
        items.push({ type: 'add', lineNo: `本${i + 1}`, newLineNo: i + 1, text: l })
      }
    }
  }
  return items
}

/**
 * 精准行级 LCS Diff（用于「查看未保存改动」浮层，超过 500 行时自动退化避免卡顿）。
 */
function buildUnsavedLineDiff(
  savedText: string,
  currentText: string
): { lines: DiffLineItem[]; added: number; removed: number; truncated: boolean } {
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
    return {
      lines: fallback,
      added,
      removed,
      truncated: Math.max(oldLines.length, newLines.length) > 300
    }
  }

  const m = oldLines.length
  const n = newLines.length
  const stride = n + 1
  const dp = new Uint16Array((m + 1) * stride)

  for (let i = m - 1; i >= 0; i -= 1) {
    const rowOff = i * stride
    const nextRowOff = (i + 1) * stride
    for (let j = n - 1; j >= 0; j -= 1) {
      if (oldLines[i] === newLines[j]) {
        dp[rowOff + j] = dp[nextRowOff + j + 1] + 1
      } else {
        const down = dp[nextRowOff + j]
        const right = dp[rowOff + j + 1]
        dp[rowOff + j] = down >= right ? down : right
      }
    }
  }

  const lines: DiffLineItem[] = []
  let i = 0
  let j = 0
  let added = 0
  let removed = 0
  while (i < m && j < n) {
    if (oldLines[i] === newLines[j]) {
      lines.push({
        type: 'same',
        lineNo: String(j + 1),
        oldLineNo: i + 1,
        newLineNo: j + 1,
        text: newLines[j]
      })
      i += 1
      j += 1
    } else if (dp[(i + 1) * stride + j] >= dp[i * stride + j + 1]) {
      lines.push({
        type: 'remove',
        lineNo: String(i + 1),
        oldLineNo: i + 1,
        text: oldLines[i]
      })
      removed += 1
      i += 1
    } else {
      lines.push({
        type: 'add',
        lineNo: String(j + 1),
        newLineNo: j + 1,
        text: newLines[j]
      })
      added += 1
      j += 1
    }
  }
  while (i < m) {
    lines.push({
      type: 'remove',
      lineNo: String(i + 1),
      oldLineNo: i + 1,
      text: oldLines[i]
    })
    removed += 1
    i += 1
  }
  while (j < n) {
    lines.push({
      type: 'add',
      lineNo: String(j + 1),
      newLineNo: j + 1,
      text: newLines[j]
    })
    added += 1
    j += 1
  }

  return { lines, added, removed, truncated: false }
}

export interface DocumentDiffSnapshot {
  savedText: string
  currentText: string
  savedLineEnding: LineEnding
  currentLineEnding: LineEnding
}

// ============================================================================
// 共享 CodeMirror 6 文档编辑核心（InlineFileEditorPane 与 FileEditModal 共同复用）
// ============================================================================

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
}

export interface CodeMirrorDocumentHandle {
  focus: () => void
  save: (options?: { skipConflictCheck?: boolean }) => Promise<boolean>
  reload: () => void
  openSearch: () => void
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

export const CodeMirrorDocument = forwardRef<CodeMirrorDocumentHandle, CodeMirrorDocumentProps>(
  function CodeMirrorDocument(
    {
      sessionId,
      remotePath,
      fileName,
      active = true,
      onStatusChange,
      onRequestClose,
      onCancelBinary
    },
    ref
  ) {
    const themeKey = useHostsStore((s) => s.prefs.theme)
    const fontFamily = useHostsStore((s) => s.prefs.fontFamily)
    const editorFontSize = useHostsStore((s) => s.prefs.editorFontSize)
    const editorWordWrap = useHostsStore((s) => s.prefs.editorWordWrap)
    const editorTabSize = useHostsStore((s) => s.prefs.editorTabSize)
    const maxEditFileSizeMB = useHostsStore((s) => s.prefs.maxEditFileSizeMB)
    const themeDef = useMemo(() => getThemeDefinition(themeKey), [themeKey])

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
    const [editorReady, setEditorReady] = useState(false)
    const [canUndo, setCanUndo] = useState(false)
    const [canRedo, setCanRedo] = useState(false)
    const [cursorPos, setCursorPos] = useState<{ line: number; col: number }>({ line: 1, col: 1 })
    const [conflict, setConflict] = useState<ConflictState | null>(null)

    const hostRef = useRef<HTMLDivElement | null>(null)
    const viewRef = useRef<EditorView | null>(null)
    const cursorRafRef = useRef<number>(0)

    const loadedDocRef = useRef<string>('')
    const savedTextRef = useRef<string>('')
    const savedLineEndingRef = useRef<LineEnding>('LF')
    const lineEndingRef = useRef<LineEnding>('LF')
    const dirtyRef = useRef<boolean>(false)
    const forcedBinaryRef = useRef<boolean>(false)
    const explicitEncodingRef = useRef<'' | FileEncoding>('')
    const loadSeqRef = useRef<number>(0)
    const remoteBaselineRef = useRef<{ modTime: number; size: number } | null>(null)

    const wrapCompartmentRef = useRef(new Compartment())
    const tabCompartmentRef = useRef(new Compartment())
    const themeCompartmentRef = useRef(new Compartment())
    const langCompartmentRef = useRef(new Compartment())
    const readOnlyCompartmentRef = useRef(new Compartment())
    const saveActionRef = useRef<() => void>(() => {})
    const closeActionRef = useRef<() => void>(() => {})

    const langSpec = useMemo(() => detectLanguageSpec(remotePath), [remotePath])
    const effectiveReadOnly = Boolean(readOnlyReason) && !readOnlyUnlocked
    const isLargeFile = fileSize > LARGE_FILE_BRACKET_THRESHOLD
    const effectiveTabSize: EditorTabSize =
      editorTabSize === 4 || editorTabSize === 8 ? editorTabSize : 2
    const effectiveFontSize =
      typeof editorFontSize === 'number' && editorFontSize >= 11 && editorFontSize <= 20
        ? editorFontSize
        : 13

    useEffect(() => {
      onStatusChange?.({
        loading,
        saving,
        dirty,
        encoding,
        lineEnding,
        fileSize,
        langLabel: langSpec.label,
        readOnly: effectiveReadOnly,
        readOnlyReason,
        binaryGuard,
        loadError,
        editorReady,
        cursorLine: cursorPos.line,
        cursorCol: cursorPos.col,
        isLargeFile,
        canUndo,
        canRedo
      })
    }, [
      onStatusChange,
      loading,
      saving,
      dirty,
      encoding,
      lineEnding,
      fileSize,
      langSpec.label,
      effectiveReadOnly,
      readOnlyReason,
      binaryGuard,
      loadError,
      editorReady,
      cursorPos.line,
      cursorPos.col,
      isLargeFile,
      canUndo,
      canRedo
    ])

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
          const [file, stat] = await Promise.all([
            backendApi.sftpReadEditableFileWithEncoding(
              sessionId,
              remotePath,
              force,
              explicitEncoding
            ),
            backendApi.sftpStat(sessionId, remotePath).catch(() => null)
          ])
          if (seq !== loadSeqRef.current) return false

          forcedBinaryRef.current = force
          explicitEncodingRef.current = explicitEncoding
          setFileSize(file.size)
          setEncoding(normalizeFileEncoding(file.encoding))

          if (stat) {
            remoteBaselineRef.current = { modTime: stat.modTime, size: stat.size }
          } else {
            remoteBaselineRef.current = null
          }

          const roReason = detectReadOnlyReason(sessionId, remotePath, stat)
          setReadOnlyReason(roReason ?? '')
          if (!roReason) setReadOnlyUnlocked(false)

          if (file.isBinary && !force) {
            setBinaryGuard(true)
            loadedDocRef.current = ''
            savedTextRef.current = ''
            dirtyRef.current = false
            setDirty(false)
            return true
          }

          const text = file.content ?? ''
          const detectedEol = detectLineEnding(text)
          loadedDocRef.current = text.replace(/\r\n/g, '\n')
          savedTextRef.current = text
          savedLineEndingRef.current = detectedEol
          lineEndingRef.current = detectedEol
          dirtyRef.current = false
          setDirty(false)
          setCanUndo(false)
          setCanRedo(false)
          setLineEnding(detectedEol)
          setCursorPos({ line: 1, col: 1 })
          setDocVersion((v) => v + 1)
          return true
        } catch (err) {
          if (seq !== loadSeqRef.current) return false
          const msg = err instanceof Error ? err.message : String(err)
          if (keepOnErr) {
            toast.error(`按 ${explicitEncoding.toUpperCase()} 重新解码失败：${msg}`)
          } else {
            setLoadError(msg)
            loadedDocRef.current = ''
            savedTextRef.current = ''
            dirtyRef.current = false
            setDirty(false)
          }
          return false
        } finally {
          if (!keepOnErr && seq === loadSeqRef.current) {
            setLoading(false)
          }
        }
      },
      [sessionId, remotePath]
    )

    useEffect(() => {
      explicitEncodingRef.current = ''
      setReadOnlyUnlocked(false)
      void loadRemoteFile(false, '')
    }, [loadRemoteFile])

    const performWrite = useCallback(
      async (currentText: string): Promise<boolean> => {
        setSaving(true)
        try {
          // 可选保存前备份 .bak（遵循设置项 editorBackupBeforeSave）
          const backupEnabled = useHostsStore.getState().prefs.editorBackupBeforeSave
          if (
            backupEnabled &&
            !remotePath.endsWith('.bak') &&
            savedTextRef.current.length > 0
          ) {
            try {
              await backendApi.sftpWriteEditableFile(
                sessionId,
                `${remotePath}.bak`,
                savedTextRef.current,
                encoding
              )
            } catch {
              toast.warning(`备份 ${fileName}.bak 失败，继续保存原文件`)
            }
          }

          const finalText = applyLineEnding(currentText, lineEndingRef.current)
          await backendApi.sftpWriteEditableFile(sessionId, remotePath, finalText, encoding)
          savedTextRef.current = finalText
          savedLineEndingRef.current = lineEndingRef.current
          dirtyRef.current = false
          setDirty(false)
          const nextBytes = new TextEncoder().encode(finalText).length
          setFileSize(nextBytes)
          setLineEnding(lineEndingRef.current)

          const freshStat = await backendApi.sftpStat(sessionId, remotePath).catch(() => null)
          if (freshStat) {
            remoteBaselineRef.current = { modTime: freshStat.modTime, size: freshStat.size }
          }

          window.dispatchEvent(
            new CustomEvent('arcssh:sftp-refresh', {
              detail: { sessionId, targetDir: getParentRemoteDir(remotePath) }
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
      [sessionId, remotePath, encoding, fileName]
    )

    const handleSave = useCallback(
      async (options?: { skipConflictCheck?: boolean }): Promise<boolean> => {
        if (saving || loading || binaryGuard || loadError) return false
        if (effectiveReadOnly) {
          toast.warning('当前文件处于只读状态，请先解锁后再保存')
          return false
        }
        const view = viewRef.current
        if (!view) return false
        const currentText = view.state.doc.toString()

        // 保存前对比远端 mtime / size 做冲突检测
        if (!options?.skipConflictCheck && remoteBaselineRef.current) {
          const baseline = remoteBaselineRef.current
          const latestStat = await backendApi.sftpStat(sessionId, remotePath).catch(() => null)
          if (
            latestStat &&
            ((latestStat.modTime > 0 &&
              baseline.modTime > 0 &&
              latestStat.modTime !== baseline.modTime) ||
              latestStat.size !== baseline.size)
          ) {
            setConflict({
              remoteModTime: latestStat.modTime,
              remoteSize: latestStat.size,
              remoteContent: null,
              loadingDiff: false,
              showDiff: false
            })
            return false
          }
        }

        return performWrite(currentText)
      },
      [saving, loading, binaryGuard, loadError, effectiveReadOnly, sessionId, remotePath, performWrite]
    )

    const savePromiseRef = useRef<() => Promise<boolean>>(async () => false)
    savePromiseRef.current = () => handleSave()

    useEffect(() => {
      return registerEditorSaver(sessionId, remotePath, () => savePromiseRef.current())
    }, [sessionId, remotePath])

    saveActionRef.current = () => {
      void handleSave()
    }
    closeActionRef.current = () => {
      onRequestClose?.()
    }

    const handleChangeEncoding = useCallback(
      (nextEnc: FileEncoding) => {
        if (nextEnc === encoding) return
        if (dirtyRef.current) {
          setEncoding(nextEnc)
          explicitEncodingRef.current = nextEnc
          toast.info(`已切换保存编码为 ${nextEnc.toUpperCase()}`)
          return
        }
        void loadRemoteFile(forcedBinaryRef.current, nextEnc, { keepCurrentOnError: true }).then(
          (ok) => {
            if (ok) {
              toast.success(`已按 ${nextEnc.toUpperCase()} 重新解码加载`)
            }
          }
        )
      },
      [encoding, loadRemoteFile]
    )

    const handleReload = useCallback(() => {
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
      const restoredDoc = savedTextRef.current.replace(/\r\n/g, '\n')
      lineEndingRef.current = restoredEol
      setLineEnding(restoredEol)
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: restoredDoc }
      })
      dirtyRef.current = false
      setDirty(false)
      setFileSize(new TextEncoder().encode(savedTextRef.current).length)
      view.focus()
      toast.success('已复原为上次保存的内容')
    }, [effectiveReadOnly])

    const handleToggleLineEnding = useCallback(() => {
      const view = viewRef.current
      if (!view || loading || saving) return
      if (effectiveReadOnly) {
        toast.warning('当前文件处于只读状态，请先解锁后再切换换行符')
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
      const currentText = applyLineEnding(view.state.doc.toString(), lineEndingRef.current)
      return {
        savedText: savedTextRef.current,
        currentText,
        savedLineEnding: savedLineEndingRef.current,
        currentLineEnding: lineEndingRef.current
      }
    }, [])

    useImperativeHandle(
      ref,
      () => ({
        focus: () => {
          viewRef.current?.focus()
        },
        save: (opts) => handleSave(opts),
        reload: handleReload,
        openSearch: () => {
          if (viewRef.current) openSearchPanel(viewRef.current)
        },
        changeEncoding: handleChangeEncoding,
        unlockReadOnly: () => {
          setReadOnlyUnlocked(true)
          requestAnimationFrame(() => viewRef.current?.focus())
        },
        isDirty: () => dirtyRef.current,
        undo: handleUndo,
        redo: handleRedo,
        revert: handleRevert,
        toggleLineEnding: handleToggleLineEnding,
        getDiffData: handleGetDiffData
      }),
      [
        handleSave,
        handleReload,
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
              fontFamily: fontFamily || "var(--font-mono)",
              fontSize: `${effectiveFontSize}px`
            },
            '.cm-scroller': {
              overflow: 'auto',
              fontFamily: 'inherit',
              lineHeight: '1.55'
            },
            '.cm-gutters': {
              backgroundColor: 'var(--surface-1)',
              color: 'var(--subtle-foreground)',
              borderRight: '1px solid var(--line-subtle)'
            },
            '.cm-activeLineGutter': {
              backgroundColor: 'var(--hover)',
              color: 'var(--foreground)'
            },
            '.cm-activeLine': {
              backgroundColor: 'var(--hover)'
            },
            '.cm-cursor': {
              borderLeftColor: 'var(--foreground)',
              borderLeftWidth: '2px'
            },
            '.cm-selectionBackground, ::selection': {
              backgroundColor: 'color-mix(in srgb, var(--brand) 26%, transparent)'
            },
            '.cm-panels': {
              backgroundColor: 'var(--surface-1)',
              color: 'var(--foreground)',
              borderBottom: '1px solid var(--line-subtle)'
            },
            '.cm-search': {
              padding: '6px 10px',
              fontSize: 'var(--text-sm)'
            },
            '.cm-textfield': {
              backgroundColor: 'var(--control-bg)',
              color: 'var(--foreground)',
              border: '1px solid var(--line)',
              borderRadius: '6px',
              padding: '2px 8px'
            },
            '.cm-textfield:focus': {
              outline: 'none',
              borderColor: 'var(--brand)'
            },
            '.cm-button': {
              backgroundImage: 'none',
              backgroundColor: 'var(--control-bg)',
              color: 'var(--foreground)',
              border: '1px solid var(--line)',
              borderRadius: '6px',
              cursor: 'pointer'
            }
          },
          { dark: isDark }
        ),
        syntaxHighlighting(isDark ? darkHighlight : lightHighlight)
      ]
    }, [themeDef.mode, fontFamily, effectiveFontSize])

    const buildTabExtension = useCallback((): Extension => {
      return [
        EditorState.tabSize.of(effectiveTabSize),
        indentUnit.of(' '.repeat(effectiveTabSize))
      ]
    }, [effectiveTabSize])

    const buildReadOnlyExtension = useCallback((): Extension => {
      if (!effectiveReadOnly) return []
      return [EditorState.readOnly.of(true), EditorView.editable.of(false)]
    }, [effectiveReadOnly])

    // 仅在文档首次加载/手动重载（docVersion 变化）时创建编辑器，保存绝不重建
    useEffect(() => {
      const container = hostRef.current
      if (docVersion === 0 || loading || binaryGuard || Boolean(loadError) || !container) {
        setEditorReady(false)
        return
      }

      let cancelled = false
      const disableBracket = fileSize > LARGE_FILE_BRACKET_THRESHOLD

      const extensions: Extension[] = [
        lineNumbers(),
        highlightActiveLine(),
        highlightActiveLineGutter(),
        indentOnInput(),
        ...(disableBracket ? [] : [bracketMatching()]),
        history(),
        search({ top: true }),
        keymap.of([
          {
            key: 'Mod-s',
            run: () => {
              saveActionRef.current()
              return true
            }
          },
          {
            key: 'Mod-w',
            run: () => {
              closeActionRef.current()
              return true
            }
          },
          indentWithTab,
          ...defaultKeymap,
          ...historyKeymap,
          ...searchKeymap
        ]),
        langCompartmentRef.current.of([]),
        wrapCompartmentRef.current.of(editorWordWrap ? EditorView.lineWrapping : []),
        tabCompartmentRef.current.of(buildTabExtension()),
        readOnlyCompartmentRef.current.of(buildReadOnlyExtension()),
        themeCompartmentRef.current.of(buildThemeExtension()),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            const nextCanUndo = undoDepth(update.state) > 0
            const nextCanRedo = redoDepth(update.state) > 0
            setCanUndo(nextCanUndo)
            setCanRedo(nextCanRedo)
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
            if (!cursorRafRef.current) {
              cursorRafRef.current = requestAnimationFrame(() => {
                cursorRafRef.current = 0
                const activeView = viewRef.current
                if (!activeView) return
                const head = activeView.state.selection.main.head
                const line = activeView.state.doc.lineAt(head)
                setCursorPos({ line: line.number, col: head - line.from + 1 })
              })
            }
          }
        })
      ]

      const state = EditorState.create({
        doc: loadedDocRef.current,
        extensions
      })

      const view = new EditorView({ state, parent: container })
      viewRef.current = view
      setEditorReady(true)

      if (langSpec.load) {
        void loadLanguageCached(langSpec).then((langExt) => {
          if (cancelled || viewRef.current !== view) return
          view.dispatch({
            effects: langCompartmentRef.current.reconfigure(langExt)
          })
        })
      }

      return () => {
        cancelled = true
        if (cursorRafRef.current) {
          cancelAnimationFrame(cursorRafRef.current)
          cursorRafRef.current = 0
        }
        view.destroy()
        if (viewRef.current === view) viewRef.current = null
        setEditorReady(false)
      }
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [docVersion, loading, binaryGuard, loadError, langSpec])

    useEffect(() => {
      const view = viewRef.current
      if (!view) return
      view.dispatch({
        effects: wrapCompartmentRef.current.reconfigure(
          editorWordWrap ? EditorView.lineWrapping : []
        )
      })
    }, [editorWordWrap])

    useEffect(() => {
      const view = viewRef.current
      if (!view) return
      view.dispatch({
        effects: tabCompartmentRef.current.reconfigure(buildTabExtension())
      })
    }, [buildTabExtension])

    useEffect(() => {
      const view = viewRef.current
      if (!view) return
      view.dispatch({
        effects: readOnlyCompartmentRef.current.reconfigure(buildReadOnlyExtension())
      })
    }, [buildReadOnlyExtension])

    useEffect(() => {
      const view = viewRef.current
      if (!view) return
      view.dispatch({
        effects: themeCompartmentRef.current.reconfigure(buildThemeExtension())
      })
    }, [buildThemeExtension])

    // 切回激活标签时请求测量，防止隐藏期间滚动容器高度变化导致视口空白
    useEffect(() => {
      if (!active) return
      const raf = requestAnimationFrame(() => {
        viewRef.current?.requestMeasure()
      })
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
          remotePath,
          forcedBinaryRef.current,
          explicitEncodingRef.current || encoding
        )
        setConflict((prev) =>
          prev
            ? { ...prev, remoteContent: latest.content ?? '', loadingDiff: false, showDiff: true }
            : null
        )
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err))
        setConflict((prev) => (prev ? { ...prev, loadingDiff: false } : null))
      }
    }

    const diffLines = useMemo(() => {
      if (!conflict?.showDiff || conflict.remoteContent === null) return []
      const localText = viewRef.current?.state.doc.toString() ?? ''
      return buildSimpleLineDiff(conflict.remoteContent, localText)
    }, [conflict?.showDiff, conflict?.remoteContent])

    return (
      <div className={cn('relative flex h-full min-h-0 w-full flex-col bg-terminal', !active && 'hidden')}>
        {/* 只读 / 无写权限预警条（28px） */}
        {effectiveReadOnly && !loading && !loadError && !binaryGuard && (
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
              <span>仍尝试编辑</span>
            </Button>
          </div>
        )}

        <div className="relative min-h-0 flex-1 bg-terminal">
          {loading ? (
            <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
              正在读取远程文件...
            </div>
          ) : loadError ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
              <FileWarning className="size-4 text-danger" />
              <div className="max-w-md space-y-1">
                <div className="text-base font-medium text-foreground">无法在线打开此文件</div>
                <div className="break-words text-sm text-muted-foreground">{loadError}</div>
              </div>
              <Button
                size="md"
                variant="secondary"
                onClick={() => {
                  useUiStore.getState().openSettingsModal('files')
                }}
              >
                <Settings className="size-3.5" />
                <span>调整大小上限 (当前 {maxEditFileSizeMB || 5} MB)</span>
              </Button>
            </div>
          ) : binaryGuard ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
              <AlertTriangle className="size-4 text-warning" />
              <div className="max-w-md space-y-1">
                <div className="text-base font-medium text-foreground">检测到二进制文件</div>
                <div className="text-sm text-muted-foreground">
                  文件大小 {formatEditorFileSize(fileSize)}，强行保存可能损坏文件内容。
                </div>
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

        {/* 远端修改冲突确认弹窗 */}
        <AlertDialog open={conflict !== null} onOpenChange={(open) => !open && setConflict(null)}>
          <AlertDialogContent className="flex flex-col gap-0 overflow-hidden border border-line bg-surface-3 p-0 shadow-[var(--shadow-dialog)] sm:max-w-[540px]">
            <AlertDialogHeader className="border-b border-line-subtle px-5 py-3.5">
              <AlertDialogTitle className="flex items-center gap-2 text-md font-semibold">
                <AlertTriangle className="size-4 text-warning" />
                <span>远端文件已被修改</span>
              </AlertDialogTitle>
              <AlertDialogDescription className="mt-1 text-sm text-muted-foreground">
                「{fileName}」在打开后发生过变更（最新修改：
                {conflict ? formatModTimeFull(conflict.remoteModTime) : ''}，大小{' '}
                {conflict ? formatEditorFileSize(conflict.remoteSize) : ''}）。
              </AlertDialogDescription>
            </AlertDialogHeader>

            {conflict?.showDiff && (
              <div className="max-h-64 overflow-auto border-b border-line-subtle bg-terminal p-2 font-mono text-xs">
                {conflict.loadingDiff ? (
                  <div className="py-6 text-center text-muted-foreground">正在拉取远端版本对比...</div>
                ) : diffLines.length === 0 ? (
                  <div className="py-6 text-center text-muted-foreground">文本内容无差异</div>
                ) : (
                  diffLines.map((item, idx) => (
                    <div
                      key={idx}
                      className={cn(
                        'flex gap-2 px-1.5 leading-5 whitespace-pre-wrap break-all',
                        item.type === 'remove' && 'bg-[var(--status-danger-bg)] text-danger',
                        item.type === 'add' && 'bg-[var(--status-success-bg)] text-success',
                        item.type === 'same' && 'text-muted-foreground'
                      )}
                    >
                      <span className="w-10 shrink-0 select-none text-right opacity-70 tabular-nums">
                        {item.lineNo}
                      </span>
                      <span className="w-3 shrink-0 select-none">
                        {item.type === 'remove' ? '-' : item.type === 'add' ? '+' : ' '}
                      </span>
                      <span className="min-w-0 flex-1">{item.text || ' '}</span>
                    </div>
                  ))
                )}
              </div>
            )}

            <AlertDialogFooter className="flex items-center justify-between gap-2 px-5 py-3 sm:justify-between">
              <Button
                variant="ghost"
                size="lg"
                disabled={saving}
                onClick={() => void handleShowConflictDiff()}
              >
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

// ============================================================================
// 内联分栏多标签文件编辑器面板（挂载于 SessionWorkspace 中间列上方或右侧分栏）
// ============================================================================

export interface InlineFileEditorPaneProps {
  sessionId: string
  shellId?: string
  maximized?: boolean
  /** 若处于右侧并与监控共享栏位，可在顶栏左侧内嵌分段切换器 */
  headerPrefix?: React.ReactNode
}

const DEFAULT_DOC_STATUS: CodeMirrorDocumentStatus = {
  loading: true,
  saving: false,
  dirty: false,
  encoding: 'utf-8',
  lineEnding: 'LF',
  fileSize: 0,
  langLabel: '纯文本',
  readOnly: false,
  readOnlyReason: '',
  binaryGuard: false,
  loadError: '',
  editorReady: false,
  cursorLine: 1,
  cursorCol: 1,
  isLargeFile: false,
  canUndo: false,
  canRedo: false
}

interface UnsavedDiffModalState {
  fileName: string
  remotePath: string
  snapshot: DocumentDiffSnapshot
}

export const InlineFileEditorPane = memo(function InlineFileEditorPane({
  sessionId,
  shellId,
  maximized = false,
  headerPrefix
}: InlineFileEditorPaneProps) {
  const editorState = useUiStore((s) => s.editorBySession[sessionId])
  const editorWordWrap = useHostsStore((s) => s.prefs.editorWordWrap)
  const editorTabSize = useHostsStore((s) => s.prefs.editorTabSize)
  const editorFontSize = useHostsStore((s) => s.prefs.editorFontSize)
  const defaultDownloadDir = useHostsStore((s) => s.prefs.defaultDownloadDir)

  const tabs = editorState?.tabs ?? EMPTY_EDITOR_TABS
  const activePath = editorState?.activePath ?? null
  const activeTab = useMemo(
    () => tabs.find((t) => t.remotePath === activePath) ?? tabs[0] ?? null,
    [tabs, activePath]
  )

  const docRefs = useRef<Map<string, CodeMirrorDocumentHandle>>(new Map())
  const [statusByPath, setStatusByPath] = useState<Record<string, CodeMirrorDocumentStatus>>({})
  const [confirmCloseTab, setConfirmCloseTab] = useState<EditorTabItem | null>(null)
  const [closingBusy, setClosingBusy] = useState(false)
  const [confirmRevertOpen, setConfirmRevertOpen] = useState(false)
  const [diffModal, setDiffModal] = useState<UnsavedDiffModalState | null>(null)
  const [diffOnlyChanges, setDiffOnlyChanges] = useState(true)

  const modLabel = modKeyLabel()
  const mac = isMacOS()
  const saveShortcutLabel = mac ? `${modLabel}S` : `${modLabel}+S`
  const findShortcutLabel = mac ? `${modLabel}F` : `${modLabel}+F`
  const undoShortcutLabel = mac ? `${modLabel}Z` : `${modLabel}+Z`
  const redoShortcutLabel = mac ? `⇧${modLabel}Z` : `${modLabel}+Y`

  // 监听 Ctrl+` 切焦点到编辑器事件
  useEffect(() => {
    const onFocusEditor = (ev: Event) => {
      const detail = (ev as CustomEvent<{ sessionId?: string }>).detail
      if (detail?.sessionId && detail.sessionId !== sessionId) return
      const targetPath = useUiStore.getState().editorBySession[sessionId]?.activePath
      if (!targetPath) return
      requestAnimationFrame(() => {
        docRefs.current.get(targetPath)?.focus()
      })
    }
    window.addEventListener(FOCUS_EDITOR_EVENT, onFocusEditor)
    return () => window.removeEventListener(FOCUS_EDITOR_EVENT, onFocusEditor)
  }, [sessionId])

  // 铺满放大时按 Esc 捕获层优先还原（防止被按钮 Tooltip 吃掉首次 Esc；查找栏或真实对话框打开时放行）
  useEffect(() => {
    if (!maximized) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      const activeEl = document.activeElement
      if (activeEl && activeEl.closest('.cm-search')) return
      if (confirmCloseTab) return
      if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return
      e.preventDefault()
      e.stopPropagation()
      useUiStore.getState().setEditorMaximized(sessionId, false)
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [maximized, sessionId, confirmCloseTab])

  const handleDocStatus = useCallback(
    (remotePath: string, status: CodeMirrorDocumentStatus) => {
      setStatusByPath((prev) => {
        const cur = prev[remotePath]
        if (
          cur &&
          cur.loading === status.loading &&
          cur.saving === status.saving &&
          cur.dirty === status.dirty &&
          cur.encoding === status.encoding &&
          cur.lineEnding === status.lineEnding &&
          cur.fileSize === status.fileSize &&
          cur.langLabel === status.langLabel &&
          cur.readOnly === status.readOnly &&
          cur.readOnlyReason === status.readOnlyReason &&
          cur.binaryGuard === status.binaryGuard &&
          cur.loadError === status.loadError &&
          cur.editorReady === status.editorReady &&
          cur.cursorLine === status.cursorLine &&
          cur.cursorCol === status.cursorCol &&
          cur.isLargeFile === status.isLargeFile &&
          cur.canUndo === status.canUndo &&
          cur.canRedo === status.canRedo
        ) {
          return prev
        }
        return { ...prev, [remotePath]: status }
      })
      useUiStore.getState().setEditorTabMeta(sessionId, remotePath, {
        dirty: status.dirty,
        readOnly: status.readOnly
      })
    },
    [sessionId]
  )

  const finishCloseTab = useCallback(
    (tabItem: EditorTabItem) => {
      setConfirmCloseTab(null)
      docRefs.current.delete(tabItem.remotePath)
      setStatusByPath((prev) => {
        if (!(tabItem.remotePath in prev)) return prev
        const next = { ...prev }
        delete next[tabItem.remotePath]
        return next
      })
      const remainingBefore = useUiStore.getState().editorBySession[sessionId]?.tabs.length ?? 0
      useUiStore.getState().closeEditorTab(sessionId, tabItem.remotePath)
      if (remainingBefore <= 1 && shellId) {
        requestAnimationFrame(() => focusTerminal(shellId))
      }
    },
    [sessionId, shellId]
  )

  const requestCloseTab = useCallback(
    (tabItem: EditorTabItem) => {
      const handle = docRefs.current.get(tabItem.remotePath)
      const isDirty = handle?.isDirty() ?? tabItem.dirty
      if (isDirty) {
        useUiStore.getState().setActiveEditorTab(sessionId, tabItem.remotePath)
        setConfirmCloseTab(tabItem)
        return
      }
      finishCloseTab(tabItem)
    },
    [sessionId, finishCloseTab]
  )

  const handleSaveAndCloseTab = async () => {
    if (!confirmCloseTab) return
    const handle = docRefs.current.get(confirmCloseTab.remotePath)
    if (!handle) {
      finishCloseTab(confirmCloseTab)
      return
    }
    setClosingBusy(true)
    const ok = await handle.save()
    setClosingBusy(false)
    if (ok) {
      finishCloseTab(confirmCloseTab)
    } else {
      setConfirmCloseTab(null)
    }
  }

  const handleCycleTabSize = () => {
    const next: EditorTabSize = editorTabSize === 2 ? 4 : editorTabSize === 4 ? 8 : 2
    void useHostsStore.getState().updatePrefs({ editorTabSize: next })
  }

  const handleToggleWrap = () => {
    void useHostsStore.getState().updatePrefs({ editorWordWrap: !editorWordWrap })
  }

  const effectiveFontSize =
    typeof editorFontSize === 'number' && editorFontSize >= 11 && editorFontSize <= 20
      ? editorFontSize
      : 13

  const handleStepFontSize = (delta: number) => {
    const next = Math.max(11, Math.min(20, effectiveFontSize + delta))
    if (next === effectiveFontSize) return
    void useHostsStore.getState().updatePrefs({ editorFontSize: next })
    toast.info(`编辑器字号：${next}px`)
  }

  const handleDownloadActiveFile = async () => {
    if (!activeTab) return
    if (!isWailsRuntime()) {
      triggerBrowserFileDownload(sessionId, activeTab.remotePath, activeTab.fileName)
      toast.success(`已开始下载 ${activeTab.fileName}`)
      return
    }
    try {
      if (!defaultDownloadDir.trim()) {
        const saved = await backendApi.sftpDownloadDialog(sessionId, activeTab.remotePath)
        if (saved) toast.success(`已开始下载 ${activeTab.fileName}`)
      } else {
        await backendApi.sftpDownloadPaths(sessionId, [activeTab.remotePath], '')
        toast.success(`已开始下载 ${activeTab.fileName}`)
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleOpenDiffModal = () => {
    if (!activeTab) return
    const snapshot = docRefs.current.get(activeTab.remotePath)?.getDiffData()
    if (!snapshot) return
    setDiffModal({
      fileName: activeTab.fileName,
      remotePath: activeTab.remotePath,
      snapshot
    })
  }

  const computedUnsavedDiff = useMemo(() => {
    if (!diffModal) return null
    return buildUnsavedLineDiff(diffModal.snapshot.savedText, diffModal.snapshot.currentText)
  }, [diffModal])

  const filteredDiffLines = useMemo(() => {
    if (!computedUnsavedDiff) return []
    const all = computedUnsavedDiff.lines
    if (!diffOnlyChanges) return all
    const keep = new Uint8Array(all.length)
    for (let i = 0; i < all.length; i += 1) {
      if (all[i].type !== 'same') {
        const lo = Math.max(0, i - 2)
        const hi = Math.min(all.length - 1, i + 2)
        for (let k = lo; k <= hi; k += 1) keep[k] = 1
      }
    }
    const result: Array<DiffLineItem | { type: 'gap'; hiddenCount: number }> = []
    let skipped = 0
    for (let i = 0; i < all.length; i += 1) {
      if (keep[i]) {
        if (skipped > 0) {
          result.push({ type: 'gap', hiddenCount: skipped })
          skipped = 0
        }
        result.push(all[i])
      } else {
        skipped += 1
      }
    }
    if (skipped > 0) {
      result.push({ type: 'gap', hiddenCount: skipped })
    }
    return result
  }, [computedUnsavedDiff, diffOnlyChanges])

  if (!activeTab) return null

  const activeStatus = statusByPath[activeTab.remotePath] ?? DEFAULT_DOC_STATUS
  const activeHandle = docRefs.current.get(activeTab.remotePath)

  return (
    <div
      data-inline-editor-session={sessionId}
      className="flex h-full min-h-0 w-full flex-col overflow-hidden bg-surface-2"
    >
      {/* 顶栏（高 32px，L1 底 + 1px 细底线）：多文件标签 + 操作按钮 */}
      <div className="flex h-8 shrink-0 items-center justify-between border-b border-line-subtle bg-surface-1 select-none">
        <div className="flex h-full min-w-0 flex-1 items-center overflow-hidden">
          {headerPrefix && (
            <div className="flex shrink-0 items-center border-r border-line-subtle px-2">
              {headerPrefix}
            </div>
          )}

          {/* 横向滚动多文件标签条 */}
          <div
            role="tablist"
            className="no-scrollbar flex h-full min-w-0 flex-1 items-center overflow-x-auto"
          >
            {tabs.map((tabItem) => {
              const isActive = tabItem.remotePath === activeTab.remotePath
              return (
                <div
                  key={tabItem.remotePath}
                  role="tab"
                  aria-selected={isActive}
                  title={tabItem.remotePath}
                  onClick={() => useUiStore.getState().setActiveEditorTab(sessionId, tabItem.remotePath)}
                  onDoubleClick={() => useUiStore.getState().pinEditorTab(sessionId, tabItem.remotePath)}
                  onMouseDown={(e) => {
                    if (e.button === 1) {
                      e.preventDefault()
                      requestCloseTab(tabItem)
                    }
                  }}
                  className={cn(
                    'group relative flex h-full max-w-[200px] shrink-0 cursor-pointer items-center gap-1.5 border-r border-line-subtle px-2.5 text-base transition-colors duration-150',
                    isActive
                      ? 'bg-surface-2 font-medium text-foreground'
                      : 'text-muted-foreground hover:bg-hover hover:text-foreground'
                  )}
                >
                  {tabItem.readOnly && (
                    <Lock className="size-3 shrink-0 text-warning" aria-label="只读" />
                  )}
                  <span
                    className={cn(
                      'min-w-0 truncate',
                      tabItem.preview && 'pr-0.5 italic'
                    )}
                  >
                    {tabItem.fileName}
                  </span>

                  {/* 固定 16px 槽位：未保存显示 6px 圆点，悬停显示关闭叉 */}
                  <button
                    type="button"
                    aria-label={`关闭 ${tabItem.fileName}`}
                    onClick={(e) => {
                      e.stopPropagation()
                      requestCloseTab(tabItem)
                    }}
                    className="relative inline-flex size-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-selected hover:text-foreground"
                  >
                    {tabItem.dirty && (
                      <span
                        aria-hidden="true"
                        className="size-1.5 rounded-full bg-warning group-hover:hidden"
                      />
                    )}
                    <X
                      className={cn(
                        'size-3',
                        tabItem.dirty
                          ? 'hidden group-hover:block'
                          : isActive
                            ? 'opacity-70 group-hover:opacity-100'
                            : 'opacity-0 group-hover:opacity-100'
                      )}
                    />
                  </button>
                </div>
              )
            })}
          </div>
        </div>

        {/* 右侧 24px 幽灵工具按钮组 */}
        <div className="flex shrink-0 items-center gap-0.5 border-l border-line-subtle px-1.5">
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="保存"
                disabled={
                  activeStatus.loading ||
                  activeStatus.saving ||
                  activeStatus.binaryGuard ||
                  Boolean(activeStatus.loadError) ||
                  !activeStatus.dirty ||
                  activeStatus.readOnly
                }
                className={activeStatus.dirty && !activeStatus.readOnly ? 'text-foreground' : undefined}
                onClick={() => void activeHandle?.save()}
              >
                <Save className="size-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>保存 ({saveShortcutLabel})</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="撤销"
                disabled={!activeStatus.editorReady || activeStatus.readOnly || !activeStatus.canUndo}
                onClick={() => activeHandle?.undo()}
              >
                <Undo2 className="size-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>撤销 ({undoShortcutLabel})</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="重做"
                disabled={!activeStatus.editorReady || activeStatus.readOnly || !activeStatus.canRedo}
                onClick={() => activeHandle?.redo()}
              >
                <Undo2 className="size-3.5 scale-x-[-1]" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>重做 ({redoShortcutLabel})</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="复原未保存改动"
                disabled={
                  !activeStatus.editorReady ||
                  activeStatus.readOnly ||
                  !activeStatus.dirty ||
                  activeStatus.saving
                }
                onClick={() => setConfirmRevertOpen(true)}
              >
                <RotateCcw className="size-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>复原为上次保存内容</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="查看改动对比"
                disabled={!activeStatus.editorReady || !activeStatus.dirty}
                className={activeStatus.dirty ? 'text-foreground' : undefined}
                onClick={handleOpenDiffModal}
              >
                <GitCompareArrows className="size-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>查看未保存改动对比</TooltipContent>
          </Tooltip>

          <div className="mx-0.5 h-3.5 w-px bg-line-subtle" aria-hidden="true" />

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="查找与替换"
                disabled={!activeStatus.editorReady}
                onClick={() => activeHandle?.openSearch()}
              >
                <Search className="size-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>查找与替换 ({findShortcutLabel})</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="自动换行"
                aria-pressed={editorWordWrap}
                onClick={handleToggleWrap}
              >
                <WrapText className="size-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>{editorWordWrap ? '自动换行：已开启' : '自动换行：已关闭'}</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="缩小字号"
                disabled={effectiveFontSize <= 11}
                onClick={() => handleStepFontSize(-1)}
              >
                <Minus className="size-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>缩小字号 (当前 {effectiveFontSize}px)</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="放大字号"
                disabled={effectiveFontSize >= 20}
                onClick={() => handleStepFontSize(1)}
              >
                <Plus className="size-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>放大字号 (当前 {effectiveFontSize}px)</TooltipContent>
          </Tooltip>

          <div className="mx-0.5 h-3.5 w-px bg-line-subtle" aria-hidden="true" />

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="下载当前文件"
                disabled={activeStatus.loading}
                onClick={() => void handleDownloadActiveFile()}
              >
                <Download className="size-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>下载当前文件</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="重新加载"
                disabled={activeStatus.loading || activeStatus.saving}
                onClick={() => activeHandle?.reload()}
              >
                <RefreshCw className={cn('size-3.5', activeStatus.loading && 'animate-spin')} />
              </Button>
            </TooltipTrigger>
            <TooltipContent>重新加载</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="在弹窗中打开"
                onClick={() => {
                  if (activeStatus.dirty) {
                    toast.info('请先保存当前修改后再在弹窗中打开')
                    return
                  }
                  useUiStore
                    .getState()
                    .openFileEditorInModal(sessionId, activeTab.remotePath, activeTab.fileName)
                }}
              >
                <ExternalLink className="size-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>在弹窗中打开</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={maximized ? '还原分栏' : '放大铺满会话区'}
                aria-pressed={maximized}
                onClick={(e) => {
                  e.currentTarget.blur()
                  useUiStore.getState().toggleEditorMaximized(sessionId)
                }}
              >
                {maximized ? (
                  <Minimize2 className="size-3.5" />
                ) : (
                  <Maximize2 className="size-3.5" />
                )}
              </Button>
            </TooltipTrigger>
            <TooltipContent>{maximized ? '还原分栏 (Esc)' : '放大铺满会话区'}</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="收起编辑器"
                onClick={() => {
                  useUiStore.getState().setEditorPanelOpen(sessionId, false)
                  if (shellId) requestAnimationFrame(() => focusTerminal(shellId))
                }}
              >
                <X className="size-3" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>收起编辑器</TooltipContent>
          </Tooltip>
        </div>
      </div>

      {/* 多标签文档内容区（非激活标签保持挂载以保留未保存草稿、光标与撤销栈） */}
      <div className="relative min-h-0 flex-1 overflow-hidden">
        {tabs.map((tabItem) => (
          <CodeMirrorDocument
            key={tabItem.remotePath}
            ref={(instance) => {
              if (instance) docRefs.current.set(tabItem.remotePath, instance)
              else docRefs.current.delete(tabItem.remotePath)
            }}
            sessionId={sessionId}
            remotePath={tabItem.remotePath}
            fileName={tabItem.fileName}
            active={tabItem.remotePath === activeTab.remotePath}
            onStatusChange={(st) => handleDocStatus(tabItem.remotePath, st)}
            onRequestClose={() => requestCloseTab(tabItem)}
            onCancelBinary={() => finishCloseTab(tabItem)}
          />
        ))}
      </div>

      {/* 编辑器底栏（高 24px，L1 底 + 1px 细顶线）：行号列号 · 编码 · 换行 · 语言 · Tab 宽 · 权限 */}
      <div className="flex h-6 shrink-0 items-center justify-between gap-2 border-t border-line-subtle bg-surface-1 px-2.5 text-xs text-muted-foreground select-none">
        <button
          type="button"
          title={`点击复制路径：${activeTab.remotePath}`}
          onClick={() => {
            void copyTextCrossPlatform(activeTab.remotePath).then((ok) => {
              if (ok) toast.success('已复制远端路径')
            })
          }}
          className="min-w-0 truncate font-mono text-xs text-subtle-foreground transition-colors hover:text-foreground"
        >
          {activeTab.remotePath}
        </button>

        <div className="flex shrink-0 items-center gap-2.5 tabular-nums">
          <span>
            行 {activeStatus.cursorLine}:列 {activeStatus.cursorCol}
          </span>

          <Select
            value={activeStatus.encoding}
            onValueChange={(val) => activeHandle?.changeEncoding(normalizeFileEncoding(val))}
            disabled={activeStatus.loading || activeStatus.saving}
          >
            <SelectTrigger
              size="xs"
              className="h-5 w-auto gap-1 border-0 bg-transparent px-1 font-mono text-xs text-muted-foreground hover:bg-hover hover:text-foreground focus-visible:ring-1"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="utf-8">UTF-8</SelectItem>
              <SelectItem value="gbk">GBK</SelectItem>
            </SelectContent>
          </Select>

          <button
            type="button"
            disabled={activeStatus.loading || activeStatus.saving || activeStatus.readOnly}
            title={`点击切换换行符（当前 ${activeStatus.lineEnding}）`}
            onClick={() => activeHandle?.toggleLineEnding()}
            className="rounded-sm px-1 py-0.5 font-mono transition-colors hover:bg-hover hover:text-foreground disabled:opacity-50"
          >
            {activeStatus.lineEnding}
          </button>

          <span>{activeStatus.langLabel}</span>

          <button
            type="button"
            title="点击切换缩进宽度 (2 / 4 / 8)"
            onClick={handleCycleTabSize}
            className="rounded-sm px-1 py-0.5 transition-colors hover:bg-hover hover:text-foreground"
          >
            空格 {editorTabSize || 2}
          </button>

          {activeStatus.fileSize > 0 && (
            <span className="hidden font-mono sm:inline">
              {formatEditorFileSize(activeStatus.fileSize)}
            </span>
          )}

          <span className={activeStatus.readOnly ? 'text-warning' : 'text-subtle-foreground'}>
            {activeStatus.readOnly ? '只读' : '可写'}
          </span>
        </div>
      </div>

      {/* 一键复原确认框 */}
      <ConfirmDialog
        open={confirmRevertOpen}
        onOpenChange={setConfirmRevertOpen}
        tone="warning"
        title={`复原「${activeTab.fileName}」？`}
        description="未保存的改动将被撤销，恢复为打开或上次保存时的内容。"
        confirmText="确认复原"
        onConfirm={() => {
          setConfirmRevertOpen(false)
          activeHandle?.revert()
        }}
      />

      {/* 未保存改动行级 Diff 对比弹窗 */}
      <AppModal
        open={diffModal !== null}
        onOpenChange={(open) => {
          if (!open) setDiffModal(null)
        }}
        title={diffModal ? `改动对比 · ${diffModal.fileName}` : '改动对比'}
        description={
          diffModal ? (
            <div className="flex flex-wrap items-center gap-2 font-mono text-xs tabular-nums">
              <span className="truncate text-muted-foreground">{diffModal.remotePath}</span>
              {computedUnsavedDiff && (
                <>
                  <span className="rounded-sm bg-[var(--status-success-bg)] px-1.5 py-0.5 font-medium text-success">
                    +{computedUnsavedDiff.added}
                  </span>
                  <span className="rounded-sm bg-[var(--status-danger-bg)] px-1.5 py-0.5 font-medium text-danger">
                    -{computedUnsavedDiff.removed}
                  </span>
                </>
              )}
              {diffModal.snapshot.savedLineEnding !== diffModal.snapshot.currentLineEnding && (
                <span className="rounded-sm bg-[var(--status-warning-bg)] px-1.5 py-0.5 font-medium text-warning">
                  换行：{diffModal.snapshot.savedLineEnding} → {diffModal.snapshot.currentLineEnding}
                </span>
              )}
            </div>
          ) : undefined
        }
        icon={<GitCompareArrows className="size-4" />}
        size="lg"
        height="lg"
        bodyScrollable={false}
        bodyPadding="none"
        bodyClassName="flex flex-col p-4"
        footerLeft={
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setDiffOnlyChanges((v) => !v)}
          >
            {diffOnlyChanges ? '显示全文对比' : '仅看变更行'}
          </Button>
        }
        footerRight={
          <>
            <Button variant="secondary" size="lg" onClick={() => setDiffModal(null)}>
              关闭
            </Button>
            <Button
              size="lg"
              disabled={activeStatus.saving || activeStatus.readOnly}
              onClick={async () => {
                const ok = await activeHandle?.save()
                if (ok) setDiffModal(null)
              }}
            >
              <Save className="size-4" />
              <span>{activeStatus.saving ? '保存中...' : '保存修改'}</span>
            </Button>
          </>
        }
      >
        <div className="min-h-0 flex-1 overflow-auto rounded-lg bg-terminal font-mono text-xs leading-5 tabular-nums">
          {computedUnsavedDiff &&
          computedUnsavedDiff.added === 0 &&
          computedUnsavedDiff.removed === 0 ? (
            <div className="flex h-full items-center justify-center px-4 text-center text-sm text-muted-foreground">
              {diffModal &&
              diffModal.snapshot.savedLineEnding !== diffModal.snapshot.currentLineEnding
                ? `文本内容无增删，仅换行符由 ${diffModal.snapshot.savedLineEnding} 切换为 ${diffModal.snapshot.currentLineEnding}`
                : '当前内容与上次保存一致'}
            </div>
          ) : (
            filteredDiffLines.map((row, idx) => {
              if (row.type === 'gap') {
                return (
                  <div
                    key={`gap-${idx}`}
                    className="border-y border-line-subtle bg-surface-1 px-3 py-0.5 text-center text-xs text-subtle-foreground"
                  >
                    ⋯ 省略 {row.hiddenCount} 行未改动 ⋯
                  </div>
                )
              }
              return (
                <div
                  key={idx}
                  className={cn(
                    'flex gap-2 px-2.5 py-0.5 whitespace-pre',
                    row.type === 'remove' && 'bg-[var(--status-danger-bg)] text-danger',
                    row.type === 'add' && 'bg-[var(--status-success-bg)] text-success',
                    row.type === 'same' && 'text-muted-foreground'
                  )}
                >
                  <span className="w-8 shrink-0 select-none text-right text-subtle-foreground">
                    {row.oldLineNo ?? ''}
                  </span>
                  <span className="w-8 shrink-0 select-none text-right text-subtle-foreground">
                    {row.newLineNo ?? ''}
                  </span>
                  <span className="w-3 shrink-0 select-none font-semibold">
                    {row.type === 'remove' ? '-' : row.type === 'add' ? '+' : ' '}
                  </span>
                  <span className="min-w-0 flex-1">{row.text || ' '}</span>
                </div>
              )
            })
          )}
        </div>
      </AppModal>

      {/* 关闭未保存标签三选一确认框 */}
      <AlertDialog
        open={confirmCloseTab !== null}
        onOpenChange={(open) => !open && setConfirmCloseTab(null)}
      >
        <AlertDialogContent className="flex flex-col gap-0 overflow-hidden border border-line bg-surface-3 p-0 shadow-[var(--shadow-dialog)] sm:max-w-[420px]">
          <AlertDialogHeader className="border-b border-line-subtle px-5 py-4">
            <AlertDialogTitle className="text-md font-semibold">
              保存「{confirmCloseTab?.fileName}」的修改？
            </AlertDialogTitle>
            <AlertDialogDescription className="sr-only">
              关闭前是否保存「{confirmCloseTab?.fileName}」的改动？
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="px-5 py-3">
            <Button
              variant="secondary"
              size="lg"
              disabled={closingBusy}
              onClick={() => {
                const target = confirmCloseTab
                setConfirmCloseTab(null)
                if (target) {
                  requestAnimationFrame(() => docRefs.current.get(target.remotePath)?.focus())
                }
              }}
            >
              继续编辑
            </Button>
            <Button
              variant="destructive-outline"
              size="lg"
              disabled={closingBusy}
              onClick={() => {
                if (confirmCloseTab) finishCloseTab(confirmCloseTab)
              }}
            >
              放弃修改
            </Button>
            <Button size="lg" disabled={closingBusy} onClick={() => void handleSaveAndCloseTab()}>
              {closingBusy ? '保存中...' : '保存并关闭'}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
})

// ============================================================================
// Ctrl+P 快速打开远端文件轻浮层（支持当前目录模糊搜 + 直接输入远端路径）
// ============================================================================

interface QuickOpenCandidate {
  kind: 'open-path' | 'parent' | 'entry' | 'open-tab'
  path: string
  name: string
  isDir: boolean
  detail?: string
}

function normalizeQuickPath(raw: string, baseDir: string, homeDir: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return baseDir || '/'
  let full = trimmed
  if (trimmed === '~') {
    full = homeDir || '/'
  } else if (trimmed.startsWith('~/')) {
    full = `${(homeDir || '/').replace(/\/+$/, '')}/${trimmed.slice(2)}`
  } else if (!trimmed.startsWith('/')) {
    const cleanBase = (baseDir || '/').replace(/\/+$/, '')
    full = `${cleanBase}/${trimmed}`
  }
  const stack: string[] = []
  for (const part of full.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') stack.pop()
    else stack.push(part)
  }
  return `/${stack.join('/')}`
}

function parentPathOf(path: string): string {
  if (!path || path === '/') return '/'
  const trimmed = path.replace(/\/+$/, '')
  const idx = trimmed.lastIndexOf('/')
  return idx <= 0 ? '/' : trimmed.slice(0, idx)
}

export interface QuickOpenRemoteFileDialogProps {
  sessionId: string
  shellId?: string
  open: boolean
  onOpenChange: (open: boolean) => void
}

export const QuickOpenRemoteFileDialog = memo(function QuickOpenRemoteFileDialog({
  sessionId,
  shellId,
  open,
  onOpenChange
}: QuickOpenRemoteFileDialogProps) {
  if (!open) return null
  return (
    <QuickOpenRemoteFileDialogBody
      sessionId={sessionId}
      shellId={shellId}
      onClose={() => onOpenChange(false)}
    />
  )
})

function QuickOpenRemoteFileDialogBody({
  sessionId,
  shellId,
  onClose
}: {
  sessionId: string
  shellId?: string
  onClose: () => void
}) {
  const showHidden = useHostsStore((s) => s.prefs.sftpShowHidden)
  const openTabs = useUiStore((s) => s.editorBySession[sessionId]?.tabs ?? EMPTY_EDITOR_TABS)
  const session = useSessionsStore((s) => s.sessionById[sessionId])
  const trackedCwd = useTelemetryStore((s) =>
    shellId ? s.cwdByShell[makeShellCwdKey(sessionId, shellId)] : undefined
  )

  const homeDir = useMemo(() => {
    if (session?.initialCwd && session.initialCwd.startsWith('/')) return session.initialCwd
    if (session?.username === 'root') return '/root'
    if (session?.username) return `/home/${session.username}`
    return '/'
  }, [session?.initialCwd, session?.username])

  const [browseDir, setBrowseDir] = useState<string>(() => trackedCwd || homeDir || '/')
  const [entries, setEntries] = useState<SftpEntry[]>([])
  const [loading, setLoading] = useState(false)
  const [query, setQuery] = useState('')
  const [selectedIndex, setSelectedIndex] = useState(0)

  const inputRef = useRef<HTMLInputElement | null>(null)
  const rowRefs = useRef<Array<HTMLButtonElement | null>>([])

  const loadDirectory = useCallback(
    async (dir: string) => {
      setLoading(true)
      try {
        const list = await backendApi.sftpList(sessionId, dir, showHidden)
        const sorted = [...(list ?? [])].sort((a, b) => {
          if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
          return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
        })
        setEntries(sorted)
      } catch {
        setEntries([])
      } finally {
        setLoading(false)
      }
    },
    [sessionId, showHidden]
  )

  useEffect(() => {
    void loadDirectory(browseDir)
  }, [browseDir, loadDirectory])

  useEffect(() => {
    const id = requestAnimationFrame(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    })
    return () => cancelAnimationFrame(id)
  }, [])

  const candidates = useMemo<QuickOpenCandidate[]>(() => {
    const trimmed = query.trim()
    const lower = trimmed.toLowerCase()
    const list: QuickOpenCandidate[] = []

    const isDirectPath =
      trimmed.startsWith('/') ||
      trimmed.startsWith('~/') ||
      trimmed.startsWith('./') ||
      trimmed.startsWith('../') ||
      trimmed.includes('/')

    if (trimmed && isDirectPath) {
      const resolved = normalizeQuickPath(trimmed, browseDir, homeDir)
      list.push({
        kind: 'open-path',
        path: resolved,
        name: resolved,
        isDir: false,
        detail: '直接打开远端路径'
      })
    }

    // 已打开的编辑器标签优先展示（方便秒切）
    for (const tab of openTabs) {
      if (
        !lower ||
        tab.fileName.toLowerCase().includes(lower) ||
        tab.remotePath.toLowerCase().includes(lower)
      ) {
        list.push({
          kind: 'open-tab',
          path: tab.remotePath,
          name: tab.fileName,
          isDir: false,
          detail: `已打开 · ${tab.remotePath}`
        })
      }
    }

    const existingPaths = new Set(list.map((c) => c.path))

    if (!trimmed && browseDir !== '/') {
      list.push({
        kind: 'parent',
        path: parentPathOf(browseDir),
        name: '..',
        isDir: true,
        detail: '返回上级目录'
      })
    }

    for (const entry of entries) {
      if (existingPaths.has(entry.path)) continue
      if (
        lower &&
        !isDirectPath &&
        !entry.name.toLowerCase().includes(lower)
      ) {
        continue
      }
      if (lower && isDirectPath && !entry.path.toLowerCase().includes(lower)) {
        continue
      }
      list.push({
        kind: 'entry',
        path: entry.path,
        name: entry.name,
        isDir: entry.isDir,
        detail: entry.isDir ? '进入目录' : formatEditorFileSize(entry.size)
      })
    }

    return list.slice(0, 80)
  }, [query, browseDir, homeDir, openTabs, entries])

  useEffect(() => {
    setSelectedIndex((prev) => {
      if (candidates.length === 0) return 0
      return Math.min(prev, candidates.length - 1)
    })
  }, [candidates.length])

  useEffect(() => {
    rowRefs.current[selectedIndex]?.scrollIntoView({ block: 'nearest' })
  }, [selectedIndex])

  const activateCandidate = useCallback(
    async (item: QuickOpenCandidate) => {
      if (item.kind === 'parent' || item.isDir) {
        setBrowseDir(item.path)
        setQuery('')
        setSelectedIndex(0)
        requestAnimationFrame(() => inputRef.current?.focus())
        return
      }

      if (item.kind === 'open-path') {
        try {
          const stat = await backendApi.sftpStat(sessionId, item.path)
          if (stat.isDir) {
            setBrowseDir(item.path)
            setQuery('')
            setSelectedIndex(0)
            requestAnimationFrame(() => inputRef.current?.focus())
            return
          }
        } catch {
          // 路径可能是新文件或权限受限，交由编辑器进一步给出精准提示
        }
      }

      const name = item.path.split('/').pop() || item.name
      useUiStore.getState().openFileEditor(sessionId, item.path, name, { preview: false })
      onClose()
      requestAnimationFrame(() => {
        window.dispatchEvent(new CustomEvent(FOCUS_EDITOR_EVENT, { detail: { sessionId } }))
      })
    },
    [sessionId, onClose]
  )

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      if (candidates.length > 0) setSelectedIndex((i) => (i + 1) % candidates.length)
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      if (candidates.length > 0) {
        setSelectedIndex((i) => (i - 1 + candidates.length) % candidates.length)
      }
      return
    }
    if (e.key === 'Enter') {
      const current = candidates[selectedIndex]
      if (!current) return
      e.preventDefault()
      void activateCandidate(current)
      return
    }
    if (e.key === 'Escape') {
      e.preventDefault()
      onClose()
      if (shellId) requestAnimationFrame(() => focusTerminal(shellId))
    }
  }

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        showCloseButton={false}
        instant
        onKeyDown={handleKeyDown}
        className="flex h-[min(520px,70vh)] w-[min(600px,92vw)] max-w-none flex-col gap-0 overflow-hidden rounded-xl border border-line bg-surface-3 p-0 shadow-[var(--shadow-dialog)] sm:max-w-none"
      >
        <DialogTitle className="sr-only">快速打开远端文件</DialogTitle>
        <DialogDescription className="sr-only">
          搜索当前目录文件或直接输入远端路径打开编辑
        </DialogDescription>

        {/* 搜索输入框 */}
        <div className="flex h-11 shrink-0 items-center gap-2 border-b border-line-subtle px-3.5">
          <Search className="size-4 shrink-0 text-muted-foreground" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              setSelectedIndex(0)
            }}
            placeholder="输入文件名搜索当前目录，或输入 /etc/nginx/nginx.conf 直接打开..."
            className="h-7 min-w-0 flex-1 bg-transparent font-mono text-base text-foreground placeholder:font-sans placeholder:text-subtle-foreground focus:outline-none"
          />
          <span
            title={browseDir}
            className="max-w-[180px] shrink-0 truncate rounded-sm bg-hover px-1.5 py-0.5 font-mono text-xs text-muted-foreground"
          >
            {browseDir}
          </span>
        </div>

        {/* 候选列表 */}
        <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
          {loading && candidates.length === 0 ? (
            <div className="flex h-full items-center justify-center text-sm text-muted-foreground">正在读取目录...</div>
          ) : candidates.length === 0 ? (
            <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
              当前目录没有匹配文件，可直接输入绝对路径打开
            </div>
          ) : (
            candidates.map((item, idx) => {
              const active = idx === selectedIndex
              return (
                <button
                  key={`${item.kind}:${item.path}`}
                  ref={(el) => {
                    rowRefs.current[idx] = el
                  }}
                  type="button"
                  onMouseEnter={() => setSelectedIndex(idx)}
                  onClick={() => void activateCandidate(item)}
                  className={cn(
                    'flex h-8 w-full items-center justify-between gap-2 rounded-md px-2.5 text-left text-base transition-colors duration-150',
                    active ? 'bg-selected text-foreground' : 'text-muted-foreground hover:bg-hover hover:text-foreground'
                  )}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    {item.kind === 'parent' ? (
                      <CornerLeftUp className="size-3.5 shrink-0 text-muted-foreground" />
                    ) : item.isDir ? (
                      <Folder className="size-3.5 shrink-0 text-warning" />
                    ) : item.kind === 'open-path' || item.kind === 'open-tab' ? (
                      <FileCode2 className="size-3.5 shrink-0 text-info" />
                    ) : (
                      <File className="size-3.5 shrink-0 text-muted-foreground" />
                    )}
                    <span className="truncate font-mono text-sm text-foreground">{item.name}</span>
                  </span>
                  {item.detail && (
                    <span className="max-w-[240px] shrink-0 truncate font-mono text-xs text-subtle-foreground tabular-nums">
                      {item.detail}
                    </span>
                  )}
                </button>
              )
            })
          )}
        </div>

        {/* 底部极简键盘导览 */}
        <div className="flex h-7 shrink-0 items-center justify-between border-t border-line-subtle bg-surface-1 px-3.5 text-xs text-subtle-foreground">
          <div className="flex items-center gap-3 font-mono">
            <span>↑↓ 选择</span>
            <span>Enter 打开 / 进入目录</span>
            <span>Esc 关闭</span>
          </div>
          <span className="font-mono tabular-nums">共 {candidates.length} 项</span>
        </div>
      </DialogContent>
    </Dialog>
  )
}

export default InlineFileEditorPane
