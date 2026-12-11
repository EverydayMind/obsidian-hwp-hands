// Adapted from IeumOffice 1a1395488, Apache-2.0; see licenses/IEUMOFFICE-LICENSE and NOTICE.
import { deflateSync } from 'node:zlib'
import * as CFB from 'cfb'
import { buf as crc32buf } from 'crc-32'
import { openHwp, rewriteStreams } from './hwp5-file'
import { clampPreviewText } from './preview-text'
import { entryData, rewriteZip, zipEntries } from './tab-widths'
import type { ZipEntry } from './tab-widths'

/**
 * The preview a file carries for other programs: the first lines of its text (`PrvText`)
 * and a picture of its first page (`PrvImage`). The engine writes back the preview of the
 * file it opened, whatever was changed since; Hangul makes both again on every save. A save
 * here puts in the ones made of the document as it is now, so text deleted before saving
 * does not stay in the file.
 */

type HwpFormat = 'hwp' | 'hwpx'

const HWPX_TEXT = 'Preview/PrvText.txt'
const HWPX_IMAGE = 'Preview/PrvImage.png'
const HWP_TEXT = '/PrvText'
const HWP_IMAGE = '/PrvImage'
const STORED = 0
const DEFLATED = 8

/** The largest preview picture taken: Hangul's is 724 × 1024 and some tens of KB. */
export const MAX_PREVIEW_IMAGE_BYTES = 4 * 1024 * 1024

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function pngChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(data.length, 0)
  head.write(type, 4, 'latin1')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32buf(Buffer.concat([head.subarray(4), data])) >>> 0, 0)
  return Buffer.concat([head, data, crc])
}

/** A white 1 × 1 PNG: the picture when the page could not be drawn. */
export const BLANK_PNG: Uint8Array = new Uint8Array(
  Buffer.concat([
    PNG_SIGNATURE,
    // 1 × 1, 8 bits, RGB
    pngChunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0])),
    pngChunk('IDAT', deflateSync(Buffer.from([0, 0xff, 0xff, 0xff]))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]),
)

/** The preview as the editor made it: the text and a PNG, or none when the page was not drawn. */
export interface PreviewParts {
  text: string
  png: Uint8Array | null
}

export interface PreviewWrite {
  /**
   * `written`: every preview part the file had was replaced and read back as meant.
   * `absent`: the file has none, so nothing in it can be stale and it is left as it is.
   * `failed`: it has them but they could not be replaced or the replacement not confirmed.
   */
  status: 'written' | 'absent' | 'failed'
  bytes: Uint8Array
  reason?: string
  /** `failed` because the bytes are no container this module reads, not because a part could not be replaced */
  unreadable?: true
}

/** Whether these bytes are a picture this module writes: a PNG of a size a preview may have. */
export const isPreviewPng = (png: Uint8Array | null | undefined): png is Uint8Array =>
  !!png &&
  png.length > PNG_SIGNATURE.length &&
  png.length <= MAX_PREVIEW_IMAGE_BYTES &&
  PNG_SIGNATURE.equals(Buffer.from(png.buffer, png.byteOffset, PNG_SIGNATURE.length))

/** The preview as it goes into the file: text cut to Hangul's length, a PNG or the blank one. */
function partsOf(preview: PreviewParts): { text: string; image: Buffer } {
  const image = isPreviewPng(preview.png) ? preview.png : BLANK_PNG
  return { text: clampPreviewText(preview.text), image: Buffer.from(image) }
}

const failed = (bytes: Uint8Array, reason: string, unreadable?: true): PreviewWrite => ({ status: 'failed', bytes, reason, ...(unreadable ? { unreadable } : {}) })
const absent = (bytes: Uint8Array): PreviewWrite => ({ status: 'absent', bytes })

function writeHwpxPreview(file: Uint8Array, text: string, image: Buffer): PreviewWrite {
  const zip = Buffer.from(file.buffer, file.byteOffset, file.byteLength)
  const parts = zipEntries(zip)
  if (!parts) return failed(file, 'the zip package could not be read', true)
  const byName = new Map<string, ZipEntry>(parts.entries.map(entry => [entry.name, entry]))
  const changed = new Map<string, Buffer>()
  if (byName.has(HWPX_TEXT)) changed.set(HWPX_TEXT, Buffer.from(text, 'utf8'))
  if (byName.has(HWPX_IMAGE)) changed.set(HWPX_IMAGE, image)
  if (changed.size === 0) return absent(file)
  if (!parts.rewritable) return failed(file, 'the zip package cannot be rewritten in place')
  for (const name of changed.keys()) {
    const method = byName.get(name)!.method
    if (method !== STORED && method !== DEFLATED) return failed(file, `${name} uses compression method ${method}`)
  }
  const written = rewriteZip(zip, parts, changed)
  const back = zipEntries(written)
  if (!back || back.entries.length !== parts.entries.length) return failed(file, 'the rewritten package does not read back')
  const backByName = new Map<string, ZipEntry>(back.entries.map(entry => [entry.name, entry]))
  for (const entry of parts.entries) {
    const now = backByName.get(entry.name)
    if (!now) return failed(file, `${entry.name} is missing after the rewrite`)
    const meant = changed.get(entry.name)
    if (meant) {
      const data = entryData(written, now)
      if (!data || !data.equals(meant)) return failed(file, `${entry.name} reads back differently`)
    } else if (!zip.subarray(entry.start, entry.end).equals(written.subarray(now.start, now.end))) {
      return failed(file, `${entry.name} changed in the rewrite`)
    }
  }
  return { status: 'written', bytes: new Uint8Array(written) }
}

function writeHwpPreview(file: Uint8Array, text: string, image: Buffer): PreviewWrite {
  const opened = openHwp(file)
  if (!opened) return failed(file, 'the HWP container could not be read', true)
  const has = (path: string): boolean => CFB.find(opened.cfb, path)?.type === 2
  const changed = new Map<string, Buffer>()
  if (has(HWP_TEXT)) changed.set(HWP_TEXT, Buffer.from(text, 'utf16le'))
  if (has(HWP_IMAGE)) changed.set(HWP_IMAGE, image)
  if (changed.size === 0) return absent(file)
  // HWP 5 never compresses the preview, whether the document is compressed or not
  const written = rewriteStreams(opened, changed, new Set(changed.keys()))
  return written ? { status: 'written', bytes: new Uint8Array(written) } : failed(file, 'the rewritten container does not read back as meant')
}

/**
 * The file with its preview parts replaced by `preview`. Only the parts the file has are
 * written; the rest of the file is read back unchanged, and `failed` is returned (with the
 * file as it was) unless that is confirmed.
 */
export function writePreview(file: Uint8Array, format: HwpFormat, preview: PreviewParts): PreviewWrite {
  const { text, image } = partsOf(preview)
  try {
    return format === 'hwpx' ? writeHwpxPreview(file, text, image) : writeHwpPreview(file, text, image)
  } catch (error) {
    return failed(file, error instanceof Error ? error.message : String(error), true)
  }
}

/** Which preview was written: the one made, the made text with a blank picture, or both blank. */
export type PreviewStep = 'rendered' | 'blank-image' | 'blank'

export interface PreviewChoice {
  /** `too-large`: no candidate fits the size limit */
  status: PreviewWrite['status'] | 'too-large'
  bytes: Uint8Array
  step?: PreviewStep
  reason?: string
  unreadable?: true
}

/**
 * The candidates in order (made text and picture, made text and a blank picture, blank text
 * and a blank picture; the last alone when `made` is null) until one fits `maxBytes`.
 */
export function choosePreview(file: Uint8Array, format: HwpFormat, made: PreviewParts | null, maxBytes: number): PreviewChoice {
  const candidates: { step: PreviewStep; parts: PreviewParts }[] = []
  if (made && isPreviewPng(made.png)) candidates.push({ step: 'rendered', parts: made })
  if (made) candidates.push({ step: 'blank-image', parts: { text: made.text, png: null } })
  candidates.push({ step: 'blank', parts: { text: '', png: null } })
  for (const { step, parts } of candidates) {
    const result = writePreview(file, format, parts)
    if (result.status !== 'written') return { ...result, step }
    if (result.bytes.byteLength <= maxBytes) return { status: 'written', bytes: result.bytes, step }
  }
  return { status: 'too-large', bytes: file }
}
