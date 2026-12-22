/**
 * A large tool image a thread stored, standing in for its bytes in a folded
 * transcript until something needs them.
 *
 * Agents that generate or screenshot images return each one as a data URL of
 * several megabytes, and an ACP agent repeats it in the call's display content.
 * A thread with a hundred of them folded to over a gigabyte of image text, and
 * every whole-thread read held all of it: sending one to the window hung the
 * main process inside the IPC serializer, the window ran out of heap signing
 * its rows, and main itself ran out of heap folding the thread for several
 * readers at once. So a store read leaves each large tool image in `blobs/`
 * and puts this reference in its `dataUrl` (and in the ACP content block that
 * repeats it). The window reads an image when it is about to be shown, and the
 * store resolves every reference back to the image before it writes, so a
 * reference is never persisted.
 *
 * The reference names the thread, the spine ref and the sha256 the spine
 * recorded, which a read checks before it returns the image.
 */

import { toolBlobRef } from './blob-names.ts'
import type { Message } from './thread-types.ts'

const STORED_TOOL_IMAGE_SCHEME = 'copse-stored-image:'
const SHA256_HEX = /^[0-9a-f]{64}$/

export interface StoredToolImageAddress {
  readonly projectId: string
  readonly threadId: string
  /** The image blob's thread-relative spine ref, including legacy flat paths. */
  readonly ref: string
  readonly sha256: string
}

/** The reference a window receives in place of a stored tool image's data URL. */
export function storedToolImageUrl(address: StoredToolImageAddress): string {
  const parts = [address.projectId, address.threadId, address.ref, address.sha256]
  return STORED_TOOL_IMAGE_SCHEME + parts.map((part) => encodeURIComponent(part)).join('/')
}

/** Whether a `dataUrl` field holds a stored-image reference rather than the image itself. */
export function isStoredToolImageUrl(value: string): boolean {
  return value.startsWith(STORED_TOOL_IMAGE_SCHEME)
}

/** The address a reference names, or null for anything that is not a well-formed one. */
export function parseStoredToolImageUrl(value: string): StoredToolImageAddress | null {
  if (!isStoredToolImageUrl(value)) return null
  const parts = value.slice(STORED_TOOL_IMAGE_SCHEME.length).split('/')
  if (parts.length !== 4) return null
  let decoded: string[]
  try {
    decoded = parts.map((part) => decodeURIComponent(part))
  } catch {
    return null
  }
  const [projectId, threadId, ref, sha256] = decoded
  if (!projectId || !threadId || !ref || sha256 === undefined || !SHA256_HEX.test(sha256)) {
    return null
  }
  return { projectId, threadId, ref, sha256 }
}

/**
 * `message` with each stored-image reference that names another thread's blob
 * pointed at the blob `owner` wrote for it. A fork's messages come from its
 * source with the source's references; saving the fork copies each image into
 * the fork's own `blobs/`, under the fork's message id, so the window can stop
 * reading the source, which may delete or rewrite its copy. The sha256 is
 * unchanged, so a blob that does not hold the same image reads as unavailable.
 * Returns `message` itself when nothing needs pointing elsewhere.
 */
export function withStoredImagesOwnedBy(
  message: Message,
  owner: { readonly projectId: string; readonly threadId: string },
): Message {
  const toolCalls = message.toolCalls.map((call, toolIndex) => {
    if (call.images === undefined) return call
    const moved = new Map<string, string>()
    const images = call.images.map((image, imageIndex) => {
      const address = parseStoredToolImageUrl(image.dataUrl)
      if (
        address === null ||
        (address.projectId === owner.projectId && address.threadId === owner.threadId)
      ) {
        return image
      }
      const dataUrl = storedToolImageUrl({
        projectId: owner.projectId,
        threadId: owner.threadId,
        ref: toolBlobRef(message.id, toolIndex, address.sha256, { imageIndex }),
        sha256: address.sha256,
      })
      moved.set(image.dataUrl, dataUrl)
      return { ...image, dataUrl }
    })
    if (moved.size === 0) return call
    // An ACP agent's display content repeats the image under the same reference.
    const content = call.content?.map((item) => {
      if (item.type !== 'content' || item.content.type !== 'image') return item
      const dataUrl = moved.get(item.content.dataUrl)
      return dataUrl === undefined ? item : { ...item, content: { ...item.content, dataUrl } }
    })
    return { ...call, images, ...(content !== undefined ? { content } : {}) }
  })
  return toolCalls.some((call, index) => call !== message.toolCalls[index])
    ? { ...message, toolCalls }
    : message
}
