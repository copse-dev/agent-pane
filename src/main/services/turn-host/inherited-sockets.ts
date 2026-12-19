import { closeSync, fstatSync, readdirSync } from 'node:fs'

/**
 * Close every socket this process inherited from the one that started it.
 *
 * The app starts the host with its own binary, and Chromium opens some of
 * its sockets without close-on-exec: a host started while the app is quitting
 * would keep the app's listening ports and live connections (its debugging
 * port, say) open after the app has gone, so the next app could not bind them
 * and a client of the old app would never see it close. Run first, before the
 * host opens any socket of its own. Pipes and other descriptors are left
 * alone, as Node's own event loop holds some. Not on Windows, which passes no
 * sockets to a child.
 */
export interface DescriptorAccess {
  list(): string[]
  isSocket(fd: number): boolean
  close(fd: number): void
}

const OWN_DESCRIPTORS: DescriptorAccess = {
  list: () => readdirSync('/dev/fd'),
  isSocket: (fd) => fstatSync(fd).isSocket(),
  close: (fd) => {
    closeSync(fd)
  },
}

export function closeInheritedSockets(
  platform: NodeJS.Platform = process.platform,
  descriptors: DescriptorAccess = OWN_DESCRIPTORS,
): number {
  if (platform === 'win32') return 0
  let names: string[]
  try {
    names = descriptors.list()
  } catch {
    return 0
  }
  let closed = 0
  for (const name of names) {
    const fd = Number(name)
    if (!Number.isInteger(fd) || fd <= 2) continue
    try {
      if (!descriptors.isSocket(fd)) continue
      descriptors.close(fd)
      closed += 1
    } catch {
      // The listing's own descriptor, already gone.
    }
  }
  return closed
}
