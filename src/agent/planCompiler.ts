import { tocEdits, type resolveToc } from './tocOps';
import { sampleFormat, type FormatIds } from './sampleFormat';
import { renumber, type Facts } from './renumberOps';
import type { PlanParagraphs } from './planParagraphs';
import { assembleReplacements } from './planReplacements';
import type { At, AddressedParagraph } from './paragraphList';
import type { Replacement } from './keptFormats';
import { shortWord, type Unfit } from './formatRefusal';
import { addressKey, formCandidates, formHits, cellStructure, cellText, normalizeLabel, selectedTables } from './formOps';
import { checkHits, checkChange } from './checkOps';
import {
  editConflicts,
  insertionGroups,
  type ResolvedEdit,
} from '../../contracts/agentinterop/edit-plan-v1.3/conflicts';
import type { Paragraph, Table, Cell, Command, Json, ParagraphFormatting } from '../api';
import type { SelectionGuard } from './selection';

import { PictureCommands, type Picture } from './pictureOps';
type Anchor = {
  text_prefix?: string;
  text_equals?: string;
  text_contains?: string;
  nth?: number;
  after_heading?: string;
};
/** What a result row says of the words whose character format has no place; the contract has the same limits. */
export const MAX_FORMAT_WORDS = 5,
  MAX_FORMAT_WORD = 64;
export type Op = {
  id: string;
  op: string;
  auto?: boolean;
  pairs?: { entry: string; heading?: string }[];
  map?: { from: string; to: string }[];
  prefix?: string;
  suffix?: string;
  start?: number;
  anchor: Anchor;
  like?: string;
  at?: At;
  picture?: { nth?: number; after?: Anchor; description_contains?: string };
  image?: string;
  width_mm?: number;
  description?: string;
  find: string;
  replace: string;
  text: string;
  paragraphs: string[];
  scope?: { after_heading?: string; paragraph_contains?: string };
  label?: string;
  label_contains?: string;
  position?: string;
  option?: string;
  option_contains?: string;
  checked?: boolean;
  table: { contains?: string[]; nth?: number; header_contains?: string[]; caption_contains?: string };
  match: { column: string; equals: string };
  set: { column: string; text: string }[];
  overwrite?: boolean;
};
type Block = { p: Paragraph; kind: string; location: string };
export type Hit = {
  label?: { text: string; location: string };
  texts?: string[];
  picture?: Picture;
  glyph?: string;
  context?: string;
  summary?: { nth: number; first: string };
  blocks: Block[];
  targets: Paragraph[];
  at?: number;
  table?: Table;
  cells?: Cell[];
  reason?: string;
};
const key = (p: Paragraph) => addressKey(p.address);
const block = (
  p: Paragraph,
  kind = 'paragraph',
  location = 'S' + (p.address.section + 1) + ' P' + (p.address.paragraph + 1),
): Block => ({ p, kind, location });
const view = ({ p, kind, location }: Block) => ({ kind, location, text: p.text });
const nth = <T,>(items: T[], n?: number) => (n ? items.slice(n - 1, n) : items);
export function tableSetSelection(op: Op, body: Paragraph[], tables: Table[]): Table[] {
  const { header_contains, caption_contains } = op.table;
  const matches = tables.filter((t) => {
    const caption = body.find(
      (p) => p.address.section === t.address.section && p.address.paragraph === t.address.paragraph + 1,
    );
    return (
      (!caption_contains || caption?.text.includes(caption_contains)) &&
      (!header_contains || header_contains.every((s) => t.cells.some((c) => c.row < 3 && cellText(c).includes(s))))
    );
  });
  return nth(matches, op.table.nth);
}

function tableHits(op: Op, tables: Table[], selection: Table[]): Hit[] {
  const hits: Hit[] = [];
  for (const t of selection) {
    const headers = t.cells.filter((c) => c.row < 3);
    const columns = [op.match, ...op.set].map((x) => headers.filter((c) => cellText(c).trim() === x.column.trim()));
    const reason = t.address.cellPath?.length
      ? 'unsupported_table_or_header'
      : columns.some((a) => a.length !== 1)
        ? 'header_not_unique'
        : columns.some(([c]) => c.colSpan !== 1)
          ? 'header_spans_columns'
          : undefined;
    if (reason) {
      hits.push({
        blocks: headers.slice(0, 1).flatMap((c) => c.paragraphs.map((p) => block(p))),
        targets: [],
        reason,
      });
      continue;
    }
    const [match, ...dest] = columns.map((a) => a[0]);
    const blocks = (c: Cell, kind: string) =>
      c.paragraphs.map((p) => block(p, kind, 'T' + (tables.indexOf(t) + 1) + ' R' + (c.row + 1) + ' C' + (c.col + 1)));
    const start = Math.max(...columns.map(([c]) => c.row + c.rowSpan));
    for (const row of t.cells.filter(
      (c) => c.row >= start && c.col === match.col && cellText(c).trim() === op.match.equals.trim(),
    )) {
      if (row.rowSpan > 1) {
        hits.push({ blocks: blocks(row, 'table_match'), targets: [], reason: 'merged_match_cell' });
        continue;
      }
      const cells = dest.map((h) => t.cells.find((c) => c.row === row.row && c.col === h.col));
      if (!cells.every((c): c is Cell => !!c && c.rowSpan === 1 && c.colSpan === 1)) {
        hits.push({ blocks: blocks(row, 'table_match'), targets: [], reason: 'merged_target_cell' });
        continue;
      }
      if (cells.some((c) => c.paragraphs.length !== 1)) {
        hits.push({ blocks: blocks(row, 'table_match'), targets: [], reason: 'multi_paragraph_cell' });
        continue;
      }
      hits.push({
        blocks: [
          ...[...new Set([match, ...dest])].flatMap((c) => blocks(c, 'table_header')),
          ...blocks(row, 'table_match'),
          ...cells.flatMap((c) => blocks(c, 'table_target')),
        ],
        targets: cells.map((c) => c.paragraphs[0]),
        table: t,
        cells,
        ...(!op.overwrite && cells.some((c, i) => cellText(c) && c.paragraphs[0].text !== op.set[i].text)
          ? { reason: 'CELL_NOT_EMPTY' }
          : {}),
      });
      if (hits.length > 5) return hits;
    }
  }
  return hits;
}

// Scan headers once, before deciding whether form protection needs to be loaded.
export function prepareTables(ops: Op[], body: Paragraph[], tables: Table[], allowLabelMatch: boolean) {
  const hits = new Map<string, Hit[]>();
  const emptySelections = new Map<string, Op>();
  const fallbacks: Op[] = [];
  for (const op of ops) {
    if (op.op !== 'table_set') continue;
    const selection = tableSetSelection(op, body, tables);
    if (!selection.length) emptySelections.set(op.id, op);
    const headers = tableHits(op, tables, selection);
    hits.set(op.id, headers);
    if (
      allowLabelMatch &&
      op.set.length === 1 &&
      normalizeLabel(op.match.column) === normalizeLabel(op.set[0].column) &&
      headers.every((h) => h.reason === 'header_not_unique' || h.reason === 'header_spans_columns')
    )
      fallbacks.push(op);
  }
  return {
    hits,
    emptySelections,
    needsProtection: fallbacks.length > 0,
    matchLabels(protectedCell: Parameters<typeof formHits>[3]) {
      for (const op of fallbacks) {
        const labelOp = {
          ...op,
          label: op.match.column,
          text: op.set[0].text,
          table: { ...op.table, contains: op.table.header_contains },
        };
        // The label path finds header_contains in any cell, so a table it selects is not an empty selection.
        if (selectedTables(labelOp, body, tables).length) emptySelections.delete(op.id);
        const candidates = formHits(labelOp, body, tables, protectedCell, op.match.equals.trim());
        if (candidates.some((h) => h.label)) hits.set(op.id, candidates);
      }
    },
  };
}

export function findHits(op: Op, body: Paragraph[], tables: Table[] = []): Hit[] {
  if (op.op === 'table_set') return tableHits(op, tables, tableSetSelection(op, body, tables));
  const a = op.anchor,
    heading = a?.after_heading ?? op.scope?.after_heading;
  const start = heading ? body.findIndex((p) => p.text.trim() === heading.trim()) : -1;
  if (heading && start < 0) return [];
  const hits: Hit[] = [];
  for (const p of body.slice(start + 1)) {
    const hit = { blocks: [block(p)], targets: [p] };
    if (op.op === 'replace') {
      if (!p.text.includes(op.scope?.paragraph_contains ?? '')) continue;
      for (let at = p.text.indexOf(op.find); at >= 0; at = p.text.indexOf(op.find, at + 1)) {
        hits.push({ ...hit, at });
        if (hits.length > 5) return hits;
      }
    } else if (
      a.text_equals !== undefined
        ? p.text === a.text_equals
        : a.text_prefix !== undefined
          ? p.text.startsWith(a.text_prefix)
          : p.text.includes(a.text_contains!)
    )
      hits.push(hit);
    if (op.op !== 'check_set' && !op.picture && hits.length > 5 && !a?.nth) break;
  }
  return nth(hits, a?.nth);
}

export function compile(
  ops: Op[],
  body: Paragraph[],
  tables: Table[],
  choices: Map<string, string>,
  protectedCell: (p: Paragraph, text?: string) => boolean = () => false,
  bullets = new Set<string>(),
  precomputed = new Map<string, Hit[]>(),
  addressed = new Map<string, AddressedParagraph>(),
  index?: PlanParagraphs,
  formatting?: ParagraphFormatting[],
  toc?: Awaited<ReturnType<typeof resolveToc>>,
) {
  const formats = new Map<string, FormatIds>();
  const model = new Map(formatting?.map((f) => [f.nodePath, f]));
  const images = new PictureCommands();
  const structures: ReturnType<typeof cellStructure>[] = [];
  const normalized = new Set<string>();
  const edits: ResolvedEdit[] = [],
    refs = new Map<string, Paragraph>(),
    values = new Map<string, string>();
  const coverage = new Map<Table, Cell[]>();
  const byTarget = new Map<string, AddressedParagraph>();
  function atHits(op: Op): Hit[] {
    const item = addressed.get(op.id);
    if (!item) return [{ blocks: [], targets: [], reason: 'address_missing' }];
    const { p, location } = item;
    if (p.text !== op.at!.expected_text) return [{ blocks: [], targets: [], reason: 'text_changed' }];
    byTarget.set(key(p), item);
    const blocks = [block(p, p.address.cellPath?.length ? 'table_target' : 'paragraph', location)];
    if (op.op === 'replace') return findHits(op, [p]).map((h) => ({ ...h, blocks }));
    return [{ blocks, targets: [p] }];
  }
  const optional = new Map<string, Facts>();
  const counted = new Set(ops.filter((op) => op.op === 'renumber' || op.op === 'toc_pages').map((op) => op.id));
  const rows = ops.map((op) => {
    if (op.op === 'renumber') {
      if (!index) throw new Error('Missing full paragraph index for renumber');
      return renumber(op, index, edits, refs, coverage, optional);
    }
    if (op.op === 'toc_pages') {
      if (!toc) throw new Error('Missing TOC resolution');
      return tocEdits(toc, edits, refs, coverage);
    }
    const { id } = op,
      hits = op.at
        ? atHits(op)
        : (precomputed.get(id) ??
          (op.op === 'form_set'
            ? formHits(op, body, tables, protectedCell)
            : op.op === 'check_set'
              ? checkHits(
                  op,
                  body,
                  tables,
                  op.anchor ? findHits(op, body, tables) : body.map((p) => ({ targets: [p], blocks: [block(p)] })),
                  bullets,
                  protectedCell,
                )
              : findHits(op, body, tables))),
      choice = choices.get(id);
    const hit = choice ? hits.find((_, i) => choice === 'c' + (i + 1)) : hits.length === 1 ? hits[0] : undefined;
    const data: Record<string, Json> = { id, op: op.op, status: 'unresolved' };
    let blocks: Block[] = [],
      before = '',
      after = '',
      changed = false;
    if (!hit) {
      const candidates = hits.slice(0, 5);
      if (candidates.length > 1 && !choice && candidates.every((h) => h.blocks.length)) {
        if (hits.length > 5) data.reason = 'first_five_narrow_selector';
        data.status = 'ambiguous';
        if (candidates[0].label && candidates[0].summary) Object.assign(data, formCandidates(hits));
        if (op.op === 'check_set') data.candidateCount = hits.length;
        data.candidates = candidates.map((h, i) => ({
          option: 'c' + (i + 1),
          before: h.label
            ? [
                {
                  ...view(h.blocks[0]),
                  text: h.blocks
                    .map((b) => b.p.text)
                    .join('\n')
                    .slice(0, 800),
                },
              ]
            : h.blocks.map((b) => ({ ...view(b), ...(h.picture?.old ? { picture: h.picture.old } : {}) })),
          context: h.context ?? h.blocks[0].location + (h.at === undefined ? '' : ' @' + h.at),
        }));
        // Excerpts are not observation evidence. A choice resolves a fresh plan.
        blocks = candidates.flatMap((h) => (h.label ? [] : h.blocks));
      } else data.reason = hits.length > 5 ? 'narrow_selector' : 'not_found';
    } else {
      blocks = hit.blocks;
      if (hit.label) data.label = hit.label;
      if (blocks.length) {
        data.before = blocks.map((b) => ({ ...view(b), ...(hit.picture?.old ? { picture: hit.picture.old } : {}) }));
        data.location = blocks.at(-1)!.location;
      }
      if (op.op === 'insert_like' && !hit.reason) {
        if (!index) throw new Error('Missing full paragraph index for insert_like');
        const sample = sampleFormat(index.entries, model, op.like!);
        blocks = [...blocks, ...sample.entries.map(({ p, location }) => block(p, 'like_sample', location))];
        blocks.sort((a, b) => a.p.address.section - b.p.address.section || a.p.address.paragraph - b.p.address.paragraph);
        data.before = blocks.map(view);
        if ('reason' in sample) {
          data.reason = sample.reason;
          data.status = sample.status;
          return { data, blocks, receipt: { id, status: 'unresolved', before, after } };
        }
        data.like = sample.like;
        formats.set(id, sample.ids);
      }
      if (hit.reason) {
        data.reason = hit.reason;
        if (
          !['address_missing', 'text_changed', 'CELL_NOT_EMPTY', 'label_not_found', 'no_value_cell'].includes(
            hit.reason,
          )
        )
          data.status = 'unsupported';
      } else {
        data.status = 'resolved';
        if (hit.table) coverage.set(hit.table, [...(coverage.get(hit.table) ?? []), ...hit.cells!]);
        const texts: string[] = [];
        const structure = hit.texts && cellStructure(hit.targets, hit.texts);
        if (structure?.commands.length) {
          structures.push(structure);
          changed = true;
        }
        hit.targets.forEach((p, i) => {
          const target = key(p);
          refs.set(target, p);
          let text = op.text;
          if (hit.picture) {
            images.register(op, hit.picture, p, refs, edits);
            changed = true;
            return;
          }
          if (hit.texts) {
            if (i >= hit.texts.length) {
              edits.push({ id, target, kind: 'delete' });
              return;
            }
            text = hit.texts[i];
            edits.push({ id, target, kind: 'table_set' });
            values.set(target, text);
          } else if (op.op === 'replace' || hit.glyph) {
            const start = hit.at!,
              end = start + (hit.glyph ? 1 : op.find.length);
            const replacement = hit.glyph ?? op.replace;
            edits.push({
              id,
              target,
              kind: 'replace',
              start,
              end,
              text: replacement,
              ...(hit.glyph ? { checkbox: true } : {}),
            });
            text = p.text.slice(0, start) + replacement + p.text.slice(end);
          } else if (op.op === 'insert_after' || op.op === 'insert_like') {
            edits.push({ id, target, kind: 'insert_after', paragraphs: op.paragraphs });
            texts.push(...op.paragraphs);
            changed = true;
            return;
          } else if (op.op === 'delete_paragraph') {
            edits.push({ id, target, kind: 'delete' });
            text = '';
            changed = true;
          } else {
            if (hit.table) {
              text = op.set[i].text;
              normalized.add(target);
            }
            edits.push({ id, target, kind: hit.table ? 'table_set' : 'set' });
            values.set(target, text);
          }
          texts.push(text);
          changed ||= text !== p.text;
        });
        if (hit.texts) texts.push(...hit.texts.slice(hit.targets.length));
        before = hit.targets.map((p) => p.text).join('\n');
        after = texts.join('\n');
        if (op.op === 'replace') {
          before = op.find;
          after = op.replace;
        }
        const change = hit.glyph && checkChange(hit);
        if (change) {
          before = change.from;
          after = change.to;
        }
        if (op.op === 'insert_after' || op.op === 'insert_like') before = '';
        data.after = {
          ...(hit.picture
            ? {
                ...(hit.picture.image ? { picture: hit.picture.image } : {}),
                ...(!hit.picture.object ? { insertedCount: 1 } : {}),
              }
            : { texts }),
          ...(change ? { changes: [change] } : {}),
          ...(structure ? { insertedCount: structure.inserted } : op.paragraphs ? { insertedCount: texts.length } : {}),
        };
      }
    }
    return {
      data,
      blocks,
      receipt: {
        id,
        ...(hit?.label || hit?.picture ? { op: op.op } : {}),
        ...(hit?.picture?.old ? { beforePicture: hit.picture.old } : {}),
        ...(hit?.picture?.image ? { afterPicture: hit.picture.image } : {}),
        status: data.status === 'resolved' ? (changed ? 'applied' : 'skipped') : 'unresolved',
        before: before.slice(0, 100),
        after: after.slice(0, 100),
      },
    };
  });
  const conflicts = editConflicts(edits);
  for (const row of rows) {
    const ids = conflicts[row.receipt.id];
    if (ids) {
      row.data.status = 'conflict';
      row.data.conflictsWith = ids;
      row.receipt.status = 'unresolved';
    }
  }
  const commands: Command[] = [],
    /** The found texts that a command replaces, by its index, where their formats are still to be read. */
    replaced: (Replacement[] | undefined)[] = [],
    rewrites: { paragraph: Paragraph; after: string }[] = [],
    moves: { action: 'delete' | 'insert_after'; index: number; count: number }[] = [];
  /** Words that have a character format of their own after the rewrites in pieces. */
  let ownWords: string[] | undefined;
  /** The operations whose new text has no place for such words. */
  const unfit = new Map<string, Unfit>();
  const inserts = insertionGroups(edits);
  const ordered = [...refs].sort(
    ([, a], [, b]) => b.address.section - a.address.section || b.address.paragraph - a.address.paragraph,
  );
  if (!Object.keys(conflicts).length) {
    const groups = assembleReplacements(edits, refs, rows, values);
    for (const [target, p] of ordered) {
      const text = values.get(target);
      if (text === undefined || text === p.text) continue;
      const { section, paragraph, cellPath } = p.address;
      const item = byTarget.get(target);
      const parts = groups
        .get(target)
        ?.sort((a, b) => a.start - b.start)
        .filter((r, i, list) => !r.checkbox || !i || r.start !== list[i - 1].start);
      const found = parts?.map(({ id, start, end, text }): Replacement => ({ start, end, text, ...(counted.has(id) ? { asIs: true } : {}) }));
      const route = item?.route(text, found);
      if (item) {
        const ids = new Set(edits.filter((e) => e.target === target).map((e) => e.id));
        // Only the operation whose text cannot keep a format is at fault, not the others in its paragraph.
        const failed = route?.formatting ? undefined : route?.unfit?.item,
          fault = failed === undefined ? undefined : parts?.[failed].id;
        for (const row of rows)
          if (ids.has(row.receipt.id)) {
            if (route?.formatting || (fault !== undefined && row.receipt.id !== fault)) row.data.formatting = 'preserveFormatting';
            else {
              row.data.status = 'unsupported';
              row.data.reason = item.facts.formatting.reason ?? 'formatting_not_preserved';
              if (route?.unfit?.words.length) {
                row.data.formatWords = route.unfit.words.slice(0, MAX_FORMAT_WORDS).map((word) => shortWord(word.text, MAX_FORMAT_WORD));
                unfit.set(row.receipt.id, { ...route.unfit, handle: row.receipt.id });
              }
              delete row.data.after;
              row.receipt.status = 'unresolved';
            }
          }
        if (!route?.formatting) continue;
        if (route.words) ownWords = [...(ownWords ?? []), ...route.words];
      }
      // Numbers alone go to their places. For the rest these are decided where the formats are read.
      const ranges = route?.ranges ?? (found?.every((r) => r.asIs) ? found.map(({ start, end, text }) => ({ start, end, text })) : undefined);
      if (!ranges && found) replaced[commands.length] = found;
      commands.push({
        type: 'replaceParagraph',
        target: { section, paragraph, ...(cellPath?.length ? { cellPath } : {}) },
        text,
        expectedText: p.text,
        ...(ranges ? { ranges } : {}),
        preserveFormatting: true,
        ...(normalized.has(target) ? { normalizeFormAnswer: true } : {}),
      });
      rewrites.push({ paragraph: p, after: text });
    }
    images.existing(commands);
    for (const structure of structures) commands.push(...structure.commands);
    for (const [target, p] of ordered) {
      if (p.address.cellPath?.length) continue;
      const { section, paragraph: index } = p.address,
        lines = inserts.get(target);
      if (lines) {
        moves.push({ action: 'insert_after', index, count: lines.length });
        images.insertions(commands, edits, target, section, index, formats);
      } else if (edits.some((e) => e.target === target && e.kind === 'delete')) {
        commands.push({ type: 'deleteParagraph', section, index });
        moves.push({ action: 'delete', index, count: 1 });
      }
    }
  }
  const allowed = (guard: SelectionGuard) =>
    structures.every((s) => s.allowed(guard)) &&
    edits.every((e) => {
      const p = refs.get(e.target)!;
      return e.kind === 'insert_after' || e.kind === 'insert_picture'
        ? guard.insertion(p.address, false)
        : e.kind === 'delete' || e.kind === 'delete_picture' || e.kind === 'replace_picture'
          ? guard.whole(p.address)
          : e.kind === 'replace'
            ? guard.covers(
                p.address,
                Array.from(p.text.slice(0, e.start)).length,
                Array.from(p.text.slice(0, e.end)).length,
              )
            : guard.rewrite(p, values.get(e.target)!);
    });
  return {
    ...(optional.size ? { optional } : {}),
    structures,
    inserted: structures.reduce((n, s) => n + s.inserted, 0),
    rows,
    commands,
    replaced,
    ownWords,
    unfit,
    coverage,
    allowed,
    rewrites,
    moves,
    images,
    count: new Set([...refs.values()].map(key)).size,
  };
}
