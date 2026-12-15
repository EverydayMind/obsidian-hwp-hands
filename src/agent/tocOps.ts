import type { Cell, HwpHandsApiV1, Json, Paragraph, State, Table } from '../api';
import type { ResolvedEdit } from '../../contracts/agentinterop/edit-plan-v1.3/conflicts';
import { LT } from '../i18n/locale';
import type { Fail } from './edit';
import { addressKey } from './formOps';
import { layoutIndex, pageNumber } from './layoutIndex';
import { matchTitle, titleKeys, tocTitle } from './layoutToc';
import type { Entry } from './planParagraphs';
import type { Hit, Op } from './planCompiler';

type Candidate = { row: Entry; keys: ReturnType<typeof titleKeys> };
type Item = Candidate & { title: string; shown: string };
type Pair = {
  item?: Item;
  title: string;
  candidates: Candidate[];
  match?: string;
  reason?: string;
  pairIndex?: number;
  entry?: string;
};
type Change = { entry: Entry; heading: Entry; start: number; shown: string; text: string };
type Resolution = { data: Record<string, Json>; changes: Change[] };

function pair(item: Item, headings: Candidate[], heading?: string): Pair {
  const { title, keys } = item;
  const prefix = heading === undefined ? undefined : titleKeys(heading).full;
  const groups: Record<string, Candidate[]> = { exact: [], without_numbering: [], prefix: [], heading: [] };
  for (const candidate of headings) {
    let kind: string | undefined;
    if (prefix !== undefined) {
      if (prefix && candidate.keys.full.startsWith(prefix)) kind = 'heading';
    } else {
      kind = matchTitle(keys, candidate.keys);
      // WP4 reports prefix first. A complete bare-title match is stronger for editing.
      if (kind === 'prefix' && keys.bare && keys.bare === candidate.keys.bare) kind = 'without_numbering';
    }
    // Scan every heading. A fourth hit establishes truncation, and later
    // hits in higher priority groups can still decide the match.
    if (kind && groups[kind].length < 4) groups[kind].push(candidate);
  }
  for (const match of ['heading', 'exact', 'without_numbering', 'prefix']) {
    const candidates = groups[match];
    if (!candidates.length) continue;
    const reason = match === 'prefix' ? 'prefix_only' : candidates.length > 1 ? 'multiple' : undefined;
    return { item, title, candidates, match, reason };
  }
  return { item, title, candidates: [], reason: 'no_match' };
}

function select(entries: Entry[], op: Op, reject: (code: string) => never): Pair[] {
  const items: Item[] = [],
    headings: Candidate[] = [];
  for (const row of entries) {
    const parsed = tocTitle(row.p.text);
    if (parsed?.shownText)
      items.push({ row, keys: titleKeys(parsed.title), title: parsed.title, shown: parsed.shownText });
    else if (row.p.text.trim()) headings.push({ row, keys: titleKeys(row.p.text) });
  }
  if (op.auto) return items.map((item) => pair(item, headings));
  const selected = new Map<Item, { heading?: string; index: number; entry: string }>(),
    missing: Pair[] = [];
  for (const [index, { entry, heading }] of op.pairs!.entries()) {
    const raw = titleKeys(entry).full;
    const stripped = tocTitle(entry)?.title;
    const key = stripped ? titleKeys(stripped).full : '';
    // A full TOC line must match the title exactly. Keep both readings if they disagree.
    const candidates = items.filter(({ keys }) => (raw && keys.full.startsWith(raw)) || (key && keys.full === key));
    if (candidates.length !== 1) {
      missing.push({ title: entry, candidates, reason: candidates.length ? 'ambiguous_entry' : 'no_match' });
      continue;
    }
    const item = candidates[0];
    if (selected.has(item)) reject('INVALID_ARGUMENT');
    selected.set(item, { heading, index, entry });
  }
  return [
    ...items.filter((item) => selected.has(item)).map((item) => {
      const picked = selected.get(item)!;
      return { ...pair(item, headings, picked.heading), pairIndex: picked.index, entry: picked.entry };
    }),
    ...missing,
  ];
}

function duplicateHeading(pairs: Pair[], opIndex: number): { message: string; details: Record<string, Json> } | undefined {
  const matched = pairs
    .filter(
      (p): p is Pair & { pairIndex: number; entry: string } =>
        p.match === 'heading' && !p.reason && p.candidates.length === 1 && p.pairIndex !== undefined && p.entry !== undefined,
    )
    .sort((a, b) => a.pairIndex - b.pairIndex);
  const groups = new Map<Entry, (Pair & { pairIndex: number; entry: string })[]>();
  for (const p of matched) {
    const row = p.candidates[0].row;
    const group = groups.get(row);
    if (group) group.push(p);
    else groups.set(row, [p]);
  }
  for (const [row, group] of groups) {
    if (group.length < 2) continue;
    const indices = group.map((p) => p.pairIndex);
    const entries = group.map((p) => Array.from(p.entry).slice(0, 200).join(''));
    const heading = Array.from(row.p.text).slice(0, 120).join('');
    const { location } = row;
    const path = `$.operations[${opIndex}].pairs[${indices[0]}].heading`;
    const refs = indices.map((n) => `pairs[${n}]`);
    const message = LT({
      ko: () =>
        `${path}: 같은 제목 문단을 ${indices.length === 2 ? '두 항목' : '여러 항목'}이 가리킨다(${refs.join('·')}, ${location} "${heading}")`,
      en: () =>
        `${path}: ${indices.length} entries point to the same heading paragraph (${refs.join(', ')}, ${location} "${heading}")`,
    });
    return {
      message,
      details: { path, rule: 'duplicate_heading', kind: 'duplicate', pairs: indices, entries, heading, location },
    };
  }
  return undefined;
}

export async function resolveToc(
  op: Op,
  entries: Entry[],
  api: HwpHandsApiV1,
  state: State,
  check: () => Promise<void>,
  reject: (code: string, extra?: Record<string, Json>) => never,
  fail?: Fail,
  opIndex = 0,
): Promise<Resolution> {
  const pairs = select(entries, op, reject);
  if (!op.auto) {
    const duplicate = duplicateHeading(pairs, opIndex);
    if (duplicate) {
      if (fail) fail('INVALID_ARGUMENT', duplicate.message, true, duplicate.details);
      reject('INVALID_ARGUMENT', duplicate.details);
    }
  }
  const targets = pairs.flatMap((p) => p.candidates.slice(0, 3).map((c) => c.row.p));
  const data: Record<string, Json> = { id: op.id, op: op.op, status: 'unsupported' };
  const layout = await layoutIndex(api, state, targets, check);
  if (!layout.at)
    return { data: { ...data, reason: 'layout_incomplete', measuredPages: layout.measuredPages }, changes: [] };
  const changes: Change[] = [],
    items: Json[] = [],
    unpaired: Json[] = [];
  let unchanged = 0,
    truncated = false;
  for (const { item, title, candidates, match, reason } of pairs) {
    const heading = candidates[0]?.row;
    const number = pageNumber(heading && layout.at(heading.p));
    if (reason || number.reason || !item || !match) {
      if (unpaired.length >= 20) {
        truncated = true;
        continue;
      }
      const entry = Array.from(title).slice(0, 200).join('');
      truncated ||= entry !== title || candidates.length > 3;
      unpaired.push({
        entry,
        reason: reason ?? number.reason!,
        candidates: candidates.slice(0, 3).map(({ row: { p, location } }) => {
          const page = layout.at(p)?.pageNumber;
          const text = Array.from(p.text).slice(0, 120).join('');
          truncated ||= text !== p.text;
          return { location, text, ...(page === undefined ? {} : { page }) };
        }),
      });
      continue;
    }
    const { row, shown } = item;
    const text = String(number.page).padStart(shown.length, '0');
    if (text === shown) {
      unchanged++;
      continue;
    }
    if (row.depth > 1 && row.p.address.containerKinds?.includes('textBox'))
      return { data: { ...data, reason: 'container_depth' }, changes: [] };
    if (row.depth && !row.cell && row.p.address.containerKinds?.at(-1) !== 'textBox')
      return { data: { ...data, reason: 'protection_unknown' }, changes: [] };
    changes.push({ entry: row, heading, shown, text, start: row.p.text.trimEnd().length - shown.length });
    items.push({ match, shown, page: number.page, source: number.source });
  }
  if (changes.length > 75) reject('LIMIT_EXCEEDED', { targetCount: changes.length });
  data.status = changes.length ? 'resolved' : 'unchanged';
  data.toc = {
    layoutSource: 'rhwp_estimate',
    entries: pairs.length,
    changed: changes.length,
    unchanged,
    items,
    unpaired,
    truncated,
  };
  return { data, changes };
}

export function tocEdits(
  { data, changes }: Resolution,
  edits: ResolvedEdit[],
  refs: Map<string, Paragraph>,
  coverage: Map<Table, Cell[]>,
  numbered: Set<string>,
) {
  const blocks: Hit['blocks'] = [];
  const id = data.id as string;
  for (const { entry, heading, start, shown, text } of changes) {
    const { p, table, cell } = entry,
      target = addressKey(p.address);
    refs.set(target, p);
    numbered.add(target);
    edits.push({ id, target, kind: 'replace', start, end: start + shown.length, text });
    blocks.push(
      { p, kind: 'toc_entry', location: entry.location },
      { p: heading.p, kind: 'toc_heading', location: heading.location },
    );
    if (table && cell) coverage.set(table, [...(coverage.get(table) ?? []), cell]);
  }
  const receipt = {
    id,
    op: 'toc_pages',
    status: 'unresolved',
    before: changes
      .map((c) => c.shown)
      .join(', ')
      .slice(0, 100),
    after: changes
      .map((c) => c.text)
      .join(', ')
      .slice(0, 100),
  };
  return { data, blocks, receipt };
}
