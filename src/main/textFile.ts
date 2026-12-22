import { promises as fs } from 'node:fs'

/**
 * How a text file is stored on disk. The editor always works with plain strings and "\n",
 * so saving has to put back whatever the file used before.
 */
export interface TextFormat {
  /** Older LaTeX documents often use \usepackage[latin1]{inputenc}. */
  encoding: 'utf8' | 'windows-1252'
  bom: boolean
  eol: '\n' | '\r\n'
}

const DEFAULT_FORMAT: TextFormat = { encoding: 'utf8', bom: false, eol: '\n' }

const latin = new TextDecoder('windows-1252')
/** Character → byte, for the 256 characters windows-1252 can hold. */
const latinBytes = new Map(Array.from({ length: 256 }, (_, byte) => [latin.decode(Uint8Array.of(byte)), byte] as const))

function decodeUtf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    return null
  }
}

export function decodeText(bytes: Uint8Array): { text: string; format: TextFormat } {
  const utf8 = decodeUtf8(bytes)
  const encoding = utf8 === null ? 'windows-1252' : 'utf8'
  let text = utf8 ?? latin.decode(bytes)
  const bom = text.startsWith('\uFEFF')
  if (bom) text = text.slice(1)
  const crlf = text.split('\r\n').length - 1
  const lf = text.split('\n').length - 1 - crlf
  return { text, format: { encoding, bom, eol: crlf > lf ? '\r\n' : '\n' } }
}

export function encodeText(text: string, format: TextFormat): Uint8Array {
  let out = text.replace(/\r\n?/g, '\n')
  if (format.eol === '\r\n') out = out.replace(/\n/g, '\r\n')
  if (format.encoding === 'windows-1252') {
    const bytes = new Uint8Array(out.length)
    let i = 0
    for (; i < out.length; i++) {
      const byte = latinBytes.get(out[i])
      if (byte === undefined) break
      bytes[i] = byte
    }
    if (i === out.length) return bytes
    // The new text has a character the old encoding cannot hold. UTF-8 keeps every character.
  }
  return Buffer.from((format.bom ? '\uFEFF' : '') + out, 'utf8')
}

/** Reads a text file in whichever encoding it uses, without its byte-order mark. */
export async function readTextFile(file: string): Promise<string> {
  return decodeText(await fs.readFile(file)).text
}

export function normalizeEol(text: string): string {
  return text.replace(/\r\n?/g, '\n')
}

/**
 * The bytes to save for `text`, in the format the file on disk already has.
 * With `base` (the text this edit started from), returns null when the file has been
 * changed by someone else since, so that change is not overwritten.
 */
export async function encodeLike(file: string, text: string, base?: string): Promise<Uint8Array | null> {
  const existing = await fs.readFile(file).catch(() => null)
  if (!existing) return encodeText(text, DEFAULT_FORMAT)
  const disk = decodeText(existing)
  if (base !== undefined) {
    const current = normalizeEol(disk.text)
    if (current !== normalizeEol(base) && current !== normalizeEol(text)) return null
  }
  return encodeText(text, disk.format)
}
