import { showToast } from '../views/toast.ts'

const pickedPaths = new WeakMap<File, string>()

export function protectedPickedPath(file: File): string | null {
  return pickedPaths.get(file) ?? null
}

/** Convert a protected host selection into the File consumed by attachment flows. */
export async function pickAttachmentInApp(): Promise<File | null> {
  const bridge = window.copseFiles
  if (!bridge?.pickAttachment) return null
  try {
    const picked = await bridge.pickAttachment()
    if (!picked) return null
    if ('error' in picked) {
      showToast(picked.error, { variant: 'error' })
      return null
    }
    const file = new File([new Uint8Array(picked.bytes)], picked.name)
    pickedPaths.set(file, picked.path)
    return file
  } catch {
    showToast('Could not open the selected file', { variant: 'error' })
    return null
  }
}
