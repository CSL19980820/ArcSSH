import { useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { css } from '@codemirror/lang-css'
import { html } from '@codemirror/lang-html'
import { java } from '@codemirror/lang-java'
import { javascript } from '@codemirror/lang-javascript'
import { json } from '@codemirror/lang-json'
import { markdown } from '@codemirror/lang-markdown'
import { python } from '@codemirror/lang-python'
import { sql } from '@codemirror/lang-sql'
import { xml } from '@codemirror/lang-xml'
import { yaml } from '@codemirror/lang-yaml'
import {
  HighlightStyle,
  StreamLanguage,
  bracketMatching,
  indentOnInput,
  syntaxHighlighting
} from '@codemirror/language'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { dockerFile } from '@codemirror/legacy-modes/mode/dockerfile'
import { nginx } from '@codemirror/legacy-modes/mode/nginx'
import { powerShell } from '@codemirror/legacy-modes/mode/powershell'
import { properties } from '@codemirror/legacy-modes/mode/properties'
import { shell } from '@codemirror/legacy-modes/mode/shell'
import { toml } from '@codemirror/legacy-modes/mode/toml'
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
import { AlertTriangle, FileWarning, Save, Search, Settings, WrapText } from 'lucide-react'
import { backendApi } from '@/api/backend'
import { getThemeDefinition } from '@/lib/themes'
import { useHostsStore } from '@/stores/hostsStore'
import { useUiStore } from '@/stores/uiStore'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'

interface FileEditModalProps {
  open: boolean
  sessionId: string
  remotePath: string
  onOpenChange: (open: boolean) => void
  onSaved: () => void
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

function detectLanguage(remotePath: string): { label: string; ext: Extension } {
  const base = (remotePath.split('/').pop() || remotePath).toLowerCase()
  const ext = base.includes('.') ? base.slice(base.lastIndexOf('.')) : ''

  if (base === 'dockerfile' || base.startsWith('dockerfile.')) {
    return { label: 'Dockerfile', ext: StreamLanguage.define(dockerFile) }
  }
  if (base.includes('nginx') && ext === '.conf') {
    return { label: 'Nginx', ext: StreamLanguage.define(nginx) }
  }
  switch (ext) {
    case '.json':
    case '.jsonc':
      return { label: 'JSON', ext: json() }
    case '.yml':
    case '.yaml':
      return { label: 'YAML', ext: yaml() }
    case '.xml':
    case '.plist':
    case '.svg':
      return { label: 'XML', ext: xml() }
    case '.html':
    case '.htm':
      return { label: 'HTML', ext: html() }
    case '.css':
    case '.scss':
      return { label: 'CSS', ext: css() }
    case '.sql':
      return { label: 'SQL', ext: sql() }
    case '.java':
      return { label: 'Java', ext: java() }
    case '.py':
      return { label: 'Python', ext: python() }
    case '.md':
    case '.markdown':
      return { label: 'Markdown', ext: markdown() }
    case '.js':
    case '.mjs':
    case '.cjs':
      return { label: 'JavaScript', ext: javascript() }
    case '.ts':
    case '.tsx':
    case '.jsx':
      return { label: 'TS / JSX', ext: javascript({ typescript: ext.startsWith('.ts'), jsx: ext.endsWith('x') }) }
    case '.sh':
    case '.bash':
    case '.zsh':
    case '.service':
      return { label: 'Shell', ext: StreamLanguage.define(shell) }
    case '.ps1':
      return { label: 'PowerShell', ext: StreamLanguage.define(powerShell) }
    case '.toml':
      return { label: 'TOML', ext: StreamLanguage.define(toml) }
    case '.conf':
    case '.ini':
    case '.properties':
    case '.env':
    case '.cfg':
      return { label: 'Config', ext: StreamLanguage.define(properties) }
    default:
      if (base.startsWith('.env') || base === '.bashrc' || base === '.zshrc' || base === '.profile') {
        return { label: 'Shell', ext: StreamLanguage.define(shell) }
      }
      return { label: 'Plain Text', ext: [] }
  }
}

function fmtSize(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B'
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${bytes} B`
}

export function FileEditModal({
  open,
  sessionId,
  remotePath,
  onOpenChange,
  onSaved
}: FileEditModalProps) {
  const prefs = useHostsStore((s) => s.prefs)
  const themeDef = useMemo(() => getThemeDefinition(prefs.theme), [prefs.theme])

  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [content, setContent] = useState('')
  const [original, setOriginal] = useState('')
  const [encoding, setEncoding] = useState('utf-8')
  const [fileSize, setFileSize] = useState(0)
  const [binaryGuard, setBinaryGuard] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [wordWrap, setWordWrap] = useState(false)
  const [cursorPos, setCursorPos] = useState({ line: 1, col: 1 })

  const hostRef = useRef<HTMLDivElement | null>(null)
  const viewRef = useRef<EditorView | null>(null)
  const wrapCompartmentRef = useRef(new Compartment())
  const themeCompartmentRef = useRef(new Compartment())
  const saveActionRef = useRef<() => void>(() => {})

  const dirty = content !== original
  const fileName = remotePath.split('/').pop() || remotePath
  const lang = useMemo(() => detectLanguage(remotePath), [remotePath])

  const loadRemoteFile = async (force: boolean) => {
    setLoading(true)
    setBinaryGuard(false)
    setLoadError('')
    try {
      const file = await backendApi.sftpReadEditableFile(sessionId, remotePath, force)
      setFileSize(file.size)
      setEncoding(file.encoding || 'utf-8')
      if (file.isBinary && !force) {
        setBinaryGuard(true)
        setContent('')
        setOriginal('')
        return
      }
      setContent(file.content ?? '')
      setOriginal(file.content ?? '')
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err))
      setContent('')
      setOriginal('')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    if (!open || !remotePath) return
    void loadRemoteFile(false)
  }, [open, sessionId, remotePath])

  const handleSave = async () => {
    if (saving || loading || binaryGuard || loadError) return
    const currentText = viewRef.current?.state.doc.toString() ?? content
    setSaving(true)
    try {
      await backendApi.sftpWriteEditableFile(sessionId, remotePath, currentText, encoding)
      setContent(currentText)
      setOriginal(currentText)
      toast.success(`已保存 ${fileName} (${encoding.toUpperCase()})`)
      onSaved()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }
  saveActionRef.current = () => void handleSave()

  const buildThemeExtension = (): Extension => {
    const isDark = themeDef.mode === 'dark'
    return [
      EditorView.theme(
        {
          '&': {
            height: '100%',
            backgroundColor: 'var(--terminal-bg)',
            color: 'var(--foreground)',
            fontFamily: prefs.fontFamily || "'Cascadia Mono', 'JetBrains Mono', Consolas, monospace",
            fontSize: `${prefs.fontSize || 14}px`
          },
          '.cm-scroller': {
            overflow: 'auto',
            fontFamily: 'inherit',
            lineHeight: '1.55'
          },
          '.cm-gutters': {
            backgroundColor: 'var(--card)',
            color: 'var(--muted-foreground)',
            borderRight: '1px solid var(--border)'
          },
          '.cm-activeLineGutter': {
            backgroundColor: 'var(--accent)',
            color: 'var(--foreground)'
          },
          '.cm-activeLine': {
            backgroundColor: isDark ? 'rgba(255, 255, 255, 0.035)' : 'rgba(0, 0, 0, 0.035)'
          },
          '.cm-cursor': {
            borderLeftColor: 'var(--primary)',
            borderLeftWidth: '2px'
          },
          '.cm-selectionBackground, ::selection': {
            backgroundColor: isDark ? 'rgba(99, 102, 241, 0.28)' : 'rgba(30, 102, 245, 0.2)'
          },
          '.cm-panels': {
            backgroundColor: 'var(--popover)',
            color: 'var(--popover-foreground)',
            borderTop: '1px solid var(--border)'
          },
          '.cm-textfield': {
            backgroundColor: 'var(--input)',
            color: 'var(--foreground)',
            border: '1px solid var(--border)'
          },
          '.cm-button': {
            backgroundImage: 'none',
            backgroundColor: 'var(--secondary)',
            color: 'var(--secondary-foreground)',
            border: '1px solid var(--border)'
          }
        },
        { dark: isDark }
      ),
      syntaxHighlighting(isDark ? darkHighlight : lightHighlight)
    ]
  }

  // Mount CodeMirror instance once file text is loaded without errors/binary guard.
  useEffect(() => {
    const container = hostRef.current
    if (!open || loading || binaryGuard || Boolean(loadError) || !container) return

    const state = EditorState.create({
      doc: original,
      extensions: [
        lineNumbers(),
        highlightActiveLine(),
        highlightActiveLineGutter(),
        indentOnInput(),
        bracketMatching(),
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
          indentWithTab,
          ...defaultKeymap,
          ...historyKeymap,
          ...searchKeymap
        ]),
        lang.ext,
        wrapCompartmentRef.current.of(wordWrap ? EditorView.lineWrapping : []),
        themeCompartmentRef.current.of(buildThemeExtension()),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            setContent(update.state.doc.toString())
          }
          if (update.selectionSet || update.docChanged) {
            const head = update.state.selection.main.head
            const line = update.state.doc.lineAt(head)
            setCursorPos({ line: line.number, col: head - line.from + 1 })
          }
        })
      ]
    })

    const view = new EditorView({ state, parent: container })
    viewRef.current = view
    return () => {
      view.destroy()
      if (viewRef.current === view) viewRef.current = null
    }
  }, [open, loading, binaryGuard, loadError, original, remotePath, lang])

  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    view.dispatch({
      effects: wrapCompartmentRef.current.reconfigure(wordWrap ? EditorView.lineWrapping : [])
    })
  }, [wordWrap])

  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    view.dispatch({
      effects: themeCompartmentRef.current.reconfigure(buildThemeExtension())
    })
  }, [themeDef, prefs.fontFamily, prefs.fontSize])

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-5xl p-0 gap-0 overflow-hidden">
        <DialogHeader className="border-b px-4 py-2.5 bg-card">
          <div className="flex items-center justify-between gap-3 pr-6">
            <div className="min-w-0">
              <DialogTitle className="flex items-center gap-2 text-sm font-medium">
                <span className="truncate">{fileName}</span>
                {dirty && (
                  <Badge variant="outline" className="h-4 px-1.5 text-[10px] border-amber-500/50 text-amber-600 dark:text-amber-300">
                    未保存
                  </Badge>
                )}
              </DialogTitle>
              <div className="selectable truncate font-mono text-[11px] text-muted-foreground mt-0.5">
                {remotePath}
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              <Badge variant="secondary" className="h-5 px-1.5 text-[10.5px]">
                {lang.label}
              </Badge>
              <Badge variant="outline" className="h-5 px-1.5 font-mono text-[10.5px]">
                {encoding.toUpperCase()}
              </Badge>
              {fileSize > 0 && (
                <Badge variant="outline" className="h-5 px-1.5 font-mono text-[10.5px] tabular-nums">
                  {fmtSize(fileSize)}
                </Badge>
              )}
              <Button
                type="button"
                size="icon-xs"
                variant={wordWrap ? 'secondary' : 'ghost'}
                title="自动换行"
                onClick={() => setWordWrap((v) => !v)}
              >
                <WrapText className="size-3.5" />
              </Button>
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                title="查找与替换 (Ctrl+F)"
                disabled={!viewRef.current}
                onClick={() => {
                  if (viewRef.current) openSearchPanel(viewRef.current)
                }}
              >
                <Search className="size-3.5" />
              </Button>
            </div>
          </div>
        </DialogHeader>

        <div className="relative h-[58vh] min-h-[380px] bg-terminal">
          {loading ? (
            <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
              正在读取远程文件...
            </div>
          ) : loadError ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
              <FileWarning className="size-9 text-destructive/80" />
              <div className="space-y-1 max-w-md">
                <div className="text-sm font-medium text-foreground">无法直接在线打开此文件</div>
                <div className="text-xs text-muted-foreground break-words">{loadError}</div>
              </div>
              <div className="flex items-center gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    onOpenChange(false)
                    useUiStore.getState().openSettingsModal('terminal')
                  }}
                >
                  <Settings className="size-3.5" />
                  <span>调整可编辑文件大小上限 (当前 {prefs.maxEditFileSizeMB || 5} MB)</span>
                </Button>
              </div>
            </div>
          ) : binaryGuard ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
              <AlertTriangle className="size-9 text-amber-500" />
              <div className="space-y-1 max-w-md">
                <div className="text-sm font-medium text-foreground">检测到二进制字节特征</div>
                <div className="text-xs text-muted-foreground">
                  文件大小 {fmtSize(fileSize)}。强行保存可能导致二进制结构损坏，建议仅在排查配置/脚本误识别时继续。
                </div>
              </div>
              <div className="flex items-center gap-2">
                <Button size="sm" variant="outline" onClick={() => onOpenChange(false)}>
                  取消
                </Button>
                <Button size="sm" onClick={() => void loadRemoteFile(true)}>
                  仍然以文本打开
                </Button>
              </div>
            </div>
          ) : (
            <div ref={hostRef} className="selectable h-full w-full overflow-hidden" />
          )}
        </div>

        <DialogFooter className="border-t bg-card px-4 py-2 flex items-center justify-between sm:justify-between">
          <div className="flex items-center gap-3 text-[11px] text-muted-foreground tabular-nums">
            <span>
              行 {cursorPos.line}, 列 {cursorPos.col}
            </span>
            <span>·</span>
            <span>Ctrl+S 保存 · Ctrl+F 查找 · 上限 {prefs.maxEditFileSizeMB || 5} MB</span>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
              关闭
            </Button>
            <Button
              size="sm"
              disabled={loading || saving || binaryGuard || Boolean(loadError) || !dirty}
              onClick={() => void handleSave()}
            >
              <Save className="size-3.5" />
              <span>{saving ? '保存中...' : '保存修改'}</span>
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
