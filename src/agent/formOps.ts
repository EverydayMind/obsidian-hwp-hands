import { HwpHandsError } from '../api';
import type {
  Json,
  Cell,
  Command,
  Paragraph,
  Table,
  Target,
  State,
  FormattingModel,
  ParagraphFormatting,
} from '../api';
import type { EditEnvironment } from './edit';
import type { Op, Hit } from './planCompiler';
import type { SelectionGuard } from './selection';

export const addressKey = (a: Target) => JSON.stringify([a.section, a.paragraph, a.cellPath ?? []]);
export const cellText = (c: Cell) =>
  c.paragraphs
    .map((p) => p.text)
    .join('\n')
    .trim();
export const location = (nth: number, c: Cell) => 'T' + nth + ' R' + (c.row + 1) + ' C' + (c.col + 1);
export const spaces = (s: string) => s.trim().replace(/\s+/g, ' ');
export const normalizeLabel = (s: string) =>
  spaces(s)
    .replace(/[:：]$/, '')
    .trim();
const overlaps = (a: number, n: number, b: number, m: number) => a < b + m && b < a + n;

export function selectedTables(op: Op, body: Paragraph[], tables: Table[]) {
  const filter = op.table;
  // An ordinal-only table_set keeps the header lookup's global table number, including nested tables.
  if (op.op === 'table_set' && filter?.nth && !filter.contains && !filter.caption_contains) {
    const table = tables[filter.nth - 1];
    return table && !table.address.cellPath?.length ? [table] : [];
  }
  const matches = tables.filter(
    (t) =>
      !t.address.cellPath?.length &&
      (!filter?.contains || filter.contains.every((s) => t.cells.some((c) => cellText(c).includes(s)))) &&
      (!filter?.caption_contains ||
        body.some(
          (p) =>
            p.address.section === t.address.section &&
            p.address.paragraph === t.address.paragraph + 1 &&
            p.text.includes(filter.caption_contains!),
        )),
  );
  return filter?.nth ? matches.slice(filter.nth - 1, filter.nth) : matches;
}

// Mirror the engine's anchor and mixed-format checks without a pre-observation dry run.
function canReplace(p: Paragraph, text: string, format?: ParagraphFormatting) {
  if (!p.text || text === p.text) return true;
  if (format?.characterCoverage !== 'complete') return false;
  const old = Array.from(p.text),
    next = Array.from(text);
  if (old.length === next.length) return true;
  let start = 0,
    end = 0;
  while (start < Math.min(old.length, next.length) && old[start] === next[start]) start++;
  while (start + end < Math.min(old.length, next.length) && old.at(-1 - end) === next.at(-1 - end)) end++;
  if (start + end === next.length) return true;
  const shapes = format.characterRuns.filter((r) => r.offset < old.length - end && r.offset + r.length > start);
  return new Set(shapes.map((r) => r.properties.charShapeId ?? JSON.stringify(r.properties))).size <= 1;
}

export async function formProtection(
  env: EditEnvironment,
  state: State,
  tables: Table[],
  format: FormattingModel,
  signal?: AbortSignal,
) {
  const formats = new Map(format.paragraphs.map((p) => [p.nodePath, p]));
  const query = env.api.query;
  const protectedKeys = new Set(tables.map((t) => addressKey(t.address)));
  for (const item of [
    ...(await query.controls(state.path)),
    ...(await query.fields(state.path)),
    ...(await query.objects(state.path)),
  ])
    if (item.address && item.ctrlId !== 'secd' && item.ctrlId !== 'cold') protectedKeys.add(addressKey(item.address));
  for (const table of tables) {
    if (signal?.aborted) throw new HwpHandsError('CANCELLED', 'Cancelled');
    if (table.address.cellPath?.length) continue;
    const { section, paragraph } = table.address;
    const coverage = await query
      .tableCoverage(
        state.path,
        { section, paragraph, control: table.control },
        { sessionId: state.sessionId, expectedRevision: state.revision },
      )
      .catch((error: unknown) => {
        if (error instanceof HwpHandsError && error.code === 'REVISION_CONFLICT') throw error;
        return { complete: false, coveredCellIndices: [] as number[] };
      });
    for (const cell of table.cells)
      if (!coverage.complete || coverage.coveredCellIndices.includes(cell.index))
        for (const p of cell.paragraphs) protectedKeys.add(addressKey(p.address));
  }
  return (p: Paragraph, text?: string) =>
    protectedKeys.has(addressKey(p.address)) || (text !== undefined && !canReplace(p, text, formats.get(p.nodePath)));
}

export function formHits(
  op: Op,
  body: Paragraph[],
  tables: Table[],
  protectedCell: (p: Paragraph, text?: string) => boolean,
  expectedValue?: string,
): Hit[] {
  const needle = normalizeLabel(op.label ?? op.label_contains!);
  const matches = (c: Cell) => {
    const label = normalizeLabel(cellText(c));
    return !!needle && (op.label !== undefined ? label === needle : label.includes(needle));
  };
  const hits: Hit[] = [];
  let found = false;
  for (const table of selectedTables(op, body, tables)) {
    const nth = tables.indexOf(table) + 1;
    for (const label of table.cells.filter(matches)) {
      found = true;
      const adjacent = table.cells.filter((c) =>
        op.position === 'below'
          ? c.row === label.row + label.rowSpan && overlaps(c.col, c.colSpan, label.col, label.colSpan)
          : c.col === label.col + label.colSpan && overlaps(c.row, c.rowSpan, label.row, label.rowSpan),
      );
      for (const cell of adjacent) {
        if (expectedValue !== undefined && cellText(cell) !== expectedValue) continue;
        const targets = cell.paragraphs,
          texts = op.paragraphs ?? [op.text];
        const changed = targets.length !== texts.length || targets.some((p, i) => p.text !== texts[i]);
        const other = table.cells
          .filter((c) => c !== cell && c !== label && overlaps(c.row, c.rowSpan, cell.row, cell.rowSpan))
          .map(cellText)
          .filter(Boolean)
          .join(' | ');
        const source = { text: cellText(label), location: location(nth, label) };
        hits.push({
          table,
          cells: [cell],
          targets,
          texts,
          label: source,
          blocks: targets.map((p) => ({ p, kind: 'table_target', location: location(nth, cell) })),
          context: [source.location, source.text.slice(0, 140), '→', location(nth, cell), other.slice(0, 250)].join(
            ' ',
          ),
          summary: { nth, first: table.cells.map(cellText).find(Boolean)?.slice(0, 80) ?? '' },
          reason:
            !targets.length ||
            targets.some(
              (p, i) =>
                protectedCell(p, texts[i]) ||
                p.address.cellPath?.length !== 1 ||
                p.address.containerKinds?.includes('textBox'),
            )
              ? 'protected_cell'
              : !op.overwrite && cellText(cell) && changed
                ? 'CELL_NOT_EMPTY'
                : undefined,
        });
      }
    }
  }
  if (hits.length) return hits;
  const nested =
    !found &&
    tables.some(
      (t) =>
        t.address.cellPath?.length &&
        t.cells.some(matches) &&
        !op.table?.nth &&
        !op.table?.caption_contains &&
        (!op.table?.contains || op.table.contains.every((s) => t.cells.some((c) => cellText(c).includes(s)))),
    );
  return [{ targets: [], blocks: [], reason: nested ? 'nested_table' : found ? 'no_value_cell' : 'label_not_found' }];
}

export function formCandidates(hits: Hit[]): Record<string, Json> {
  const tables = new Map(hits.map((h) => [h.summary!.nth, h.summary!]));
  return { candidateCount: hits.length, ...(hits.length > 5 ? { candidateTables: [...tables.values()] } : {}) };
}

type Move = { action: 'delete' | 'insert_after'; index: number; count: number };
export function cellStructure(targets: Paragraph[], texts: string[]) {
  const commands: Command[] = [],
    moves: Move[] = [];
  const last = targets.at(-1)!.address;
  const target = ({ section, paragraph, cellPath }: Target) => ({ section, paragraph, cellPath });
  for (let i = targets.length - 1; i >= texts.length; i--) {
    commands.push({ type: 'deleteParagraphAt', target: target(targets[i].address) });
    moves.push({ action: 'delete', index: i, count: 1 });
  }
  // Reuse the original anchor after every split, inserting in reverse to keep input order.
  const extra = texts.slice(targets.length);
  if (extra.length) moves.push({ action: 'insert_after', index: targets.length - 1, count: extra.length });
  for (const text of extra.reverse())
    commands.push({
      type: 'insertCellParagraph',
      target: target(last),
      position: 'after',
      text,
      expectedText: texts[targets.length - 1],
    });
  return {
    commands,
    moves,
    last,
    inserted: extra.length,
    allowed: (guard: SelectionGuard) => !extra.length || guard.insertion(last, false),
  };
}
