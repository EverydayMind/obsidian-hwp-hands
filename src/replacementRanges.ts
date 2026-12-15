import { HwpHandsError, type Command } from './api';

export type ReplacementRanges = NonNullable<Extract<Command, { type: 'replaceParagraph' }>['ranges']>;
type Run = { startOffset: number; endOffset: number; charShapeId: number };
type Span = { start: number; removed: number; inserted: number };

export function replacementSpans(source: string, result: string, ranges: ReplacementRanges): Span[] {
  const invalid = (): never => {
    throw new HwpHandsError('INVALID_ARGUMENT', 'Invalid original UTF-16 replacement ranges.');
  };
  if (!Array.isArray(ranges) || !ranges.length) invalid();
  const boundary = (n: number) =>
    Number.isSafeInteger(n) && n <= source.length && !(n && source.codePointAt(n - 1)! > 0xffff);
  const parts: string[] = [],
    spans: Span[] = [];
  let offset = 0,
    start = 0;
  for (const r of ranges) {
    if (
      !r ||
      !boundary(r.start) ||
      !boundary(r.end) ||
      r.start < offset ||
      r.end <= r.start ||
      typeof r.text !== 'string' ||
      Object.keys(r).some((k) => !['start', 'end', 'text'].includes(k))
    )
      invalid();
    const gap = source.slice(offset, r.start);
    parts.push(gap, r.text);
    start += Array.from(gap).length;
    const removed = Array.from(source.slice(r.start, r.end)).length;
    spans.push({ start, removed, inserted: Array.from(r.text).length });
    start += removed;
    offset = r.end;
  }
  if (parts.join('') + source.slice(offset) !== result) invalid();
  return spans;
}

export function rangeShapes(runs: Run[], ranges: Span[] | undefined, diff: Span, mixed: () => never) {
  const edits = ranges ?? [diff];
  const output: Run[] = [];
  let index = 0,
    position = 0,
    offset = 0;
  // Walk the original runs once. Only the output cursor moves when a replacement grows.
  function copyUntil(end: number, keep: boolean) {
    while (position < end) {
      const run = runs[index];
      const stop = Math.min(run.endOffset, end);
      if (keep) {
        output.push({ startOffset: offset, endOffset: offset + stop - position, charShapeId: run.charShapeId });
        offset += stop - position;
      }
      position = stop;
      if (position === run.endOffset) index++;
    }
  }
  for (const { start, removed, inserted } of edits) {
    copyUntil(start, true);
    const end = start + removed;
    if (removed === inserted) {
      copyUntil(end, true);
      continue;
    }
    const id = removed ? runs[index].charShapeId : runs.find((r) => r.endOffset > Math.max(0, start - 1))?.charShapeId;
    if (inserted || ranges)
      for (let i = index; i < runs.length && runs[i].startOffset < end; i++) if (runs[i].charShapeId !== id) mixed();
    copyUntil(end, false);
    if (inserted && id !== undefined) {
      output.push({ startOffset: offset, endOffset: offset + inserted, charShapeId: id });
      offset += inserted;
    }
  }
  copyUntil(runs.at(-1)?.endOffset ?? 0, true);
  return output;
}

export function verifyShapes(text: string, expected: string, runs: Run[], actual: Run[]) {
  const fail = (): never => {
    throw new HwpHandsError('VERIFY_FAILED', 'Replacement text or character formatting changed.');
  };
  if (text !== expected) fail();
  let pos = 0,
    i = 0;
  for (const r of actual) {
    if (r.startOffset !== pos || !Number.isSafeInteger(r.endOffset) || r.endOffset <= pos) fail();
    while (pos < r.endOffset) {
      if (!runs[i] || runs[i].charShapeId !== r.charShapeId) fail();
      pos = Math.min(r.endOffset, runs[i].endOffset);
      if (pos === runs[i].endOffset) i++;
    }
  }
  if (i !== runs.length || pos !== Array.from(expected).length) fail();
}
