import { contextBridge, ipcRenderer } from 'electron'

interface ConfirmationPage {
  title: string
  detail: string
  page: number
  pageCount: number
  approveLabel: string
  choices?: readonly { id: string; label: string; description?: string }[]
}

interface PickerEntry {
  name: string
  path: string
  directory: boolean
}
interface PickerListing {
  directory: string
  entries: PickerEntry[]
  error?: string
}
interface PickerSeed {
  title: string
  kind: 'directory' | 'file' | 'save'
  path: string
  listing: PickerListing
}
interface PickerChoice {
  selected?: boolean
  error?: string
  overwrite?: boolean
  token?: string
}

contextBridge.exposeInMainWorld('protectedConfirmation', {
  onPage(handler: (page: ConfirmationPage) => void): void {
    ipcRenderer.on('protected-confirmation:page', (_event, page: ConfirmationPage) => {
      handler(page)
    })
  },
  presented(page: number): Promise<boolean> {
    return ipcRenderer.invoke('protected-confirmation:presented', page)
  },
  decide(approved: boolean | string, page?: number): Promise<void> {
    return ipcRenderer.invoke('protected-confirmation:decide', approved, page)
  },
  onPickerSeed(handler: (seed: PickerSeed) => void): void {
    ipcRenderer.on('protected-picker:seed', (_event, seed: PickerSeed) => {
      handler(seed)
    })
  },
  browse(path: string): Promise<PickerListing | null> {
    return ipcRenderer.invoke('protected-picker:browse', path)
  },
  choose(path: string, token?: string): Promise<PickerChoice> {
    return ipcRenderer.invoke('protected-picker:choose', path, token)
  },
  cancelPicker(): Promise<void> {
    return ipcRenderer.invoke('protected-picker:cancel')
  },
})
