/**
 * A minimal ustar archive of flat files, so a machine's files and image
 * context reach Docker on stdin (`docker cp -`, `docker build -`) whether the
 * engine is on this computer or reached over SSH (R8 step 4). Every entry is
 * owned by root.
 */

export interface TarEntry {
  content: string | Buffer
  mode: number
}

function octal(value: number, width: number): string {
  return `${value.toString(8).padStart(width - 1, '0')}\0`
}

function header(name: string, size: number, mode: number): Buffer {
  if (Buffer.byteLength(name) > 100 || name.includes('/')) {
    throw new Error(`Not a flat tar entry name: ${name}`)
  }
  const block = Buffer.alloc(512)
  block.write(name, 0, 'utf8')
  block.write(octal(mode & 0o7777, 8), 100, 'ascii')
  block.write(octal(0, 8), 108, 'ascii')
  block.write(octal(0, 8), 116, 'ascii')
  block.write(octal(size, 12), 124, 'ascii')
  block.write(octal(0, 12), 136, 'ascii')
  block.write('        ', 148, 'ascii')
  block.write('0', 156, 'ascii')
  block.write('ustar\0', 257, 'ascii')
  block.write('00', 263, 'ascii')
  block.write(octal(0, 8), 329, 'ascii')
  block.write(octal(0, 8), 337, 'ascii')
  let sum = 0
  for (const byte of block) sum += byte
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii')
  return block
}

/** An archive of `files`, each at the archive's top level. */
export function tarFiles(files: Record<string, TarEntry>): Buffer {
  const parts: Buffer[] = []
  for (const [name, entry] of Object.entries(files)) {
    const body = typeof entry.content === 'string' ? Buffer.from(entry.content) : entry.content
    parts.push(header(name, body.length, entry.mode), body)
    const pad = (512 - (body.length % 512)) % 512
    if (pad > 0) parts.push(Buffer.alloc(pad))
  }
  parts.push(Buffer.alloc(1024))
  return Buffer.concat(parts)
}
