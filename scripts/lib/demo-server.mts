import { once } from 'node:events'
import type { Server } from 'node:http'

/** Bind before choosing an origin. A separate free-port probe would race
 * other checkouts between the probe and the actual listen call. */
export async function listenDemoServer(server: Server): Promise<void> {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
}

export function demoServerOrigin(server: Server | undefined): string {
  const address = server?.address()
  if (!address || typeof address === 'string') throw new Error('Demo server is not listening')
  return `http://127.0.0.1:${String(address.port)}`
}
