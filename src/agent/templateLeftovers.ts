import { createHash, randomUUID } from 'node:crypto';
import type { DocumentTree, DocumentObject, HwpHandsApiV1, Json, PictureProperties, State, Table } from '../api';
import { HwpHandsError } from '../api';
import { diskInspectionFor, documentPath } from '../manager';
import { L, type Locale } from '../i18n/locale';
import { ToolError } from './editor';
import { imageHeader } from './imageHeader';
import type { EnginePort } from '../engine-port';

type Location = { section: number; paragraph: number; control?: number; row?: number; col?: number; rowNumber?: number; colNumber?: number };
type Item = {
  kind: 'paragraph' | 'cell' | 'picture';
  location: Location;
  templateLocation: Location;
  match: 'same_address' | 'moved';
  text?: string;
  clipped?: boolean;
  repeated?: boolean;
  neighborChanged?: boolean;
  picture?: Record<string, Json>;
};
const root = ({ section, paragraph }: Location) => ({ section, paragraph });
const order = (a: Location, b: Location) =>
  a.section - b.section ||
  a.paragraph - b.paragraph ||
  (a.control ?? -1) - (b.control ?? -1) ||
  (a.row ?? 0) - (b.row ?? 0) ||
  (a.col ?? 0) - (b.col ?? 0);
function positions(location: Location, templateLocation: Location) {
  const numbered = (value: Location): Location => value.row === undefined || value.col === undefined ? value :
    { ...value, rowNumber: value.row + 1, colNumber: value.col + 1 };
  return {
    location: numbered(location),
    templateLocation: numbered(templateLocation),
    match: order(location, templateLocation) ? ('moved' as const) : ('same_address' as const),
  };
}
function excerpt(text: string) {
  let end = 0,
    count = 0;
  for (const c of text) {
    if (++count > 200) return { text: text.slice(0, end), clipped: true };
    end += c.length;
  }
  return { text };
}

// Hirschberg's weighted LCS. Only two score rows are needed even for a long run of repeated lines.
function align<T>(a: T[], b: T[], weight: (x: T, y: T) => number, emit: (x: T, y: T) => void) {
  function scores(start: number, end: number, left: number, right: number, reverse: boolean) {
    const row = new Float64Array(right - left + 1);
    for (let i = start; i < end; i++) {
      const x = a[reverse ? end - 1 - (i - start) : i];
      let diagonal = 0;
      for (let j = 1; j < row.length; j++) {
        const old = row[j];
        row[j] = Math.max(old, row[j - 1], diagonal + weight(x, b[reverse ? right - j : left + j - 1]));
        diagonal = old;
      }
    }
    return row;
  }
  function visit(start: number, end: number, left: number, right: number) {
    if (left === right || start === end) return;
    if (end === start + 1) {
      let best = 0,
        at = left;
      for (let j = left; j < right; j++) {
        const value = weight(a[start], b[j]);
        if (value > best) {
          best = value;
          at = j;
        }
      }
      if (best) emit(a[start], b[at]);
      return;
    }
    const mid = (start + end) >>> 1;
    const prefix = scores(start, mid, left, right, false),
      suffix = scores(mid, end, left, right, true);
    let best = 0,
      split = left;
    for (let j = left; j <= right; j++) {
      const value = prefix[j - left] + suffix[right - j];
      if (value > best || (value === best && prefix[j - left] > prefix[split - left])) {
        best = value;
        split = j;
      }
    }
    if (!best) return;
    visit(start, mid, left, split);
    visit(mid, end, split, right);
  }
  visit(0, a.length, 0, b.length);
}

function lines(tree: DocumentTree) {
  return tree.sections.map((section) => {
    const rows = section.paragraphs.filter((p) => p.text.trim());
    const counts = new Map<string, number>();
    for (const p of rows) counts.set(p.text, (counts.get(p.text) ?? 0) + 1);
    return { rows, counts };
  });
}

function grids(tree: DocumentTree) {
  return tree.tables
    .filter((t) => !t.address.cellPath?.length)
    .map((t: Table) => {
      const location = { ...root(t.address), control: t.control };
      const cells = t.cells
        .map((c) => ({
          row: c.row,
          col: c.col,
          rowSpan: c.rowSpan,
          colSpan: c.colSpan,
          text: c.paragraphs.map((p) => p.text).join('\n'),
        }))
        .sort((x, y) => x.row - y.row || x.col - y.col);
      const shape = JSON.stringify([t.rows, t.cols, cells.map((c) => [c.row, c.col, c.rowSpan, c.colSpan])]);
      return { location, cells, shape };
    })
    .sort((x, y) => order(x.location, y.location));
}

async function pictures(
  objects: DocumentObject[],
  load: (o: DocumentObject) => Promise<Uint8Array>,
  signal?: AbortSignal,
) {
  const result = [];
  for (const o of objects) {
    if (o.kind !== 'picture' || o.address.cellPath?.length) continue;
    signal?.throwIfAborted();
    const bytes = await load(o).catch((error) => {
      if ((error as { code?: unknown } | undefined)?.code !== 'ENGINE_ERROR') throw error;
      return undefined;
    });
    const sha256 = bytes?.length ? createHash('sha256').update(bytes).digest('hex') : undefined;
    const header = bytes?.length ? imageHeader(bytes) : undefined;
    const p = o.properties as PictureProperties | undefined;
    const widthMm = p?.width ? (p.width * 25.4) / 7200 : null,
      heightMm = p?.height ? (p.height * 25.4) / 7200 : null;
    // RHWP currently exposes pixels through image bytes only. Original dimensions are HWP units.
    const pixels = header && 'widthPx' in header ? [header.widthPx, header.heightPx] : null;
    const location = { ...root(o.address), control: o.controlIndex };
    result.push({ location, widthMm, heightMm, description: p?.description ?? '', pixels, sha256 });
  }
  return result.sort((a, b) => order(a.location, b.location));
}
export type Snapshot = { tree: DocumentTree; images: Awaited<ReturnType<typeof pictures>> };

export async function readTemplateSnapshot(parse: () => Promise<EnginePort>, signal?: AbortSignal): Promise<Snapshot> {
  const engine = await parse(), tree = await engine.tree();
  if (!tree.paragraphs.length) throw new HwpHandsError('VERIFY_FAILED', 'Template has no body paragraphs.');
  const objects = await engine.objects();
  const images = await pictures(objects, async o => (await engine.objectResource({
    kind: 'picture', address: o.address, controlIndex: o.controlIndex,
  })).bytes, signal);
  return { tree: { ...tree, objects }, images };
}

export async function readCopySnapshot(api: HwpHandsApiV1, path: string, revision: number,
  signal?: AbortSignal): Promise<Snapshot> {
  const tree = await api.query.tree(path), objects = await api.query.objects(path);
  const images = await pictures(objects, async o => (await api.query.objectResource(path, {
    kind: 'picture', address: o.address, controlIndex: o.controlIndex,
  }, { expectedRevision: revision })).bytes, signal);
  return { tree: { ...tree, objects }, images };
}

export function compare(template: Snapshot, copy: Snapshot) {
  const items: Item[] = [];
  const unchecked = new Map<string, number>();
  function skip(kind: string) {
    unchecked.set(kind, (unchecked.get(kind) ?? 0) + 1);
  }
  for (const { tree } of [template, copy]) {
    for (const story of tree.stories)
      skip(story.kind === 'headerFooter' ? (story.isHeader ? 'header' : 'footer') : story.kind);
    for (const t of tree.tables) if (t.address.cellPath?.length) skip('nestedTable');
    for (const o of tree.objects)
      if (o.kind === 'picture' && o.address.cellPath?.length)
        skip(o.address.containerKinds?.includes('textBox') ? 'textBoxPicture' : 'cellPicture');
  }
  const a = lines(template.tree),
    b = lines(copy.tree);
  const tables = grids(template.tree),
    targets = grids(copy.tree);
  const compared = {
    paragraphs: a.reduce((n, s) => n + s.rows.length, 0),
    cells: tables.reduce((n, t) => n + t.cells.filter((c) => c.text.trim()).length, 0),
    pictures: template.images.length,
  };
  const remaining = { paragraphs: 0, cells: 0, pictures: 0 };
  let unmatchedTables = tables.length;
  a.forEach((section, i) => {
    if (!b[i]) return;
    // Removing lines absent on the other side preserves the LCS and makes insert/delete runs linear.
    const x = section.rows.filter((p) => b[i].counts.has(p.text)),
      y = b[i].rows.filter((p) => section.counts.has(p.text));
    const pair = (p: (typeof x)[number], q: (typeof y)[number]) => {
      remaining.paragraphs++;
      items.push({
        kind: 'paragraph',
        ...positions(root(q.address), root(p.address)),
        ...excerpt(p.text),
        repeated: section.counts.get(p.text)! > 1 || b[i].counts.get(p.text)! > 1,
      });
    };
    let first = 0;
    while (first < x.length && x[first].text === y[first]?.text) {
      pair(x[first], y[first]);
      first++;
    }
    let endX = x.length,
      endY = y.length;
    while (endX > first && endY > first && x[endX - 1].text === y[endY - 1].text) pair(x[--endX], y[--endY]);
    align(x.slice(first, endX), y.slice(first, endY), (p, q) => Number(p.text === q.text), pair);
  });

  // One more compatible table outranks all cell tie breakers combined.
  const base = tables.reduce((n, t) => n + t.cells.length, 1);
  align(
    tables,
    targets,
    (x, y) => (x.shape !== y.shape ? 0 : x.cells.reduce((n, c, i) => n + Number(c.text === y.cells[i].text), base)),
    (x, y) => {
      unmatchedTables--;
      const changed = x.cells.filter((c, i) => c.text !== y.cells[i].text);
      for (const [i, c] of x.cells.entries()) {
        if (!c.text.trim() || c.text !== y.cells[i].text) continue;
        const { row, col, rowSpan, colSpan } = c;
        const neighborChanged = changed.some(
          (n) =>
            (n.col === col + colSpan && n.row < row + rowSpan && n.row + n.rowSpan > row) ||
            (n.row === row + rowSpan && n.col < col + colSpan && n.col + n.colSpan > col),
        );
        remaining.cells++;
        items.push({
          kind: 'cell',
          ...positions({ ...y.location, row, col }, { ...x.location, row, col }),
          ...excerpt(c.text),
          neighborChanged,
        });
      }
    },
  );
  // Reserve exact byte matches before using metadata for inaccessible images.
  const used = new Set<number>(),
    matched = new Set<number>();
  for (const exact of [true, false]) {
    for (const [i, p] of copy.images.entries()) {
      if (matched.has(i)) continue;
      const j = template.images.findIndex((q, index) => {
        if (used.has(index)) return false;
        if (exact) return !!p.sha256 && p.sha256 === q.sha256;
        return (
          !(p.sha256 && q.sha256) &&
          !!p.widthMm &&
          !!p.heightMm &&
          p.widthMm === q.widthMm &&
          p.heightMm === q.heightMm &&
          p.description === q.description &&
          (!p.pixels || !q.pixels || String(p.pixels) === String(q.pixels))
        );
      });
      if (j < 0) continue;
      used.add(j);
      matched.add(i);
      const q = template.images[j],
        description = excerpt(p.description);
      const basis = exact ? 'sha256' : p.pixels && q.pixels ? 'size_pixels_description' : 'size_description';
      items.push({
        kind: 'picture',
        ...positions(p.location, q.location),
        ...(description.clipped ? { clipped: true } : {}),
        picture: {
          widthMm: p.widthMm,
          heightMm: p.heightMm,
          description: description.text,
          pixels: p.pixels,
          basis,
          ...(exact
            ? { sha256: p.sha256! }
            : { bytesUnavailable: [...(!p.sha256 ? ['copy'] : []), ...(!q.sha256 ? ['template'] : [])] }),
        },
      });
      remaining.pictures++;
    }
  }
  for (const [i, p] of copy.images.entries()) if (!p.sha256 && !matched.has(i)) skip('copyPictureBytes');
  for (const [i, p] of template.images.entries()) if (!p.sha256 && !used.has(i)) skip('templatePictureBytes');
  return {
    compared,
    remaining,
    unmatchedTemplate: {
      paragraphs: compared.paragraphs - remaining.paragraphs,
      cells: compared.cells - remaining.cells,
      tables: unmatchedTables,
      pictures: compared.pictures - remaining.pictures,
    },
    unchecked: Array.from(unchecked, ([kind, count]) => ({ kind, count })),
    items: items.sort((x, y) => order(x.location, y.location)),
  };
}

type Cache = { binding: string; data: ReturnType<typeof compare>; offsets: number[]; expires: number };
type Fields = Record<string, Json>;
export class TemplateLeftovers {
  private cache = new Map<string, Cache>();
  constructor(
    private api: HwpHandsApiV1,
    private locale: Locale,
  ) {}
  private expiry?: ReturnType<typeof setTimeout>;
  clear() {
    clearTimeout(this.expiry);
    this.cache.clear();
  }
  private prune() {
    clearTimeout(this.expiry);
    for (const [key, value] of this.cache) if (value.expires <= Date.now()) this.cache.delete(key);
    if (this.cache.size) {
      const next = Math.min(...Array.from(this.cache.values(), (e) => e.expires));
      this.expiry = setTimeout(() => this.prune(), Math.max(1, next - Date.now()));
      (this.expiry as { unref?: () => void }).unref?.();
    }
  }
  async read(args: Fields, open: (path: string) => Promise<{ state: State; meta: Fields }>, signal?: AbortSignal) {
    const path = documentPath(args.path as string),
      template = documentPath(args.template as string);
    if (path.normalize('NFC').toLowerCase() === template.normalize('NFC').toLowerCase())
      throw new ToolError(
        'INVALID_ARGUMENT',
        L({ ko: '사본과 견본의 경로가 같다.', en: 'Copy and template paths are identical.' }, this.locale),
        true,
      );
    const conflict = () =>
      new ToolError(
        'REVISION_CONFLICT',
        L(
          {
            ko: '대조 결과가 만료되었거나 문서가 바뀌었다. 첫 쪽부터 다시 읽어라.',
            en: 'Comparison expired or document changed. Restart from the first page.',
          },
          this.locale,
        ),
        true,
      );
    const disk = diskInspectionFor(this.api);
    if (!disk) throw new HwpHandsError('ENGINE_ERROR', 'Disk inspection unavailable.');
    this.prune();
    const [id, number] = args.cursor === undefined ? [randomUUID(), '1'] : typeof args.cursor === 'string' ? args.cursor.split('.') : ['', ''];
    const current = Number(number);
    const saved = this.cache.get(id);
    if (args.cursor !== undefined && (!saved || args.cursor !== id + '.' + current || !saved.offsets[current - 1]))
      throw conflict();
    const checkMissing = (error: unknown): never => {
      if (saved && error instanceof HwpHandsError && ['NOT_FOUND', 'FILE_CONFLICT'].includes(error.code))
        throw conflict();
      throw error;
    };
    const { state, meta } = await open(path).catch(checkMissing);
    const { revision, sessionId } = state;
    const result = await disk(template, async (sha256, parse) => {
      signal?.throwIfAborted();
      const binding = JSON.stringify([path, sessionId, revision, template, sha256]);
      if (saved) return { binding };
      return { binding, snapshot: await readTemplateSnapshot(parse, signal) };
    }).catch(checkMissing);
    if (saved && saved.binding !== result.binding) throw conflict();
    let entry = saved;
    if ('snapshot' in result && result.snapshot) {
      signal?.throwIfAborted();
      const data = compare(result.snapshot, await readCopySnapshot(this.api, path, revision, signal));
      entry = { binding: result.binding, data, offsets: [0], expires: Date.now() + 300_000 };
    }
    const after = await this.api.documents.state(path);
    signal?.throwIfAborted();
    if (!entry || after.sessionId !== sessionId || after.revision !== revision) throw conflict();
    const { items, ...counts } = entry.data;
    const { compared: a, remaining: b } = counts;
    // The coordinate sentence appears only when some result carries a cell coordinate, so other results stay unchanged.
    const numbered = items.some(item => item.location.rowNumber !== undefined);
    const text = L(
      {
        ko: `문단·칸·그림 순서\n${numbered ? 'location과 templateLocation의 row·col은 0 기반이다. rowNumber·colNumber는 1 기반이다.\n' : ''}견본 대조 ${a.paragraphs}·${a.cells}·${a.pictures}\n남은 수 ${b.paragraphs}·${b.cells}·${b.pictures}\n${current}쪽`,
        en: `Paragraphs, cells, pictures\n${numbered ? 'The row and col in location and templateLocation are zero based; rowNumber and colNumber are one based.\n' : ''}Template compared: ${a.paragraphs}, ${a.cells}, ${a.pictures}\nRemaining: ${b.paragraphs}, ${b.cells}, ${b.pictures}\nPage ${current}`,
      },
      this.locale,
    );
    const content = [{ type: 'text' as const, text }];
    const cursor = id + '.' + (current + 1);
    const pageItems: Item[] = [];
    const structuredContent = {
      ...counts,
      source: { kind: 'working-copy', sessionId, revision, template: 'disk' },
      items: pageItems,
      page: { current, cursor } as { current: number; cursor?: string },
      truncated: false,
    };
    let units = JSON.stringify({ content, structuredContent }).length;
    let offset = entry.offsets[current - 1];
    while (offset < items.length) {
      units += JSON.stringify(items[offset]).length + Number(pageItems.length > 0);
      if (units > 7500) break;
      pageItems.push(items[offset++]);
    }
    if (offset < items.length) {
      structuredContent.truncated = true;
      entry.offsets[current] = offset;
      this.cache.set(id, entry);
      if (this.cache.size > 3) this.cache.delete(this.cache.keys().next().value!);
      this.prune();
    } else delete structuredContent.page.cursor;
    return { content, structuredContent, _meta: { ...meta, 'dev.agentinterop/evidencePaths': [template] } };
  }
}
