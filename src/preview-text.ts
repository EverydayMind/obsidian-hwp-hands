// Adapted from IeumOffice 1a1395488, Apache-2.0; see licenses/IEUMOFFICE-LICENSE and NOTICE.
import type { HwpDocument } from '@rhwp/core'

/**
 * The first lines of the document as Hangul writes them into the preview text (`PrvText`):
 * a line per body paragraph, and in it, where it stands, each table as its rows (a row a
 * line, each cell as `<text>`, the paragraph's text going on after the last row) and each
 * text box as `<text>`. The paragraphs of a cell or a box are joined by a space, and a table
 * inside one follows its text. Headers, footers, notes and pictures are not in it.
 *
 * The length is counted in UTF-16 units from the first character to the last (Hangul 2024
 * keeps 1,022 of them: 2,044 bytes of UTF-16 in an `.hwp`), a surrogate pair is never cut,
 * and only as much of each paragraph as is still wanted is read from the engine.
 */

/** UTF-16 units of preview text a save writes (2,044 bytes in a Hangul 2024 file). */
export const PREVIEW_TEXT_UNITS = 1022
/** Engine calls one walk may make; the text written until then is what is kept. */
export const MAX_PREVIEW_LOOKUPS = 20000
/** How deep tables inside tables are followed. */
const MAX_TABLE_DEPTH = 3
/** Objects tried in one cell paragraph when looking for a table inside it. */
const NESTED_CONTROLS_TRIED = 3

/** The engine methods the walk uses, so a test may hand in a stand-in. */
export type PreviewDocument = Pick<
  HwpDocument,
  | 'getSectionCount'
  | 'getParagraphCount'
  | 'getParagraphLength'
  | 'getTextRange'
  | 'getControlTextPositions'
  | 'getTableDimensionsByPath'
  | 'getCellInfoByPath'
  | 'getCellParagraphCountByPath'
  | 'getCellParagraphLengthByPath'
  | 'getTextInCellByPath'
  | 'getShapeProperties'
>

interface PathStep {
  controlIndex: number
  cellIndex: number
  cellParaIndex: number
}

/** The text cut to at most `units` UTF-16 units, a surrogate pair kept whole. */
export function clampPreviewText(value: string, units = PREVIEW_TEXT_UNITS): string {
  if (value.length <= units) return value
  let end = units
  if (end > 0 && isHighSurrogate(value.charCodeAt(end - 1)) && isLowSurrogate(value.charCodeAt(end))) end--
  return value.slice(0, end)
}

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff
const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff

/** A tab is a space in the preview; the engine's other control characters are no text. */
// eslint-disable-next-line no-control-regex -- control characters are what this drops
const previewLineOf = (value: string): string => String(value).replace(/\t/g, ' ').replace(/[\u0000-\u001f]/g, '')

/** The paragraph of a cell (or text box) at `cell`, `paragraph` of the object that `path` names. */
const cellAt = (path: readonly PathStep[], cell: number, paragraph: number): PathStep[] => [
  ...path.slice(0, -1),
  { controlIndex: path[path.length - 1].controlIndex, cellIndex: cell, cellParaIndex: paragraph },
]

/** What `read` returns, or `fallback` when it throws. */
function tryOr<T>(read: () => T, fallback: T): T {
  try {
    return read()
  } catch {
    return fallback
  }
}

/** The text so far with what is left of its length; everything is appended in reading order. */
class Sink {
  text = ''
  left: number
  done: boolean
  constructor(units: number) {
    this.left = units
    this.done = units <= 0
  }
  append(value: string): void {
    if (this.done || !value) return
    if (value.length < this.left) {
      this.text += value
      this.left -= value.length
      return
    }
    const kept = clampPreviewText(value, this.left)
    this.text += kept
    this.left -= kept.length
    this.done = true
  }
}

/** The preview text of the document as it is now, or the part of it that fits. */
export function previewText(doc: PreviewDocument, units = PREVIEW_TEXT_UNITS): string {
  const sink = new Sink(units)
  let lookups = 0
  /** One engine call; false once the calls are used up, and then the walk ends. */
  const spend = (): boolean => {
    if (lookups >= MAX_PREVIEW_LOOKUPS) {
      sink.done = true
      return false
    }
    lookups++
    return true
  }
  const json = JSON.stringify
  const parse = (value: string): unknown => JSON.parse(value)

  /** The characters `from` to `to` of a paragraph, read as the room left asks for them. */
  const emit = (read: (offset: number, count: number) => string, start: number, to: number): void => {
    let from = start
    while (from < to && !sink.done && spend()) {
      const count = Math.min(to - from, sink.left)
      sink.append(previewLineOf(tryOr(() => read(from, count), '')))
      from += count
    }
  }

  /** The paragraphs of one cell (or of a text box, cell 0). */
  const listText = (sec: number, para: number, path: PathStep[], cell: number, depth: number): void => {
    if (!spend()) return
    const count = tryOr(() => doc.getCellParagraphCountByPath(sec, para, json(cellAt(path, cell, 0))), 0)
    for (let k = 0; k < count && !sink.done; k++) {
      if (k > 0) sink.append(' ')
      const at = cellAt(path, cell, k)
      if (!spend()) return
      const length = tryOr(() => doc.getCellParagraphLengthByPath(sec, para, json(at)), 0)
      emit((offset, n) => doc.getTextInCellByPath(sec, para, json(at), offset, n), 0, length)
      if (depth < MAX_TABLE_DEPTH) {
        for (let inner = 0; inner < NESTED_CONTROLS_TRIED && !sink.done; inner++) {
          const step: PathStep = { controlIndex: inner, cellIndex: 0, cellParaIndex: 0 }
          // inside a cell only a table counts: the engine cannot tell a box there from a note
          objectText(sec, para, [...at, step], depth + 1, false)
        }
      }
    }
  }

  /**
   * A table as its lines, a text box (`box`: the object is a shape) as `<text>`, anything
   * else (a picture, a header, a note) as nothing. Hangul writes a table's cells in their
   * stored order and starts a line at each cell in the first column, so a cell under a
   * merged first column stays on the line above.
   */
  const objectText = (sec: number, para: number, path: PathStep[], depth: number, box: boolean): void => {
    if (sink.done || !spend()) return
    const dims = tryOr(
      () => parse(doc.getTableDimensionsByPath(sec, para, json(path))) as { cellCount: number },
      null,
    )
    if (!dims) {
      if (!box || !spend()) return
      const count = tryOr(() => doc.getCellParagraphCountByPath(sec, para, json(cellAt(path, 0, 0))), 0)
      if (count > 0) {
        sink.append('<')
        listText(sec, para, path, 0, depth)
        sink.append('>')
      }
      return
    }
    for (let cell = 0; cell < dims.cellCount && !sink.done; cell++) {
      let col = 0
      if (spend()) {
        col = tryOr(() => (parse(doc.getCellInfoByPath(sec, para, json(cellAt(path, cell, 0)))) as { col: number }).col, 0)
      }
      if (cell > 0 && col === 0) sink.append('\r\n')
      sink.append('<')
      listText(sec, para, path, cell, depth)
      sink.append('>')
    }
  }

  /** The object is a drawn shape (a text box), not a header, footer or note. */
  const isShape = (sec: number, para: number, ctrl: number): boolean =>
    spend() &&
    tryOr(() => {
      doc.getShapeProperties(sec, para, ctrl)
      return true
    }, false)

  const sections = tryOr(() => doc.getSectionCount(), 0)
  for (let sec = 0; sec < sections && !sink.done; sec++) {
    const paragraphs = tryOr(() => doc.getParagraphCount(sec), 0)
    for (let para = 0; para < paragraphs && !sink.done; para++) {
      if (!spend()) break
      const length = doc.getParagraphLength(sec, para)
      const places = spend() ? tryOr(() => parse(doc.getControlTextPositions(sec, para)) as unknown[], []) : []
      // the objects in the order they stand in the text
      const order = places
        .map((at, ctrl) => ({ at: Number.isInteger(at) ? (at as number) : 0, ctrl }))
        .sort((a, b) => a.at - b.at || a.ctrl - b.ctrl)
      const read = (offset: number, count: number): string => doc.getTextRange(sec, para, offset, count)
      let from = 0
      for (const { at, ctrl } of order) {
        if (sink.done) break
        const to = Math.min(Math.max(at, from), length)
        emit(read, from, to)
        from = to
        const step: PathStep = { controlIndex: ctrl, cellIndex: 0, cellParaIndex: 0 }
        if (!sink.done) objectText(sec, para, [step], 1, isShape(sec, para, ctrl))
      }
      emit(read, from, length)
      sink.append('\r\n')
    }
  }
  return sink.text
}
