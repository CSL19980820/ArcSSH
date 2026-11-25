import { create } from 'zustand'

export type SettingsTab = 'appearance' | 'terminal' | 'mcp' | 'pi'

interface UiState {
  editModalOpen: boolean
  editingHostId: string | null
  editingDefaultGroupId: string
  settingsModalOpen: boolean
  settingsTab: SettingsTab
  piDrawerOpen: boolean
  commandPaletteOpen: boolean
  openNewHostModal: (defaultGroupId?: string) => void
  openEditHostModal: (hostId: string) => void
  closeEditHostModal: () => void
  setSettingsModalOpen: (open: boolean) => void
  openSettingsModal: (tab?: SettingsTab) => void
  setSettingsTab: (tab: SettingsTab) => void
  setPiDrawerOpen: (open: boolean) => void
  setCommandPaletteOpen: (open: boolean) => void
}

export const useUiStore = create<UiState>((set) => ({
  editModalOpen: false,
  editingHostId: null,
  editingDefaultGroupId: '',
  settingsModalOpen: false,
  settingsTab: 'appearance',
  piDrawerOpen: false,
  commandPaletteOpen: false,

  openNewHostModal: (defaultGroupId = '') =>
    set({ editModalOpen: true, editingHostId: null, editingDefaultGroupId: defaultGroupId }),

  openEditHostModal: (hostId) =>
    set({ editModalOpen: true, editingHostId: hostId, editingDefaultGroupId: '' }),

  closeEditHostModal: () => set({ editModalOpen: false }),

  setSettingsModalOpen: (settingsModalOpen) => set({ settingsModalOpen }),

  openSettingsModal: (settingsTab = 'appearance') => set({ settingsModalOpen: true, settingsTab }),

  setSettingsTab: (settingsTab) => set({ settingsTab }),

  setPiDrawerOpen: (piDrawerOpen) => set({ piDrawerOpen }),

  setCommandPaletteOpen: (commandPaletteOpen) => set({ commandPaletteOpen })
}))
