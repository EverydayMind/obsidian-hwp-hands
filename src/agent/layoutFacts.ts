import { randomUUID } from 'node:crypto';
import type { HwpHandsApiV1, Json, LayoutControl, PageLayout, Paragraph, State, StoryParagraph, Table } from '../api';
import { HwpHandsError } from '../api';
import { L, LT, type Locale } from '../i18n/locale';
import { renderingEpoch } from '../manager';
import { addressKey } from './edit';
import { ToolError } from './editor';
import { spanningTableCandidates } from './layout-summary';
import { matchTitle, titleKeys, tocTitle, type TocOptions } from './layoutToc';
import { collect, collectMarkers, type Coverage } from './layoutIndex';

type ObjectJson = Record<string, Json>;
type Source = Paragraph | StoryParagraph;
export type Scope = {
  state: State; id: string; meta: ObjectJson;
  tables: () => Promise<Table[]>;
  handles: (all: Source[], tables: Table[]) => (p: Paragraph) => string;
};
type TocExclusion = { count: number; value: string };
type Step = { kind: 'pages' | 'spanningTables' | 'toc' | 'unrendered'; item: unknown }
  | { kind: 'toc'; exclusion: TocExclusion }
  | { kind: 'progress'; page?: number };
type Traversal = {
  path: string; session: string; revision: number; id: string; css: number;
  request: Request; facts: string[]; from: number; to: number; full: boolean;
  next: number; iterator: AsyncGenerator<Step, void>; pending?: Step;
  exclusion?: TocExclusion;
  unchecked: Record<string, number>;
};
const basis = 'height from body top to lowest end of text or object starting in body / body height, capped at 100%';

export function pageFacts({ info, page, runs, controls }: PageLayout) {
  const top = info.marginTop + info.marginHeader, bottom = info.height - info.marginBottom - info.marginFooter;
  let end = top;
  const include = (y: number, height: number) => {
    if (y >= top - 0.5 && y < bottom) end = Math.max(end, y + height);
  };
  for (const run of runs) include(run.y, run.h);
  for (const box of controls) include(box.y, box.height);
  return {
    page: page + 1, logicalPageNumber: info.pageNumber, section: info.sectionIndex,
    bodyUsedPercent: bottom > top ? Math.min(100, Math.round((end - top) * 100 / (bottom - top))) : 0,
    ...(info.pageNumberHidden === undefined ? {} : { pageNumberHidden: info.pageNumberHidden }),
    ...(info.pageNumberFormat === undefined ? {} : { pageNumberFormat: info.pageNumberFormat }),
  };
}

export function missingText({ chars, covered, pages }: Coverage) {
  const missing: { from: number; to: number }[] = [], tail: string[] = [];
  for (const [i, char] of chars.entries()) {
    if (covered.has(i) || /[\p{Cc}\u00ad\u200b\ufffc]/u.test(char)) continue;
    const previous = missing.at(-1);
    if (previous?.to === i) previous.to++;
    else missing.push({ from: i, to: i + 1 });
    tail.push(char);
    if (tail.length > 40) tail.shift();
  }
  if (missing.length) return {
    codePoints: chars.length, renderedCodePoints: covered.size, missing, tail: tail.join(''), pages: [...pages],
  };
}

function container(p: Paragraph) {
  return !p.address.cellPath?.length ? 'body' : p.address.containerKinds?.at(-1) === 'textBox' ? 'textBox' : 'cell';
}

// A single very long entry can exceed the entire envelope. Preserve its field in
// ordered pieces, with one-based part numbers, instead of discarding the rest.
function* splitField<T>(field: string, values: T[], asText = false) {
  const encode = (items: T[]) => asText ? items.join('') : items;
  if (JSON.stringify(encode(values)).length <= 4000) {
    yield { [field]: encode(values) };
    return;
  }
  const chunks: T[][] = [];
  let size = 0;
  for (const value of values) {
    const units = JSON.stringify(value).length + 1;
    if (!chunks.length || size + units > 3500) { chunks.push([]); size = 0; }
    chunks.at(-1)!.push(value);
    size += units;
  }
  for (const [index, chunk] of chunks.entries()) yield {
    [field]: encode(chunk), fragment: { field, part: index + 1, parts: chunks.length },
  };
}

export function objectParticle(value: string) {
  const last = value.at(-1) ?? '';
  const code = last.charCodeAt(0);
  const consonant = code >= 0xac00 && code <= 0xd7a3 ? (code - 0xac00) % 28 !== 0 : /[013678]/.test(last);
  return { ko: consonant ? '을' : '를' }.ko;
}

type Row = { p: Paragraph; target: string; key: string; coverage: Coverage };
async function* tocItems(api: HwpHandsApiV1, path: string, rows: Row[], numbers: Map<number, number>,
  toc: TocOptions, locale: Locale): AsyncGenerator<Step, void> {
  const targets = toc.targets && new Set(toc.targets), aliases = new Map(toc.find?.map(pair => [pair.target, pair.text]));
  const entries = [], candidates = [];
  let excluded = 0;
  for (const [i, row] of rows.entries()) {
    if (i % 512 === 511) yield { kind: 'progress' };
    const { p, target, coverage } = row;
    const explicit = targets?.has(target), parsed = tocTitle(p.text, explicit);
    if (parsed) {
      if (targets && !explicit) continue;
      if (toc.contains && !p.text.includes(toc.contains)) excluded++;
      else entries.push({ row, parsed });
    } else if (coverage.pages.size && p.text.trim()) {
      candidates.push({ row, keys: titleKeys(p.text), page: coverage.pages.values().next().value! });
    }
  }
  const handles = new Set(rows.map(row => row.target));
  if ([...targets ?? [], ...aliases.keys()].some(handle => !handles.has(handle))) {
    throw new ToolError('INVALID_ARGUMENT', L({ ko: '현재 문서에 없는 목차 문단 핸들이다.', en: 'Unknown TOC paragraph handle for this document.' }, locale), true);
  }
  if (!entries.length) {
    if (excluded && toc.contains) yield { kind: 'toc', exclusion: { count: excluded, value: toc.contains } };
    return;
  }
  yield { kind: 'progress' };
  const formatting = await api.query.formatting(path, { runs: 'model', includeNativeShape: false });
  const styles = new Map<string, string>();
  for (const item of formatting.paragraphs) {
    if (item.address.kind === 'body' && item.style) styles.set(addressKey(item.address), item.style.name);
  }
  let visits = 0;
  for (const { row: { p, target }, parsed } of entries) {
    const keys = titleKeys(aliases.get(target) ?? parsed.title);
    const matches = [];
    let total = 0;
    for (const { row, keys: candidate, page } of candidates) {
      if (++visits % 4096 === 0) yield { kind: 'progress' };
      const matchedBy = matchTitle(keys, candidate);
      if (!matchedBy) continue;
      total++;
      if (total > 3) continue;
      const logicalPageNumber = numbers.get(page)!, props = row.p.properties;
      matches.push({
        target: row.target, page, logicalPageNumber, matchedBy, style: styles.get(row.key) ?? null,
        ...(props.headType === 'Outline' ? { outlineLevel: props.paraLevel } : {}),
        pageMatchesShown: parsed.shown === null ? null : parsed.shown === logicalPageNumber,
      });
    }
    const text = Array.from(p.text).slice(0, 120).join('');
    for (const part of splitField('title', Array.from(parsed.title), true)) yield { kind: 'toc', item: {
      target, container: container(p), text, shown: parsed.shown, shownText: parsed.shownText, ...part,
      candidates: matches, total,
    } };
  }
}

interface Request {
  from: number; to: number; pages: boolean; check: boolean; toc?: TocOptions;
}

// Only continuation state survives a yield. Page layouts belong exclusively to the manager LRU.
async function* traverse(api: HwpHandsApiV1, scope: Scope, request: Request,
  unchecked: Record<string, number>, locale: Locale): AsyncGenerator<Step, void> {
  const { state: { path }, id } = scope;
  const rows: Row[] = [], coverage = new Map<string, Coverage>(), numbers = new Map<number, number>();
  const cells = new Map<string, { target: string; row: number; col: number }>();
  if (request.check || request.toc) {
    const all = await api.query.paragraphs(path, { includeCells: true, includeStories: true });
    yield { kind: 'progress' };
    const tables = await scope.tables(), handle = scope.handles(all, tables);
    if (request.check) for (const [i, table] of tables.entries()) for (const cell of table.cells) {
      for (const p of cell.paragraphs) cells.set(addressKey(p.address), {
        target: id + ':t' + (i + 1), row: cell.row + 1, col: cell.col + 1,
      });
    }
    for (const p of all) {
      const a = p.address;
      if (a.kind !== 'body') {
        unchecked[a.kind === 'headerFooter' ? a.isHeader ? 'header' : 'footer' : a.kind]++;
        continue;
      }
      const key = addressKey(a), value = {
        chars: request.check ? Array.from(p.text) : [], covered: new Set<number>(), pages: new Set<number>(),
      };
      coverage.set(key, value);
      rows.push({ p: p as Paragraph, key, target: handle(p as Paragraph), coverage: value });
      if (rows.length % 512 === 0) yield { kind: 'progress' };
    }
  }
  if (request.check) {
    yield { kind: 'progress' };
    await collectMarkers(api, path, coverage);
  }
  const tablesByPage: { page: number; controls: LayoutControl[] }[] = [];
  for (let page = request.from; page <= request.to; page++) {
    const layout = await api.query.layout(path, page - 1);
    numbers.set(page, layout.info.pageNumber);
    if (coverage.size) collect(layout, coverage, request.check);
    if (request.pages) {
      tablesByPage.push({ page: page - 1, controls: layout.controls.filter(c => c.type === 'table').map(({ cells, ...c }) => c) });
      yield { kind: 'pages', item: pageFacts(layout) };
    }
    yield { kind: 'progress', page };
  }
  if (request.pages) for (const { pages, ...anchor } of spanningTableCandidates(tablesByPage, true)) {
    for (const part of splitField('pages', pages)) yield { kind: 'spanningTables', item: { ...anchor, ...part } };
  }
  if (request.check) for (const [i, row] of rows.entries()) {
    if (i % 256 === 0) yield { kind: 'progress' };
    const missing = missingText(row.coverage);
    row.coverage.covered.clear();
    row.coverage.chars.length = 0;
    if (!missing) continue;
    const table = cells.get(row.key);
    for (const part of splitField('missing', missing.missing)) yield { kind: 'unrendered', item: {
      target: row.target, container: container(row.p), ...(table ? { table } : {}), ...missing, ...part,
    } };
  }
  if (request.toc) yield* tocItems(api, path, rows, numbers, request.toc, locale);
}

/** Collect the same traversal used by the tool without its cursor or output budget. */
export async function collectLayoutFacts(api: HwpHandsApiV1, scope: Scope, locale: Locale,
  signal?: AbortSignal, onProgress?: (page: number, total: number) => void) {
  const { path, sessionId, revision, pageCount } = scope.state;
  const css = renderingEpoch(api, path);
  const unchecked = { header: 0, footer: 0, footnote: 0, endnote: 0 };
  const parts = { pages: [] as unknown[], spanningTables: [] as unknown[], unrendered: [] as unknown[], toc: [] as unknown[] };
  const iterator = traverse(api, scope, { from: 1, to: pageCount, pages: true, check: true, toc: {} }, unchecked, locale);
  const changed = () => new HwpHandsError('REVISION_CONFLICT', 'The document changed during layout traversal.');
  let interrupted: HwpHandsError | undefined;
  const unsubscribe = api.events.on('*', event => {
    if (event.state.path !== path && event.oldPath !== path) return;
    if (event.type === 'closed') interrupted ??= new HwpHandsError('NOT_FOUND', 'The document closed during layout traversal.');
    else if (event.type === 'renamed' || event.type === 'reloaded' ||
        event.state.sessionId !== sessionId || event.state.revision !== revision) interrupted ??= changed();
  });
  const check = () => {
    signal?.throwIfAborted();
    if (interrupted) throw interrupted;
    if (renderingEpoch(api, path) !== css) throw changed();
  };
  let lastYield = performance.now();
  try {
    for (;;) {
      check();
      const { value, done } = await iterator.next();
      check();
      if (done) break;
      if (value.kind === 'progress') {
        if (value.page !== undefined) onProgress?.(value.page, pageCount);
      } else if ('item' in value) parts[value.kind].push(value.item);
      if (performance.now() - lastYield >= 16) {
        await new Promise<void>(resolve => {
          if (typeof window === 'undefined') setImmediate(resolve);
          else window.setTimeout(resolve, 0);
        });
        lastYield = performance.now();
        check();
      }
    }
    const current = await api.documents.state(path);
    check();
    if (current.sessionId !== sessionId || current.revision !== revision) throw changed();
    return { ...parts, unchecked };
  } finally {
    unsubscribe();
    await iterator.return();
  }
}

export class LayoutFacts {
  private readonly cursors = new Map<string, Traversal>();
  constructor(private readonly api: HwpHandsApiV1, private readonly locale: Locale, private readonly budgetMs = 12000) {}
  clear() { this.cursors.clear(); }

  async read(args: ObjectJson, scope: Scope, signal?: AbortSignal) {
    const start = performance.now(), { state, id, meta } = scope;
    const { path, revision, sessionId: session, pageCount } = state, css = renderingEpoch(this.api, path);
    const saved = typeof args.cursor === 'string' ? this.cursors.get(args.cursor) : undefined;
    // A continuation keeps the first call's traversal; facts may narrow what is emitted.
    const { from, to } = saved ?? (args.pages ?? { from: 1, to: pageCount }) as { from: number; to: number };
    const toc = (args.toc ?? {}) as TocOptions;
    const canonicalToc = (value: TocOptions | undefined) => JSON.stringify({
      targets: value?.targets, contains: value?.contains, find: value?.find,
    });
    const ignored = saved ? [
      ...(args.pages !== undefined && ((args.pages as { from: number; to: number }).from !== saved.from || (args.pages as { from: number; to: number }).to !== saved.to) ? ['pages'] : []),
      ...(args.toc !== undefined && canonicalToc(toc) !== canonicalToc(saved.request.toc) ? ['toc'] : []),
    ] : [];
    const full = saved?.full ?? (from === 1 && to === pageCount);
    const stale = () => new ToolError('CURSOR_STALE', L({ ko: '조판 cursor가 현재 요청과 맞지 않는다.', en: 'Layout cursor does not match this request.' }, this.locale), true);
    const conflict = () => new ToolError('REVISION_CONFLICT', L({ ko: '조판 조회 중 문서가 바뀌었다.', en: 'The document changed during layout traversal.' }, this.locale), true);
    const check = () => {
      if (signal?.aborted) throw new ToolError('CANCELLED', L({ ko: '조판 조회가 취소됐다.', en: 'Layout traversal cancelled.' }, this.locale), true);
      if (css !== renderingEpoch(this.api, path)) throw stale();
    };
    let work: Traversal;
    if (typeof args.cursor === 'string') {
      if (!saved || saved.path !== path || saved.session !== session) throw stale();
      if (saved.revision !== revision) throw conflict();
      if (saved.css !== css || saved.id !== id) throw stale();
      if (Array.isArray(args.facts)) {
        const requested = [...new Set(args.facts as string[])];
        const extra = requested.filter(name => !saved.facts.includes(name));
        if (extra.length) {
          const allowed = [...saved.facts];
          throw new ToolError('INVALID_ARGUMENT', LT({
            ko: () => `이 cursor는 facts(${allowed.join(', ')})만 이어 준다. ${extra.join(', ')}는 cursor 없이 새로 부른다.`,
            en: () => `This cursor continues only facts (${allowed.join(', ')}). Call without cursor for ${extra.join(', ')}.`,
          }, this.locale), true, undefined, { path: '$.facts', rule: 'cursor_facts', allowed, extra });
        }
        saved.facts = saved.facts.filter(name => requested.includes(name));
      }
      work = saved;
      this.cursors.delete(args.cursor);
    } else {
      if (from > to || to > pageCount) throw new ToolError('INVALID_ARGUMENT', L({ ko: '문서의 쪽 범위를 벗어났다.', en: 'Invalid page range.' }, this.locale), true);
      const initialFacts = [...new Set((args.facts ?? ['pages', 'unrendered', 'toc']) as string[])];
      const initialSet = new Set(initialFacts);
      const request: Request = { from, to, pages: initialSet.has('pages'), check: full && initialSet.has('unrendered'), toc: initialSet.has('toc') ? toc : undefined };
      const unchecked = { header: 0, footer: 0, footnote: 0, endnote: 0 };
      work = { path, session, revision, id, css, request, facts: initialFacts, from, to, full, unchecked, next: from, iterator: traverse(this.api, scope, request, unchecked, this.locale) };
    }
    const facts = new Set(work.facts);
    const parts = { pages: [] as unknown[], spanningTables: [] as unknown[], unrendered: [] as unknown[], toc: [] as unknown[] };
    const cursor = randomUUID();
    const estimate = L({
      ko: 'rhwp 조판 추정. 실제 한글 조판과 다를 수 있다.', en: 'rhwp estimate. Hancom Hangul layout may differ.',
    }, this.locale);
    const render = (stop?: 'time' | 'output') => {
      let text = estimate;
      if (ignored.length) text += '\n' + LT({
        ko: () => `cursor에 묶인 ${work.from}–${work.to}쪽 범위로 계속 읽었다. 받은 ${ignored.join('·')}는 사용하지 않았다.`,
        en: () => `Continued with the cursor's page range ${work.from}–${work.to}. The supplied ${ignored.join(' and ')} was not used.`,
      }, this.locale);
      const exclusion = facts.has('toc') ? work.exclusion : undefined;
      if (exclusion) {
        const { count: excluded, value } = exclusion;
        const chars = Array.from(value);
        const quoted = JSON.stringify(chars.length > 80 ? chars.slice(0, 80).join('') + '…' : value);
        text += '\n' + LT({
          ko: () => `목차 모양 문단 ${excluded}개 중 toc.contains ${quoted}${objectParticle(value)} 글자 그대로 포함한 것은 0개다.`,
          en: () => `Of ${excluded} TOC-like paragraphs, 0 contain toc.contains ${quoted} as literal text.`,
        }, this.locale);
      }
      if (stop && facts.has('toc')) text += '\n' + L({
        ko: '목차 쪽 번호는 toc_pages auto가 목차 전체를 짝지어 고친다(이 결과에 실린 항목 수와 상관없다).',
        en: 'toc_pages auto pairs the whole table of contents to fix its page numbers, regardless of how many items this result carries.',
      }, this.locale);
      const content = [{ type: 'text' as const, text }];
      const searchComplete = full && work.next > to;
      const reason = stop ? 'continues_at_cursor' : 'needs_full_traversal';
      return { content, structuredContent: {
        layoutSource: 'rhwp_estimate', engineVersion: this.api.engineVersion, fontSubstitution: 'unknown',
        revision, pageCount, complete: !stop, ...(stop ? { cursor, stopReason: stop } : {}),
        ...(stop === 'time' ? { stoppedAtPage: work.next - 1 } : {}),
        ...(facts.has('pages') ? { basis, pages: parts.pages, spanningTables: parts.spanningTables } : {}),
        ...(facts.has('unrendered') ? { unrendered: {
          checked: searchComplete, ...(searchComplete ? { unchecked: { ...work.unchecked } } : { reason: full ? reason : 'needs_full_traversal' }),
          items: parts.unrendered,
        } } : {}),
        ...(facts.has('toc') ? { toc: {
          searchComplete, ...(!searchComplete ? { reason } : {}),
          ...(exclusion ? { excludedByContains: exclusion.count } : {}), items: parts.toc,
        } } : {}),
      } as ObjectJson };
    };
    let stop: 'time' | 'output' | undefined, lastYield = start, count = 0;
    for (;;) {
      check();
      const pending = work.pending;
      const step = pending ?? (await work.iterator.next()).value;
      check();
      if (!step) break;
      if (pending) work.pending = undefined;
      if (step.kind === 'progress') {
        if (step.page !== undefined) work.next = step.page + 1;
      } else if (facts.has(step.kind === 'spanningTables' ? 'pages' : step.kind)) {
        if ('exclusion' in step) work.exclusion = step.exclusion;
        else parts[step.kind].push(step.item);
        // Reserve space for the longest continuation envelope and final story counts.
        if (JSON.stringify(render('time')).length > 7380) {
          if ('exclusion' in step) delete work.exclusion;
          else parts[step.kind].pop();
          if (!count) throw new ToolError('LIMIT_EXCEEDED', L({ ko: '조판 항목이 출력 한도를 넘었다.', en: 'Layout item exceeds output budget.' }, this.locale), false);
          work.pending = step;
          stop = 'output';
          break;
        }
        count++;
      }
      if (performance.now() - lastYield >= 16) {
        await new Promise<void>(resolve => {
          if (typeof window === 'undefined') setImmediate(resolve);
          else window.setTimeout(resolve, 0);
        });
        lastYield = performance.now();
        check();
      }
      if (step.kind === 'progress' && performance.now() - start >= this.budgetMs) { stop = 'time'; break; }
    }
    const current = await this.api.documents.state(path);
    check();
    if (session !== current.sessionId || revision !== current.revision) throw conflict();
    if (stop) {
      if (this.cursors.size >= 8) this.cursors.delete(this.cursors.keys().next().value!);
      this.cursors.set(cursor, work);
    }
    return { ...render(stop), _meta: meta };
  }
}
