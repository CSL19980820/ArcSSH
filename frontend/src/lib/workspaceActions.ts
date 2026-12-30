import { useCallback, useState } from 'react'
import { toast } from 'sonner'
import { resolveLocale } from '@/lib/i18n'
import { useHostsStore } from '@/stores/hostsStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { getDirtyEditorFiles, useUiStore, type DirtyEditorFile } from '@/stores/uiStore'

export const REOPEN_CLOSED_TAB_SHORTCUT = 'Mod+Shift+T'

export async function reopenClosedTab() {
  const sessions = useSessionsStore.getState()
  const latest = sessions.closedTabsStack[0]
  if (!latest) return
  try {
    const restored = await sessions.reopenLastClosedTab()
    if (!restored) return
    useUiStore.getState().setActiveView('session')
    // 部分成功时，原记录只保留未打开的窗格。恢复期间用户还可能关闭其他标签。
    if (useSessionsStore.getState().closedTabsStack.some((item) => item.id === latest.id)) {
      const isZh = resolveLocale(useHostsStore.getState().prefs.language) === 'zh-CN'
      toast.warning(
        isZh
          ? '部分窗格未恢复，再次恢复可重试'
          : 'Some panes could not open. Reopen the closed tab again to retry.',
        { id: latest.id }
      )
    }
  } catch (err) {
    toast.error(err instanceof Error ? err.message : String(err), { id: latest.id })
  }
}

interface PendingCloseAction {
  title: string
  sessionIds: string[]
  dirtyFiles: DirtyEditorFile[]
  execute: () => Promise<void>
}

export function useWorkspaceClose() {
  const [pendingClose, setPendingClose] = useState<PendingCloseAction | null>(null)
  const runWithDirtyCheck = useCallback(
    async (title: string, sessionIds: string[], close: () => Promise<void>) => {
      // 空列表表示没有会话会被销毁，传给 getDirtyEditorFiles 则会查询全部会话。
      const dirtyFiles = sessionIds.length ? getDirtyEditorFiles(sessionIds) : []
      const execute = async () => {
        try {
          await close()
        } catch (err) {
          toast.error(err instanceof Error ? err.message : String(err))
        }
      }
      if (dirtyFiles.length) setPendingClose({ title, sessionIds, dirtyFiles, execute })
      else await execute()
    },
    []
  )
  return { pendingClose, setPendingClose, runWithDirtyCheck }
}
