import type { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'

/** The SDK now admits explicit undefined callbacks. Forward through its common
 * transport interface so each HTTP endpoint keeps its own send options. */
export function mcpHttpProtocolTransport(source: Transport): Transport {
  const transport: Transport = {
    start: () => source.start(),
    send: (message, options) => source.send(message, options),
    close: () => source.close(),
    ...(source.onclose === undefined ? {} : { onclose: source.onclose }),
    ...(source.onerror === undefined ? {} : { onerror: source.onerror }),
    ...(source.onmessage === undefined ? {} : { onmessage: source.onmessage }),
  }
  source.onclose = (): void => {
    transport.onclose?.()
  }
  source.onerror = (error): void => {
    transport.onerror?.(error)
  }
  source.onmessage = (message, extra): void => {
    transport.onmessage?.(message, extra)
  }
  return transport
}

/** Preserve the HTTP client protocol-version negotiation alongside exact-optional callbacks. */
export function mcpHttpClientProtocolTransport(source: StreamableHTTPClientTransport): Transport {
  const transport = mcpHttpProtocolTransport(source)
  transport.setProtocolVersion = (version): void => {
    source.setProtocolVersion(version)
  }
  return transport
}
