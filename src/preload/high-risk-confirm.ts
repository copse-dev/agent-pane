import { contextBridge, ipcRenderer } from 'electron'
import type { HighRiskConfirmation } from '@shared/high-risk-confirm.ts'

contextBridge.exposeInMainWorld('highRiskConfirm', {
  onSeed(handler: (confirmation: HighRiskConfirmation) => void): void {
    ipcRenderer.once('high-risk-confirm:seed', (_event, confirmation: HighRiskConfirmation) => {
      handler(confirmation)
    })
  },
  answer(approved: boolean): Promise<void> {
    return ipcRenderer.invoke('high-risk-confirm:answer', approved)
  },
  resize(height: number): Promise<void> {
    return ipcRenderer.invoke('high-risk-confirm:resize', height)
  },
})
