import type { BodyAddress, DocumentTree, State } from '../api';
import type { collectLayoutFacts, pageFacts } from '../agent/layoutFacts';
import type { compare } from '../agent/templateLeftovers';
import { L, LT, type Locale } from '../i18n/locale';

export type CheckMode = 'layout' | 'template';
export interface CheckState { mode: CheckMode; path: string; template?: string }
export type CheckBinding = Pick<State, 'path' | 'sessionId' | 'revision'>;
export interface CheckPlace { address?: BodyAddress; page?: number; fallback?: BodyAddress }
export type BoundCheckPlace = CheckPlace & Omit<CheckBinding, 'path'>;
export type CheckMove = 'moved' | 'fallback' | 'missing' | 'changed';
export interface CheckRow {
  kind: string;
  location: string;
  text: string;
  marks: string[];
  place?: CheckPlace;
  candidates?: Array<{ label: string; place: CheckPlace; matches: boolean }>;
}
export interface CheckGroup { id: string; label: string; facts?: string; open?: boolean; rows: CheckRow[] }
export interface CheckPresentation { facts: string[]; groups: CheckGroup[] }

export const checkCommands = {
  layout: { ko: '조판 점검', en: 'Check layout' },
  template: { ko: '견본과 대조…', en: 'Compare with template…' },
  compare: { ko: '견본과 대조', en: 'Compare with template' },
};

export const checkMessages = {
  closed: { ko: '문서가 닫혀 점검을 멈췄습니다.', en: 'The check stopped because the document closed.' },
  stopped: { ko: '점검을 멈췄습니다.', en: 'The check stopped.' },
  changed: { ko: '점검 중 문서가 바뀌었습니다. 다시 실행하세요.', en: 'The document changed during the check. Run it again.' },
  stale: { ko: '결과를 낸 뒤 문서가 바뀌었습니다. 다시 실행하면 지금 문서로 점검합니다.', en: 'The document changed after these results. Run the check again to use the current document.' },
  templateChanged: { ko: '결과를 낸 뒤 견본 파일이 바뀌었습니다. 다시 실행하세요.', en: 'The template file changed after these results. Run the check again.' },
  templateInterrupted: { ko: '대조 중 견본 파일이 바뀌었습니다. 다시 실행하세요.', en: 'The template file changed during comparison. Run it again.' },
  emptyTemplate: { ko: '견본에 본문 문단이 없습니다.', en: 'The template has no body paragraphs.' },
  sameFile: { ko: '견본과 사본이 같은 파일입니다.', en: 'The template and the copy are the same file.' },
  missing: { ko: '위치를 찾지 못함', en: 'Position not found' },
  fallback: { ko: '이 글은 조판에 나타나지 않아 둘레 위치로 옮겼습니다.', en: 'This text does not appear in the layout, so the surrounding position was shown.' },
  unsaved: { ko: '저장하지 않은 고침이 반영된 결과입니다.', en: 'These results include unsaved changes.' },
};
export class CheckInterruption extends Error {
  constructor(readonly reason: keyof typeof checkMessages) { super(reason); }
}
export class TemplateReadError extends Error {
  constructor(readonly detail: unknown) { super('Template could not be read'); }
}
export const checkName = (path: string) => path.split('/').at(-1) ?? '';
export const sameCheckFile = (a: string, b: string) => a.normalize('NFC').toLowerCase() === b.normalize('NFC').toLowerCase();
export function initialCheckDirection<T extends { path: string; stat: { mtime: number } }>(a: T, b: T): [T, T] {
  return (a.stat.mtime - b.stat.mtime || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)) <= 0 ? [a, b] : [b, a];
}
export function sameCheckDocument(expected: CheckBinding, current?: CheckBinding): boolean {
  return !!current && expected.path === current.path && expected.sessionId === current.sessionId && expected.revision === current.revision;
}
export function checkError(error: unknown, locale: Locale, paths: string[] = []): string {
  if (error instanceof CheckInterruption) return L(checkMessages[error.reason], locale);
  const template = error instanceof TemplateReadError;
  const detail = template ? error.detail : error;
  if (template && detail instanceof Error && detail.message === 'Template has no body paragraphs.')
    return L(checkMessages.emptyTemplate, locale);
  if (!template && detail instanceof Error && 'code' in detail) {
    if (detail.code === 'REVISION_CONFLICT') return L(checkMessages.changed, locale);
    if (detail.code === 'NOT_FOUND') return L(checkMessages.closed, locale);
  }
  let message = detail instanceof Error ? detail.message : L({ ko: '문서를 확인할 수 없습니다.', en: 'Could not check the document.' }, locale);
  for (const path of [...paths].sort((a, b) => b.length - a.length)) {
    if (path && path !== checkName(path)) message = message.replaceAll(path, checkName(path));
  }
  return template ? LT({ ko: () => `견본을 읽지 못했습니다: ${message}`, en: () => `Could not read the template: ${message}` }, locale) : message;
}

type Fragment = { field: string; part: number; parts: number };
/** Fragments of one item are consecutive, even across tool cursor boundaries. */
export function joinCheckFragments<T>(items: readonly unknown[]): T[] {
  const joined: Record<string, unknown>[] = [];
  for (let index = 0; index < items.length; index++) {
    const { fragment, ...first } = items[index] as Record<string, unknown> & { fragment?: Fragment };
    if (fragment) {
      const pieces = [first[fragment.field]];
      for (let part = 2; part <= fragment.parts; part++) {
        const next = items[index + 1] as (Record<string, unknown> & { fragment?: Fragment }) | undefined;
        if (next?.fragment?.part !== part || next.fragment.field !== fragment.field || next.fragment.parts !== fragment.parts) break;
        pieces.push(next[fragment.field]);
        index++;
      }
      first[fragment.field] = typeof pieces[0] === 'string' ? pieces.join('') : pieces.flat();
    }
    joined.push(first);
  }
  return joined as T[];
}

type Page = ReturnType<typeof pageFacts>;
type Missing = { target: string; container: 'body' | 'cell' | 'textBox'; missing: Array<{ from: number; to: number }>;
  tail: string; pages: number[]; table?: { target: string; row: number; col: number } };
type Candidate = { target: string; page: number; logicalPageNumber: number; pageMatchesShown: boolean | null };
type Toc = { target: string; title: string; shownText: string; candidates: Candidate[]; total: number };
type Spanning = { pages: number[] };
type LayoutFacts = Awaited<ReturnType<typeof collectLayoutFacts>>;
type Comparison = ReturnType<typeof compare>;

const millimetres = (value: number) => String(Math.round(value * 10) / 10);
const pageText = (page: number, locale: Locale) => LT({ ko: () => `${page}쪽`, en: () => `Page ${page}` }, locale);
function logicalNumber(number: number, format?: number): string {
  if ((format === 2 || format === 3) && Number.isInteger(number) && number > 0 && number < 4000) {
    const digits = ['I', 'IV', 'V', 'IX', 'X', 'XL', 'L', 'XC', 'C', 'CD', 'D', 'CM', 'M'];
    const values = [1, 4, 5, 9, 10, 40, 50, 90, 100, 400, 500, 900, 1000];
    let roman = '';
    for (let i = values.length - 1; i >= 0; i--) {
      roman += digits[i].repeat(Math.floor(number / values[i]));
      number %= values[i];
    }
    return format === 3 ? roman.toLowerCase() : roman;
  }
  return String(number);
}
function numberedPage(page: number, logical: number, format: number | undefined, locale: Locale) {
  const number = logicalNumber(logical, format);
  return LT({ ko: () => `${page}쪽(쪽 번호 ${number})`, en: () => `Page ${page} (page number ${number})` }, locale);
}
const bodyAddress = ({ section, paragraph }: Pick<BodyAddress, 'section' | 'paragraph'>): BodyAddress => ({ kind: 'body', section, paragraph });
const tableText = (table: string | number, row: number, col: number, locale: Locale) => LT({
  ko: () => `표 ${table} · ${row}행 ${col}열`, en: () => `Table ${table} · row ${row}, column ${col}`,
}, locale);

const uncheckedNames = {
  header: { ko: '머리말', en: 'headers' }, footer: { ko: '꼬리말', en: 'footers' },
  footnote: { ko: '각주', en: 'footnotes' }, endnote: { ko: '미주', en: 'endnotes' },
  nestedTable: { ko: '중첩 표', en: 'nested tables' },
  cellPicture: { ko: '표 안 그림', en: 'pictures in tables' }, textBoxPicture: { ko: '글상자 안 그림', en: 'pictures in text boxes' },
  pictureBytes: { ko: '바이트를 읽지 못해 짝짓지 못한 그림', en: 'pictures left unpaired because their bytes could not be read' },
};
function uncheckedText(counts: Record<string, number>, locale: Locale): string {
  return Object.entries(uncheckedNames).flatMap(([kind, label]) => counts[kind] ? [`${L(label, locale)} ${counts[kind]}`] : []).join(' · ');
}

export function layoutPresentation(result: LayoutFacts, addresses: ReadonlyMap<string, BodyAddress>, locale: Locale): CheckPresentation {
  const pages = joinCheckFragments<Page>(result.pages);
  const formats = new Map(pages.map(page => [page.page, page.pageNumberFormat]));
  const facts = [
    L({ ko: 'rhwp 조판 추정입니다. 실제 한글 조판과 다를 수 있습니다.', en: 'Layout is estimated by rhwp and may differ from actual Hancom Hangul layout.' }, locale),
    LT({ ko: () => `${pages.length}쪽 점검`, en: () => `${pages.length} pages checked` }, locale),
  ];
  const unchecked = uncheckedText(result.unchecked, locale);
  if (unchecked) facts.push(LT({ ko: () => `${unchecked} 문단은 점검하지 않았습니다.`, en: () => `Paragraphs skipped: ${unchecked}.` }, locale));
  const missing = joinCheckFragments<Missing>(result.unrendered).map((item): CheckRow => {
    const address = addresses.get(item.target);
    const page = item.pages[0];
    const fallback = address?.cellPath?.length ? bodyAddress(address) : undefined;
    const length = item.missing.reduce((sum, range) => sum + range.to - range.from, 0);
    const location = item.table ? tableText(item.table.target.split(':t').at(-1)!, item.table.row, item.table.col, locale)
      : item.container === 'body' ? L({ ko: '본문 문단', en: 'Body paragraph' }, locale)
        : item.container === 'textBox' ? L({ ko: '글상자', en: 'Text box' }, locale) : L({ ko: '표 칸', en: 'Table cell' }, locale);
    const marks = [LT({ ko: () => `안 보이는 글자 ${length}자`, en: () => `${length} characters absent from the layout` }, locale),
      page === undefined ? L({ ko: '어느 쪽에도 나타나지 않음', en: 'Absent from every page' }, locale)
        : LT({ ko: () => `${page}쪽에 일부만 보임`, en: () => `Partly shown on page ${page}` }, locale)];
    if (page === undefined && !fallback) marks.push(L(checkMessages.missing, locale));
    return { kind: 'unrendered', location, text: (length > Array.from(item.tail).length ? '…' : '') + item.tail,
      marks, place: address || page !== undefined ? { address, page, fallback } : undefined };
  });
  const groups: CheckGroup[] = [{ id: 'unrendered', open: true, rows: missing,
    label: LT({ ko: () => `조판에 나타나지 않은 글 ${missing.length}곳`, en: () => `Text absent from the layout (${missing.length})` }, locale) }];
  const toc = joinCheckFragments<Toc>(result.toc);
  if (toc.length) {
    const statuses = { same: 0, different: 0, none: 0, multiple: 0 };
    const rows = toc.map(item => {
      const candidate = item.candidates[0];
      const status = item.total > 1 ? 'multiple' : !candidate ? 'none' : candidate.pageMatchesShown ? 'same' : 'different';
      statuses[status]++;
      const shown = LT({ ko: () => `목차에 ${item.shownText}`, en: () => `TOC shows ${item.shownText}` }, locale);
      const candidates = item.candidates.map(c => ({ label: numberedPage(c.page, c.logicalPageNumber, formats.get(c.page), locale),
        place: { address: addresses.get(c.target), page: c.page }, matches: c.pageMatchesShown === true }));
      const marks = [shown];
      if (status === 'none') marks.push(L({ ko: '제목 후보 없음', en: 'No heading candidate' }, locale));
      if (status === 'different' || status === 'same') {
        const label = candidates[0].label;
        marks.push(LT({ ko: () => `제목은 ${label}`, en: () => `Heading on ${label}` }, locale));
      }
      if (item.total > candidates.length) {
        const more = item.total - candidates.length;
        marks.push(LT({ ko: () => `외 ${more}곳`, en: () => `${more} more` }, locale));
      }
      return { status, row: { kind: 'toc', location: '', text: item.title, marks,
        place: { address: addresses.get(item.target) }, candidates } satisfies CheckRow };
    }).sort((a, b) => Number(b.status === 'different') - Number(a.status === 'different'));
    const { same, different, none, multiple } = statuses;
    groups.push({ id: 'toc', rows: rows.map(({ row }) => row),
      label: LT({ ko: () => `목차 쪽 번호 후보 ${toc.length}개`, en: () => `TOC page number candidates (${toc.length})` }, locale),
      facts: LT({ ko: () => `적힌 쪽과 같은 제목 후보가 있음 ${same} · 다름 ${different} · 제목 후보 없음 ${none} · 후보 여럿 ${multiple}`,
        en: () => `Matches the listed page ${same} · different page ${different} · no heading candidate ${none} · multiple candidates ${multiple}` }, locale) });
  }
  const spanning = joinCheckFragments<Spanning>(result.spanningTables);
  groups.push({ id: 'spanning', rows: spanning.map(({ pages: range }) => ({
    kind: 'spanning', location: pageText(range[0], locale), text: LT({ ko: () => `${range[0]}~${range.at(-1)}쪽`,
      en: () => `Pages ${range[0]}–${range.at(-1)}` }, locale), marks: [], place: { page: range[0] },
  })), label: LT({ ko: () => `여러 쪽에 걸친 표 ${spanning.length}개`, en: () => `Tables spanning pages (${spanning.length})` }, locale) });
  const full = pages.filter(p => p.bodyUsedPercent === 100).length;
  const nearEmpty = pages.filter(p => p.bodyUsedPercent < 10).length;
  const hidden = pages.filter(p => p.pageNumberHidden).length;
  groups.push({ id: 'pages', label: LT({ ko: () => `쪽 ${pages.length}개`, en: () => `Pages (${pages.length})` }, locale),
    facts: LT({ ko: () => `본문 높이 100%로 계산된 쪽 ${full} · 10% 미만 ${nearEmpty} · 쪽 번호를 숨긴 쪽 ${hidden}`,
      en: () => `Estimated at 100% of body height ${full} · below 10% ${nearEmpty} · page number hidden ${hidden}` }, locale),
    rows: pages.map(p => ({ kind: 'page', location: numberedPage(p.page, p.logicalPageNumber, p.pageNumberFormat, locale),
      text: LT({ ko: () => `본문 ${p.bodyUsedPercent}%`, en: () => `Body ${p.bodyUsedPercent}%` }, locale),
      marks: [], place: { page: p.page } })) });
  return { facts, groups };
}

export interface TemplateFilters { query: string; moved: boolean; hideRepeated: boolean; hideNeighbors: boolean }
export const defaultTemplateFilters: TemplateFilters = { query: '', moved: false, hideRepeated: false, hideNeighbors: false };
export const filterLabels = {
  query: { ko: '글 찾기', en: 'Find text' },
  moved: { ko: '자리가 옮겨진 것만', en: 'Moved items only' },
  hideRepeated: { ko: '같은 구역에 여러 번 나오는 글 숨기기', en: 'Hide text repeated in the same section' },
  hideNeighbors: { ko: '오른쪽·아래 칸이 바뀐 칸 숨기기', en: 'Hide cells with changes to the right or below' },
};
export const hiddenCount = (hidden: number, locale: Locale) => LT({ ko: () => `숨김 ${hidden}`, en: () => `Hidden ${hidden}` }, locale);
export function templatePresentation(result: Comparison, tree: DocumentTree, filters: TemplateFilters, locale: Locale) {
  const { compared, remaining, unmatchedTemplate } = result;
  const facts = [
    LT({ ko: () => `견본 문단 ${compared.paragraphs}개 중 ${remaining.paragraphs}개가 사본에 그대로 있습니다.`,
      en: () => `${remaining.paragraphs} of ${compared.paragraphs} template paragraphs remain unchanged in the copy.` }, locale),
    LT({ ko: () => `견본 표의 비어 있지 않은 칸 ${compared.cells}개 중 ${remaining.cells}개가 그대로 있습니다${unmatchedTemplate.tables ? `(같은 모양 표를 사본에서 찾지 못한 견본 표 ${unmatchedTemplate.tables}개의 칸 포함)` : ''}.`,
      en: () => `${remaining.cells} of ${compared.cells} non-empty template cells remain unchanged${unmatchedTemplate.tables ? ` (including cells from ${unmatchedTemplate.tables} template tables with no same-shaped table in the copy)` : ''}.` }, locale),
    LT({ ko: () => `견본 그림 ${compared.pictures}개 중 ${remaining.pictures}개가 사본에 있습니다.`,
      en: () => `${remaining.pictures} of ${compared.pictures} template pictures appear in the copy.` }, locale),
  ];
  const counts = Object.fromEntries(result.unchecked.map(({ kind, count }) => [kind, count]));
  counts.pictureBytes = (counts.copyPictureBytes ?? 0) + (counts.templatePictureBytes ?? 0);
  const unchecked = uncheckedText(counts, locale);
  if (unchecked) facts.push(LT({ ko: () => `두 문서의 ${unchecked}는 비교하지 않았습니다.`, en: () => `Skipped in the two documents: ${unchecked}.` }, locale));
  const labels = { paragraph: { ko: '문단', en: 'Paragraph' }, cell: { ko: '표 칸', en: 'Table cell' }, picture: { ko: '그림', en: 'Picture' } };
  const groups = Object.entries(labels).map(([id, name]): CheckGroup => ({ id, label: L(name, locale), open: true, rows: [] }));
  const tables = new Map(tree.tables.filter(t => !t.address.cellPath?.length).map((t, i) =>
    [`${t.address.section}:${t.address.paragraph}:${t.control}`, { table: t, number: i + 1 }]));
  const query = filters.query.trim().toLocaleLowerCase(locale);
  for (const item of result.items) {
    const { kind, picture, match, repeated, neighborChanged, clipped } = item;
    const source = item.text ?? (typeof picture?.description === 'string' ? picture.description : '');
    if ((query && !source.toLocaleLowerCase(locale).includes(query)) || (filters.moved && match !== 'moved') ||
        (filters.hideRepeated && repeated) || (filters.hideNeighbors && neighborChanged)) continue;
    const text = source + (clipped ? '…' : '');
    const outer = bodyAddress(item.location);
    const table = tables.get(`${outer.section}:${outer.paragraph}:${item.location.control}`);
    const cell = kind === 'cell' ? table?.table.cells.find(c => c.row === item.location.row && c.col === item.location.col) : undefined;
    let location = kind === 'cell' ? tableText(table?.number ?? '—', item.location.rowNumber!, item.location.colNumber!, locale)
      : kind === 'paragraph' ? LT({ ko: () => `문단 ${outer.paragraph + 1}`, en: () => `Paragraph ${outer.paragraph + 1}` }, locale)
        : L(labels.picture, locale);
    const marks: string[] = [];
    if (match === 'moved') marks.push(L({ ko: '자리가 옮겨짐', en: 'Moved' }, locale));
    if (repeated) marks.push(L({ ko: '같은 구역에 여러 번 나옴', en: 'Repeated in the same section' }, locale));
    if (neighborChanged) marks.push(L({ ko: '오른쪽·아래 칸이 바뀜', en: 'Cell to the right or below changed' }, locale));
    if (picture) {
      if (typeof picture.widthMm === 'number' && typeof picture.heightMm === 'number') location += ` · ${millimetres(picture.widthMm)}×${millimetres(picture.heightMm)} mm`;
      marks.push(picture.basis === 'sha256' ? L({ ko: '바이트가 같음', en: 'Identical bytes' }, locale)
        : L({ ko: '크기·설명이 같음(바이트를 비교하지 못함)', en: 'Same size and description (bytes unavailable for comparison)' }, locale));
    }
    const place = kind === 'cell' ? { address: cell?.paragraphs[0]?.address, fallback: outer } : { address: outer };
    groups.find(group => group.id === kind)!.rows.push({ kind, location, text, marks, place });
  }
  const hidden = result.items.length - groups.reduce((sum, group) => sum + group.rows.length, 0);
  for (const group of groups) group.label += ` ${group.rows.length}`;
  return { facts, groups, hidden };
}

const escapeMarkdown = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/[\\|*_\x60[\]~]/g, '\\$&').replace(/%%|==/g, '\\$&').replace(/\r\n?|\n/g, '<br>');
export function checkMarkdown(presentation: CheckPresentation, locale: Locale, filters?: TemplateFilters, hidden = 0): string {
  const line = (cells: string[]) => `| ${cells.map(escapeMarkdown).join(' | ')} |`;
  const headers = [L({ ko: '위치', en: 'Location' }, locale), L({ ko: '글', en: 'Text' }, locale), L({ ko: '표시', en: 'Notes' }, locale)];
  const values = (row: CheckRow) => [row.location, row.text, [...row.marks,
    ...(row.candidates && row.candidates.length > 1 ? row.candidates.map(c => c.label + (c.matches ? ' ✓' : '')) : [])].join(' · ')];
  const out = presentation.facts.map(escapeMarkdown);
  if (filters) {
    const kind = L({ ko: '종류', en: 'Kind' }, locale);
    out.push([line([kind, ...headers]), '| --- | --- | --- | --- |', ...presentation.groups.flatMap(group =>
      group.rows.map(row => line([group.label.replace(/ \d+$/, ''), ...values(row)])))].join('\n'));
    const active = (['moved', 'hideRepeated', 'hideNeighbors'] as const).filter(key => filters[key]).map(key => L(filterLabels[key], locale));
    if (filters.query.trim()) active.unshift(`${L(filterLabels.query, locale)} “${filters.query.trim()}”`);
    out.push([hiddenCount(hidden, locale), ...active].map(escapeMarkdown).join(' · '));
  } else {
    for (const group of presentation.groups) {
      out.push(`## ${escapeMarkdown(group.label)}`);
      if (group.facts) out.push(escapeMarkdown(group.facts));
      out.push(group.rows.length ? [line(headers), '| --- | --- | --- |', ...group.rows.map(row => line(values(row)))].join('\n')
        : L({ ko: '없음', en: 'None' }, locale));
    }
  }
  return out.join('\n\n');
}
