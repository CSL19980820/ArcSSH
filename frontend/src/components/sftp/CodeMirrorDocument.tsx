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
  FileWarning,
  GitCompareArrows,
  Lock,
  LockOpen,
  Settings
} from '@/components/icons'
import { backendApi } from '@/api/backend'
import { getThemeDefinition } from '@/lib/themes'
import { cn } from '@/lib/utils'
import { useHostsStore } from '@/stores/hostsStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { registerEditorSaver, useUiStore } from '@/stores/uiStore'
import type { EditorTabSize, SftpSaveEditableResult } from '@/types/arcssh'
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
  sizeBytes: number,
  maxEditFileSizeMB: number
): boolean {
  const maxBytes = Math.max(1, maxEditFileSizeMB || 5) * 1024 * 1024
  if (sizeBytes > maxBytes) return false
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

const LANG_SPECS: Record<string, LanguageSpec> = {
  dockerfile: {
    key: 'dockerfile',
    label: 'Dockerfile',
    load: () => import('@codemirror/legacy-modes/mode/dockerfile').then((m) => StreamLanguage.define(m.dockerFile))
  },
  nginx: {
    key: 'nginx',
    label: 'Nginx',
    load: () => import('@codemirror/legacy-modes/mode/nginx').then((m) => StreamLanguage.define(m.nginx))
  },
  json: { key: 'json', label: 'JSON', load: () => import('@codemirror/lang-json').then((m) => m.json()) },
  yaml: { key: 'yaml', label: 'YAML', load: () => import('@codemirror/lang-yaml').then((m) => m.yaml()) },
  xml: { key: 'xml', label: 'XML', load: () => import('@codemirror/lang-xml').then((m) => m.xml()) },
  html: { key: 'html', label: 'HTML', load: () => import('@codemirror/lang-html').then((m) => m.html()) },
  css: { key: 'css', label: 'CSS', load: () => import('@codemirror/lang-css').then((m) => m.css()) },
  sql: { key: 'sql', label: 'SQL', load: () => import('@codemirror/lang-sql').then((m) => m.sql()) },
  java: { key: 'java', label: 'Java', load: () => import('@codemirror/lang-java').then((m) => m.java()) },
  python: { key: 'python', label: 'Python', load: () => import('@codemirror/lang-python').then((m) => m.python()) },
  markdown: { key: 'markdown', label: 'Markdown', load: () => import('@codemirror/lang-markdown').then((m) => m.markdown()) },
  javascript: { key: 'javascript', label: 'JavaScript', load: () => import('@codemirror/lang-javascript').then((m) => m.javascript()) },
  shell: {
    key: 'shell',
    label: 'Shell',
    load: () => import('@codemirror/legacy-modes/mode/shell').then((m) => StreamLanguage.define(m.shell))
  },
  powershell: {
    key: 'powershell',
    label: 'PowerShell',
    load: () => import('@codemirror/legacy-modes/mode/powershell').then((m) => StreamLanguage.define(m.powerShell))
  },
  toml: {
    key: 'toml',
    label: 'TOML',
    load: () => import('@codemirror/legacy-modes/mode/toml').then((m) => StreamLanguage.define(m.toml))
  },
  properties: {
    key: 'properties',
    label: '配置',
    load: () => import('@codemirror/legacy-modes/mode/properties').then((m) => StreamLanguage.define(m.properties))
  }
}

const EXT_TO_LANG: Record<string, string> = {
  '.json': 'json', '.jsonc': 'json', '.yml': 'yaml', '.yaml': 'yaml',
  '.xml': 'xml', '.plist': 'xml', '.svg': 'xml', '.html': 'html', '.htm': 'html',
  '.css': 'css', '.scss': 'css', '.sql': 'sql', '.java': 'java', '.py': 'python',
  '.md': 'markdown', '.markdown': 'markdown', '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript',
  '.sh': 'shell', '.bash': 'shell', '.zsh': 'shell', '.service': 'shell', '.ps1': 'powershell', '.toml': 'toml',
  '.conf': 'properties', '.ini': 'properties', '.properties': 'properties', '.env': 'properties', '.cfg': 'properties'
}

export function detectLanguageSpec(remotePath: string): LanguageSpec {
  const base = (remotePath.split('/').pop() || remotePath).toLowerCase()
  const ext = base.includes('.') ? base.slice(base.lastIndexOf('.')) : ''
  if (base === 'dockerfile' || base.startsWith('dockerfile.')) return LANG_SPECS.dockerfile
  if (base.includes('nginx') && ext === '.conf') return LANG_SPECS.nginx
  if (ext === '.ts' || ext === '.tsx' || ext === '.jsx') {
    const typescript = ext.startsWith('.ts')
    const jsx = ext.endsWith('x')
    return {
      key: `js-${typescript ? 'ts' : ''}-${jsx ? 'jsx' : ''}`,
      label: typescript ? (jsx ? 'TSX' : 'TypeScript') : 'JSX',
      load: () => import('@codemirror/lang-javascript').then((m) => m.javascript({ typescript, jsx }))
    }
  }
  const mappedKey = EXT_TO_LANG[ext]
  if (mappedKey) return LANG_SPECS[mappedKey]
  if (base.startsWith('.env') || base === '.bashrc' || base === '.zshrc' || base === '.profile') {
    return LANG_SPECS.shell
  }
  return { key: 'plain', label: '纯文本', load: null }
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
    { sessionId, remotePath, fileName, active = true, onStatusChange, onRequestClose, onCancelBinary },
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
    const cursorRafRef = useRef(0)
    const loadedDocRef = useRef('')
    const savedTextRef = useRef('')
    const savedLineEndingRef = useRef<LineEnding>('LF')
    const lineEndingRef = useRef<LineEnding>('LF')
    const dirtyRef = useRef(false)
    const forcedBinaryRef = useRef(false)
    const explicitEncodingRef = useRef<'' | FileEncoding>('')
    const loadSeqRef = useRef(0)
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
    const effectiveTabSize: EditorTabSize = editorTabSize === 4 || editorTabSize === 8 ? editorTabSize : 2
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
      onStatusChange, loading, saving, dirty, encoding, lineEnding, fileSize, langSpec.label,
      effectiveReadOnly, readOnlyReason, binaryGuard, loadError, editorReady,
      cursorPos.line, cursorPos.col, isLargeFile, canUndo, canRedo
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
          const file = await backendApi.sftpReadEditableFileWithEncoding(
            sessionId,
            remotePath,
            force,
            explicitEncoding
          )
          if (seq !== loadSeqRef.current) return false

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
      [sessionId, remotePath]
    )

    useEffect(() => {
      explicitEncodingRef.current = ''
      setReadOnlyUnlocked(false)
      void loadRemoteFile(false, '')
    }, [loadRemoteFile])

    const handleSave = useCallback(
      async (options?: { skipConflictCheck?: boolean }): Promise<boolean> => {
        if (saving || loading || binaryGuard || loadError) return false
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
          if (
            useHostsStore.getState().prefs.editorBackupBeforeSave &&
            !remotePath.endsWith('.bak') &&
            savedTextRef.current.length > 0
          ) {
            try {
              await backendApi.sftpSaveEditableFile(sessionId, `${remotePath}.bak`, savedTextRef.current, encoding, 0, -1)
            } catch (bakErr) {
              if (isMissingSaveMethodError(bakErr)) {
                await backendApi
                  .sftpWriteEditableFile(sessionId, `${remotePath}.bak`, savedTextRef.current, encoding)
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
              remotePath,
              finalText,
              encoding,
              expectedModTime,
              expectedSize
            )
          } catch (saveErr) {
            if (!isMissingSaveMethodError(saveErr)) throw saveErr
            await backendApi.sftpWriteEditableFile(sessionId, remotePath, finalText, encoding)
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

    useImperativeHandle(
      ref,
      () => ({
        focus: () => viewRef.current?.focus(),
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
      [handleSave, handleReload, handleChangeEncoding, handleUndo, handleRedo, handleRevert, handleToggleLineEnding, handleGetDiffData]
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
            '.cm-scroller': { overflow: 'auto', fontFamily: 'inherit', lineHeight: '1.55' },
            '.cm-gutters': {
              backgroundColor: 'var(--surface-1)',
              color: 'var(--subtle-foreground)',
              borderRight: '1px solid var(--line-subtle)'
            },
            '.cm-activeLineGutter': { backgroundColor: 'var(--hover)', color: 'var(--foreground)' },
            '.cm-activeLine': { backgroundColor: 'var(--hover)' },
            '.cm-cursor': { borderLeftColor: 'var(--foreground)', borderLeftWidth: '2px' },
            '.cm-selectionBackground, ::selection': {
              backgroundColor: 'color-mix(in srgb, var(--brand) 26%, transparent)'
            },
            '.cm-panels': {
              backgroundColor: 'var(--surface-1)',
              color: 'var(--foreground)',
              borderBottom: '1px solid var(--line-subtle)'
            },
            '.cm-search': { padding: '6px 10px', fontSize: 'var(--text-sm)' },
            '.cm-textfield': {
              backgroundColor: 'var(--control-bg)',
              color: 'var(--foreground)',
              border: '1px solid var(--line)',
              borderRadius: '6px',
              padding: '2px 8px'
            },
            '.cm-textfield:focus': { outline: 'none', borderColor: 'var(--brand)' },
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
      if (docVersion === 0 || loading || binaryGuard || Boolean(loadError) || !container) {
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
            ...(disableBracket ? [] : [bracketMatching()]),
            history(),
            search({ top: true }),
            keymap.of([
              { key: 'Mod-s', run: () => { saveActionRef.current(); return true } },
              { key: 'Mod-w', run: () => { closeActionRef.current(); return true } },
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
          remotePath,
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

    return (
      <div className={cn('relative flex h-full min-h-0 w-full flex-col bg-terminal', !active && 'hidden')}>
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
              <span>解锁编辑</span>
            </Button>
          </div>
        )}

        <div className="relative min-h-0 flex-1 bg-terminal">
          {loading ? (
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
            <AlertDialogHeader className="border-b border-line-subtle px-5 py-3.5">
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

            <AlertDialogFooter className="flex items-center justify-between gap-2 px-5 py-3 sm:justify-between">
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
