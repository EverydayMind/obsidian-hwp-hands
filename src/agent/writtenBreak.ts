import type { Table } from '../api';
import { LT } from '../i18n/locale';
import { addRow, cellOf, rowOnly, type Advice, type ParagraphAction } from './tablePart';

/** The end of a file name; a folder name does not have it. */
const FILE = String.raw`\.(?:hwpx?|docx?|xls[xm]?|ppt[xm]?|pdf|csv|tsv|txt|md|rtf|zip|png|jpe?g|gif|html?|xml|json)(?![a-z0-9])`;
/** What is in no folder name: what Windows does not allow, and quotation marks, which end a quoted path. */
const NOT = String.raw`\\"<>|:*?'\x60“”‘’«»「」『』`;
/** A Windows path: a drive or a share, then folders. A folder name may have spaces, but it does not end like a sentence or a bracket. */
const PATH = String.raw`(?:(?<![a-z])[a-z]:\\|(?<![^\s:])\\\\[^\\\s"<>|]+\\)(?:(?:(?!${FILE})[^${NOT}])*(?!${FILE})[^${NOT}\s.,;!…)\]]\\)*[^\\\s"<>|:*?]*`;
const PATHS = new RegExp(PATH, 'giu');
/** Places where the two characters are meant: quoted or bracketed text, and Windows paths. */
const MEANT = new RegExp(String.raw`"[^"]*"|\x60[^\x60]*\x60|“[^“”]*”|‘[^‘’]*’|«[^«»]*»|「[^「」]*」|『[^『』]*』|\([^()]*\)|\[[^[\]]*\]|(?<![\p{L}\p{N}])'[^']*'(?!\p{L})|${PATH}`, 'giu');
/** Brackets in brackets are covered from the inside out, this many deep. */
const MOST_NESTED = 5;
/** The two characters \ and n. Before a small letter they may be the start of a name (\neq). */
const ANY = /\\n(?![a-z])/g;
/** The same right after a word: a line break. */
const WRITTEN = /(?<=[^\s\\])\\n(?![a-z])/g;
const dots = (span: string): string => '·'.repeat(span.length);
/** `places`: where the two characters stand for a line break. `all`: how often they stand anywhere but in a path. */
function look(text: string): { places: string[]; all: number } {
  const plain = text.replace(/\\r\\n/g, '\\n');
  if (!plain.includes('\\n')) return { places: [], all: 0 };
  let open = plain;
  for (let depth = 0, last = ''; depth < MOST_NESTED && open !== last; depth++) {
    last = open;
    open = open.replace(MEANT, dots);
  }
  return { all: [...plain.replace(PATHS, dots).matchAll(ANY)].length,
    places: [...open.matchAll(WRITTEN)].map(({ index }) => plain.slice(Math.max(0, index - 15), index + 17).replace(/^[\udc00-\udfff]|[\ud800-\udbff]$/g, '')) };
}

/**
 * The first of the texts in which a line break is written as two characters (a doubled escape in the JSON of a call), and where.
 * As many as the replaced texts had together stay possible.
 */
export function writtenBreak(texts: readonly string[], old: readonly string[] = []): { index: number; place: string } | undefined {
  const now = texts.map(look);
  if (now.every(({ places }) => !places.length)) return undefined;
  const was = old.map(look), sum = (counts: number[]): number => counts.reduce((total, count) => total + count, 0);
  if (sum(now.map(({ all }) => all)) <= sum(was.map(({ all }) => all))) return undefined;
  let left = sum(was.map(({ places }) => places.length));
  for (const [index, { places }] of now.entries()) {
    if (places.length > left) return { index, place: places[left] };
    left -= places.length;
  }
  return undefined;
}

const fact = (at: string, place: string): string => LT({
  ko: () => `${at}에 줄바꿈이 역슬래시와 n 두 글자로 적혀 있다: "${place}". 넣으면 문서에 그 두 글자가 보이므로 아무것도 바꾸지 않았다.`,
  en: () => `${at} has a line break written as a backslash and the letter n: "${place}". The document would show those two characters, so nothing was changed.`,
});
const inCell = (): string => LT({ ko: () => '칸 안에 문단을 더 넣는 일은 insert_after의 paragraphs가 한다.', en: () => 'paragraphs of insert_after adds more paragraphs inside a cell.' });

/** For edit_paragraphs. `several`: more cells of the same row have such a break, so the text is a second row and not a second line. */
export function writtenBreakAdvice(at: string, place: string, target: string, action: ParagraphAction, several: boolean, table?: Table): Advice {
  const cell = cellOf(target);
  if (cell) return { message: `${fact(at, place)} ${several ? '' : `${inCell()} `}${addRow(cell.table, cell.row, table)}`, suggestion: rowOnly() };
  const way = action === 'set'
    ? LT({ ko: () => 'set에는 첫 문단만 적고, 나머지는 insert_after의 paragraphs에 문단마다 한 항목으로 준다.', en: () => 'Give only the first paragraph to set, and the others to paragraphs of insert_after, one item for each paragraph.' })
    : LT({ ko: () => 'paragraphs에 문단마다 한 항목으로 준다.', en: () => 'Give one item of paragraphs for each paragraph.' });
  return { message: `${fact(at, place)} ${way}`, suggestion: way };
}
/** For a real line break in the text of a paragraph inside a cell. */
export const cellLines = (target: string): string | undefined => cellOf(target) && `${inCell()} ${rowOnly()}`;

export type OneParagraphTool = 'replace_text' | 'update_table' | 'insert_table' | 'fill_fields' | 'rewrite_paragraphs' | 'apply_draft' | 'edit_notes';
/** Where text of more than one line goes. */
export const moreLines = (tool: OneParagraphTool): string => ({
  replace_text: () => LT({ ko: () => '문단을 더 넣는 일은 edit_paragraphs의 insert_after가, 표에 행을 넣는 일은 update_table의 insertRowAfter가 한다.', en: () => 'insert_after of edit_paragraphs adds paragraphs, and insertRowAfter of update_table adds a table row.' }),
  update_table: () => LT({ ko: () => '칸 안에 문단을 더 넣는 일은 edit_paragraphs의 insert_after가, 행을 더 넣는 일은 insertRowAfter가 한다.', en: () => 'insert_after of edit_paragraphs adds more paragraphs inside a cell, and insertRowAfter adds a row.' }),
  insert_table: () => LT({ ko: () => '행은 rows에 한 항목씩 준다. 칸 안에 문단을 더 넣는 일은 표를 넣은 뒤 edit_paragraphs의 insert_after가 한다.', en: () => 'Give each row as one item of rows. After the table is inserted, insert_after of edit_paragraphs adds more paragraphs inside a cell.' }),
  fill_fields: () => LT({ ko: () => '누름틀 값은 한 줄이다. 한 줄로 이어 적는다.', en: () => 'A field value is one line. Write it as one line.' }),
  edit_notes: () => LT({ ko: () => '덧붙이는 글은 한 문단이다. 한 줄로 이어 적는다.', en: () => 'The added text is one paragraph. Write it as one line.' }),
  rewrite_paragraphs: () => LT({ ko: () => 'paragraphs에 문단마다 한 항목으로 준다.', en: () => 'Give one item of paragraphs for each paragraph.' }),
  apply_draft: () => LT({ ko: () => 'paragraphs에 문단마다 한 항목으로 준다.', en: () => 'Give one item of paragraphs for each paragraph.' }),
})[tool]();
/** For the tools that put each text into one paragraph. */
export const oneParagraphAdvice = (tool: OneParagraphTool, at: string, place: string): Advice => ({ message: `${fact(at, place)} ${moreLines(tool)}`, suggestion: moreLines(tool) });
