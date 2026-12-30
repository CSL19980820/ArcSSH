import { afterEach, describe, expect, it, vi } from 'vitest'
import { getDirtyEditorFiles, registerEditorSaver, saveAllDirtyEditors, useUiStore } from '@/stores/uiStore'

const state = useUiStore.getState
const files = ['/a/setup.txt', '/b/setup.txt', '/c/setup.txt', '/d/setup.txt', '/e/setup.txt']
function openAll(sessionId: string) {
  for (const path of files) state().openFileEditor(sessionId, path, 'setup.txt', { mode: 'split' })
}

const cleanup: Array<() => void> = []

afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose()
  useUiStore.setState(useUiStore.getInitialState(), true)
})

describe('关闭会话与退出前保存文件', () => {
  it('只在弹窗中修改也能识别，保存失败保留原草稿，重试只写对应会话', async () => {
    state().openFileEditor('one', files[0], 'setup.txt', { mode: 'modal' })
    let dirty = true
    const save = vi.fn(async () => { dirty = false; return true }).mockResolvedValueOnce(false)
    cleanup.push(registerEditorSaver('one', files[0], save, () => dirty, true))
    expect(getDirtyEditorFiles(['two'])).toEqual([])
    expect(getDirtyEditorFiles()).toMatchObject([{ sessionId: 'one', remotePath: files[0] }])
    expect(await saveAllDirtyEditors(['one'])).toBe(false)
    expect(getDirtyEditorFiles()).toHaveLength(1)
    expect(await saveAllDirtyEditors()).toBe(true)
    expect(save).toHaveBeenCalledTimes(2)
    expect(getDirtyEditorFiles()).toEqual([])
  })

  it('同路径弹窗关闭不注销原编辑区，原文件再修改后仍可保存并关闭', async () => {
    openAll('one')
    let dirty = false
    const inline = vi.fn(async () => { dirty = false; return true })
    cleanup.push(registerEditorSaver('one', files[0], inline, () => dirty))
    state().openFileEditorInModal('one', files[0])
    const modal = vi.fn(async () => true)
    const dispose = registerEditorSaver('one', files[0], modal, () => false, true)
    state().closeFileEditor()
    dispose()
    dirty = true
    state().setEditorTabMeta('one', files[0], { dirty: true })
    expect(await saveAllDirtyEditors(['one'])).toBe(true)
    expect(inline).toHaveBeenCalledTimes(1)
    expect(modal).not.toHaveBeenCalled()
  })

  it('首个改动尚未显示到标签时，下一次预览和关闭检查都保留草稿', () => {
    state().openFileEditor('one', files[0], undefined, { mode: 'split', preview: true })
    cleanup.push(registerEditorSaver('one', files[0], async () => false, () => true))
    state().openFileEditor('one', files[1], undefined, { mode: 'split', preview: true })
    expect(state().editorBySession.one.tabs.map((tab) => tab.remotePath)).toEqual(files.slice(0, 2))
    expect(getDirtyEditorFiles()).toMatchObject([{ remotePath: files[0] }])
  })

  it('保存最后一个文件期间，已保存文件又被修改时不能继续退出', async () => {
    openAll('one')
    let first = true
    let second = true
    for (const path of files.slice(0, 2)) state().setEditorTabMeta('one', path, { dirty: true })
    cleanup.push(registerEditorSaver('one', files[0], async () => {
      first = false
      return true
    }, () => first))
    cleanup.push(registerEditorSaver('one', files[1], async () => {
      first = true
      second = false
      return true
    }, () => second))
    expect(await saveAllDirtyEditors()).toBe(false)
    expect(getDirtyEditorFiles()).toMatchObject([{ remotePath: files[0] }])
  })

  it('等待前一个文件写入时，不能把旧保存请求交给同路径新打开的编辑器', async () => {
    openAll('one')
    let finish!: (ok: boolean) => void
    let firstDirty = true
    cleanup.push(registerEditorSaver('one', files[0], () => new Promise<boolean>((resolve) => {
      finish = resolve
    }), () => firstDirty))
    const dispose = registerEditorSaver('one', files[1], async () => true, () => true)
    const pending = saveAllDirtyEditors(['one'])
    dispose()
    state().closeEditorTabs('one', new Set([files[1]]))
    state().openFileEditor('one', files[1], undefined, { mode: 'split' })
    const replacement = vi.fn(async () => true)
    cleanup.push(registerEditorSaver('one', files[1], replacement, () => true))
    firstDirty = false
    finish(true)
    expect(await pending).toBe(false)
    expect(replacement).not.toHaveBeenCalled()
  })

  it('只清理实际关闭会话的弹窗，其他会话关闭不影响当前草稿', () => {
    state().openFileEditorInModal('two', files[0])
    cleanup.push(registerEditorSaver('two', files[0], async () => true, () => true, true))
    state().clearSessionEditors('one')
    expect(getDirtyEditorFiles()).toMatchObject([{ sessionId: 'two' }])
    state().clearSessionsEditors(['two', 'three'])
    expect(state().fileEditorTarget).toBeNull()
    expect(getDirtyEditorFiles()).toEqual([])
  })
})

describe('关闭多个编辑器文件', () => {
  it('相同文件名按路径识别，另一会话中打开的文件和草稿不变', () => {
    openAll('one')
    openAll('two')
    state().setEditorTabMeta('one', files[2], { dirty: true })
    state().setEditorTabMeta('two', files[4], { dirty: true })
    const other = state().editorBySession.two
    state().setActiveEditorTab('one', files[2])
    state().closeEditorTabs('one', new Set([files[0], files[1], files[3], files[4]]))
    expect(state().editorBySession.two).toBe(other)
    expect(state().editorBySession.one).toMatchObject({
      activePath: files[2], open: true, tabs: [{ remotePath: files[2], dirty: true }]
    })
    expect(getDirtyEditorFiles().map((file) => file.remotePath)).toEqual([files[2], files[4]])
  })

  it('关闭选中项时选择右侧第一个保留项，右侧为空则选最近的左侧文件', () => {
    openAll('one')
    state().setActiveEditorTab('one', files[1])
    state().closeEditorTabs('one', new Set([files[1], files[2]]))
    expect(state().editorBySession.one.activePath).toBe(files[3])
    state().closeEditorTabs('one', new Set([files[3], files[4]]))
    expect(state().editorBySession.one.activePath).toBe(files[0])
    state().closeEditorTabs('one', new Set([files[0]]))
    expect(state().editorBySession.one).toMatchObject({ activePath: null, tabs: [], open: false, maximized: false })
  })
})
