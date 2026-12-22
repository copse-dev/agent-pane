import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  isStoredToolImageUrl,
  parseStoredToolImageUrl,
  storedToolImageUrl,
  withStoredImagesOwnedBy,
} from './stored-tool-image.ts'
import type { Message } from './thread-types.ts'

const address = {
  projectId: 'proj-1',
  threadId: 'e2c8c894-8195-4db5-9fcf-53aa14474054',
  ref: 'blobs/0b57604d.tool-4-img-0.dataurl',
  sha256: 'a'.repeat(64),
}

describe('stored tool image references', () => {
  it('round-trips an address, including the slash in its ref', () => {
    const url = storedToolImageUrl(address)
    assert.equal(isStoredToolImageUrl(url), true)
    assert.deepEqual(parseStoredToolImageUrl(url), address)
  })

  it('is never mistaken for an image the field already holds', () => {
    assert.equal(isStoredToolImageUrl('data:image/png;base64,AAAA'), false)
    assert.equal(parseStoredToolImageUrl('data:image/png;base64,AAAA'), null)
  })

  it('rejects malformed references', () => {
    const url = storedToolImageUrl(address)
    assert.equal(parseStoredToolImageUrl(`${url}/extra`), null)
    assert.equal(parseStoredToolImageUrl('copse-stored-image:a/b/c'), null)
    assert.equal(parseStoredToolImageUrl('copse-stored-image:a/b/c/not-a-hash'), null)
    assert.equal(parseStoredToolImageUrl('copse-stored-image:%E0%A4%A/b/c/' + 'a'.repeat(64)), null)
    assert.equal(parseStoredToolImageUrl('copse-stored-image://b/c/' + 'a'.repeat(64)), null)
  })

  it('points another thread’s references at the owner’s blob, and leaves the rest', () => {
    const own = storedToolImageUrl({
      ...address,
      threadId: 'fork',
      ref: `blobs/m1.tool-0/${address.sha256}.img-0.dataurl`,
    })
    const message: Message = {
      id: 'm1',
      role: 'assistant',
      content: '',
      createdAt: 1,
      toolCalls: [
        {
          id: 'c1',
          name: 'image_gen',
          args: {},
          status: 'done',
          result: null,
          images: [
            { dataUrl: storedToolImageUrl(address) },
            { dataUrl: 'data:image/png;base64,AA' },
          ],
          content: [
            { type: 'content', content: { type: 'text', text: 'Badge' } },
            {
              type: 'content',
              content: {
                type: 'image',
                dataUrl: storedToolImageUrl(address),
                mimeType: 'image/png',
              },
            },
          ],
        },
      ],
    }
    const owner = { projectId: address.projectId, threadId: 'fork' }
    const adopted = withStoredImagesOwnedBy(message, owner)
    assert.deepEqual(adopted.toolCalls.at(0)?.images, [
      { dataUrl: own },
      { dataUrl: 'data:image/png;base64,AA' },
    ])
    assert.deepEqual(adopted.toolCalls.at(0)?.content?.slice(1), [
      { type: 'content', content: { type: 'image', dataUrl: own, mimeType: 'image/png' } },
    ])
    assert.deepEqual(adopted.toolCalls.at(0)?.content?.[0], message.toolCalls.at(0)?.content?.[0])
    // A message already pointing at its owner's blobs comes back as itself.
    assert.equal(withStoredImagesOwnedBy(adopted, owner), adopted)
  })
})
