import { describe, expect, it } from 'vitest'
import { buildShellThemeSelectionPatch, resolveEffectiveShellTheme } from '@/lib/themes'
import { computeDialogTranslate } from '@/lib/useDraggableDialog'
import dragSrc from '@/lib/useDraggableDialog.ts?raw'
import dialogSrc from '@/components/ui/dialog.tsx?raw'
import alertSrc from '@/components/ui/alert-dialog.tsx?raw'

describe('theme mode & shell theme selection', () => {
  it('switches immediately out of system mode when clicking opposite polarity theme', () => {
    const prefs = {
      theme: 'paper-light',
      themeMode: 'system' as const,
      darkTheme: 'obsidian',
      lightTheme: 'paper-light',
      eyeCareTheme: 'eye-care-green'
    }

    const patch = buildShellThemeSelectionPatch(
      prefs,
      { id: 'obsidian', mode: 'dark' },
      'light'
    )

    expect(patch).toEqual({
      theme: 'obsidian',
      themeMode: 'dark',
      darkTheme: 'obsidian'
    })
  })

  it('keeps system mode when clicking a theme matching current system polarity', () => {
    const prefs = {
      theme: 'paper-light',
      themeMode: 'system' as const,
      darkTheme: 'obsidian',
      lightTheme: 'paper-light',
      eyeCareTheme: 'eye-care-green'
    }

    const patch = buildShellThemeSelectionPatch(
      prefs,
      { id: 'github-light', mode: 'light' },
      'light'
    )

    expect(patch).toEqual({
      theme: 'github-light',
      themeMode: 'system',
      lightTheme: 'github-light'
    })
  })

  it('switches from system dark to explicit light mode when clicking a light theme', () => {
    const prefs = {
      theme: 'obsidian',
      themeMode: 'system' as const,
      darkTheme: 'obsidian',
      lightTheme: 'paper-light',
      eyeCareTheme: 'eye-care-green'
    }

    const patch = buildShellThemeSelectionPatch(
      prefs,
      { id: 'paper-light', mode: 'light' },
      'dark'
    )

    expect(patch).toEqual({
      theme: 'paper-light',
      themeMode: 'light',
      lightTheme: 'paper-light'
    })
  })

  it('activates eye-care mode and slot when selecting an eye-care theme', () => {
    const prefs = {
      theme: 'paper-light',
      themeMode: 'system' as const,
      darkTheme: 'obsidian',
      lightTheme: 'paper-light',
      eyeCareTheme: 'eye-care-green'
    }

    const patch = buildShellThemeSelectionPatch(
      prefs,
      { id: 'eye-care-warm', mode: 'light', eyeCare: true },
      'light'
    )

    expect(patch).toEqual({
      theme: 'eye-care-warm',
      themeMode: 'eye-care',
      eyeCareTheme: 'eye-care-warm'
    })
  })

  it('resolves shell theme according to explicit systemModeOverride', () => {
    const prefs = {
      theme: 'paper-light',
      themeMode: 'system' as const,
      darkTheme: 'tokyo-night',
      lightTheme: 'paper-light'
    }

    expect(resolveEffectiveShellTheme(prefs, 'dark').id).toBe('tokyo-night')
    expect(resolveEffectiveShellTheme(prefs, 'light').id).toBe('paper-light')
  })
})

describe('dialog top positioning & drag handling', () => {
  it('computes translate offsets cleanly for top and center anchors', () => {
    expect(computeDialogTranslate({ x: 0, y: 0 }, true)).toBeUndefined()
    expect(computeDialogTranslate({ x: 0, y: 0 }, false)).toBeUndefined()
    expect(computeDialogTranslate({ x: 24, y: 16 }, true)).toBe('calc(-50% + 24px) 16px')
    expect(computeDialogTranslate({ x: -12, y: 30 }, false)).toBe(
      'calc(-50% + -12px) calc(-50% + 30px)'
    )
  })

  it('does not block Radix DismissableLayer with capture-phase preventDefault', () => {
    expect(dragSrc).not.toContain('e.preventDefault()')
    expect(dragSrc).not.toContain('onPointerDownCapture')
    expect(dragSrc).toContain('onPointerDown')
  })

  it('anchors both DialogContent and AlertDialogContent at top-[5%] by default', () => {
    expect(dialogSrc).toContain('placement = "top"')
    expect(dialogSrc).toContain('top-[5%] translate-y-0')
    expect(dialogSrc).not.toContain('onPointerDownCapture')

    expect(alertSrc).toContain('placement = "top"')
    expect(alertSrc).toContain('top-[5%] translate-y-0')
    expect(alertSrc).not.toContain('onPointerDownCapture')
  })
})
