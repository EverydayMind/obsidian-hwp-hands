import type {
  Cell,
  CellStep,
  DocumentTree,
  HwpHandsApiV1,
  Json,
  Paragraph,
  ParagraphFormatting,
  State,
  Table,
  Target,
} from '../api';
import { ToolError } from './editor';
import { rewriteDiff, rewriteHunks, rewriteShapeRuns, type RewriteShapeRun } from './rewrite-diff';

export type At = {
  section: number;
  paragraph: number;
  cell_path?: Array<Pick<CellStep, keyof CellStep>>;
  expected_text: string;
};
type Anchor = { kind: string; offset: number | null; controlIndex?: number };
type Entry = { p: Paragraph; root?: Table; cell?: Cell; nth?: number };
const key = (a: Target) =>
  JSON.stringify([
    a.section,
    a.paragraph,
    ...(a.cellPath ?? []).map((s) => [s.controlIndex, s.cellIndex, s.cellParaIndex]),
  ]);

function anchors(tree: DocumentTree) {
  const map = new Map<string, Anchor[]>(),
    widths = new Map<string, number>();
  const add = (a: Target, item: Anchor) => {
    const k = key(a),
      items = map.get(k) ?? [];
    items.push(item);
    map.set(k, items);
  };
  const texts = new Map(tree.paragraphs.map((p) => [key(p.address), p.text]));
  for (const t of tree.tables) for (const c of t.cells) for (const p of c.paragraphs) texts.set(key(p.address), p.text);
  const kinds: Record<string, string> = {
    tbl: 'table',
    fn: 'footnote',
    en: 'endnote',
    eqed: 'equation',
    '%clk': 'clickhere',
  };
  for (const c of tree.controls) {
    const k = key(c.address),
      width = widths.get(k) ?? 0;
    widths.set(k, width + ([2, 3, 4, 8, 9, 11, 15, 16, 17, 18, 21, 22, 23].includes(c.ctrlCh) ? 8 : 1));
    if (c.ctrlId === 'secd' || c.ctrlId === 'cold') continue;
    const units = c.pos - width,
      text = texts.get(k);
    const offset =
      text !== undefined && units >= 0 && units <= text.length ? Array.from(text.slice(0, units)).length : null;
    add(c.address, { kind: c.objectKind ?? kinds[c.ctrlId] ?? c.ctrlId, offset, controlIndex: c.controlIndex });
  }
  for (const o of [
    ...tree.objects,
    ...tree.tables.map((t) => ({ address: t.address, kind: 'table', controlIndex: t.control })),
  ]) {
    if (!map.get(key(o.address))?.some((a) => a.controlIndex === o.controlIndex))
      add(o.address, { kind: o.kind, controlIndex: o.controlIndex, offset: null });
  }
  for (const s of tree.stories)
    if (s.kind === 'textBox') {
      const a = map.get(key(s.anchor))?.find((a) => a.controlIndex === s.controlIndex);
      if (a) a.kind = 'textBox';
      else add(s.anchor, { kind: 'textBox', offset: null, controlIndex: s.controlIndex });
    }
  for (const f of tree.fields)
    if (f.address) {
      const kind = typeof f.fieldType === 'string' ? f.fieldType : 'field',
        offset = typeof f.startCharIdx === 'number' ? f.startCharIdx : null;
      const items = map.get(key(f.address)) ?? [];
      const marker = items.find((a) => !a.kind && a.offset === offset);
      if (marker) marker.kind = kind;
      else if (!items.some((a) => a.kind === kind && a.offset === offset)) add(f.address, { kind, offset });
    }
  return map;
}

function describe(entry: Entry, format: ParagraphFormatting | undefined, objects: Anchor[], protection: string | null) {
  const { p, cell, nth } = entry,
    { cellPath, section, paragraph } = p.address;
  const runs: RewriteShapeRun[] = [];
  for (const r of format?.characterRuns ?? []) {
    const prev = runs.at(-1),
      id = r.properties.charShapeId ?? -1;
    if (prev && prev.charShapeId === id && prev.endOffset === r.offset) prev.endOffset += r.length;
    else runs.push({ startOffset: r.offset, endOffset: r.offset + r.length, charShapeId: id });
  }
  const complete =
    !!format &&
    p.length === Array.from(p.text).length &&
    (runs.at(-1)?.endOffset ?? 0) === p.length &&
    runs.every(
      (r, i) =>
        Number.isSafeInteger(r.charShapeId) &&
        r.charShapeId >= 0 &&
        r.startOffset === (runs[i - 1]?.endOffset ?? 0) &&
        r.endOffset > r.startOffset,
    );
  const reason = objects.length ? 'anchored_content' : protection;
  const blocked = reason ?? (!complete ? 'formatting_not_preserved' : null);
  const diffReason =
    blocked ??
    (cell
      ? 'cell'
      : !p.length
        ? 'empty'
        : p.length > 2000
          ? 'source_length'
          : Array.from(p.text).some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)
            ? 'control_character'
            : null);
  const facts = {
    address: {
      ...p.address,
      ...(cell
        ? {
            row: cell.row,
            col: cell.col,
            rowNumber: cell.row + 1,
            colNumber: cell.col + 1,
            rowSpan: cell.rowSpan,
            colSpan: cell.colSpan,
            tableNth: nth!,
            depth: cellPath!.length,
            cellParagraph: cellPath!.at(-1)!.cellParaIndex,
          }
        : {}),
    },
    text: p.text,
    outline: { headType: p.properties.headType ?? null, paraLevel: p.properties.paraLevel ?? null },
    formatting: {
      runCount: runs.length,
      runs,
      rewriteFormatting: !diffReason,
      diffReason,
      preserveFormatting: blocked ? 'unsupported' : runs.length > 1 ? 'conditional' : 'full',
      reason: blocked,
    },
    protected: { objects, reason },
  };
  const location =
    'S' +
    (section + 1) +
    ' P' +
    (paragraph + 1) +
    (cellPath ?? []).map((s) => ' / ' + [s.controlIndex, s.cellIndex, s.cellParaIndex].join('.')).join('');
  function route(text: string) {
    if (blocked) return;
    const a = Array.from(p.text),
      b = Array.from(text);
    let start = 0,
      end = a.length,
      to = b.length;
    while (start < end && start < to && a[start] === b[start]) start++;
    while (end > start && to > start && a[end - 1] === b[to - 1]) {
      end--;
      to--;
    }
    const mixed = (from: number, until: number) =>
      new Set(runs.filter((r) => r.startOffset < until && r.endOffset > from).map((r) => r.charShapeId)).size > 1;
    if (end === to || to === start || !mixed(start, end)) return 'preserveFormatting';
    if (diffReason || b.length > 20000) return;
    try {
      const edits = rewriteDiff(p.text, text);
      // A length-changing hunk inherits only its first shape. Never flatten a mixed hunk.
      if (
        rewriteHunks(edits).some(
          (h) => h.inserted && Array.from(h.inserted).length !== h.removed && mixed(h.start, h.start + h.removed),
        )
      )
        return;
      rewriteShapeRuns(p.text, text, runs, edits);
      return 'rewriteFormatting';
    } catch {
      return;
    }
  }
  return { p, facts, location, route };
}

export async function paragraphIndex(api: HwpHandsApiV1, state: State) {
  const { path, sessionId, revision } = state;
  const tree = await api.query.tree(path);
  const format = await api.query.formatting(path, { pages: [], runs: 'model', includeNativeShape: false });
  const formats = new Map(format.paragraphs.map((f) => [f.nodePath, f]));
  const objects = anchors(tree),
    entries = new Map<string, Entry>(),
    children = new Map<string, Table[]>();
  const roots = new Map(tree.tables.filter((t) => !t.address.cellPath?.length).map((t, i) => [t, i + 1]));
  for (const t of tree.tables) {
    const k = key(t.address),
      items = children.get(k) ?? [];
    items.push(t);
    children.set(k, items);
  }
  function visit(entry: Entry) {
    const k = key(entry.p.address);
    entries.set(k, entry);
    for (const table of children.get(k) ?? [])
      for (const cell of table.cells)
        for (const p of cell.paragraphs)
          visit({ p, cell, root: entry.root ?? table, nth: entry.nth ?? roots.get(table) });
  }
  for (const p of tree.paragraphs) visit({ p });
  const coverage = new Map<Table, { complete: boolean; coveredCellIndices: number[] }>();
  async function inspect(entry: Entry) {
    const { p, root } = entry;
    let reason = null;
    if (root) {
      let result = coverage.get(root);
      if (!result) {
        const { section, paragraph } = root.address;
        result = await api.query
          .tableCoverage(path, { section, paragraph, control: root.control }, { sessionId, expectedRevision: revision })
          .catch(() => ({ complete: false, coveredCellIndices: [] }));
        coverage.set(root, result);
      }
      if (!result.complete) reason = 'coverage_unknown';
      else if (result.coveredCellIndices.includes(p.address.cellPath![0].cellIndex)) reason = 'covered_cell';
    }
    return describe(entry, formats.get(p.nodePath), objects.get(key(p.address)) ?? [], reason);
  }
  const all = [...entries.values()],
    body = all.filter((e) => !e.cell);
  return {
    async lookup(at: At) {
      const entry = entries.get(key({ ...at, cellPath: at.cell_path }));
      return entry && inspect(entry);
    },
    async page(include: boolean, position: number, signal?: AbortSignal, started = performance.now()) {
      const rows = include ? all : body,
        paragraphs: Json[] = [];
      const deadline = started + 12_000;
      let bytes = 0,
        nodes = 0;
      for (; position < rows.length && paragraphs.length < 256; position++) {
        if (signal?.aborted) throw new ToolError('CANCELLED', 'Cancelled', true);
        if (paragraphs.length && performance.now() >= deadline) break;
        const { facts } = await inspect(rows[position]);
        // descriptorReader counts object keys separately and charges three bytes per UTF-16 unit.
        const encoded = JSON.stringify(facts, (_k, v: unknown) => {
          nodes++;
          if (v && typeof v === 'object' && !Array.isArray(v)) nodes += Object.keys(v).length;
          bytes += typeof v === 'number' ? 24 : 5;
          return v;
        });
        bytes += encoded.length * 3;
        if (nodes > 48000 || bytes > 4 * 1024 * 1024 - 65536) {
          if (!paragraphs.length) throw new ToolError('LIMIT_EXCEEDED', 'Paragraph exceeds result limits.', false);
          break;
        }
        paragraphs.push(JSON.parse(encoded) as Json);
      }
      return { paragraphs, next: position < rows.length ? position : null };
    },
  };
}
export type ParagraphIndex = Awaited<ReturnType<typeof paragraphIndex>>;
export type AddressedParagraph = NonNullable<Awaited<ReturnType<ParagraphIndex['lookup']>>>;
