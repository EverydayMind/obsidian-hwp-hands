import type { Table } from '../api';
import { LT } from '../i18n/locale';

/** The handle of a table (…:t2), of a row (…:t2:r4) or of a cell (…:t2:r4c1). None of them is a paragraph. */
const PART = /^([^:]+:t\d+)(?::r([1-9]\d*)(?:c([1-9]\d*))?)?$/;
/** The handle of a paragraph in a cell (…:t2:r4c1.p1). */
const CELL_PARAGRAPH = /^([^:]+:t(\d+)):r(\d+)c(\d+)\.p\d+$/;

export type ParagraphAction = 'set' | 'insert_after' | 'insert_before' | 'delete';
export interface Advice { message: string; suggestion: string }
export interface Part { table: string; number: number; row: number; col: number }
/** What the document says about the table: undefined when it could not be read. `host` is the paragraph that holds the table. */
export interface Around { table?: Table; host?: string }

export function tablePart(handle: string): Part | undefined {
  const found = PART.exec(handle);
  return found ? { table: found[1], number: Number(/\d+$/.exec(found[1])![0]), row: Number(found[2] ?? 0), col: Number(found[3] ?? 0) } : undefined;
}
export function cellOf(handle: string): Part | undefined {
  const found = CELL_PARAGRAPH.exec(handle);
  return found ? { table: found[1], number: Number(found[2]), row: Number(found[3]), col: Number(found[4]) } : undefined;
}
/** A row that a cell spans from above or to below: update_table does not add a row next to it. */
const spanned = (table: Table | undefined, row: number): boolean =>
  !!table?.cells.some(cell => cell.rowSpan > 1 && row - 1 >= cell.row && row - 1 < cell.row + cell.rowSpan);
/** The text of a row of cells: "a | b | c", or as many paragraphs as the table has columns. */
const rowOfCells = (lines: readonly string[], table: Table | undefined): boolean =>
  lines.some(line => line.includes('|')) || (lines.length > 1 && lines.length === table?.cols);

/** The call that adds a row and fills it; without a row that can be used, how to give one. */
export function addRow(handle: string, row: number, table?: Table): string {
  if (row > 0 && spanned(table, row)) return LT({
    ko: () => `표에 행을 넣는 일은 update_table이 하지만 ${row}행에는 세로로 병합된 칸이 있어 그 아래에 행을 넣지 못한다. 그 자리의 행은 사람이 화면에서 넣는다.`,
    en: () => `update_table adds table rows, but row ${row} has vertically merged cells and no row can be added below it. A person adds a row there onscreen.` });
  return row > 0 && row <= (table?.rows ?? row)
    ? LT({ ko: () => `표에 행을 넣는 일은 update_table이 한다: {"table":"${handle}","insertRowAfter":${row},"cells":[{"row":${row + 1},"col":1,"text":"…"},…]}로 ${row}행 아래에 새 행(${row + 1}행)을 넣고 채운다.`,
      en: () => `update_table adds table rows: {"table":"${handle}","insertRowAfter":${row},"cells":[{"row":${row + 1},"col":1,"text":"…"},…]} adds a new row (row ${row + 1}) below row ${row} and fills it.` })
    : LT({ ko: () => '표에 행을 넣는 일은 update_table이 한다. insertRowAfter에 행 번호를 주면 그 행 아래에 새 행이 생기고, 새 행의 cells를 함께 주면 채운다.',
      en: () => 'update_table adds table rows. insertRowAfter takes a row number and adds a new row below that row; cells of the new row, given with it, fill it.' });
}
const byTable = (): string => LT({ ko: () => '표의 행과 칸은 update_table로 고친다.', en: () => 'Change rows and cells of a table with update_table.' });
export const rowOnly = (): string => LT({ ko: () => '표에 행을 넣는 일은 update_table의 insertRowAfter가 한다.', en: () => 'insertRowAfter of update_table adds a table row.' });

/**
 * Why a tool that takes paragraphs refuses the handle of a table, a row or a cell, and the call that does the work.
 * Text that is a row of cells gets the way to add a row and nothing else.
 */
export function tablePartAdvice(handle: string, action: ParagraphAction, lines: readonly string[] = [], around: Around = {}, bodyOnly = false): Advice | undefined {
  const part = tablePart(handle);
  if (!part) return undefined;
  const { row, col } = part, { table, host } = around;
  const what = LT({
    ko: () => `${handle}${/[2459]$/.test(handle) ? '는' : '은'} ${row ? `표 ${part.table}의 ${row}행${col ? ` ${col}열 칸` : ''}` : '표'} 핸들이고 문단 핸들이 아니다.`,
    en: () => `${handle} is the handle of ${row ? `${col ? `column ${col} in ` : ''}row ${row} of table ${part.table}` : 'a table'}, not of a paragraph.`,
  });
  const say = (way: string, suggestion = byTable()): Advice => ({ message: `${what} ${way}`, suggestion });
  // A cell under a merged one has no paragraph: the merged cell has.
  const cell = col ? table?.cells.find(item => row - 1 >= item.row && row - 1 < item.row + item.rowSpan && col - 1 >= item.col && col - 1 < item.col + item.colSpan) : undefined;
  const place = (item: Table['cells'][number]): string => `${part.table}:r${item.row + 1}c${item.col + 1}`;
  const inside = !col || bodyOnly ? undefined : !table ? `${handle}.p1` : cell ? `${place(cell)}.p1` : undefined;
  const outside = (): string => LT({
    ko: () => `표 앞이나 뒤에 문단을 넣으려면 ${host ? `표가 놓인 문단(${host})` : '그 자리의 본문 문단'}을 target으로 준다.`,
    en: () => `To insert a paragraph before or after the table, give ${host ? `the paragraph that holds it (${host})` : 'the body paragraph at that place'} as target.` });
  const use = (target: string): string => LT({ ko: () => `문단은 {"target":"${target}"}로 넣는다.`, en: () => `Insert the paragraph with {"target":"${target}"}.` });
  if (bodyOnly) return say(outside(), host && use(host));
  if (action === 'set') return say(LT({
    ko: () => `칸의 글을 바꾸는 일은 update_table의 cells가, 행을 넣는 일은 insertRowAfter가 한다(table은 "${part.table}").${inside ? ` 칸 안 문단 하나만 고치려면 그 문단 핸들(${inside})을 쓴다.` : ''}`,
    en: () => `In update_table, cells changes the text of cells and insertRowAfter adds a row (table is "${part.table}").${inside ? ` To change one paragraph inside the cell, use its handle (${inside}).` : ''}` }));
  if (action === 'delete') {
    const size = LT({ ko: () => `이 표는 ${table?.rows}행×${table?.cols}열이다.`, en: () => `This table has ${table?.rows} rows × ${table?.cols} columns.` });
    if (table && (row > table.rows || (col && !cell))) return say(`${size} ${byTable()}`);
    if (row && !col && spanned(table, row)) return say(LT({
      ko: () => `${row}행에는 세로로 병합된 칸이 있어 행을 지우지 못한다. 사람이 화면에서 지운다.`,
      en: () => `Row ${row} has vertically merged cells and cannot be deleted. A person deletes it onscreen.` }));
    if (cell && cell.paragraphs.length > 1) return say(LT({
      ko: () => `칸에 문단이 ${cell.paragraphs.length}개 있다(${place(cell)}.p1~p${cell.paragraphs.length}). p2부터는 문단마다 delete로 지우고, p1은 set의 빈 text로 비운다.`,
      en: () => `The cell has ${cell.paragraphs.length} paragraphs (${place(cell)}.p1–p${cell.paragraphs.length}). Delete each one from p2 on with delete, and empty p1 with set and an empty text.` }));
    const whole = !row || (!col && table?.rows === 1);
    const call = JSON.stringify({ table: part.table, ...(col ? { cells: [{ row: (cell?.row ?? row - 1) + 1, col: (cell?.col ?? col - 1) + 1, text: '' }], overwrite: true } : whole ? { deleteTable: true } : { deleteRow: row }) });
    return say(LT({
      ko: () => `${row && whole ? '행이 하나뿐인 표다. ' : ''}${col ? '칸의 글을 지우는' : whole ? '표를 지우는' : '행을 지우는'} 일은 update_table이 한다: ${call}. 안에 누름틀이나 그림 같은 개체가 있으면 지우지 않으므로 사람이 화면에서 지운다.`,
      en: () => `${row && whole ? 'It is the only row. ' : ''}update_table ${col ? 'clears a cell' : whole ? 'deletes a table' : 'deletes a row'}: ${call}. It refuses when a field or an object such as a picture is inside; a person deletes that onscreen.` }));
  }
  if (rowOfCells(lines, table)) return say(addRow(part.table, action === 'insert_before' ? row - 1 : row, table));
  return inside
    ? say(`${LT({ ko: () => `칸 안에 문단을 넣으려면 그 칸의 문단 핸들(${inside})을 target으로 준다.`, en: () => `To insert a paragraph inside the cell, give the handle of its paragraph (${inside}) as target.` })} ${rowOnly()}`, use(inside))
    : say(`${outside()} ${rowOnly()}`, host && use(host));
}
