import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { closeInheritedSockets, type DescriptorAccess } from './inherited-sockets.ts'

function descriptors(sockets: number[], listed: string[]): DescriptorAccess & { closed: number[] } {
  const closed: number[] = []
  return {
    closed,
    list: (): string[] => listed,
    isSocket: (fd): boolean => {
      // The listing's own descriptor is gone by the time it is checked.
      if (fd === 9) throw new Error('EBADF')
      return sockets.includes(fd)
    },
    close: (fd): void => {
      closed.push(fd)
    },
  }
}

describe('closeInheritedSockets', () => {
  it('closes only the sockets past stdio, as a host started by a quitting app holds its ports', () => {
    const fds = descriptors([1, 5, 60, 101], ['0', '1', '2', '4', '5', '9', '60', '101', 'x'])
    assert.equal(closeInheritedSockets('linux', fds), 3)
    assert.deepEqual(fds.closed, [5, 60, 101])
  })

  it('leaves everything alone on Windows, or when it cannot list its descriptors', () => {
    const fds = descriptors([5], ['5'])
    assert.equal(closeInheritedSockets('win32', fds), 0)
    assert.equal(
      closeInheritedSockets('darwin', {
        ...fds,
        list: () => {
          throw new Error('ENOENT')
        },
      }),
      0,
    )
    assert.deepEqual(fds.closed, [])
  })
})
