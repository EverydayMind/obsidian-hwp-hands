import type { Table } from '../api';
import { LT } from '../i18n/locale';

/**
 * Sums that were right in a table before its cells were changed and are not right any more.
 *
 * Only arithmetic decides: a number that equals the numbers right before or right after it counts as their sum when
 * the same places add up in so many different rows (or columns), or with so many digits, that chance is unlikely.
 * No heading is read; whether the cell is a total is for the caller to say.
 */
export interface BrokenSum {
  /** Zero-based place of the number that no longer equals the sum. */
  row: number;
  col: number;
  /** The added numbers stand in this row (from-to are columns) or in this column (from-to are rows). */
  along: Along;
  from: number;
  to: number;
  /** Set when only some of the numbers from there to there are added: the subtotals, not what they add up themselves. */
  only?: number[];
  now: string;
  sum: string;
  /** True only once the numbers named before it are set right. */
  follows: boolean;
  /** The caller wrote this number in the same change. */
  rewritten: boolean;
  /** It is such a number or rests on one, so that it may be meant as it is. */
  doubt: boolean;
  /** The cell can be written by its row and column. */
  writable: boolean;
}

type Along = 'row' | 'column';
type Num = { units: bigint; places: number; blank?: true };
type Cell = {
  row: number;
  col: number;
  text: string;
  /** A number, zero for an empty cell or a dash, null for words. */
  before: Num | null;
  after: Num | null;
  /** What the cell would hold with the sums named so far set right. */
  then: Num | null;
  /** A total whose right value cannot be told. */
  unknown: boolean;
  changed: boolean;
  doubt: boolean;
  writable: boolean;
};
type Line = { cells: Map<number, Cell>; numbers: Array<{ at: number; cell: Cell; units: bigint }>; prefix: bigint[] };
type Place = { total: number; from: number; to: number };
type Sum = Place & { cell: Cell; parts: Cell[]; proof: number; open: boolean; only?: number[] };

const SIGNS = '-−–△▲';
const NUMBER = new RegExp(`^([${SIGNS}])?\\s*(\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.(\\d+))?$`);
const NOTHING = /^[-−–—ㅡ－]?$/;
/** Larger tables are lists, not tables whose totals someone keeps by hand. */
const MOST_CELLS = 3000;
/** Where nearly every run of numbers adds up (zeros, values that cancel out), no total can be told from chance. */
const MOST_RUNS = 100;
/** With negative numbers among them a sum can come back to the total after any distance. */
const MOST_SIGNED_PARTS = 300;
const RICHEST = 4;
/** Items, subtotals, totals and a grand total. */
const MOST_LEVELS = 3;
const MOST_TOLD = 12;

function parse(text: string): Num | null {
  if (NOTHING.test(text)) return { units: 0n, places: 0, blank: true };
  const found = NUMBER.exec(text);
  if (!found) return null;
  const [, sign, whole, fraction = ''] = found;
  const units = BigInt(whole.replaceAll(',', '') + fraction);
  return { units: sign ? -units : units, places: fraction.length };
}

const scaled = (value: Num, places: number): bigint => value.units * 10n ** BigInt(places - value.places);
const size = (value: bigint): bigint => (value < 0n ? -value : value);
const written = (value: Num | null): value is Num => !!value && !value.blank;

function same(a: Num, b: Num): boolean {
  const places = Math.max(a.places, b.places);
  return scaled(a, places) === scaled(b, places);
}

/** The sum in the manner of the numbers around it: thousands separators, sign and decimal places. */
function wording(value: Num, total: Cell, parts: Cell[]): string {
  const like = [total, ...parts].map((cell) => cell.text);
  const places = Math.max(value.places, total.after?.places ?? 0);
  const units = scaled(value, places);
  const digits = size(units).toString().padStart(places + 1, '0');
  const cut = digits.length - places;
  let whole = digits.slice(0, cut);
  if (!like.some((text) => /\d{4}/.test(text))) whole = whole.replace(/\B(?=(\d{3})+$)/g, ',');
  const sign = like.map((text) => NUMBER.exec(text)?.[1]).find(Boolean) ?? '-';
  return (units < 0n ? sign : '') + whole + (places ? '.' + digits.slice(cut) : '');
}

function lineOf(cells: Map<number, Cell>): Line {
  const numbers = [...cells].filter(([, cell]) => cell.before).sort((a, b) => a[0] - b[0]);
  const places = Math.max(0, ...numbers.map(([, cell]) => cell.before!.places));
  const prefix = [0n];
  const last = numbers.at(-1)?.[0] ?? -1;
  for (let at = 0; at <= last; at++) {
    const value = cells.get(at)?.before;
    prefix.push(prefix[at] + (value ? scaled(value, places) : 0n));
  }
  return { cells, prefix, numbers: numbers.map(([at, cell]) => ({ at, cell, units: scaled(cell.before!, places) })) };
}

function linesOf(cells: Cell[], along: Along): Line[] {
  const lines = new Map<number, Map<number, Cell>>();
  for (const cell of cells) {
    const [index, at] = along === 'row' ? [cell.row, cell.col] : [cell.col, cell.row];
    const line = lines.get(index);
    if (line) line.set(at, cell);
    else lines.set(index, new Map([[at, cell]]));
  }
  return [...lines.values()].map(lineOf);
}

const sumOf = ({ prefix }: Line, from: number, to: number): bigint =>
  prefix[Math.min(to + 1, prefix.length - 1)] - prefix[Math.min(from, prefix.length - 1)];

/** Where a number of this line equals the numbers right before or right after it. */
function runsOf({ numbers }: Line): Place[] {
  const runs: Place[] = [];
  const counting = numbers.filter((number) => number.units !== 0n), signed = counting.some((number) => number.units < 0n);
  let first = 0;
  for (const total of numbers) {
    while (first < counting.length && counting[first].at < total.at) first++;
    if (total.cell.before!.blank) continue;
    for (const step of [-1, 1]) {
      let sum = 0n, index = step < 0 ? first - 1 : first + (counting[first] === total ? 1 : 0);
      for (let count = 1; index >= 0 && index < counting.length; index += step, count++) {
        const { at, units } = counting[index];
        sum += units;
        if (signed ? count > MOST_SIGNED_PARTS : sum > total.units) break;
        if (count < 2 || sum !== total.units) continue;
        runs.push(step > 0 ? { total: total.at, from: total.at + 1, to: at } : { total: total.at, from: at, to: total.at - 1 });
        if (runs.length > MOST_RUNS) return [];
      }
    }
  }
  return runs;
}

function gcd(values: bigint[]): bigint {
  let a = 0n;
  for (let b of values) while (b) [a, b] = [b, a % b];
  return size(a) || 1n;
}

/**
 * How far the lines speak against chance, in powers of ten: a sum of 3 is met by chance one time in three, one of
 * 1,234 one time in a thousand. Common factors tell nothing (100 + 200 = 300 is 1 + 2 = 3), nor does a repeated line.
 */
function proofOf(lines: Line[], { total, from, to }: Place): { proof: number; holding: Line[] } | null {
  const seen = new Map<string, number>(), holding: Line[] = [];
  let against = 0;
  for (const line of lines) {
    const cell = line.cells.get(total);
    if (!written(cell?.before ?? null)) continue;
    const value = sumOf(line, total, total);
    const parts = line.numbers.filter(({ at, units }) => at >= from && at <= to && units !== 0n);
    if (sumOf(line, from, to) !== value) {
      if (parts.length > 1) against++;
      continue;
    }
    holding.push(line);
    if (parts.length < 2) continue;
    const shared = gcd([value, ...parts.map((part) => part.units)]);
    seen.set(`${value} ${parts[0].units} ${parts.at(-1)!.units}`, Math.log10(Number(size(value) / shared) || 1));
  }
  if (holding.length < against) return null;
  return { proof: [...seen.values()].reduce((sum, value) => sum + value, 0), holding };
}

/** A cell just outside the added ones that turned into a number: whether it belongs to the sum cannot be told. */
function openEnd(line: Line, { total, from, to }: Place): boolean {
  const step = from > total ? 1 : -1;
  for (let at = (step > 0 ? to : from) + step; ; at += step) {
    const cell = line.cells.get(at);
    if (!cell || (cell.before && cell.before.units !== 0n)) return false;
    if (cell.changed && cell.after && cell.after.units !== 0n) return true;
  }
}

function sumsOf(lines: Line[]): Sum[] {
  const counts = lines.map((line) => line.numbers.length), most = Math.max(3, ...counts);
  // Among many possible places chance finds one sooner. The 1 lets about two of a thousand random tables pass.
  const needed = 1 + Math.log10((most - 1) * (most - 2));
  const touched = lines.filter((line) => [...line.cells.values()].some((cell) => cell.changed));
  const richest = [...lines].sort((a, b) => b.numbers.length - a.numbers.length).slice(0, RICHEST);
  const places = new Map<string, Place>();
  for (const line of new Set([...touched, ...richest]))
    for (const place of runsOf(line)) places.set(`${place.total}:${place.from}:${place.to}`, place);
  const best = new Map<Cell, Sum>();
  for (const place of places.values()) {
    const found = proofOf(lines, place);
    if (!found || found.proof < needed) continue;
    for (const line of found.holding) {
      const cell = line.cells.get(place.total)!, known = best.get(cell);
      if (known && (known.proof > found.proof || (known.proof === found.proof && known.to - known.from >= place.to - place.from))) continue;
      const parts = [...line.cells].filter(([at]) => at >= place.from && at <= place.to).map(([, part]) => part);
      best.set(cell, { ...place, cell, parts, proof: found.proof, open: openEnd(line, place) });
    }
  }
  return [...best.values()];
}

/** The sums of all rows or columns; what a subtotal adds up is then left out, so that the total of the subtotals shows. */
function allSums(cells: Cell[], along: Along): Array<Sum & { along: Along }> {
  const sums = new Map<Cell, Sum>(), added = new Set<Cell>();
  let lines = linesOf(cells, along);
  for (let level = 0; level < MOST_LEVELS; level++) {
    const found = sumsOf(lines).filter((sum) => !sums.has(sum.cell));
    if (!found.length) break;
    for (const sum of found) {
      const at = (part: Cell): number => (along === 'row' ? part.col : part.row);
      const line = along === 'row' ? sum.cell.row : sum.cell.col;
      const left = [...added].some((part) => (along === 'row' ? part.row : part.col) === line && at(part) >= sum.from && at(part) <= sum.to);
      sums.set(sum.cell, left ? { ...sum, only: sum.parts.filter((part) => part.before).map(at).sort((a, b) => a - b) } : sum);
    }
    for (const sum of found) for (const part of sum.parts) added.add(part);
    lines = lines.map((line) => lineOf(new Map([...line.cells].filter(([, cell]) => !added.has(cell)))));
  }
  return [...sums.values()].filter((sum) => !sum.open).map((sum) => ({ ...sum, along }));
}

/** The sum of the cells as they are or as they would be; null when it cannot be told. */
function add(parts: Cell[], when: 'after' | 'then'): Num | null {
  let sum: Num = { units: 0n, places: 0 };
  for (const part of parts) {
    const value = part[when];
    if (part.unknown) return null;
    if (!value) {
      if (part.changed && part.before) return null;
      continue;
    }
    const places = Math.max(sum.places, value.places);
    sum = { units: scaled(sum, places) + scaled(value, places), places };
  }
  return sum;
}

/** `covered` are the cells that the next call could not write, because an object lies over them. */
export function brokenSums(table: Table, changed: ReadonlyMap<number, string>, covered: readonly number[] = []): BrokenSum[] {
  if (table.cells.length > MOST_CELLS) return [];
  const cells = table.cells.filter((cell) => cell.rowSpan === 1 && cell.colSpan === 1).map((cell): Cell => {
    const old = cell.paragraphs.map((paragraph) => paragraph.text).join('\n').trim();
    const text = changed.get(cell.index)?.trim() ?? old, after = parse(text);
    return { row: cell.row, col: cell.col, text, before: parse(old), after, then: after, unknown: false, doubt: false,
      changed: changed.has(cell.index), writable: cell.paragraphs.length === 1 && !covered.includes(cell.index) };
  });
  // A merged cell takes no part in a sum. When it holds a number inside the range, the added places are named one by one.
  const merged = table.cells.filter((cell) => (cell.rowSpan > 1 || cell.colSpan > 1) && written(parse((changed.get(cell.index) ?? cell.paragraphs.map((paragraph) => paragraph.text).join('\n')).trim())));
  const passed = ({ along, from, to, cell }: ReturnType<typeof allSums>[number]): boolean => merged.some((other) => {
    const [line, start, size, first, span] = along === 'row' ? [cell.row, other.row, other.rowSpan, other.col, other.colSpan] : [cell.col, other.col, other.colSpan, other.row, other.rowSpan];
    return line >= start && line < start + size && first <= to && first + span > from;
  });
  const sums = new Map<Cell, ReturnType<typeof allSums>>();
  for (const sum of [...allSums(cells, 'row'), ...allSums(cells, 'column')])
    if (written(sum.cell.after)) sums.set(sum.cell, [...sums.get(sum.cell) ?? [], !sum.only && passed(sum)
      ? { ...sum, only: sum.parts.filter((part) => written(part.after)).map((part) => (sum.along === 'row' ? part.col : part.row)).sort((a, b) => a - b) } : sum]);
  const told: BrokenSum[] = [], open = new Set<Cell>(), done = new Set<Cell>();
  // The parts first: a total of other totals is judged with these set right.
  const settle = (cell: Cell): void => {
    const own = sums.get(cell);
    if (!own || done.has(cell)) return;
    open.add(cell);
    let ring = false;
    for (const part of new Set(own.flatMap((sum) => sum.parts))) {
      if (open.has(part)) ring = true;
      else settle(part);
    }
    open.delete(cell);
    done.add(cell);
    const known = ring ? [] : own.flatMap((sum) => {
      const value = add(sum.parts, 'then'), now = add(sum.parts, 'after');
      return value ? [{ ...sum, value, follows: !now || !same(value, now) }] : [];
    });
    // Words took the place of a number, or the row says one number and the column another.
    if (!known.length || known.some((sum) => !same(sum.value, known[0].value))) {
      cell.unknown = !cell.changed;
      return;
    }
    const { along, from, to, only, parts, value, follows } = known.find((sum) => !sum.follows) ?? known[0];
    if (same(value, cell.then!)) return;
    cell.doubt = cell.changed || known.some((sum) => sum.parts.some((part) => part.doubt));
    told.push({ row: cell.row, col: cell.col, along, from, to, ...(only ? { only } : {}), now: cell.text, sum: wording(value, cell, parts),
      follows, rewritten: cell.changed, doubt: cell.doubt, writable: cell.writable });
    cell.then = value;
  };
  for (const cell of [...sums.keys()].sort((a, b) => a.row - b.row || a.col - b.col)) settle(cell);
  return [...told.filter((sum) => !sum.follows), ...told.filter((sum) => sum.follows)];
}

/** Those that the sentences name. */
export const namedSums = (broken: BrokenSum[]): BrokenSum[] => broken.slice(0, MOST_TOLD);
/** The sentences for the caller; empty when nothing was broken. */
export function brokenSumsNotice(broken: BrokenSum[]): string {
  if (!broken.length) return '';
  const told = namedSums(broken), rest = broken.length - told.length;
  const left = told.filter((item) => !item.doubt), doubtful = told.filter((item) => item.doubt);
  const cells = left.every((item) => item.writable)
    ? JSON.stringify(left.map((item) => ({ row: item.row + 1, col: item.col + 1, text: item.sum }))) : '';
  return LT({
    ko: () => {
      const fact = (item: BrokenSum) => {
        const place = `${item.row + 1}행 ${item.col + 1}열`, range = item.only?.map((at) => at + 1).join('·') ?? `${item.from + 1}~${item.to + 1}`;
        if (item.follows) return `${item.doubt ? '모두 고치면' : '그러면'} ${place}도 ${item.now} → ${item.sum}이다.`;
        const parts = item.along === 'row' ? `${item.row + 1}행 ${range}열` : `${range}행 ${item.col + 1}열`;
        return `${item.rewritten ? '이번에 적은 ' : ''}${place}은 ${item.now}인데 ${parts}을 더하면 ${item.sum}이다.`;
      };
      const way = cells ? `같은 표에 overwrite: true와 cells: ${cells}를 주어 ` : '';
      return [
        ' 고치기 전에는 맞던 합이 이제 맞지 않는다.',
        ...left.map(fact), ...(left.length ? [`합계 칸이면 ${way}함께 고쳐라. 고치지 않으면 합계가 맞지 않게 됐다고 답에 적어라.`] : []),
        ...doubtful.map(fact), ...(doubtful.length ? ['잘못 적은 것이면 고치고, 사용자가 정해 준 값이면 그대로 두고 더한 값과 다르다고 알려라.'] : []),
        ...(rest ? [`이런 곳이 ${rest}곳 더 있다.`] : []),
      ].join(' ');
    },
    en: () => {
      const fact = (item: BrokenSum) => {
        const place = `ow ${item.row + 1}, column ${item.col + 1}`, range = item.only?.map((at) => at + 1).join(', ') ?? `${item.from + 1}–${item.to + 1}`;
        if (item.follows) return `${item.doubt ? 'With all of this corrected,' : 'Then'} r${place} changes from ${item.now} to ${item.sum}.`;
        const parts = item.along === 'row' ? `columns ${range} of row ${item.row + 1}` : `rows ${range} of column ${item.col + 1}`;
        return `R${place}${item.rewritten ? ', written in this edit,' : ''} says ${item.now}, but ${parts} add up to ${item.sum}.`;
      };
      const way = cells ? ` in the same table with overwrite: true and cells: ${cells}` : ' too';
      return [
        ' Sums that were right before this edit no longer are.',
        ...left.map(fact), ...(left.length ? [`If these cells are totals, correct them${way}. If you leave them, say in your answer that totals no longer add up.`] : []),
        ...doubtful.map(fact), ...(doubtful.length ? ['Correct it if it is a slip; if the user gave the number, keep it and say that it differs from the sum.'] : []),
        ...(rest ? [`There are ${rest} more such places.`] : []),
      ].join(' ');
    },
  });
}
