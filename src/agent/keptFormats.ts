import type { CharacterProperties, CharacterRun } from '../api';
import { rangeShapes, replacementSpans, type ReplacementRanges } from '../replacementRanges';
import { rewriteDiff, type RewriteShapeRun } from './rewrite-diff';

type Span = { start: number; end: number };

/**
 * The character formats of a paragraph: the one most of its characters have (none when two are equally common) and
 * those that show on blanks. `actual` are the runs of the document where `runs` counts some of its formats as one.
 */
export type ParagraphFormats = { runs: RewriteShapeRun[]; main?: number; lined: Set<number>; actual?: RewriteShapeRun[] };
export type OwnWord = { text: string; at: number; elsewhere?: boolean; side?: 'before' | 'after' };
/** How the engine can apply a new text: as it is, at these places (`split`: in pieces of one format each), or not without giving words another format. */
export type Fit =
  | { runs: RewriteShapeRun[]; ranges?: ReplacementRanges; split?: boolean; why?: undefined }
  | NoFit;
/** `item`: which of several replacements it is. */
type NoFit = { why: 'gone' | 'moved' | 'no-place'; words: OwnWord[]; item?: number };

const isSpace = (char: string): boolean => /\s/u.test(char);
const isLetter = (char: string | undefined): boolean => char !== undefined && /[\p{L}\p{N}]/u.test(char);
const isDigit = (char: string | undefined): boolean => char !== undefined && /\p{N}/u.test(char);
const letters = (text: string[]): number => text.filter(isLetter).length;
function tokensOf(text: string[], from: number, to: number): Span[] {
  const tokens: Span[] = [];
  for (let start = from, end = from; start < to; start = end) {
    while (start < to && isSpace(text[start])) start++;
    for (end = start; end < to && !isSpace(text[end]); ) end++;
    if (start < end) tokens.push({ start, end });
  }
  return tokens;
}
/** Whether a place lies inside a number: 1|200, 1,|200, 2|.5. */
function inNumber(text: string[], at: number): boolean {
  const mark = (char: string | undefined) => char === '.' || char === ',';
  const [before, left, right, after] = [text[at - 2], text[at - 1], text[at], text[at + 1]];
  return (isDigit(left) && (isDigit(right) || (mark(right) && isDigit(after)))) || (mark(left) && isDigit(before) && isDigit(right));
}
const inWord = (text: string[], at: number): boolean => inNumber(text, at) || (isLetter(text[at - 1]) && isLetter(text[at]));
/** The same without the places where a Korean particle may follow: 1|200 and re|duce, but not 예산|을 or GW|가. */
function inTerm(text: string[], at: number): boolean {
  const latin = (char: string | undefined) => char !== undefined && /[\p{Script=Latin}\p{N}]/u.test(char);
  return inNumber(text, at) || (latin(text[at - 1]) && latin(text[at]));
}
/** Whether next[start, end) is only a piece of a word or number where old[from, to) was none. */
function isPiece(next: string[], { start, end }: Span, old: string[], { start: from, end: to }: Span): boolean {
  if (inWord(next, start) && !inWord(old, from)) return true;
  if (letters(next.slice(start, end)) < 2) return inWord(next, end) && !inWord(old, to);
  return inTerm(next, end) && !inTerm(old, to);
}

const shapesOf = (runs: RewriteShapeRun[]): number[] =>
  runs.flatMap((run) => Array<number>(run.endOffset - run.startOffset).fill(run.charShapeId));
/** What is left of a format in a form answer: the engine makes its text upright and black, or leaves it white. */
function inAnswer({ charShapeId, fontFamily, italic, textColor, ...rest }: CharacterProperties): string {
  return JSON.stringify([rest, textColor?.toLowerCase() === '#ffffff']);
}
export function paragraphFormats(text: string, characterRuns: CharacterRun[], answer = false): ParagraphFormats {
  const chars = Array.from(text),
    runs: RewriteShapeRun[] = [],
    actual: RewriteShapeRun[] = [],
    lined = new Set<number>(),
    alike = new Map<string, number>(),
    count = new Map<number, [shown: number, all: number]>();
  const add = (list: RewriteShapeRun[], charShapeId: number, offset: number, length: number): void => {
    const last = list.at(-1);
    if (last && last.charShapeId === charShapeId && last.endOffset === offset) last.endOffset += length;
    else list.push({ startOffset: offset, endOffset: offset + length, charShapeId });
  };
  for (const { offset, length, properties } of characterRuns) {
    const own = properties.charShapeId ?? -1,
      look = answer ? inAnswer(properties) : '',
      id = answer ? (alike.get(look) ?? own) : own,
      [shown, all] = count.get(id) ?? [0, 0];
    alike.set(look, id);
    add(runs, id, offset, length);
    if (answer) add(actual, own, offset, length);
    if (properties.underline || properties.strikethrough) lined.add(id);
    count.set(id, [shown + chars.slice(offset, offset + length).filter((char) => !isSpace(char)).length, all + length]);
  }
  const [first, second] = [...count].sort(([, a], [, b]) => b[0] - a[0] || b[1] - a[1]);
  const tied = second && first[1][0] === second[1][0] && first[1][1] === second[1][1];
  return { runs, lined, ...(first && !tied ? { main: first[0] } : {}), ...(answer ? { actual } : {}) };
}
/** The words in a format of their own (bold, colour, size …) without the spaces around them, and underlined blanks. */
function ownParts(text: string[], shapes: number[], { main, lined }: ParagraphFormats, from = 0, to = text.length): Span[] {
  const parts: Span[] = [];
  for (let start = from, end = from; start < to; start = end) {
    while (end < to && shapes[end] === shapes[start]) end++;
    if (shapes[start] === main) continue;
    const tokens = tokensOf(text, start, end);
    if (tokens.length) parts.push({ start: tokens[0].start, end: tokens.at(-1)!.end });
    else if (lined.has(shapes[start])) parts.push({ start, end });
  }
  return parts;
}
/** The words that have a format of their own in a paragraph after a change. */
export function ownWords(text: string, formats: ParagraphFormats): string[] {
  const chars = Array.from(text);
  return ownParts(chars, shapesOf(formats.runs), formats).map((part) => chars.slice(part.start, part.end).join(''));
}

/** This comparison runs beside the user interface, so what is too long or has too many formats is not searched to its end. */
const MAX_STEPS = 4_000_000;
const MAX_SEARCH = 8_000_000;
/** Finds where the words of old[from) stand in next[to), each place only once and only when it is certain. */
class Places {
  /** Where each old character stands in the new text by the smallest difference, or -1. */
  private same: Int32Array;
  /** The same for characters whose match proves something. */
  private stay: Int32Array;
  private taken: Uint8Array;
  private search = MAX_SEARCH;
  private found = new Map<string, { old: number[]; next: number[] }>();
  private lost = new Map<string, { gone: number[]; free: number[] }>();
  constructor(private old: string[], private from: Span, private next: string[], private to: Span) {
    this.same = new Int32Array(old.length).fill(-1);
    this.stay = new Int32Array(old.length).fill(-1);
    this.taken = new Uint8Array(next.length);
    let a = from.start,
      b = to.start,
      onlyDeleted = true;
    try {
      for (const { kind, text } of rewriteDiff(old.slice(from.start, from.end).join(''), next.slice(to.start, to.end).join(''), MAX_STEPS)) {
        const length = Array.from(text).length;
        if (kind === 'equal') for (let i = 0; i < length; i++) this.same[a + i] = b + i;
        else if (kind === 'insert') onlyDeleted = false;
        if (kind !== 'insert') a += length;
        if (kind !== 'delete') b += length;
      }
    } catch {
      this.same.fill(-1); // Too long to compare; only words that are there as they were can be found.
    }
    // A single character that two texts share proves nothing unless nothing new was written; a stretch of two letters does, or one that reaches an end of both.
    const { same, stay } = this;
    for (let start = from.start, end = start; start < from.end; start = end) {
      end = start + 1;
      if (same[start] < 0) continue;
      while (end < from.end && same[end] === same[end - 1] + 1) end++;
      if (onlyDeleted || letters(old.slice(start, end)) > 1 || (start === from.start && same[start] === to.start) || (end === from.end && same[end - 1] === to.end - 1))
        for (let i = start; i < end; i++) stay[i] = same[i];
    }
  }
  private occurrences(part: Span): { old: number[]; next: number[] } {
    const word = this.old.slice(part.start, part.end),
      key = JSON.stringify([word.join(''), inWord(this.old, part.start), inWord(this.old, part.end), inTerm(this.old, part.end)]);
    let found = this.found.get(key);
    if (!found) {
      const all = (text: string[], within: Span): number[] => {
        const places: number[] = [];
        for (let at = within.start; at + word.length <= within.end && this.search-- > 0; at++)
          if (word.every((char, i) => text[at + i] === char) && !isPiece(text, { start: at, end: at + word.length }, this.old, part)) places.push(at);
        return places;
      };
      this.found.set(key, found = { old: all(this.old, this.from), next: all(this.next, this.to) });
    }
    return found;
  }
  /** Whether every character of the span stays, in one row. */
  private row(start: number, end: number): boolean {
    const at = this.stay[start];
    for (let i = start; i < end; i++) if (at < 0 || this.stay[i] !== at + i - start) return false;
    return true;
  }
  /** The same word where the smallest difference keeps it, unless that is the beginning of a longer one and the word stands alone elsewhere: 안전 기준 → 안전교육 … 안전 점검. */
  private kept({ start, end }: Span): Span | undefined {
    if (!this.row(start, end)) return undefined;
    const { old, next } = this,
      place = { start: this.stay[start], end: this.stay[start] + end - start };
    if (isPiece(next, place, old, { start, end })) return undefined;
    const longer = isLetter(old[end - 1]) && !isLetter(old[end]) && isLetter(next[place.end]);
    return longer && this.occurrences({ start, end }).next.some((at) => !isLetter(next[at + end - start])) ? undefined : place;
  }
  /** The same word at another place, one that is not there because another such word stays. Of several, those followed as the old one is (예산을, 안전 점검), then the first ones. */
  private moved(part: Span): Span | undefined {
    if (!tokensOf(this.old, part.start, part.end).length) return undefined;
    const { old, next } = this,
      length = part.end - part.start,
      word = old.slice(part.start, part.end).join('');
    let lost = this.lost.get(word);
    if (!lost) {
      const found = this.occurrences(part),
        stay = new Set<number>(),
        gone = found.old.filter((start) => {
          const place = this.kept({ start, end: start + length });
          if (place) stay.add(place.start);
          return !place;
        });
      let free = found.next.filter((at) => !stay.has(at));
      // One letter or sign is found again only when as many are there as were lost.
      if (letters(old.slice(part.start, part.end)) < 2 && free.length !== gone.length) free = [];
      if (gone.length && free.length > gone.length) {
        const [char, letter] = [old[part.end], isLetter(old[part.end])],
          like = (at: number): number => (next[at + length] === char ? 2 : isLetter(next[at + length]) === letter ? 1 : 0);
        free = [...free].sort((a, b) => like(b) - like(a) || a - b).slice(0, gone.length).sort((a, b) => a - b);
      }
      this.lost.set(word, lost = { gone, free });
    }
    const { gone, free } = lost;
    const at = free[gone.indexOf(part.start)];
    return at === undefined ? undefined : { start: at, end: at + length };
  }
  /** Where the first character from here on that stays is now. */
  private following(at: number): number {
    while (at < this.from.end && this.stay[at] < 0 && this.search-- > 0) at++;
    return at < this.from.end ? this.stay[at] : this.to.end;
  }
  /** What stands in its place now, when its neighbours on both sides stay: 1,200억 원 → 1,350억 원. */
  private changed(part: Span): Span | undefined {
    const { old, next, stay, from, to } = this,
      { start, end } = part;
    const beside = (i: number, step: number): number => {
      while (i >= from.start && i < from.end && isSpace(old[i])) i += step;
      return i;
    };
    const words = tokensOf(old, start, end).length,
      first = words > 0 && stay[start] >= 0,
      last = words > 0 && stay[end - 1] >= 0,
      before = beside(start - 1, -1),
      after = beside(end, 1),
      // How far its neighbours let it reach, when they stay.
      lowest = before < from.start ? to.start : stay[before] >= 0 ? stay[before] + 1 : undefined,
      highest = after >= from.end ? to.end : stay[after] >= 0 ? stay[after] : undefined;
    const left = first ? stay[start] : lowest,
      right = last ? stay[end - 1] + 1 : highest;
    if (left === undefined || right === undefined || left >= right) return undefined;
    // A piece of a longer word or number now: all of it, but only between neighbours that stay.
    let wide = left,
      far = right;
    while (wide > to.start && inWord(next, wide) && !inWord(old, start)) wide--;
    while (far < to.end && inTerm(next, far) && !inTerm(old, end)) far++;
    // A word that is still there in full may grow a little at its end, as far as the next text that stays: The report is → The reports are.
    const grown = first && last && lowest !== undefined && 2 * (far - right) <= right - left,
      most = highest ?? (grown ? this.following(end) : undefined);
    if ((wide < left && (lowest === undefined || wide < lowest)) || (far > right && (most === undefined || far > most))) return undefined;
    let tokens = tokensOf(next, wide, far);
    const more = tokens.length - words;
    // What is written on an underlined blank takes its line.
    if (!words) return tokens.length ? { start: tokens[0].start, end: tokens.at(-1)!.end } : { start: wide, end: far };
    if (more > 0 && first !== last) tokens = last ? tokens.slice(more) : tokens.slice(0, -more);
    else if (more > 0 && !first) return undefined;
    if (!tokens.length) return undefined;
    const place = { start: tokens[0].start, end: tokens.at(-1)!.end };
    return letters(next.slice(place.start, place.end)) || !letters(old.slice(start, end)) ? place : undefined;
  }
  /** What is left of it: the longest run of its words that is still there, when that is half of them or more. */
  private rest(part: Span): Span | undefined {
    const { old, next, stay, to } = this,
      tokens = tokensOf(old, part.start, part.end),
      wordy = (span: Span): boolean => letters(old.slice(span.start, span.end)) > 1;
    let best: Span | undefined;
    for (let i = 0; i < tokens.length; i++) {
      if (!this.row(tokens[i].start, tokens[i].end)) continue;
      const shift = stay[tokens[i].start] - tokens[i].start,
        // The difference may give the letters at the ends of such a run to other words, so the texts tell how far it goes.
        same = (start: number, end: number): boolean => {
          for (let k = start; k < end; k++) if (this.search-- <= 0 || k + shift < to.start || k + shift >= to.end || old[k] !== next[k + shift]) return false;
          return true;
        },
        there = (a: number, b: number): Span => ({ start: tokens[a].start + shift, end: tokens[b].end + shift }),
        whole = (a: number, b: number): boolean => !isPiece(next, there(a, b), old, { start: tokens[a].start, end: tokens[b].end });
      let a = i,
        b = i;
      while (a > 0 && same(tokens[a - 1].start, tokens[a].start)) a--;
      while (b + 1 < tokens.length && same(tokens[b].end, tokens[b + 1].end)) b++;
      i = b;
      // The words at its ends may be pieces of longer ones now.
      if (a < b && !whole(a, a)) a++;
      if (a < b && !whole(a, b)) b--;
      if (2 * (b - a + 1) < tokens.length || !whole(a, b) || !wordy({ start: tokens[a].start, end: tokens[b].end })) continue;
      const place = there(a, b);
      if (!best || place.end - place.start > best.end - best.start) best = place;
    }
    if (best || tokens.length > 20) return best;
    const runs = tokens.flatMap((first, i) => tokens.slice(i).flatMap((last, k) => (2 * (k + 1) >= tokens.length ? [{ start: first.start, end: last.end }] : [])));
    for (const some of runs.sort((a, b) => b.end - b.start - (a.end - a.start))) {
      const place = wordy(some) ? this.moved(some) : undefined;
      if (place) return place;
    }
    return undefined;
  }
  /** Whether it was only deleted, alone or with the text around it: nothing new stands between the nearest characters that stay. */
  private deleted({ start, end }: Span): boolean {
    const { next, stay, from, to } = this;
    let before = start - 1,
      after = end;
    while (before >= from.start && stay[before] < 0 && this.search-- > 0) before--;
    while (after < from.end && stay[after] < 0 && this.search-- > 0) after++;
    if (this.search <= 0) return false;
    const left = before < from.start ? to.start : stay[before] + 1,
      right = after >= from.end ? to.end : stay[after];
    for (let i = left; i < right; i++) if (!isSpace(next[i])) return false;
    return true;
  }
  /** One place for each part; none where a word was deleted, and undefined where its place is not certain. */
  of(parts: Span[]): (Span | 'deleted' | undefined)[] {
    const found: (Span | 'deleted' | undefined)[] = parts.map((part) => this.take(this.kept(part)));
    for (const way of [(part: Span) => this.moved(part), (part: Span) => this.changed(part), (part: Span) => this.rest(part)])
      parts.forEach((part, i) => { found[i] ??= this.take(way(part)); });
    return found.map((place, i) => place ?? (this.deleted(parts[i]) ? 'deleted' : undefined));
  }
  /** The words that have no place, and whether each is still in the new text as one that had no such format. */
  gone(words: Span[], parts: Span[]): OwnWord[] {
    const own = new Uint8Array(this.old.length),
      left = new Map<{ old: number[]; next: number[] }, boolean>();
    for (const { start, end } of parts) own.fill(1, start, end);
    return words.map((part) => {
      const found = this.occurrences(part),
        length = part.end - part.start;
      let elsewhere = left.get(found);
      if (elsewhere === undefined) left.set(found, elsewhere = found.next.length > 0 && found.old.some((at) => !own.subarray(at, at + length).includes(1)));
      return { ...wordAt(this.old, part), elsewhere };
    });
  }
  private take(place: Span | undefined): Span | undefined {
    if (!place) return undefined;
    for (let i = place.start; i < place.end; i++) if (this.taken[i]) return undefined;
    this.taken.fill(1, place.start, place.end);
    return place;
  }
}

type Piece = Span & { text: string };
/** Where new text may go when nothing in its format is replaced: characters that may be typed again next to it, and those whose line shows on a space. */
type Room = Span & { lined: Set<number> };
/** The change from old[from, to) to `text` in ranges that are never empty and stay inside one format each; new text goes into `shape`. */
function pieces(old: string[], shapes: number[], from: number, to: number, text: string[], shape: number | undefined, room: Room): Piece[] | undefined {
  let start = from,
    end = to,
    head = 0,
    tail = text.length;
  while (start < end && head < tail && old[start] === text[head]) { start++; head++; }
  while (start < end && head < tail && old[end - 1] === text[tail - 1]) { end--; tail--; }
  const added = text.slice(head, tail).join('');
  const split = (a: number, b: number, put?: number): Piece[] => {
    const list: Piece[] = [];
    for (let at = a, stop = a; at < b; at = stop) {
      while (stop < b && shapes[stop] === shapes[at]) stop++;
      list.push({ start: at, end: stop, text: put !== undefined && at <= put && put < stop ? added : '' });
    }
    return list;
  };
  if (!added) return split(start, end);
  const inside = Array.from({ length: end - start }, (_, i) => start + i),
    fits = inside.filter((i) => shapes[i] === shape);
  if (fits.length) return split(start, end, fits.find((i) => !isSpace(old[i])) ?? fits[0]);
  // Nothing in that format is replaced: type the nearest such character again with the new text next to it.
  let before = start - 1,
    after = end;
  while (before >= room.start && shapes[before] !== shape && isSpace(old[before])) before--;
  while (after < room.end && shapes[after] !== shape && isSpace(old[after])) after++;
  if (before >= room.start && shapes[before] === shape)
    return [{ start: before, end: before + 1, text: old.slice(before, start).join('') + added }, ...split(before + 1, end)];
  if (after < room.end && shapes[after] === shape)
    return [...split(start, after), { start: after, end: after + 1, text: added + old.slice(end, after + 1).join('') }];
  // A space shows no format, so it may stand in any that draws no line.
  if (added.trim()) return undefined;
  const plain = (i: number): boolean => !room.lined.has(shapes[i]);
  const host = inside.find(plain);
  if (host !== undefined) return split(start, end, host);
  if (start > room.start && plain(start - 1)) return [{ start: start - 1, end: start, text: old[start - 1] + added }, ...split(start, end)];
  return end < room.end && plain(end) ? [...split(start, end), { start: end, end: end + 1, text: added + old[end] }] : undefined;
}

type Changed = { start: number; removed: number; inserted: number };
/** The one stretch of old[from, to) that differs from next[from, until). */
function changedStretch(old: string[], next: string[], from = 0, to = old.length, until = next.length): Changed {
  let start = from,
    end = to,
    stop = until;
  while (start < end && start < stop && old[start] === next[start]) start++;
  while (end > start && stop > start && old[end - 1] === next[stop - 1]) { end--; stop--; }
  return { start, removed: end - start, inserted: stop - start };
}
/** One replacement of a found text (UTF-16 places in the paragraph); `asIs` for a number, whose digits keep the formats of their places. */
export type Replacement = ReplacementRanges[number] & { asIs?: boolean };
/** Whether new text makes one word or number with what stands before or after it: red → reduced, 5 → 15. */
function joins(old: string[], next: string[], { start, removed, inserted }: Changed): { before: boolean; after: boolean } {
  return {
    before: inserted > 0 && inTerm(next, start) && !inTerm(old, start),
    after: inserted > 0 && inTerm(next, start + inserted) && !inTerm(old, start + removed),
  };
}
/**
 * Whether the engine, which only sees both texts, would leave formats on other words without a refusal. It leaves each
 * format at its place when the changed stretch keeps its length, types new text in a format that may not be the one of the
 * word it becomes a part of, and takes a replaced text for the same text next to it.
 */
export function misleads(before: string, after: string, replaced?: Replacement[]): boolean {
  const old = Array.from(before),
    next = Array.from(after),
    seen = changedStretch(old, next),
    joined = joins(old, next, seen);
  if ((seen.removed > 1 && seen.removed === seen.inserted) || joined.before || joined.after) return true;
  if (replaced?.some((item) => item.asIs)) return true;
  const own = (replaced ?? []).flatMap(({ start, end, text }) => {
    const from = Array.from(before.slice(0, start)).length,
      { start: at, removed, inserted } = changedStretch(Array.from(before.slice(start, end)), Array.from(text));
    return removed || inserted ? [{ start: from + at, end: from + at + removed }] : [];
  });
  return own.length > 0 && (own[0].start !== seen.start || own.at(-1)!.end !== seen.start + seen.removed);
}
type Placed = { pieces: Piece[]; split: boolean; why?: undefined } | NoFit;
const wordAt = (old: string[], part: Span): OwnWord => ({ text: old.slice(part.start, part.end).join(''), at: part.start });
/** Places the change of old[from, to) to next[from, until). Text outside may be typed again as it is, but only in old[low, high). */
function place(old: string[], next: string[], shapes: number[], formats: ParagraphFormats, from: number, to: number, until: number, low = 0, high = old.length): Placed {
  const { main, lined } = formats,
    changed = changedStretch(old, next, from, to, until),
    end = changed.start + changed.removed,
    // Text that is only put in is typed with the character before it; at the start of a match with the first one, unless only the one before has the format of the paragraph.
    host = changed.start > from || (from > low && shapes[from] !== main && shapes[from - 1] === main) ? changed.start - 1 : from,
    shape = shapes[changed.removed ? changed.start : host],
    joined = joins(old, next, changed),
    parted = (joined.before && shapes[changed.start - 1] !== shape) || (joined.after && shapes[end] !== shape);
  if (!changed.inserted || (new Set(shapes.slice(changed.start, end)).size < 2 && !parted)) {
    const added = next.slice(changed.start, changed.start + changed.inserted).join('');
    if (changed.removed) return { split: false, pieces: runParts(formats.runs, changed.start, end).map((part, i) => ({ ...part, text: i ? '' : added })) };
    if (!added) return { split: false, pieces: [] };
    return { split: false, pieces: [{ start: host, end: host + 1, text: host < changed.start ? old[host] + added : added + old[host] }] };
  }
  const all = ownParts(old, shapes, formats, from, to),
    places = new Places(old, { start: from, end: to }, next, { start: from, end: until }),
    at = places.of(all),
    gone = all.filter((_, i) => !at[i]);
  if (gone.length) return { why: 'gone', words: places.gone(gone, all) };
  const parts = all.filter((_, i) => at[i] !== 'deleted'),
    found = at.filter((span): span is Span => span !== undefined && span !== 'deleted');
  // Words may change places with each other as long as the formats come in the same order.
  const order = parts.map((_, i) => i).sort((a, b) => found[a].start - found[b].start);
  if (order.some((k, i) => shapes[parts[k].start] !== shapes[parts[i].start])) return { why: 'moved', words: parts.map((part) => wordAt(old, part)) };
  const spots = order.map((k) => ({ ...found[k] }));

  // What lies between them takes the format of the paragraph, next to a character that has it.
  const reach = { start: from > low && shapes[from - 1] === main ? from - 1 : from, end: to < high && shapes[to] === main ? to + 1 : to };
  const list: Piece[] = [];
  for (let i = 0; i <= parts.length; i++) {
    const [left, right] = [parts[i - 1], parts[i]],
      start = left?.end ?? from,
      stop = right?.start ?? to,
      text = next.slice(spots[i - 1]?.end ?? from, spots[i]?.start ?? until);
    const room = { start: i ? start : reach.start, end: i === parts.length ? reach.end : stop, lined };
    if (parts.length && room.start === room.end && text.length && text.every(isSpace)) {
      // No plain text there at all: a space stays with the word next to it whose format draws no line.
      const open = (part: Span | undefined): boolean => !!part && !lined.has(shapes[part.start]);
      if (open(left)) { spots[i - 1].end += text.length; continue; }
      if (open(right)) { spots[i].start -= text.length; continue; }
    }
    const some = pieces(old, shapes, start, stop, text, main, room);
    if (!some) return { why: 'no-place', words: parts.length ? [{ ...wordAt(old, right ?? left), side: right ? 'before' : 'after' }] : [] };
    list.push(...some);
  }
  parts.forEach((part, i) => list.push(...pieces(old, shapes, part.start, part.end, next.slice(spots[i].start, spots[i].end), shapes[part.start], { ...part, lined })!));
  return { split: true, pieces: list };
}
function runParts(runs: RewriteShapeRun[], from: number, to: number): Span[] {
  return runs.map((run) => ({ start: Math.max(from, run.startOffset), end: Math.min(to, run.endOffset) })).filter((part) => part.start < part.end);
}
/** The change at these places, and without them when the engine does the same by itself. */
function applied(before: string, after: string, formats: ParagraphFormats, list: Piece[], split: boolean): Fit {
  const old = Array.from(before),
    changed = changedStretch(old, Array.from(after)),
    { runs, actual = runs } = formats,
    units = [0];
  for (const char of old) units.push(units.at(-1)! + char.length);
  const ranges = list
    .flatMap((piece) => (formats.actual ? runParts(actual, piece.start, piece.end).map((part, i) => ({ ...part, text: i ? '' : piece.text })) : [piece]))
    .sort((a, b) => a.start - b.start)
    .map(({ start, end, text }) => ({ start: units[start], end: units[end], text }));
  if (!ranges.length) return { runs };
  const mixed = (): never => { throw new Error('mixed formats'); },
    spans = replacementSpans(before, after, ranges),
    kept = rangeShapes(runs, spans, changed, mixed);
  try {
    const alone = shapesOf(rangeShapes(actual, undefined, changed, mixed)),
      now = shapesOf(rangeShapes(actual, spans, changed, mixed));
    if (alone.every((id, i) => id === now[i])) return { runs: kept, ...(split ? { split } : {}) };
  } catch {
    // The engine takes this only in pieces.
  }
  return { runs: kept, ranges, ...(split ? { split } : {}) };
}
/**
 * Fits a new text of one paragraph to its character formats. A change that only deletes one stretch or stays inside
 * one format needs nothing. In any other, a word in a format of its own keeps it where the new text still has the
 * word, where its neighbours on both sides show what took its place, or on what is left of it, and takes it along
 * when it is only deleted; all other new text takes the format of the paragraph.
 */
export function fitFormats(before: string, after: string, formats: ParagraphFormats): Fit {
  const old = Array.from(before),
    next = Array.from(after),
    shapes = shapesOf(formats.runs);
  // Formats that are not known in full are for the engine to judge.
  if (!old.length || shapes.length !== old.length) return { runs: formats.runs };
  const fit = place(old, next, shapes, formats, 0, old.length, next.length);
  return fit.why ? fit : applied(before, after, formats, fit.pieces, fit.split);
}
/** Fits several replacements in one paragraph, each inside its own match. The text and the formats around it stay. */
export function fitReplacements(before: string, replaced: Replacement[], formats: ParagraphFormats): Fit {
  const old = Array.from(before),
    shapes = shapesOf(formats.runs),
    size = (text: string): number => Array.from(text).length,
    list: Piece[] = [];
  if (!old.length || shapes.length !== old.length) return { runs: formats.runs };
  let split = false,
    after = '',
    done = 0;
  for (const [i, { start, end, text, asIs }] of replaced.entries()) {
    const from = size(before.slice(0, start)),
      to = from + size(before.slice(start, end)),
      following = replaced[i + 1];
    // Each character is typed again by one replacement only.
    const low = Math.max(size(before.slice(0, done)), ...list.slice(-1).map((piece) => piece.end)),
      high = following ? size(before.slice(0, following.start)) : old.length;
    after += before.slice(done, start) + text;
    done = end;
    if (asIs) {
      if (size(text) !== to - from && new Set(shapes.slice(from, to)).size > 1) return { why: 'gone', words: ownParts(old, shapes, formats, from, to).map((part) => wordAt(old, part)), item: i };
      list.push({ start: from, end: to, text });
      continue;
    }
    const fit = place(old, [...old.slice(0, from), ...Array.from(text), ...old.slice(to)], shapes, formats, from, to, from + size(text), low, high);
    if (fit.why) return { ...fit, item: i };
    list.push(...fit.pieces.sort((a, b) => a.start - b.start));
    split ||= fit.split;
  }
  return applied(before, after + before.slice(done), formats, list, split);
}
