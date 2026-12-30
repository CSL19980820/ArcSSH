import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState
} from 'react'
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  Crosshair,
  ListChecks,
  Loader2,
  Search,
  X
} from '@/components/icons'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import type { EditorSearchOptions } from '@/components/sftp/editorSearchEngine'

export type EditorFindBarMode = 'find' | 'replace'

export interface FullFileSearchState {
  /** 是否开启全文件远端检索能力（大文件只读模式使用） */
  enabled: boolean
  /** 远端检索中 */
  searching?: boolean
  /** 远端命中总数 */
  totalHits?: number
  /** 远端结果是否被截断 */
  truncated?: boolean
  /** 使用的远端检索引擎（rg / grep / sftp-stream） */
  engine?: string
  /** 远端检索错误 */
  error?: string | null
  /** 当前查询词是否已触发过远端检索 */
  hasSearched?: boolean
  /** 在查找框按 Enter 时自动触发全文件检索（已检索后继续 Enter 则在结果间导航） */
  triggerOnEnter?: boolean
  /** 触发后端全文件检索回调 */
  onTrigger: () => void
}

export interface EditorFindReplaceBarProps {
  open: boolean
  mode?: EditorFindBarMode
  onModeChange?: (mode: EditorFindBarMode) => void
  readOnly?: boolean
  query: string
  onQueryChange: (query: string) => void
  replaceText?: string
  onReplaceTextChange?: (text: string) => void
  options: EditorSearchOptions
  onOptionsChange: (next: EditorSearchOptions) => void
  /** 0-based 当前命中下标；无匹配或未定位时传 -1 */
  activeIndex: number
  /** 当前文档/窗口匹配总数 */
  totalMatches: number
  /** 当前查询仍在等待计算。跳转与替换会在执行前同步定位。 */
  pending?: boolean
  /** 当匹配数超过 5000 截断时传 true（显示 5000+） */
  truncated?: boolean
  /** 正则表达式语法错误文案 */
  regexError?: string | null
  /** 是否允许开启“仅在选区内查找”（例如编辑器有非空选区时传 true） */
  canSearchInSelection?: boolean
  /** 是否允许执行替换（缺省时依据 !readOnly && totalMatches > 0 && !regexError 自动判断） */
  canReplace?: boolean
  onJumpToMatch?: (number: number) => void
  onFindNext: () => void
  onFindPrev: () => void
  onReplaceCurrent?: () => void
  onReplaceAll?: () => void
  onClose: () => void
  /** 大文件只读模式下的远端全文件检索状态与触发回调 */
  fullFileSearch?: FullFileSearchState
  placeholder?: string
  replacePlaceholder?: string
  className?: string
}

export interface EditorFindReplaceBarHandle {
  focusFind: (selectAll?: boolean) => void
  focusReplace: (selectAll?: boolean) => void
}

function isKeyMatch(e: React.KeyboardEvent, codeName: string, charLower: string): boolean {
  return e.code === codeName || e.key.toLowerCase() === charLower
}

function formatFullFileSummary(state: FullFileSearchState): {
  label: string
  tone: 'muted' | 'brand' | 'danger'
} | null {
  if (state.searching) {
    return { label: '全文件检索中...', tone: 'brand' }
  }
  if (state.error) {
    return { label: state.error, tone: 'danger' }
  }
  if (!state.hasSearched || typeof state.totalHits !== 'number') {
    return null
  }
  const suffix = state.truncated ? '+' : ''
  const engineHint = state.engine ? ` (${state.engine})` : ''
  return {
    label:
      state.totalHits > 0
        ? `全文件 ${state.totalHits}${suffix} 项${engineHint}`
        : `全文件无结果${engineHint}`,
    tone: state.totalHits > 0 ? 'brand' : 'muted'
  }
}

/**
 * 编辑器悬浮查找替换条：
 * 遵循 JetBrains + VS Code 快捷键与视觉习惯，复用项目主题变量与图标体系，适配明/暗/护眼主题。
 */
export const EditorFindReplaceBar = forwardRef<EditorFindReplaceBarHandle, EditorFindReplaceBarProps>(
  function EditorFindReplaceBar(
    {
      open,
      mode,
      onModeChange,
      readOnly = false,
      query,
      onQueryChange,
      replaceText,
      onReplaceTextChange,
      options,
      onOptionsChange,
      activeIndex,
      totalMatches,
      pending = false,
      truncated = false,
      regexError = null,
      canSearchInSelection = false,
      canReplace,
      onJumpToMatch,
      onFindNext,
      onFindPrev,
      onReplaceCurrent,
      onReplaceAll,
      onClose,
      fullFileSearch,
      placeholder = '查找...',
      replacePlaceholder = '替换为...',
      className
    },
    ref
  ) {
    const [internalMode, setInternalMode] = useState<EditorFindBarMode>(mode ?? 'find')
    const [internalReplaceText, setInternalReplaceText] = useState(replaceText ?? '')

    const findInputRef = useRef<HTMLInputElement | null>(null)
    const replaceInputRef = useRef<HTMLInputElement | null>(null)
    const wasOpenRef = useRef(false)
    const [jumpDraft, setJumpDraft] = useState<string | null>(null)
    const jumpNumber = Number(jumpDraft)
    const validJump = Number.isInteger(jumpNumber) && jumpNumber >= 1 && jumpNumber <= totalMatches

    const resolvedMode: EditorFindBarMode = readOnly
      ? 'find'
      : mode !== undefined
        ? mode
        : internalMode
    const showReplaceRow = !readOnly && resolvedMode === 'replace'
    const resolvedReplaceText = replaceText !== undefined ? replaceText : internalReplaceText

    const setModeSafe = useCallback(
      (next: EditorFindBarMode) => {
        if (readOnly && next === 'replace') return
        if (mode === undefined) setInternalMode(next)
        onModeChange?.(next)
      },
      [mode, onModeChange, readOnly]
    )

    const setReplaceTextSafe = useCallback(
      (next: string) => {
        if (replaceText === undefined) setInternalReplaceText(next)
        onReplaceTextChange?.(next)
      },
      [replaceText, onReplaceTextChange]
    )

    const focusFind = useCallback((selectAll = true) => {
      requestAnimationFrame(() => {
        const el = findInputRef.current
        if (!el) return
        el.focus()
        if (selectAll) el.select()
      })
    }, [])

    const focusReplace = useCallback((selectAll = true) => {
      requestAnimationFrame(() => {
        const el = replaceInputRef.current
        if (!el) return
        el.focus()
        if (selectAll) el.select()
      })
    }, [])

    useImperativeHandle(
      ref,
      () => ({
        focusFind,
        focusReplace
      }),
      [focusFind, focusReplace]
    )

    useEffect(() => {
      if (mode !== undefined) setInternalMode(mode)
    }, [mode])

    useEffect(() => {
      if (open && !wasOpenRef.current) {
        if (showReplaceRow && query.trim().length > 0) {
          focusReplace(true)
        } else {
          focusFind(true)
        }
      }
      if (!open) setJumpDraft(null)
      wasOpenRef.current = open
    }, [open, showReplaceRow, query, focusFind, focusReplace])

    const toggleOption = useCallback(
      (key: keyof EditorSearchOptions) => {
        onOptionsChange({
          ...options,
          [key]: !options[key]
        })
      },
      [options, onOptionsChange]
    )

    const hasQuery = query.length > 0
    const hasRegexError = Boolean(regexError)
    const hasMatches = (totalMatches > 0 || (pending && hasQuery)) && !hasRegexError
    const canReplaceNow =
      canReplace !== undefined ? canReplace && !readOnly : !readOnly && hasQuery && hasMatches

    const countText = useMemo(() => {
      if (!hasQuery || hasRegexError) return ''
      if (pending) return '查找中'
      if (totalMatches === 0) return '无结果'
      const totalLabel = String(totalMatches) + (truncated ? '+' : '')
      if (activeIndex >= 0) {
        return `${activeIndex + 1} / ${totalLabel}`
      }
      return totalLabel
    }, [hasQuery, hasRegexError, pending, totalMatches, truncated, activeIndex])

    const fullFileSummary = useMemo(
      () => (fullFileSearch?.enabled ? formatFullFileSummary(fullFileSearch) : null),
      [fullFileSearch]
    )

    const handleContainerKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.nativeEvent.isComposing) return

      const mod = e.ctrlKey || e.metaKey

      // 全局保护：拦截 Ctrl+R / Cmd+R / Ctrl+H，避免误触发刷新或返回主机管理
      if (mod && !e.altKey && !e.shiftKey && (isKeyMatch(e, 'KeyR', 'r') || (!e.metaKey && isKeyMatch(e, 'KeyH', 'h')))) {
        e.preventDefault()
        e.stopPropagation()
        if (!readOnly) {
          setModeSafe('replace')
          focusReplace(true)
        }
        return
      }

      if (mod && !e.altKey && !e.shiftKey && isKeyMatch(e, 'KeyF', 'f')) {
        e.preventDefault()
        e.stopPropagation()
        focusFind(true)
        return
      }

      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        onClose()
        return
      }

      if (e.key === 'F3' && !mod && !e.altKey) {
        e.preventDefault()
        e.stopPropagation()
        if (e.shiftKey) onFindPrev()
        else onFindNext()
        return
      }

      if (mod && e.altKey && !e.shiftKey && (e.key === 'Enter' || e.code === 'NumpadEnter')) {
        if (showReplaceRow && canReplaceNow) {
          e.preventDefault()
          e.stopPropagation()
          onReplaceAll?.()
        }
        return
      }

      if (e.altKey && !mod && !e.shiftKey) {
        if (isKeyMatch(e, 'KeyC', 'c')) {
          e.preventDefault()
          e.stopPropagation()
          toggleOption('caseSensitive')
          return
        }
        if (isKeyMatch(e, 'KeyW', 'w')) {
          e.preventDefault()
          e.stopPropagation()
          toggleOption('wholeWord')
          return
        }
        if (isKeyMatch(e, 'KeyR', 'r')) {
          e.preventDefault()
          e.stopPropagation()
          toggleOption('isRegex')
          return
        }
        if (isKeyMatch(e, 'KeyL', 'l') && canSearchInSelection) {
          e.preventDefault()
          e.stopPropagation()
          toggleOption('inSelectionOnly')
          return
        }
        if (isKeyMatch(e, 'KeyA', 'a') && showReplaceRow) {
          e.preventDefault()
          e.stopPropagation()
          toggleOption('preserveCase')
          return
        }
        if (isKeyMatch(e, 'KeyP', 'p') && showReplaceRow && canReplaceNow) {
          e.preventDefault()
          e.stopPropagation()
          onReplaceCurrent?.()
        }
      }
    }

    const handleFindKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.nativeEvent.isComposing) return
      if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault()
        e.stopPropagation()
        if (e.shiftKey) {
          onFindPrev()
          return
        }
        if (
          fullFileSearch?.enabled &&
          fullFileSearch.triggerOnEnter &&
          !fullFileSearch.hasSearched
        ) {
          if (hasQuery && !hasRegexError && !fullFileSearch.searching) {
            fullFileSearch.onTrigger()
          }
          return
        }
        onFindNext()
      }
    }

    const handleReplaceKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.nativeEvent.isComposing) return
      if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault()
        e.stopPropagation()
        if (canReplaceNow) {
          onReplaceCurrent?.()
        }
      }
    }

    if (!open) return null

    const toggleButtonClass = (active: boolean) =>
      cn(
        'inline-flex h-5 min-w-5 items-center justify-center rounded px-1 font-mono text-[11px] font-medium select-none transition-colors',
        active
          ? 'border border-[color-mix(in_srgb,var(--brand)_48%,transparent)] bg-[color-mix(in_srgb,var(--brand)_16%,transparent)] text-brand'
          : 'border border-transparent text-muted-foreground hover:bg-hover hover:text-foreground'
      )

    return (
      <div
        data-editor-find-bar="true"
        role="region"
        aria-label="查找与替换"
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={handleContainerKeyDown}
        className={cn(
          'arc-popover-anim absolute right-3 top-2 z-30 flex max-w-[calc(100%-24px)] flex-col gap-1.5 rounded-lg border border-line bg-surface-3 p-1.5 text-foreground shadow-[var(--shadow-popover)]',
          className
        )}
      >
        {/* 查找行 */}
        <div className="flex flex-wrap items-center gap-1">
          {!readOnly && (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-expanded={showReplaceRow}
              title={showReplaceRow ? '收起替换栏' : '展开替换栏 (Ctrl+R)'}
              onClick={() => {
                const nextMode: EditorFindBarMode = showReplaceRow ? 'find' : 'replace'
                setModeSafe(nextMode)
                if (nextMode === 'replace') focusReplace(true)
              }}
              className="size-6 shrink-0 text-muted-foreground hover:text-foreground"
            >
              {showReplaceRow ? (
                <ChevronDown className="size-3.5" />
              ) : (
                <ChevronRight className="size-3.5" />
              )}
            </Button>
          )}

          {/* 查找输入框 + 内联选项开关 */}
          <div
            className={cn(
              'flex h-7 min-w-[200px] flex-1 items-center gap-0.5 rounded-md border px-1.5 transition-[border-color,background-color,box-shadow]',
              hasRegexError
                ? 'border-danger bg-[var(--status-danger-bg)] focus-within:ring-2 focus-within:ring-danger/25'
                : 'border-line bg-surface-2 hover:border-line-strong focus-within:border-[var(--brand)] focus-within:ring-2 focus-within:ring-[color-mix(in_srgb,var(--brand)_25%,transparent)]'
            )}
          >
            <input
              ref={findInputRef}
              type="text"
              value={query}
              onChange={(e) => onQueryChange(e.target.value)}
              onKeyDown={handleFindKeyDown}
              placeholder={placeholder}
              aria-label="查找内容"
              aria-busy={pending}
              aria-invalid={hasRegexError}
              spellCheck={false}
              className="selectable h-full min-w-[96px] flex-1 bg-transparent px-1 font-mono text-sm text-foreground outline-none placeholder:font-sans placeholder:text-subtle-foreground"
            />
            <div className="flex shrink-0 items-center gap-0.5">
              <button
                type="button"
                aria-pressed={Boolean(options.caseSensitive)}
                title="区分大小写 (Alt+C)"
                onClick={() => toggleOption('caseSensitive')}
                className={toggleButtonClass(Boolean(options.caseSensitive))}
              >
                Aa
              </button>
              <button
                type="button"
                aria-pressed={Boolean(options.wholeWord)}
                title="全词匹配 (Alt+W)"
                onClick={() => toggleOption('wholeWord')}
                className={toggleButtonClass(Boolean(options.wholeWord))}
              >
                W
              </button>
              <button
                type="button"
                aria-pressed={Boolean(options.isRegex)}
                title="正则表达式 (Alt+R)"
                onClick={() => toggleOption('isRegex')}
                className={toggleButtonClass(Boolean(options.isRegex))}
              >
                .*
              </button>
              {canSearchInSelection && (
                <button
                  type="button"
                  aria-pressed={Boolean(options.inSelectionOnly)}
                  title="仅在选区内查找 (Alt+L)"
                  onClick={() => toggleOption('inSelectionOnly')}
                  className={toggleButtonClass(Boolean(options.inSelectionOnly))}
                >
                  <ListChecks className="size-3" />
                </button>
              )}
            </div>
          </div>

          {/* 匹配计数 / 报错反馈 */}
          {countText && onJumpToMatch && totalMatches > 1 && jumpDraft !== null ? (
            <label className="inline-flex h-6 shrink-0 items-center gap-1 rounded border border-brand px-1 font-mono text-xs tabular-nums text-muted-foreground">
              <input
                autoFocus
                inputMode="numeric"
                aria-label="匹配序号"
                aria-invalid={!validJump}
                value={jumpDraft}
                onFocus={e => e.currentTarget.select()}
                onChange={e => setJumpDraft(e.target.value)}
                onBlur={() => setJumpDraft(null)}
                onKeyDown={e => {
                  if (e.nativeEvent.isComposing || (e.key !== 'Escape' && e.key !== 'Enter')) return
                  e.stopPropagation()
                  e.preventDefault()
                  if (e.key === 'Enter') {
                    if (!validJump) return
                    onJumpToMatch(jumpNumber)
                  }
                  setJumpDraft(null)
                  focusFind(false)
                }}
                className={cn('min-w-0 bg-transparent text-right outline-none', validJump ? 'text-foreground' : 'text-danger')}
                style={{ width: Math.max(3, String(totalMatches).length + 1) + 'ch' }}
              />
              / {totalMatches}
            </label>
          ) : countText && onJumpToMatch && totalMatches > 1 ? (
            <button
              type="button"
              title="按序号跳转"
              aria-label={`按序号跳转，当前 ${countText}`}
              className="min-w-[48px] shrink-0 rounded px-1 py-0.5 text-center font-mono text-xs tabular-nums text-brand hover:bg-hover"
              onClick={() => setJumpDraft(String(activeIndex + 1))}
            >
              {countText}
            </button>
          ) : countText && (
            <span
              className={cn(
                'min-w-[48px] shrink-0 px-1 text-center font-mono text-xs tabular-nums',
                !pending && totalMatches === 0 ? 'text-danger' : 'text-muted-foreground'
              )}
            >
              {countText}
            </span>
          )}

          {/* 上一项 / 下一项 */}
          <div className="flex shrink-0 items-center gap-0.5">
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              disabled={!hasMatches}
              title="上一个 (Shift+F3)"
              onClick={onFindPrev}
            >
              <ArrowUp className="size-3.5" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              disabled={!hasMatches}
              title="下一个 (F3 / Enter)"
              onClick={onFindNext}
            >
              <ArrowDown className="size-3.5" />
            </Button>

            {fullFileSearch?.enabled && (
              <Button
                type="button"
                variant="secondary"
                size="xs"
                disabled={!hasQuery || hasRegexError || Boolean(fullFileSearch.searching)}
                title="全文件检索 (Enter)"
                onClick={fullFileSearch.onTrigger}
                className="ml-0.5 h-6 px-2 text-xs"
              >
                {fullFileSearch.searching ? (
                  <Loader2 className="size-3 animate-spin" />
                ) : (
                  <Search className="size-3" />
                )}
                <span>全文件</span>
              </Button>
            )}

            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              title="关闭 (Esc)"
              onClick={onClose}
            >
              <X className="size-3.5" />
            </Button>
          </div>
        </div>

        {/* 替换行（只读态自动隐藏） */}
        {showReplaceRow && (
          <div className="flex flex-wrap items-center gap-1 pl-7">
            <div className="flex h-7 min-w-[200px] flex-1 items-center gap-0.5 rounded-md border border-line bg-surface-2 px-1.5 transition-[border-color,background-color,box-shadow] hover:border-line-strong focus-within:border-[var(--brand)] focus-within:ring-2 focus-within:ring-[color-mix(in_srgb,var(--brand)_25%,transparent)]">
              <input
                ref={replaceInputRef}
                type="text"
                value={resolvedReplaceText}
                onChange={(e) => setReplaceTextSafe(e.target.value)}
                onKeyDown={handleReplaceKeyDown}
                placeholder={replacePlaceholder}
                aria-label="替换内容"
                spellCheck={false}
                className="selectable h-full min-w-[96px] flex-1 bg-transparent px-1 font-mono text-sm text-foreground outline-none placeholder:font-sans placeholder:text-subtle-foreground"
              />
              <button
                type="button"
                aria-pressed={Boolean(options.preserveCase)}
                title="保留大小写 (Alt+A)"
                onClick={() => toggleOption('preserveCase')}
                className={toggleButtonClass(Boolean(options.preserveCase))}
              >
                AB
              </button>
            </div>

            <div className="flex shrink-0 items-center gap-1">
              <Button
                type="button"
                variant="secondary"
                size="xs"
                disabled={!canReplaceNow}
                title="替换当前 (Alt+P)"
                onClick={() => onReplaceCurrent?.()}
                className="h-6 px-2 text-xs"
              >
                替换
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="xs"
                disabled={!canReplaceNow}
                title="全部替换 (Ctrl+Alt+Enter)"
                onClick={() => onReplaceAll?.()}
                className="h-6 px-2 text-xs"
              >
                全部替换
              </Button>
            </div>
          </div>
        )}

        {/* 正则语法错误或大文件远端检索结果紧凑状态条 */}
        {(hasRegexError || fullFileSummary) && (
          <div className={cn('flex items-center justify-between gap-2 px-1 text-xs', !readOnly && 'pl-7')}>
            {hasRegexError ? (
              <span className="truncate text-danger">{regexError}</span>
            ) : fullFileSummary ? (
              <span
                className={cn(
                  'truncate font-mono tabular-nums',
                  fullFileSummary.tone === 'danger' && 'text-danger',
                  fullFileSummary.tone === 'brand' && 'text-brand',
                  fullFileSummary.tone === 'muted' && 'text-muted-foreground'
                )}
              >
                {fullFileSummary.label}
              </span>
            ) : null}
          </div>
        )}
      </div>
    )
  }
)

// ============================================================================
// 轻量跳行悬浮条 EditorGotoLineBar
// ============================================================================

export type GotoLineTarget =
  | { type: 'line'; line: number; col?: number }
  | { type: 'percent'; percent: number }

export interface ParseGotoLineResult {
  target: GotoLineTarget | null
  error: string | null
}

/**
 * 解析并校验跳行输入（支持 `行号`、`行号:列号` 或 `50%`）。
 */
export function parseGotoLineInput(
  raw: string,
  opts: { totalLines?: number; allowPercent?: boolean } = {}
): ParseGotoLineResult {
  const cleaned = raw.trim().replace(/：/g, ':')
  if (!cleaned) {
    return { target: null, error: null }
  }

  if (cleaned.endsWith('%')) {
    if (!opts.allowPercent) {
      return { target: null, error: '仅支持行号或 行:列' }
    }
    const pctText = cleaned.slice(0, -1).trim()
    if (!/^\d+(?:\.\d+)?$/.test(pctText)) {
      return { target: null, error: '百分比格式无效' }
    }
    const percent = Number(pctText)
    if (!Number.isFinite(percent) || percent < 0 || percent > 100) {
      return { target: null, error: '百分比须在 0% - 100%' }
    }
    return { target: { type: 'percent', percent }, error: null }
  }

  const lineColMatch = /^(\d+)(?::(\d*))?$/.exec(cleaned)
  if (!lineColMatch) {
    return {
      target: null,
      error: opts.allowPercent ? '格式：行号、行:列 或 50%' : '格式：行号 或 行:列'
    }
  }

  const line = Number(lineColMatch[1])
  if (!Number.isSafeInteger(line) || line < 1) {
    return { target: null, error: '行号须 >= 1' }
  }
  if (typeof opts.totalLines === 'number' && opts.totalLines > 0 && line > opts.totalLines) {
    return { target: null, error: `超出总行数 (${opts.totalLines})` }
  }

  if (lineColMatch[2] !== undefined) {
    if (lineColMatch[2] === '') {
      return { target: { type: 'line', line }, error: null }
    }
    const col = Number(lineColMatch[2])
    if (!Number.isSafeInteger(col) || col < 1) {
      return { target: null, error: '列号须 >= 1' }
    }
    return { target: { type: 'line', line, col }, error: null }
  }

  return { target: { type: 'line', line }, error: null }
}

export interface EditorGotoLineBarProps {
  open: boolean
  currentLine?: number
  currentCol?: number
  totalLines?: number
  allowPercent?: boolean
  onJump: (target: GotoLineTarget) => void
  onClose: () => void
  className?: string
}

/**
 * 轻量跳行悬浮条：支持 `行号`、`行号:列号` 与可选 `50%` 比例跳转。
 */
export function EditorGotoLineBar({
  open,
  currentLine,
  currentCol,
  totalLines,
  allowPercent = false,
  onJump,
  onClose,
  className
}: EditorGotoLineBarProps) {
  const [inputValue, setInputValue] = useState('')
  const inputRef = useRef<HTMLInputElement | null>(null)
  const wasOpenRef = useRef(false)

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      const initial =
        typeof currentLine === 'number' && currentLine >= 1
          ? typeof currentCol === 'number' && currentCol > 1
            ? `${currentLine}:${currentCol}`
            : String(currentLine)
          : ''
      setInputValue(initial)
      requestAnimationFrame(() => {
        const el = inputRef.current
        if (!el) return
        el.focus()
        el.select()
      })
    }
    wasOpenRef.current = open
  }, [open, currentLine, currentCol])

  const parsed = useMemo(
    () => parseGotoLineInput(inputValue, { totalLines, allowPercent }),
    [inputValue, totalLines, allowPercent]
  )

  const handleSubmit = () => {
    if (!parsed.target || parsed.error) return
    onJump(parsed.target)
    onClose()
  }

  if (!open) return null

  const hasError = Boolean(parsed.error)

  return (
    <div
      data-editor-find-bar="true"
      role="dialog"
      aria-label="跳转到行"
      onMouseDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return
        const mod = e.ctrlKey || e.metaKey
        if (mod && !e.altKey && !e.shiftKey && (isKeyMatch(e, 'KeyR', 'r') || (!e.metaKey && isKeyMatch(e, 'KeyH', 'h')))) {
          e.preventDefault()
          e.stopPropagation()
          return
        }
        if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          onClose()
        }
      }}
      className={cn(
        'arc-popover-anim absolute right-3 top-2 z-30 flex max-w-[calc(100%-24px)] flex-col gap-1 rounded-lg border border-line bg-surface-3 p-1.5 text-foreground shadow-[var(--shadow-popover)]',
        className
      )}
    >
      <div className="flex items-center gap-1.5">
        <Crosshair className="ml-0.5 size-3.5 shrink-0 text-muted-foreground" />
        <input
          ref={inputRef}
          type="text"
          value={inputValue}
          onChange={(e) => setInputValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (e.key === 'Enter') {
              e.preventDefault()
              e.stopPropagation()
              handleSubmit()
            }
          }}
          placeholder={allowPercent ? '行号[:列号] 或 50%' : '行号 或 行:列'}
          aria-label="输入目标行号"
          aria-invalid={hasError}
          spellCheck={false}
          className={cn(
            'selectable h-7 w-40 rounded-md border px-2 font-mono text-sm text-foreground outline-none transition-[border-color,background-color,box-shadow] placeholder:font-sans placeholder:text-subtle-foreground',
            hasError
              ? 'border-danger bg-[var(--status-danger-bg)] focus-visible:ring-2 focus-visible:ring-danger/25'
              : 'border-line bg-surface-2 hover:border-line-strong focus-visible:border-[var(--brand)] focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--brand)_25%,transparent)]'
          )}
        />
        {typeof totalLines === 'number' && totalLines > 0 && (
          <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
            / {totalLines}
          </span>
        )}
        <Button
          type="button"
          variant="secondary"
          size="xs"
          disabled={!parsed.target || hasError}
          title="跳转 (Enter)"
          onClick={handleSubmit}
          className="h-6 px-2 text-xs"
        >
          跳转
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          title="关闭 (Esc)"
          onClick={onClose}
        >
          <X className="size-3.5" />
        </Button>
      </div>

      {hasError && <span className="px-1 text-xs text-danger">{parsed.error}</span>}
    </div>
  )
}
