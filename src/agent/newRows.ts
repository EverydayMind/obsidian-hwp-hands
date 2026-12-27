import type { Table } from '../api';
import { LT } from '../i18n/locale';
import { brokenSums, type BrokenSum } from './brokenSums';

/** A cell of a new row by its place once the rows are added, counted from 1. */
export interface NewCell { row: number; col: number; text: string }

/**
 * The table with empty rows below row `after` (1-based), as it is once they are added: the row right above gives them its shape.
 * Cells that were there keep their index; the new ones get numbers of their own.
 */
export function withNewRows(table: Table, after: number, count: number): { table: Table; added: Table['cells'] } {
  const shape = table.cells.filter(cell => cell.row === after - 1);
  let index = Math.max(-1, ...table.cells.map(cell => cell.index));
  const added = Array.from({ length: count }, (_, number) => shape.map(cell => ({ ...cell, index: ++index, row: after + number, paragraphs: cell.paragraphs.slice(0, 1).map(paragraph => ({ ...paragraph, text: '' })) }))).flat();
  return { table: { ...table, rows: table.rows + count, cells: [...table.cells.map(cell => cell.row >= after ? { ...cell, row: cell.row + count } : cell), ...added] }, added };
}

/** The sums that were right and are not once these rows are in the table; places are those of the new table. */
export function newRowSums(table: Table, after: number, count: number, cells: readonly NewCell[], covered: readonly number[]): BrokenSum[] {
  const grown = withNewRows(table, after, count);
  return brokenSums(grown.table, new Map(cells.flatMap(item => {
    const cell = grown.added.find(added => added.row === item.row - 1 && added.col === item.col - 1);
    return cell ? [[cell.index, item.text] as const] : [];
  })), covered);
}

/** A text with numbers: what stands around them, and the numbers. "2026-07" is "#-#" with 2026 and 07. */
interface Numbered { form: string; numbers: string[] }
/** Longer texts are not labels that a table is ordered by. */
const LONGEST_LABEL = 40;
function numbered(text: string | undefined): Numbered | undefined {
  if (!text || text.length > LONGEST_LABEL) return undefined;
  const plain = text.replace(/\s+/g, (_, at: number) => /\d/.test(text[at - 1] ?? '') && /^\s+\d/.test(text.slice(at)) ? ' ' : ''), numbers = plain.match(/\d+/g);
  return numbers?.every(number => number.length <= 15) ? { form: plain.replace(/\d+/g, '#'), numbers } : undefined;
}
/**
 * Written the same way, and in a way whose order is certain: one number, or several that start with a year. "01/08/2026" may start with the day,
 * and "2026.9" may be a month or a decimal number; against "2026.10" the two readings disagree, with as many digits they agree.
 */
const alike = (a: Numbered, b: Numbered): boolean => a.form === b.form && (a.numbers.length === 1 || a.numbers[0].length === 4 && b.numbers[0].length === 4
  && (!/(?<![#.])#\.#(?![#.])/.test(a.form) || a.numbers.every((number, index) => number.length === b.numbers[index].length)));
const compare = (a: Numbered, b: Numbered): number => a.numbers.map((number, index) => Math.sign(Number(number) - Number(b.numbers[index]))).find(sign => sign) ?? 0;

/**
 * New rows between two rows of a table whose first column is in order (dates that start with the year, or numbers that go up or down by one,
 * written the same way, three rows or more), where they would break that order: says so and names the row below which they fit.
 * Undefined when that is not certain: a place above or below all of those rows, where a series may start again, another way of writing,
 * no place where the new rows fit, or one where this tool cannot add them.
 */
export function outOfOrder(table: Table, after: number, count: number, cells: readonly NewCell[]): { message: string; suggestion: string } | undefined {
  const column = new Map(table.cells.filter(cell => cell.col === 0 && cell.rowSpan === 1 && cell.colSpan === 1).map(cell => [cell.row, cell.paragraphs.map(paragraph => paragraph.text).join(' ').trim()]));
  const texts = Array.from({ length: count }, (_, index) => cells.find(cell => cell.row === after + 1 + index && cell.col === 1)?.text.trim() ?? '');
  const added = texts.map(numbered), first = added[0];
  if (!first || !added.every((value): value is Numbered => value !== undefined && alike(value, first))) return undefined;
  const at = (row: number): Numbered | undefined => { const value = numbered(column.get(row)); return value && alike(value, first) ? value : undefined; };
  let from = after - 1, to = after; // the rows right above and right below the new ones, counted from 0
  if (!at(from) || !at(to)) return undefined;
  while (at(from - 1)) from--;
  while (at(to + 1)) to++;
  const rows = Array.from({ length: to - from + 1 }, (_, index) => at(from + index)!), way = compare(rows[rows.length - 1], rows[0]);
  const inOrder = (list: Numbered[]): boolean => list.every((value, index) => !index || compare(value, list[index - 1]) * way >= 0);
  if (rows.length < 3 || !way || !inOrder(rows) || !inOrder(added)) return undefined;
  // Numbers that only happen to grow, such as those of three tickets, are no order; numbers that count are.
  if (first.numbers.length === 1 && !rows.every((value, index) => !index || Number(value.numbers[0]) - Number(rows[index - 1].numbers[0]) === way)) return undefined;
  const fits = (above: number): boolean => inOrder([...rows.slice(Math.max(0, above - 1), above), ...added, ...rows.slice(above, above + 1)]);
  const above = rows.filter(value => compare(value, first) * way <= 0).length, place = from + above;
  if (fits(after - from) || !fits(above) || !place) return undefined; // nothing can be added above the first row
  // At either end the series may go on in another notation: "2026-10-01" after "2026-09", but not "합계(7~9월)".
  const beyond = above === rows.length ? to + 1 : above ? undefined : from - 1, more = beyond === undefined ? undefined : numbered(column.get(beyond))?.numbers;
  if (more && (first.numbers.length === 1 ? more.length === 1 : more.length > 1 && more[0].length === 4)) return undefined;
  if (table.cells.some(cell => cell.rowSpan > 1 && cell.row < place && cell.row + cell.rowSpan >= place)) return undefined;
  const news = texts[0] + (count > 1 ? ` … ${texts[count - 1]}` : ''), next = place + 1, last = place + count;
  const name = (row: number): string | undefined => { const text = column.get(row - 1); return text && text.length > LONGEST_LABEL ? `${text.slice(0, LONGEST_LABEL)}…` : text; };
  return {
    message: LT({
      ko: () => {
        const row = (number: number): string => `${number}행${name(number) ? `(${name(number)})` : ''}`;
        return `이 표의 1열은 ${row(from + 1)}부터 ${row(to + 1)}까지 차례대로다. 새 행(${news})을 ${row(after)}과 ${row(after + 1)} 사이에 넣으면 차례가 깨지므로 아무것도 바꾸지 않았다. 차례에 맞는 자리는 ${row(place)} 아래다(insertRowAfter: ${place}, 새 행은 ${count > 1 ? `${next}~${last}` : next}행). 일부러 이 자리에 넣는 것이면 cells 없이 빈 행을 먼저 넣고 채워라.`;
      },
      en: () => {
        const row = (number: number): string => `row ${number}${name(number) ? ` (${name(number)})` : ''}`;
        return `Column 1 of this table is in order from ${row(from + 1)} to ${row(to + 1)}. Adding ${news} between ${row(after)} and ${row(after + 1)} would break that order, so nothing was changed. The place that keeps it is below ${row(place)}: insertRowAfter: ${place}, new ${count > 1 ? `rows ${next}–${last}` : `row ${next}`}. To put it here on purpose, insert an empty row without cells first, then fill it.`;
      },
    }),
    suggestion: `insertRowAfter: ${place}, cells[].row: ${count > 1 ? `${next}–${last}` : next}`,
  };
}
