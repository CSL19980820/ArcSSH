import {
  createContext, lazy, memo, Suspense, useContext, useLayoutEffect, useRef, useState,
  type Dispatch, type ReactNode, type SetStateAction
} from 'react'
import { createPortal } from 'react-dom'
import { useUiStore } from '@/stores/uiStore'
import type { InlineFileEditorPaneProps } from './InlineFileEditorPane'

const Editor = lazy(() => import('./InlineFileEditorPane'))

type Slot = InlineFileEditorPaneProps & { target: HTMLDivElement }
type Slots = Record<string, Slot>
const EditorSlots = createContext<Dispatch<SetStateAction<Slots>> | null>(null)

export function EditorSlot({
  sessionId, shellId, headerPrefix, maximized, visible, onPaneFocus
}: InlineFileEditorPaneProps & { visible: boolean; onPaneFocus?: () => void }) {
  const setSlots = useContext(EditorSlots)!
  const ref = useRef<HTMLDivElement>(null)
  // Portal 的 React 事件不会冒泡到原分屏，保留点按编辑区切换当前窗格的行为。
  useLayoutEffect(() => {
    if (!onPaneFocus) return
    const target = ref.current!
    target.addEventListener('mousedown', onPaneFocus)
    return () => target.removeEventListener('mousedown', onPaneFocus)
  }, [onPaneFocus])
  useLayoutEffect(() => {
    if (!visible) return
    const target = ref.current!
    setSlots((prev) => ({ ...prev, [sessionId]: { target, sessionId, shellId, headerPrefix, maximized } }))
    return () => {
      setSlots((prev) => {
        if (prev[sessionId]?.target !== target) return prev
        const next = { ...prev }
        delete next[sessionId]
        return next
      })
    }
  }, [setSlots, visible, sessionId, shellId, headerPrefix, maximized])
  return <div ref={ref} className="h-full w-full" />
}

// 切换布局时只移动容器。文档、撤销记录和正在等待回执的保存请求都跟随会话。
const SessionEditor = memo(function SessionEditor({ sessionId, slot }: { sessionId: string; slot?: Slot }) {
  const [host] = useState(() => {
    const el = document.createElement('div')
    el.className = 'h-full w-full'
    return el
  })
  const target = slot?.target
  useLayoutEffect(() => {
    if (!target) return
    target.appendChild(host)
    return () => host.remove()
  }, [host, target])

  return createPortal(
    <Suspense fallback={null}>
      <Editor
        sessionId={sessionId}
        shellId={slot?.shellId}
        headerPrefix={slot?.headerPrefix}
        maximized={slot?.maximized}
        visible={Boolean(target)}
      />
    </Suspense>,
    host
  )
})

export function EditorPortalHost({ children }: { children: ReactNode }) {
  const [slots, setSlots] = useState<Slots>({})
  const editors = useUiStore((s) => s.editorBySession)
  return (
    <EditorSlots.Provider value={setSlots}>
      {children}
      {Object.keys(editors).map((id) => editors[id].tabs.length > 0 && (
        <SessionEditor key={id} sessionId={id} slot={slots[id]} />
      ))}
    </EditorSlots.Provider>
  )
}
