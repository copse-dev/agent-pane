import { StreamingMarkdownRenderer } from '@copse/streaming-markdown'
import '../../../src/renderer/demo/main.ts'
import { renderSettledMessageMarkdown } from '../../../src/renderer/markdown/message-markdown.ts'

// Drive exact word and newline boundaries independently of the frame clock.
// The normal paced composer path is covered by streamed-reply-motion.demo.ts.
function startStream(host: HTMLElement): (source: string, settled?: boolean) => void {
  host.classList.add('is-streaming')
  const renderer = new StreamingMarkdownRenderer(host)
  return (source, settled) => {
    if (settled) renderSettledMessageMarkdown(host, source)
    else renderer.update(source)
  }
}

declare global {
  interface Window {
    startMarkdownStream: typeof startStream
  }
}

window.startMarkdownStream = startStream
