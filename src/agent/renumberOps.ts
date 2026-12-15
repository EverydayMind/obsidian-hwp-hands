import type { ResolvedEdit } from '../../contracts/agentinterop/edit-plan-v1.3/conflicts';
import type { Json, Paragraph, Table, Cell } from '../api';
import { addressKey } from './formOps';
import type { Op, Hit } from './planCompiler';
import type { Entry, PlanParagraphs } from './planParagraphs';

type Occurrence = { token: string; cell: number; start: number; inline: number; location: string; text: string };
export type Facts = {
  occurrences: Occurrence[];
  not_found: string[];
  to_present: string[];
  same_to: string[];
  outside: { header: number; footer: number; footnote: number; endnote: number };
  unsearched: number;
  too_long: number;
  truncated: boolean;
};
type Mapping = { from: string; to: string; count: number };
const ascii = (s: string) => /[a-z0-9]/i.test(s);
const boundary = (s: string, i: number, end: number) =>
  !(i && ascii(s[i]) && ascii(s[i - 1])) && !(end < s.length && ascii(s[end - 1]) && ascii(s[end]));
const excerpt = (s: string, n: number) => s.slice(0, n).replace(/[\ud800-\udbff]$/, '');

function scanner(op: Op, facts: Facts) {
  const keys = (op.map ?? []).map((m) => m.from).sort((a, b) => b.length - a.length);
  const prefix = op.prefix!,
    suffix = op.suffix ?? '';
  return (s: string, hit: (token: string, start: number, digits?: string) => void) => {
    for (let i = 0; i < s.length; ) {
      if (keys.length) {
        const key = keys.find((k) => s.startsWith(k, i) && boundary(s, i, i + k.length));
        if (!key) {
          i++;
          continue;
        }
        hit(key, i);
        i += key.length;
      } else {
        i = s.indexOf(prefix, i);
        if (i < 0) break;
        const a = i + prefix.length;
        let b = a;
        while (b < s.length && /[0-9]/.test(s[b])) b++;
        const end = b + suffix.length;
        if (a === b || !s.startsWith(suffix, b) || !boundary(s, i, end)) {
          i++;
          continue;
        }
        if (b - a > 6) facts.too_long++;
        else hit(s.slice(i, end), i, s.slice(a, b));
        i = end;
      }
    }
  };
}

export function* factOptions(facts: Facts) {
  const value = {
    ...facts,
    occurrences: facts.occurrences.slice(0, 200),
    not_found: [...facts.not_found],
    same_to: [...facts.same_to],
    to_present: [...facts.to_present],
    truncated: facts.truncated || facts.occurrences.length > 200,
  };
  while (true) {
    if (JSON.stringify(value).length <= 1500) yield value;
    value.truncated = true;
    const largest = [value.occurrences, value.not_found, value.same_to, value.to_present].sort(
      (a, b) => b.length - a.length,
    )[0];
    if (!largest.length) return;
    largest.pop();
  }
}

export function renumber(
  op: Op,
  index: PlanParagraphs,
  edits: ResolvedEdit[],
  refs: Map<string, Paragraph>,
  coverage: Map<Table, Cell[]>,
  optional: Map<string, Facts>,
  targets: Set<string>,
) {
  const { id } = op;
  const data: Record<string, Json> = { id, op: op.op, status: 'unresolved' };
  const blocks: Hit['blocks'] = [];
  const receipt = { id, op: op.op, status: 'unresolved', before: '', after: '' };
  const row = { data, blocks, receipt };
  const facts: Facts = {
    occurrences: [],
    not_found: [],
    same_to: [],
    to_present: [],
    outside: { header: 0, footer: 0, footnote: 0, endnote: 0 },
    unsearched: index.unsearched,
    too_long: 0,
    truncated: false,
  };
  optional.set(id, facts);
  const scan = scanner(op, facts);
  for (const { address: a, text } of index.stories) {
    const key = a.kind === 'headerFooter' ? (a.isHeader ? 'header' : 'footer') : a.kind;
    scan(text, () => facts.outside[key]++);
  }
  const heading = op.scope?.after_heading;
  let active = !heading;
  const matches = new Map<Entry, { token: string; start: number }[]>();
  const numbers = new Map<string, string>();
  const counts = new Map<string, Occurrence>();
  for (const entry of index.entries) {
    const { p, depth, location, cell } = entry;
    if (!active) {
      active = !depth && p.text.trim() === heading!.trim();
      continue;
    }
    if (!p.text.includes(op.scope?.paragraph_contains ?? '')) continue;
    scan(p.text, (token, start, digits) => {
      if (digits) numbers.set(token, digits);
      let record = counts.get(token);
      if (!record) {
        const left = Math.max(0, start - 10);
        record = {
          token,
          cell: 0,
          start: 0,
          inline: 0,
          location,
          text: excerpt(p.text.slice(left).replace(/^[\udc00-\udfff]/, ''), 120),
        };
        counts.set(token, record);
      }
      record[cell && p.text === token ? 'cell' : start === 0 ? 'start' : 'inline']++;
      const group = matches.get(entry) ?? [];
      group.push({ token, start });
      matches.set(entry, group);
    });
  }
  facts.occurrences = [...counts.values()];
  const pairs = new Map(op.map?.map((m) => [m.from, m.to]));
  if (op.prefix) {
    const unique = [...new Set([...numbers.values()].map(Number))].sort((a, b) => a - b);
    const start = op.start ?? 1;
    if (start + unique.length > 999999) {
      data.status = 'unsupported';
      data.reason = 'number_overflow';
      return row;
    }
    const ranks = new Map(unique.map((n, i) => [n, start + i]));
    for (const [token, digits] of numbers)
      pairs.set(token, op.prefix + String(ranks.get(Number(digits))).padStart(digits.length, '0') + (op.suffix ?? ''));
  }
  facts.not_found = [...pairs.keys()].filter((k) => !counts.has(k));
  const mapping: Mapping[] = [];
  const destinations = new Set<string>(),
    duplicates = new Set<string>();
  for (const [from, count] of counts) {
    const to = pairs.get(from)!;
    if (from === to) continue;
    mapping.push({ from, to, count: count.cell + count.start + count.inline });
    if (destinations.has(to)) duplicates.add(to);
    destinations.add(to);
  }
  facts.same_to = [...duplicates];
  if (!counts.size) {
    data.reason = 'not_found';
    return row;
  }
  if (!mapping.length) {
    data.status = 'unchanged';
    return row;
  }
  const size = JSON.stringify(mapping).length;
  const changed = [...matches].filter(([, hits]) => hits.some((h) => pairs.get(h.token) !== h.token));
  if (size > 1500) {
    facts.truncated = true;
    Object.assign(data, {
      status: 'too_large',
      preview: excerpt(mapping[0].from, 40),
      length: size,
      location: changed[0][0].location,
    });
    return row;
  }
  facts.to_present = [...destinations].filter(
    (to) =>
      !pairs.has(to) &&
      index.entries.some(({ p }) => {
        for (let i = p.text.indexOf(to); i >= 0; i = p.text.indexOf(to, i + 1))
          if (boundary(p.text, i, i + to.length)) return true;
        return false;
      }),
  );
  data.mapping = mapping;
  for (const [{ p, depth, cell }] of changed) {
    if (depth > 1 && p.address.containerKinds?.includes('textBox')) {
      data.status = 'unsupported';
      data.reason = 'container_depth';
      return row;
    }
    if (depth && !cell && p.address.containerKinds?.at(-1) !== 'textBox') {
      data.status = 'unsupported';
      data.reason = 'protection_unknown';
      return row;
    }
  }
  for (const [{ p, kind, location, table, cell }, hits] of changed) {
    const target = addressKey(p.address);
    refs.set(target, p);
    targets.add(target);
    blocks.push({ p, kind, location });
    if (table && cell) {
      const cells = coverage.get(table) ?? [];
      if (!cells.includes(cell)) cells.push(cell);
      coverage.set(table, cells);
    }
    for (const { token, start } of hits) {
      const text = pairs.get(token)!;
      if (token !== text) edits.push({ id, target, kind: 'replace', start, end: start + token.length, text });
    }
  }
  data.status = 'resolved';
  data.before = blocks.map(({ p, kind, location }) => ({ kind, location, text: p.text }));
  receipt.before = excerpt(mapping.map((m) => m.from).join(', '), 100);
  receipt.after = excerpt(mapping.map((m) => m.to).join(', '), 100);
  return row;
}
