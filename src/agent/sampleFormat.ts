import type { ParagraphFormatting } from '../api';
import type { Entry } from './planParagraphs';

export type FormatIds = { styleId: number; paraShapeId: number; charShapeId: number };
type Sample = {
  entries: Entry[];
} & (
  | { status: 'unsupported'; reason: 'container_depth' | 'format_unknown' }
  | { status: 'unresolved'; reason: 'like_not_found' | 'ambiguous_like' }
  | { ids: FormatIds; like: { location: string; text: string; charShapes: number; candidateCount: number } }
);

function known(value?: number): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0;
}

export function sampleBundle(length: number, format?: ParagraphFormatting) {
  const styleId = format?.style?.id;
  const { paraShapeId, headType, paraLevel, numberingId } = format?.properties ?? {};
  if (
    !known(styleId) ||
    !known(paraShapeId) ||
    !headType ||
    !known(paraLevel) ||
    !known(numberingId) ||
    format?.characterCoverage !== 'complete'
  )
    return;
  const counts = new Map<number, number>();
  let covered = 0;
  for (const run of format.characterRuns) {
    const id = run.properties.charShapeId;
    if (!known(id) || run.offset !== covered || !known(run.length) || !run.length) return;
    covered += run.length;
    counts.set(id, (counts.get(id) ?? 0) + run.length);
  }
  if (!counts.size || covered !== length) return;
  // Model offsets count code points. Map order breaks ties by first occurrence.
  let charShapeId = 0,
    max = 0;
  for (const [id, count] of counts) {
    if (count > max) {
      charShapeId = id;
      max = count;
    }
  }
  const ids = { styleId, paraShapeId, charShapeId };
  return { ids, charShapes: counts.size, key: JSON.stringify([ids, headType, paraLevel, numberingId]) };
}

export function sampleFormat(
  entries: Entry[],
  model: ReadonlyMap<string | undefined, ParagraphFormatting>,
  like: string,
): Sample {
  const prefix = like.trim();
  const matches = prefix ? entries.filter(({ p }) => p.text.trim().startsWith(prefix)) : [];
  if (!matches.length) return { status: 'unresolved', reason: 'like_not_found', entries: [] };
  const deep = matches.filter(({ p, depth }) => depth > 1 && p.address.containerKinds?.includes('textBox'));
  if (deep.length) return { status: 'unsupported', reason: 'container_depth', entries: deep.slice(0, 5) };
  const unknown: Entry[] = [];
  const groups = new Map<string, { entry: Entry; ids: FormatIds; charShapes: number }>();
  for (const entry of matches) {
    const value = sampleBundle(entry.p.length, model.get(entry.p.nodePath));
    if (!value) unknown.push(entry);
    else if (!groups.has(value.key)) groups.set(value.key, { entry, ids: value.ids, charShapes: value.charShapes });
  }
  if (unknown.length) return { status: 'unsupported', reason: 'format_unknown', entries: unknown.slice(0, 5) };
  const representatives = [...groups.values()];
  if (groups.size > 1)
    return { status: 'unresolved', reason: 'ambiguous_like', entries: representatives.slice(0, 5).map((g) => g.entry) };
  const { entry, ids, charShapes } = representatives[0];
  const text = entry.p.text.slice(0, 120).replace(/[\uD800-\uDBFF]$/, '');
  return {
    entries: [entry],
    ids,
    like: { location: entry.location, text, charShapes, candidateCount: matches.length },
  };
}
