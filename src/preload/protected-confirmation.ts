import { contextBridge, ipcRenderer } from 'electron'

interface ConfirmationPage {
  title: string
  detail: string
  page: number
  pageCount: number
  approveLabel: string
  choices?: readonly { id: string; label: string; description?: string }[]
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
})
