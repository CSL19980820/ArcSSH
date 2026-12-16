import { Fragment, memo, useMemo, useState, type ReactNode } from 'react'
import { Check, Copy, Terminal } from '@/components/icons'
import { useI18n } from '@/lib/i18n'
import { copyTextCrossPlatform } from '@/lib/platform'
import { cn } from '@/lib/utils'

interface AiMarkdownViewProps {
  text: string
  streaming?: boolean
  onInsertToTerminal?: (code: string) => void
  variant?: 'chat' | 'document'
  className?: string
}

interface MarkdownListItem {
  text: string
  indent: number
  task?: boolean
}

type Block =
  | { kind: 'code'; lang: string; content: string; closed: boolean }
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'hr' }
  | { kind: 'quote'; lines: string[] }
  | { kind: 'list'; ordered: boolean; items: MarkdownListItem[] }
  | { kind: 'table'; headers: string[]; rows: string[][] }
  | { kind: 'paragraph'; text: string }

const SHELL_LANGS = new Set([
  '',
  'sh',
  'bash',
  'zsh',
  'shell',
  'console',
  'shellsession',
  'fish',
  'powershell',
  'ps1',
  'pwsh',
  'cmd',
  'bat',
  'sql'
])

function countLeadingSpaces(line: string): number {
  let count = 0
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === ' ') count += 1
    else if (ch === '\t') count += 2
    else break
  }
  return count
}

function parseListItem(rawLine: string, ordered: boolean, rawBody: string): MarkdownListItem {
  const indent = Math.min(4, Math.floor(countLeadingSpaces(rawLine) / 2))
  if (!ordered) {
    const taskMatch = /^\[([ xX])\]\s+(.*)$/.exec(rawBody)
    if (taskMatch) {
      return {
        text: taskMatch[2],
        indent,
        task: taskMatch[1].toLowerCase() === 'x'
      }
    }
  }
  return { text: rawBody, indent }
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  return trimmed.split('|').map((cell) => cell.trim())
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed.includes('|')) return false
  const cells = splitTableRow(trimmed)
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c))
}

function parseBlocks(raw: string): Block[] {
  const normalized = raw.replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')
  const blocks: Block[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]
    const trimmed = line.trim()

    if (!trimmed) {
      i++
      continue
    }

    // Fenced code block (tolerates unclosed fence during streaming)
    const fenceMatch = /^(`{3,}|~{3,})\s*([^\s`~]*)\s*$/.exec(trimmed)
    if (fenceMatch) {
      const marker = fenceMatch[1]
      const fenceChar = marker[0]
      const fenceLen = marker.length
      const lang = (fenceMatch[2] || '').toLowerCase()
      const codeLines: string[] = []
      let closed = false
      i++
      while (i < lines.length) {
        const cur = lines[i].trim()
        if (
          cur.length >= fenceLen &&
          cur[0] === fenceChar &&
          new RegExp(`^\\${fenceChar}{${fenceLen},}$`).test(cur)
        ) {
          closed = true
          i++
          break
        }
        codeLines.push(lines[i])
        i++
      }
      blocks.push({ kind: 'code', lang, content: codeLines.join('\n'), closed })
      continue
    }

    // Horizontal rule
    if (/^(?:[-*_]\s*){3,}$/.test(trimmed)) {
      blocks.push({ kind: 'hr' })
      i++
      continue
    }

    // Heading
    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed)
    if (headingMatch) {
      blocks.push({ kind: 'heading', level: headingMatch[1].length, text: headingMatch[2].trim() })
      i++
      continue
    }

    // Blockquote
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = []
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''))
        i++
      }
      blocks.push({ kind: 'quote', lines: quoteLines })
      continue
    }

    // Markdown table
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(trimmed)
      i += 2
      const rows: string[][] = []
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        rows.push(splitTableRow(lines[i]))
        i++
      }
      blocks.push({ kind: 'table', headers, rows })
      continue
    }

    // Unordered or ordered list
    const ulMatch = /^[-*+]\s+(.+)$/.exec(trimmed)
    const olMatch = /^\d+[.)]\s+(.+)$/.exec(trimmed)
    if (ulMatch || olMatch) {
      const ordered = Boolean(olMatch)
      const items: MarkdownListItem[] = []
      while (i < lines.length) {
        const rawLine = lines[i]
        const cur = rawLine.trim()
        const m = ordered ? /^\d+[.)]\s+(.+)$/.exec(cur) : /^[-*+]\s+(.+)$/.exec(cur)
        if (!m) break
        items.push(parseListItem(rawLine, ordered, m[1]))
        i++
      }
      blocks.push({ kind: 'list', ordered, items })
      continue
    }

    // Paragraph (merge consecutive plain lines until structural token)
    const paraLines: string[] = [line]
    i++
    while (i < lines.length) {
      const next = lines[i].trim()
      if (
        !next ||
        /^(`{3,}|~{3,})/.test(next) ||
        /^#{1,6}\s+/.test(next) ||
        next.startsWith('>') ||
        /^[-*+]\s+/.test(next) ||
        /^\d+[.)]\s+/.test(next) ||
        /^(?:[-*_]\s*){3,}$/.test(next) ||
        (next.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
      ) {
        break
      }
      paraLines.push(lines[i])
      i++
    }
    blocks.push({ kind: 'paragraph', text: paraLines.join('\n') })
  }

  return blocks
}

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = []
  const tokenRe =
    /(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~|\*[^*\n]+\*|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\))/g
  let lastIdx = 0
  let match: RegExpExecArray | null
  let idx = 0

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIdx) {
      nodes.push(text.slice(lastIdx, match.index))
    }
    const token = match[0]
    const k = `${keyPrefix}-${idx++}`
    if (token.startsWith('`') && token.endsWith('`')) {
      nodes.push(
        <code
          key={k}
          className="rounded border border-line-subtle bg-hover px-1 py-0.5 font-mono text-[0.86em] text-info break-all"
        >
          {token.slice(1, -1)}
        </code>
      )
    } else if (
      (token.startsWith('**') && token.endsWith('**')) ||
      (token.startsWith('__') && token.endsWith('__'))
    ) {
      nodes.push(
        <strong key={k} className="font-semibold text-foreground">
          {token.slice(2, -2)}
        </strong>
      )
    } else if (token.startsWith('~~') && token.endsWith('~~')) {
      nodes.push(
        <del key={k} className="text-muted-foreground line-through">
          {token.slice(2, -2)}
        </del>
      )
    } else if (token.startsWith('*') && token.endsWith('*')) {
      nodes.push(
        <em key={k} className="italic">
          {token.slice(1, -1)}
        </em>
      )
    } else if (match[2] && match[3]) {
      nodes.push(
        <a
          key={k}
          href={match[3]}
          target="_blank"
          rel="noopener noreferrer"
          className="text-brand underline underline-offset-2 hover:opacity-85 break-all"
        >
          {match[2]}
        </a>
      )
    } else {
      nodes.push(token)
    }
    lastIdx = match.index + token.length
  }

  if (lastIdx < text.length) {
    nodes.push(text.slice(lastIdx))
  }
  return nodes
}

function highlightCodeLine(line: string, lang: string, lineIdx: number): ReactNode {
  if (line.length > 1500) {
    return <Fragment key={lineIdx}>{line}</Fragment>
  }
  const trimmed = line.trimStart()
  // Whole-line comments
  if (
    trimmed.startsWith('#') ||
    trimmed.startsWith('//') ||
    (lang === 'sql' && trimmed.startsWith('--'))
  ) {
    return (
      <span key={lineIdx} className="text-subtle-foreground italic">
        {line}
      </span>
    )
  }

  // Lightweight zero-dependency token highlighting for shell / config / JSON / YAML
  const tokenRe =
    /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|--?[A-Za-z0-9][A-Za-z0-9_-]*|\b(?:sudo|systemctl|journalctl|docker|kubectl|nginx|curl|wget|grep|awk|sed|find|tail|head|cat|ss|netstat|ps|df|free|ls|cd|chmod|chown|tar|gzip|git|npm|pnpm|go|python3?|SELECT|FROM|WHERE|JOIN|ORDER|GROUP|LIMIT|INSERT|UPDATE|DELETE|true|false|null)\b|\b\d+(?:\.\d+)?\b)/g

  const parts: ReactNode[] = []
  let last = 0
  let m: RegExpExecArray | null
  let k = 0
  while ((m = tokenRe.exec(line)) !== null) {
    if (m.index > last) {
      parts.push(line.slice(last, m.index))
    }
    const tok = m[0]
    let cls = 'text-foreground'
    if (tok.startsWith('"') || tok.startsWith("'")) {
      cls = 'text-success'
    } else if (tok.startsWith('$')) {
      cls = 'text-warning'
    } else if (tok.startsWith('-')) {
      cls = 'text-info'
    } else if (/^\d/.test(tok)) {
      cls = 'text-brand'
    } else {
      cls = 'font-medium text-brand'
    }
    parts.push(
      <span key={`${lineIdx}-${k++}`} className={cls}>
        {tok}
      </span>
    )
    last = m.index + tok.length
  }
  if (last < line.length) {
    parts.push(line.slice(last))
  }
  return <Fragment key={lineIdx}>{parts.length > 0 ? parts : line}</Fragment>
}

const CodeBlockCard = memo(function CodeBlockCard({
  lang,
  content,
  closed,
  onInsertToTerminal
}: {
  lang: string
  content: string
  closed: boolean
  onInsertToTerminal?: (code: string) => void
}) {
  const { t, isZh } = useI18n()
  const [copied, setCopied] = useState(false)
  const [inserted, setInserted] = useState(false)

  const canInsert = Boolean(onInsertToTerminal && content.trim() && (SHELL_LANGS.has(lang) || !lang))

  const handleCopy = async () => {
    const ok = await copyTextCrossPlatform(content)
    if (ok) {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1400)
    }
  }

  const handleInsert = () => {
    if (!onInsertToTerminal) return
    // Strip trailing newlines so commands are never auto-executed without user review.
    const safeCmd = content.replace(/[\r\n]+$/, '')
    if (!safeCmd.trim()) return
    onInsertToTerminal(safeCmd)
    setInserted(true)
    window.setTimeout(() => setInserted(false), 1400)
  }

  const lines = useMemo(() => content.split('\n'), [content])

  return (
    <div className="my-1.5 overflow-hidden rounded-md border border-line bg-terminal">
      <div className="flex h-7 items-center justify-between gap-2 border-b border-line-subtle bg-surface-1/80 px-2.5">
        <span
          className="min-w-0 truncate font-mono text-[11px] uppercase tracking-wide text-muted-foreground"
          title={lang || 'shell'}
        >
          {lang || 'shell'}
          {!closed && ' …'}
        </span>
        <div className="flex shrink-0 items-center gap-1">
          {canInsert && (
            <button
              type="button"
              onClick={handleInsert}
              title={
                isZh
                  ? '填入当前终端输入框（不自动按回车执行）'
                  : 'Insert into terminal (does not auto-execute)'
              }
              className="inline-flex h-5 items-center gap-1 rounded px-1.5 text-[11px] whitespace-nowrap text-muted-foreground transition-colors hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40"
            >
              {inserted ? (
                <>
                  <Check className="size-3 text-success" />
                  <span className="text-success">{isZh ? '已填入' : 'Inserted'}</span>
                </>
              ) : (
                <>
                  <Terminal className="size-3" />
                  <span>{isZh ? '填入终端' : t('ai.insertToTerminal')}</span>
                </>
              )}
            </button>
          )}
          <button
            type="button"
            onClick={() => void handleCopy()}
            title={t('common.copy')}
            className="inline-flex h-5 items-center gap-1 rounded px-1.5 text-[11px] whitespace-nowrap text-muted-foreground transition-colors hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40"
          >
            {copied ? (
              <>
                <Check className="size-3 text-success" />
                <span className="text-success">{t('common.copied')}</span>
              </>
            ) : (
              <>
                <Copy className="size-3" />
                <span>{t('common.copy')}</span>
              </>
            )}
          </button>
        </div>
      </div>
      <pre className="selectable max-h-72 overflow-auto p-2.5 font-mono text-xs leading-relaxed text-foreground">
        <code>
          {lines.map((ln, idx) => (
            <Fragment key={idx}>
              {highlightCodeLine(ln, lang, idx)}
              {idx < lines.length - 1 ? '\n' : null}
            </Fragment>
          ))}
        </code>
      </pre>
    </div>
  )
})

function sameBlock(a: Block, b: Block): boolean {
  if (a.kind !== b.kind) return false
  switch (a.kind) {
    case 'hr':
      return true
    case 'paragraph':
      return a.text === (b as typeof a).text
    case 'heading': {
      const ob = b as typeof a
      return a.level === ob.level && a.text === ob.text
    }
    case 'code': {
      const ob = b as typeof a
      return a.lang === ob.lang && a.closed === ob.closed && a.content === ob.content
    }
    case 'quote': {
      const ob = b as typeof a
      if (a.lines.length !== ob.lines.length) return false
      for (let i = 0; i < a.lines.length; i++) {
        if (a.lines[i] !== ob.lines[i]) return false
      }
      return true
    }
    case 'list': {
      const ob = b as typeof a
      if (a.ordered !== ob.ordered || a.items.length !== ob.items.length) return false
      for (let i = 0; i < a.items.length; i++) {
        const ai = a.items[i]
        const bi = ob.items[i]
        if (ai.text !== bi.text || ai.indent !== bi.indent || ai.task !== bi.task) return false
      }
      return true
    }
    case 'table': {
      const ob = b as typeof a
      if (a.headers.length !== ob.headers.length || a.rows.length !== ob.rows.length) return false
      for (let i = 0; i < a.headers.length; i++) {
        if (a.headers[i] !== ob.headers[i]) return false
      }
      for (let r = 0; r < a.rows.length; r++) {
        const ar = a.rows[r]
        const br = ob.rows[r]
        if (ar.length !== br.length) return false
        for (let c = 0; c < ar.length; c++) {
          if (ar[c] !== br[c]) return false
        }
      }
      return true
    }
  }
}

interface MarkdownBlockItemProps {
  block: Block
  idx: number
  isDoc: boolean
  streaming: boolean
  onInsertToTerminal?: (code: string) => void
}

const MarkdownBlockItem = memo(
  function MarkdownBlockItem({
    block,
    idx,
    isDoc,
    streaming,
    onInsertToTerminal
  }: MarkdownBlockItemProps) {
    switch (block.kind) {
      case 'code':
        return (
          <CodeBlockCard
            lang={block.lang}
            content={block.content}
            closed={block.closed || !streaming}
            onInsertToTerminal={onInsertToTerminal}
          />
        )
      case 'heading': {
        const cls = isDoc
          ? block.level === 1
            ? 'mt-1 mb-3 border-b border-line-subtle pb-2 text-lg font-semibold tracking-[-0.01em] text-foreground'
            : block.level === 2
              ? 'mt-5 mb-2 text-base font-semibold text-foreground'
              : block.level === 3
                ? 'mt-4 mb-1.5 text-sm font-semibold text-foreground'
                : 'mt-3 mb-1 text-sm font-medium text-foreground/90'
          : block.level === 1
            ? 'mt-2 text-base font-semibold text-foreground'
            : block.level === 2
              ? 'mt-2 text-sm font-semibold text-foreground'
              : 'mt-1.5 text-sm font-medium text-foreground'
        return <div className={cls}>{renderInline(block.text, `h-${idx}`)}</div>
      }
      case 'hr':
        return <hr className={cn('border-line-subtle', isDoc ? 'my-3' : 'my-2')} />
      case 'quote':
        return (
          <blockquote
            className={cn(
              'space-y-1 rounded-r border-l-2 border-brand/60 bg-surface-1/60 pl-2.5 text-xs text-muted-foreground',
              isDoc ? 'my-2.5 py-1.5' : 'py-1'
            )}
          >
            {block.lines.map((ln, li) => (
              <p key={li}>{renderInline(ln, `q-${idx}-${li}`)}</p>
            ))}
          </blockquote>
        )
      case 'list': {
        const Tag = block.ordered ? 'ol' : 'ul'
        return (
          <Tag
            className={cn(
              isDoc ? 'space-y-1.5 pl-5' : 'space-y-1 pl-5',
              block.ordered ? 'list-decimal' : 'list-disc'
            )}
          >
            {block.items.map((item, ii) => {
              const isTask = item.task !== undefined
              return (
                <li
                  key={ii}
                  style={item.indent > 0 ? { marginLeft: `${item.indent * 16}px` } : undefined}
                  className={cn(
                    'leading-relaxed',
                    isTask && 'flex list-none items-start gap-2 -ml-5'
                  )}
                >
                  {isTask && (
                    <span
                      aria-hidden="true"
                      className={cn(
                        'mt-1 inline-flex size-3.5 shrink-0 items-center justify-center rounded-xs border',
                        item.task
                          ? 'border-success/70 bg-[var(--status-success-bg)] text-success'
                          : 'border-line-strong bg-surface-1'
                      )}
                    >
                      {item.task && <Check className="size-2.5" />}
                    </span>
                  )}
                  <span className={cn(isTask && 'min-w-0 flex-1')}>
                    {renderInline(item.text, `l-${idx}-${ii}`)}
                  </span>
                </li>
              )
            })}
          </Tag>
        )
      }
      case 'table':
        return (
          <div
            className={cn(
              'overflow-x-auto rounded-md border border-line-subtle',
              isDoc ? 'my-2.5' : 'my-1.5'
            )}
          >
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-line-subtle bg-surface-1">
                  {block.headers.map((h, hi) => (
                    <th
                      key={hi}
                      className="px-2 py-1.5 text-center font-semibold text-foreground whitespace-nowrap"
                    >
                      {renderInline(h, `th-${idx}-${hi}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-line-subtle/70">
                {block.rows.map((row, ri) => (
                  <tr key={ri} className="hover:bg-hover/40">
                    {block.headers.map((_, ci) => (
                      <td
                        key={ci}
                        className="min-w-16 px-2 py-1 align-top text-foreground break-words"
                      >
                        {renderInline(row[ci] ?? '', `td-${idx}-${ri}-${ci}`)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      case 'paragraph':
        return <p className="whitespace-pre-wrap">{renderInline(block.text, `p-${idx}`)}</p>
    }
  },
  (prev, next) =>
    prev.idx === next.idx &&
    prev.isDoc === next.isDoc &&
    prev.streaming === next.streaming &&
    prev.onInsertToTerminal === next.onInsertToTerminal &&
    sameBlock(prev.block, next.block)
)

export const AiMarkdownView = memo(function AiMarkdownView({
  text,
  streaming = false,
  onInsertToTerminal,
  variant = 'chat',
  className
}: AiMarkdownViewProps) {
  const blocks = useMemo(() => parseBlocks(text), [text])
  const isDoc = variant === 'document'

  if (!text) return null

  return (
    <div
      className={cn(
        'selectable text-sm text-foreground break-words',
        isDoc ? 'space-y-3 leading-7' : 'space-y-2 leading-relaxed',
        className
      )}
    >
      {blocks.map((block, idx) => (
        <MarkdownBlockItem
          key={idx}
          block={block}
          idx={idx}
          isDoc={isDoc}
          streaming={streaming && idx === blocks.length - 1}
          onInsertToTerminal={onInsertToTerminal}
        />
      ))}
    </div>
  )
})
