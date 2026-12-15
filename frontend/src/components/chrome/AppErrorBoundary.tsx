import { Component, type ErrorInfo, type ReactNode } from 'react'
import { AlertTriangle, Minus, RefreshCw, Square, Terminal, X } from '@/components/icons'
import {
  backendApi,
  isWailsRuntime,
  quitApp,
  windowMinimise,
  windowToggleMaximise
} from '@/api/backend'
import { isLinux, isMacOS } from '@/lib/platform'
import { Button } from '@/components/ui/button'

interface Props {
  children: ReactNode
}

interface State {
  error: Error | null
}

function requestImmediateQuit(): void {
  if (isWailsRuntime()) {
    void backendApi.forceQuit().catch(() => quitApp())
  } else {
    quitApp()
  }
}

/**
 * 顶层防白屏兜底边界：
 * 无边框桌面窗口下即使任意子组件抛出极端渲染异常，也始终保留可拖动标题栏与原生关窗按钮，
 * 彻底杜绝整棵 #root 卸载后退化为无法关闭的纯白空壳窗口。
 */
export class AppErrorBoundary extends Component<Props, State> {
  state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[ArcSSH UI Crash]', error, info.componentStack)
  }

  private handleReset = (): void => {
    this.setState({ error: null })
  }

  private handleReload = (): void => {
    window.location.reload()
  }

  render(): ReactNode {
    const { error } = this.state
    if (!error) return this.props.children

    const showWinButtons = !isMacOS() && !isLinux()

    return (
      <div className="flex h-full w-full flex-col bg-surface-2 text-foreground select-none">
        <header className="arc-window-drag flex h-10 shrink-0 items-center justify-between border-b border-line-subtle bg-surface-1 pl-3">
          <div className="arc-window-no-drag flex items-center gap-2 text-base font-semibold text-foreground">
            <Terminal className="size-4 shrink-0" />
            <span>ArcSSH</span>
          </div>

          {showWinButtons && (
            <div className="arc-window-no-drag flex items-center border-l border-line-subtle">
              <button
                type="button"
                onClick={() => windowMinimise()}
                title="最小化"
                aria-label="最小化"
                className="inline-flex h-10 w-[46px] items-center justify-center text-muted-foreground hover:bg-hover hover:text-foreground"
              >
                <Minus className="size-3.5" />
              </button>
              <button
                type="button"
                onClick={() => windowToggleMaximise()}
                title="最大化 / 还原"
                aria-label="最大化 / 还原"
                className="inline-flex h-10 w-[46px] items-center justify-center text-muted-foreground hover:bg-hover hover:text-foreground"
              >
                <Square className="size-3" />
              </button>
              <button
                type="button"
                onClick={requestImmediateQuit}
                title="关闭"
                aria-label="关闭"
                className="inline-flex h-10 w-[46px] items-center justify-center text-muted-foreground hover:bg-[#C42B1C] hover:text-white"
              >
                <X className="size-3.5" />
              </button>
            </div>
          )}
        </header>

        <div className="flex flex-1 items-center justify-center p-4">
          <div className="w-full max-w-md space-y-4 rounded-xl border border-line bg-surface-3 p-5 shadow-[var(--shadow-card)]">
            <div className="flex items-center gap-2.5">
              <AlertTriangle className="size-4 shrink-0 text-warning" />
              <h2 className="text-md font-semibold text-foreground">界面发生异常</h2>
            </div>

            <div className="max-h-28 overflow-y-auto rounded-md bg-surface-2 px-3 py-2 font-mono text-xs text-muted-foreground selectable">
              {error.message || String(error)}
            </div>

            <div className="flex items-center justify-end gap-2 pt-1">
              <Button variant="secondary" size="lg" onClick={requestImmediateQuit}>
                退出应用
              </Button>
              <Button variant="secondary" size="lg" onClick={this.handleReset}>
                尝试恢复
              </Button>
              <Button variant="default" size="lg" onClick={this.handleReload}>
                <RefreshCw className="size-3.5" />
                <span>重新加载界面</span>
              </Button>
            </div>
          </div>
        </div>
      </div>
    )
  }
}
