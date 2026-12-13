import { useMemo, useRef, useState } from 'react'
import { Check, ChevronDown, RotateCcw, X } from '@/components/icons'
import { MONO_FONT_PRESETS } from '@/lib/themes'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'

const COMMON_MONO_FONTS = [
  'JetBrains Mono',
  'Cascadia Mono',
  'Cascadia Code',
  'Fira Code',
  'Sarasa Mono SC',
  'SF Mono',
  'Menlo',
  'Monaco',
  'Consolas',
  'Ubuntu Mono',
  'DejaVu Sans Mono',
  'Courier New',
  'monospace'
] as const

const GENERIC_FAMILIES = new Set([
  'monospace',
  'sans-serif',
  'serif',
  'system-ui',
  'ui-monospace'
])

/**
 * 将 CSS font-family 字符串拆分为字体名数组（去除首尾引号并去重）
 */
export function parseFontStack(raw: string): string[] {
  const result: string[] = []
  const seen = new Set<string>()
  for (const part of (raw || '').split(',')) {
    const cleaned = part.trim().replace(/^['"]+|['"]+$/g, '').trim()
    if (!cleaned) continue
    const key = cleaned.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    result.push(cleaned)
  }
  return result.length > 0 ? result : ['Consolas', 'Cascadia Mono', 'monospace']
}

/**
 * 将字体名数组序列化为标准 CSS font-family 字符串
 */
export function formatFontStack(fonts: string[]): string {
  const list = fonts.length > 0 ? fonts : ['monospace']
  return list
    .map((name) => {
      const trimmed = name.trim()
      if (!trimmed) return ''
      if (GENERIC_FAMILIES.has(trimmed.toLowerCase()) || /^[A-Za-z0-9-]+$/.test(trimmed)) {
        return trimmed
      }
      return `'${trimmed.replace(/'/g, '')}'`
    })
    .filter(Boolean)
    .join(', ')
}

interface TerminalFontStackInputProps {
  value: string
  onChange: (nextFontFamily: string) => void
  className?: string
}

/**
 * 标签式多字体回退栈输入框：支持点击删标签、输入回车添加、下拉快选常用等宽字体与预设方案
 */
export function TerminalFontStackInput({
  value,
  onChange,
  className
}: TerminalFontStackInputProps) {
  const fonts = useMemo(() => parseFontStack(value), [value])
  const [inputVal, setInputVal] = useState('')
  const inputRef = useRef<HTMLInputElement | null>(null)

  const commitFonts = (nextList: string[]) => {
    const cleaned: string[] = []
    const seen = new Set<string>()
    for (const item of nextList) {
      const name = item.trim().replace(/^['"]+|['"]+$/g, '').trim()
      if (!name) continue
      const key = name.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      cleaned.push(name)
    }
    onChange(formatFontStack(cleaned.length > 0 ? cleaned : ['monospace']))
  }

  const addFont = (raw: string) => {
    const parts = raw
      .split(',')
      .map((s) => s.trim().replace(/^['"]+|['"]+$/g, '').trim())
      .filter(Boolean)
    if (parts.length === 0) return
    commitFonts([...fonts, ...parts])
    setInputVal('')
  }

  const removeFont = (target: string) => {
    const next = fonts.filter((f) => f.toLowerCase() !== target.toLowerCase())
    commitFonts(next)
  }

  const hasFont = (name: string) =>
    fonts.some((f) => f.toLowerCase() === name.toLowerCase())

  return (
    <div
      className={cn(
        'flex min-h-9 w-full items-center gap-1.5 rounded-md border border-line bg-[var(--control-bg)] py-1 pr-1 pl-2 transition-[border-color,box-shadow] duration-150 focus-within:border-brand focus-within:ring-2 focus-within:ring-brand/25',
        className
      )}
      onClick={() => inputRef.current?.focus()}
    >
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
        {fonts.map((font) => (
          <span
            key={font}
            className="inline-flex h-6 max-w-full items-center gap-1 rounded-sm bg-selected px-2 font-mono text-sm text-foreground"
          >
            <span className="truncate">{font}</span>
            <button
              type="button"
              aria-label={`移除字体 ${font}`}
              onClick={(e) => {
                e.stopPropagation()
                removeFont(font)
              }}
              className="inline-flex size-3.5 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-hover hover:text-foreground"
            >
              <X className="size-3" />
            </button>
          </span>
        ))}
        <input
          ref={inputRef}
          type="text"
          value={inputVal}
          onChange={(e) => setInputVal(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ',') {
              if (inputVal.trim()) {
                e.preventDefault()
                addFont(inputVal)
              }
            } else if (e.key === 'Backspace' && !inputVal && fonts.length > 1) {
              e.preventDefault()
              commitFonts(fonts.slice(0, -1))
            }
          }}
          onBlur={() => {
            if (inputVal.trim()) addFont(inputVal)
          }}
          placeholder={fonts.length === 0 ? '输入字体名后回车' : '添加字体...'}
          className="h-6 min-w-24 flex-1 bg-transparent px-1 font-mono text-sm text-foreground outline-none placeholder:text-subtle-foreground"
        />
      </div>

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="选择常用字体或预设"
            title="选择常用字体或预设"
            onClick={(e) => e.stopPropagation()}
          >
            <ChevronDown className="size-3.5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-60">
          <DropdownMenuLabel className="text-xs text-subtle-foreground">
            追加常用等宽字体
          </DropdownMenuLabel>
          <div className="max-h-48 overflow-y-auto">
            {COMMON_MONO_FONTS.map((name) => {
              const selected = hasFont(name)
              return (
                <DropdownMenuItem
                  key={name}
                  onSelect={(e) => {
                    e.preventDefault()
                    if (selected) removeFont(name)
                    else addFont(name)
                  }}
                  className="flex items-center justify-between gap-2 font-mono text-sm"
                >
                  <span className="truncate">{name}</span>
                  {selected && <Check className="size-3.5 shrink-0 text-brand" />}
                </DropdownMenuItem>
              )
            })}
          </div>
          <DropdownMenuSeparator />
          <DropdownMenuLabel className="text-xs text-subtle-foreground">
            应用推荐字体栈
          </DropdownMenuLabel>
          {MONO_FONT_PRESETS.map((preset) => (
            <DropdownMenuItem
              key={preset.label}
              onSelect={() => onChange(preset.value)}
              className="text-sm"
            >
              <span className="truncate">{preset.label}</span>
            </DropdownMenuItem>
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuItem
            onSelect={() => onChange(MONO_FONT_PRESETS[0].value)}
            className="gap-1.5 text-sm text-muted-foreground"
          >
            <RotateCcw className="size-3.5" />
            <span>恢复默认字体栈</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}
