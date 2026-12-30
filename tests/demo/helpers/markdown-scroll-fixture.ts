import '../../../src/renderer/demo/main.ts'
import { paintAssistantMarkdown } from '../../../src/renderer/markdown/message-markdown.ts'

// Drive the production smoother and enhancements with precise provider chunks.
declare global {
  interface Window {
    paintReplyChunk: (host: HTMLElement, text: string, live: boolean) => void
  }
}

window.paintReplyChunk = (host, text, live): void => {
  paintAssistantMarkdown(host, text, live, { runCommands: true })
}
