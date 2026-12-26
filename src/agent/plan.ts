import { renderingEpoch } from '../manager';
import { planControlIssue } from './planControlIssue';
import { resolveToc } from './tocOps';
import { planParagraphs, tableTarget } from './planParagraphs';
import { factOptions } from './renumberOps';
import { tableFacts } from './tableFound';
import { paragraphIndex, type AddressedParagraph } from './paragraphList';
import { addressKey, cellText, formProtection, location, normalizeLabel } from './formOps';
import { bulletChecks } from './checkOps';
import { pageFits } from '../../contracts/agentinterop/edit-plan-v1.3/page-size';
import { L, LT } from '../i18n/locale';
import { HwpHandsError } from '../api';
import type { Json, State, Command, Receipt, Paragraph, Table } from '../api';
import type { EditEnvironment, EditEpoch, Observations, ToolResult, CallerContext, Fail, Receipter } from './edit';
import { pictureHits } from './pictureOps';
import { compile, findHits, MAX_FORMAT_WORD, MAX_FORMAT_WORDS, prepareTables, tableSetSelection, type Op } from './planCompiler';
import { ownFormatRefusal } from './formatRefusal';
import type { SelectionGuard } from './selection';

type Obj = Record<string, Json>;
type Compiled = ReturnType<typeof compile>;
type Page = { rows: Compiled['rows']; tokens: Set<string> };
type Plan = {
  allowLabelMatch: boolean;
  conversation: string;
  sessionId: string;
  binding: string;
  rendering?: number;
  request: string;
  expires: number;
  ops: Op[];
  choices: Map<string, string>;
  compiled: Compiled;
  pages: (Page & { text: string })[];
  digest: string;
};
function emptyTableSummary(rows: Page['rows'], emptySelections: ReadonlyMap<string, Op>) {
  const ids = new Set(rows.map((r) => r.data.id as string).filter((id) => emptySelections.has(id)));
  const k = ids.size;
  if (!k) return '';
  const count = L({
    ko: `table 조건에 맞는 표가 0개인 연산이 ${k}개다.`,
    en: `Operations whose table condition matches no table: ${k}.`,
  });
  const caption = [...ids].some((id) => emptySelections.get(id)?.table.caption_contains)
    ? L({
        ko: ' caption_contains는 표 바로 다음 문단의 글과 맞춘다.',
        en: ' caption_contains matches the text of the paragraph right after a table.',
      })
    : '';
  return count + caption;
}
function shortCell(text: string) {
  const chars = Array.from(text);
  return chars.length > 40 ? chars.slice(0, 40).join('') + '…' : text;
}
function rightPair(op: Op, body: Paragraph[], tables: Table[]) {
  if (op.set.length === 1 && normalizeLabel(op.set[0].column) === normalizeLabel(op.match.column)) return;
  const value = op.match.equals.trim();
  return findRightPair(op, body, tables, (text) => text === value);
}
function selfPair(op: Op, body: Paragraph[], tables: Table[]) {
  const label = op.match.column.trim();
  if (op.match.equals.trim() !== label) return;
  return findRightPair(op, body, tables, (text) => text !== '' && text !== label);
}
function findRightPair(op: Op, body: Paragraph[], tables: Table[], accepts: (text: string) => boolean) {
  const label = op.match.column.trim();
  for (const t of tableSetSelection(op, body, tables)) {
    if (t.address.cellPath?.length) continue;
    const cells = new Map(t.cells.map((c) => [`${c.row}:${c.col}`, c]));
    for (const left of t.cells) {
      if (cellText(left) !== label) continue;
      const right = cells.get(`${left.row}:${left.col + left.colSpan}`);
      if (!right) continue;
      const value = cellText(right);
      if (!accepts(value)) continue;
      const nth = tables.indexOf(t) + 1;
      return { label: shortCell(label), labelAt: location(nth, left), value: shortCell(value), valueAt: location(nth, right) };
    }
  }
}
type RightPair = NonNullable<ReturnType<typeof rightPair>>;
function summaryIds(matches: string[]) {
  const n = matches.length;
  const more = n > 10 ? L({ ko: ` 외 ${n - 10}개`, en: ` and ${n - 10} more` }) : '';
  return matches.slice(0, 10).join(', ') + more;
}
function summary(
  rows: Page['rows'], emptySelections: ReadonlyMap<string, Op>, cellOnly: ReadonlySet<string>,
  pairs: ReadonlyMap<string, RightPair>, selfPairs: ReadonlyMap<string, RightPair>, unfit: Compiled['unfit'],
) {
  const lines = [L({ ko: '편집 계획', en: 'Edit plan' })];
  const empty = emptyTableSummary(rows, emptySelections);
  if (empty) lines.push(empty);
  const rowIds = rows.map((r) => r.data.id as string);
  const matches = rowIds.filter((id) => cellOnly.has(id));
  const n = matches.length;
  if (n) {
    const ids = summaryIds(matches);
    lines.push(L({
      ko: `본문 문단에서 find를 찾지 못한 replace ${n}개(${ids})는 그 글이 표 칸에만 있다. replace는 본문 문단만 찾는다. 표 칸의 글은 table_set이 바꾸고, 표 칸과 본문에 함께 나오는 같은 번호는 renumber 한 연산이 바꾼다.`,
      en: `${n} replace ${n === 1 ? 'operation' : 'operations'} (${ids}) found no match in body paragraphs; ${n === 1 ? 'its' : 'their'} text is only in table cells. replace searches body paragraphs only. table_set changes table-cell text, and one renumber changes the same number in table cells and body text together.`,
    }));
  }
  const paired = rowIds.filter((id) => pairs.has(id));
  if (paired.length) {
    const n = paired.length;
    const ids = summaryIds(paired);
    const id = paired[0];
    const { label, labelAt, value, valueAt } = pairs.get(id)!;
    lines.push(L({
      ko: `table_set ${n}개(${ids})는 match.equals 글이 match.column 글이 든 칸의 같은 행 바로 오른쪽 칸에 있다(${id}: ${label} ${labelAt}, ${value} ${valueAt}). 라벨 오른쪽 칸의 글은 form_set이 label(라벨 칸의 글)로 찾아 text로 바꾼다.`,
      en: `${n} table_set ${n === 1 ? 'operation' : 'operations'} (${ids}) ${n === 1 ? 'has' : 'have'} the match.equals text in the cell immediately right of the cell holding the match.column text, in the same row (${id}: ${label} ${labelAt}, ${value} ${valueAt}). form_set finds the label (the label cell's text) and writes text into the cell to its right.`,
    }));
  }
  const selfPaired = rowIds.filter((id) => selfPairs.has(id));
  if (selfPaired.length) {
    const n = selfPaired.length;
    const ids = summaryIds(selfPaired);
    const id = selfPaired[0];
    const { label, labelAt, value, valueAt } = selfPairs.get(id)!;
    lines.push(L({
      ko: `table_set ${n}개(${ids})는 match.equals가 match.column과 같은 글이다. match.column 글이 든 칸의 같은 행 바로 오른쪽 칸에는 다른 글이 있다(${id}: ${label} ${labelAt}, ${value} ${valueAt}). 라벨 오른쪽 칸의 글은 form_set이 label(라벨 칸의 글)로 찾아 text로 바꾼다.`,
      en: `${n} table_set ${n === 1 ? 'operation' : 'operations'} (${ids}) ${n === 1 ? 'has' : 'have'} match.equals equal to match.column. The cell immediately right of the cell holding the match.column text, in the same row, holds different text (${id}: ${label} ${labelAt}, ${value} ${valueAt}). form_set finds the label (the label cell's text) and writes text into the cell to its right.`,
    }));
  }
  const ambiguous = rows.filter((r) => r.data.status === 'ambiguous');
  if (ambiguous.length) {
    const n = ambiguous.length;
    const ids = summaryIds(ambiguous.map((r) => r.data.id as string));
    const { id, candidates } = ambiguous[0].data as {
      id: string;
      candidates: { option: string; before: { kind: string; location: string }[]; context: string }[];
    };
    const cands = candidates.map((c) => {
      const target = c.before.find((b) => b.kind === 'table_target');
      return `${c.option} ${target?.location ?? c.context}`;
    }).join(', ');
    lines.push(L({
      ko: `ambiguous ${n}개(${ids})는 맞는 곳이 둘 이상이다(${id}: ${cands}). 고른 곳으로 계속하려면 operations 없이 path, mode resolve, plan_id, choices로 다시 부른다. choices의 question은 연산 id, option은 후보의 option이다.`,
      en: `${n} ambiguous ${n === 1 ? 'operation' : 'operations'} (${ids}) ${n === 1 ? 'matches' : 'match'} more than one place (${id}: ${cands}). To continue with the chosen place, call again without operations, with path, mode resolve, plan_id and choices. In choices, question is the operation id and option is the candidate's option.`,
    }));
  }
  const unfitted = rowIds.filter((id) => unfit.has(id));
  if (unfitted.length) {
    const n = unfitted.length;
    const ids = summaryIds(unfitted);
    const { reason, ways } = ownFormatRefusal(unfitted.map((id) => unfit.get(id)!), MAX_FORMAT_WORDS, MAX_FORMAT_WORD);
    lines.push(L({
      ko: `unsupported ${n}개(${ids})는 글자 서식을 지키며 고칠 수 없다. ${reason} ${ways} 없앨 낱말은 replace_text로 먼저 지운 뒤 계획을 새로 만든다.`,
      en: `${n} unsupported ${n === 1 ? 'operation' : 'operations'} (${ids}) cannot keep the character formats. ${reason} ${ways} To drop a word, delete it first with replace_text, then make a new plan.`,
    }));
  }
  return lines.join('\n');
}
function page(plan_id: string, planDigest: string, rows: Page['rows'], current: number, total: number) {
  return {
    plan_id,
    planDigest,
    pages: { current, total },
    operations: rows.map((r) => r.data),
    ...(current < total ? { cursor: String(current + 1) } : {}),
  };
}
const shown = (p: Page) =>
  p.rows.flatMap((r) => r.blocks.map(({ p, location }) => ({ address: p.address, handle: location, text: p.text })));
async function hash(value: unknown) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)));
  return Array.from(new Uint8Array(bytes), (x) => x.toString(16).padStart(2, '0')).join('');
}

export class Plans {
  private items = new Map<string, Plan>();
  clear() {
    this.items.clear();
  }
  release(conversation: string) {
    for (const [id, p] of this.items) if (p.conversation === conversation) this.items.delete(id);
  }
  ended(sessionId: string) {
    for (const [id, p] of this.items) if (p.sessionId === sessionId) this.items.delete(id);
  }
  async run(
    name: string,
    args: Obj,
    ctx: CallerContext,
    state: State,
    epoch: EditEpoch,
    guard: SelectionGuard | undefined,
    env: EditEnvironment,
    obs: Observations,
    receipt: Receipter,
    fail: Fail,
    check: () => Promise<void>,
    probe: (commands: Command[], replaced: Compiled['replaced']) => Promise<Receipt>,
    commit: (c: Compiled) => Promise<{ applied: Receipt; meta: Obj }>,
  ): Promise<ToolResult> {
    const { pluginId, conversationId, runId, turnId } = ctx.caller;
    const binding = JSON.stringify([
      pluginId,
      conversationId,
      state.path,
      state.sessionId,
      state.revision,
      epoch.id,
      guard?.range,
    ]);
    const request = JSON.stringify([runId, turnId]);
    const reject = (code: string, extra: Obj = {}): never =>
      fail(
        code,
        L({
          ko: '계획을 적용하지 않았다. 현재 원문과 계획을 다시 확인하라.',
          en: 'Plan not applied. Check the current document and resolve again.',
        }),
        false,
        extra,
      );
    const limit = (): never =>
      fail(
        'LIMIT_EXCEEDED',
        L({
          ko: '한도를 넘었다. 계획을 나눠 각각 승인받아라.',
          en: 'Split this plan and obtain approval for each part.',
        }),
        false,
      );
    if (
      (args.expected_revision !== undefined && args.expected_revision !== state.revision) ||
      ctx.target?.revision !== state.revision ||
      ctx.target.document.documentEpoch !== epoch.id
    )
      reject('REVISION_CONFLICT');
    for (const [id, item] of this.items) if (item.expires <= Date.now()) this.items.delete(id);
    let id = args.plan_id as string;
    let plan = this.items.get(id);
    if (id && !plan) reject('PLAN_EXPIRED');
    if (id && plan?.binding !== binding) reject('REVISION_CONFLICT');
    if (id && plan?.request !== request)
      fail(
        'PLAN_EXPIRED',
        L({
          ko: '이 계획은 다른 요청에서 만들었다. 같은 operations로 다시 resolve하라.',
          en: 'This plan was created in another request. Resolve again with the same operations.',
        }),
        false,
      );
    if (args.mode === 'resolve' && !args.cursor) {
      const ops = structuredClone(plan?.ops ?? (args.operations as Op[]));
      const choices = new Map(plan?.choices);
      for (const { question, option } of (args.choices ?? []) as { question: string; option: string }[]) {
        const candidates = plan?.compiled.rows.find((r) => r.data.id === question)?.data.candidates as
          | Obj[]
          | undefined;
        if (!candidates?.some((c) => c.option === option)) {
          const options = (candidates ?? []).map(c => c.option).filter((value): value is string => typeof value === 'string');
          const shown = options.slice(0, 5).map(value => value.slice(0, 64)).join(', ');
          fail('INVALID_ARGUMENT', LT({
            ko: () => `계획을 적용하지 않았다. 현재 원문과 계획을 다시 확인하라. choices의 question에 해당하는 후보 ${options.length}개 중 앞 ${Math.min(options.length, 5)}개: ${shown || '(없음)'}. question은 연산 id, option은 해당 후보의 option으로 보낸다.`,
            en: () => `Plan not applied. Check the current document and resolve again. Candidates for the choices question: first ${Math.min(options.length, 5)} of ${options.length}: ${shown || '(none)'}. Send the operation id as question and its candidate option as option.`,
          }), false);
        }
        choices.set(question, option);
      }
      const inserted = ops.reduce(
        (n, o) => n + (o.op === 'insert_after' || o.op === 'insert_like' ? o.paragraphs.length : o.op === 'insert_picture' ? 1 : 0),
        0,
      );
      if (inserted > 50 || ops.some((o) => o.set?.length > 50)) limit();
      const issue = planControlIssue(ops);
      if (issue) fail('INVALID_ARGUMENT', issue.message, true, issue.details);
      const addressed = new Map<string, AddressedParagraph>();
      if (ops.some((o) => o.at)) {
        const index = await paragraphIndex(env.api, state);
        for (const op of ops)
          if (op.at) {
            const item = await index.lookup(op.at);
            if (item) addressed.set(op.id, item);
          }
      }
      const body = await env.api.query.paragraphs(state.path);
      const cells = ops.some((o) => o.op === 'form_set' || (o.op === 'check_set' && !o.anchor));
      const numbering = ops.some((o) => o.op === 'renumber');
      const samples = ops.some((o) => o.op === 'insert_like');
      const toc = ops[0].op === 'toc_pages';
      const rendering = toc ? renderingEpoch(env.api, state.path) : undefined;
      const checkLayout = async () => {
        await check();
        if (ctx.signal?.aborted) reject('CANCELLED');
        if (rendering !== renderingEpoch(env.api, state.path)) reject('REVISION_CONFLICT');
      };
      const needsTables = toc || numbering || samples || cells || ops.some((o) => o.op === 'table_set');
      const tables = needsTables ? await env.tables(epoch) : [];
      // Choices may resume through either tool. Keep the original selector semantics.
      const allowLabelMatch = plan?.allowLabelMatch ?? name === 'plan_edits';
      const selected = prepareTables(ops, body, tables, allowLabelMatch);
      const checks = ops.some((o) => o.op === 'check_set');
      const needsProtection = cells || checks || selected.needsProtection;
      const hasPictures = ops.some((o) => o.op.endsWith('_picture'));
      const format =
        needsProtection || hasPictures || samples
          ? await env.api.query.formatting(state.path, { pages: [], runs: 'model' })
          : undefined;
      const protectedCell =
        format && needsProtection ? await formProtection(env, state, tables, format, ctx.signal) : undefined;
      if (protectedCell) selected.matchLabels(protectedCell);
      const precomputed = selected.hits;
      if (hasPictures && format)
        for (const [id, hits] of await pictureHits(ops, body, env, state, format, findHits, ctx.signal))
          precomputed.set(id, hits);
      const index = numbering || samples || toc ? await planParagraphs(env.api.query, state.path, tables) : undefined;
      const compiled = compile(
        ops,
        body,
        tables,
        choices,
        protectedCell,
        checks && format ? bulletChecks(format) : undefined,
        precomputed,
        addressed,
        index,
        samples ? format?.paragraphs : undefined,
        toc ? await resolveToc(ops[0], index!.entries, env.api, state, checkLayout, reject, fail) : undefined,
      );
      if (inserted + compiled.inserted > 50) limit();
      if (!toc && compiled.count > 50) {
        if (numbering)
          reject('LIMIT_EXCEEDED', {
            targetCount: compiled.count,
            mapping: compiled.rows.find((r) => r.data.mapping)?.data.mapping ?? [],
          });
        limit();
      }
      if (numbering || toc)
        for (const [table, cells] of compiled.coverage) {
          const keys = new Set(cells.flatMap((c) => c.paragraphs.map((p) => addressKey(p.address))));
          const rows = compiled.rows.filter(
            (r) =>
              (toc || r.data.op === 'renumber') &&
              r.data.status === 'resolved' &&
              r.blocks.some((b) => keys.has(addressKey(b.p.address))),
          );
          if (!rows.length) continue;
          const coverage = await env.api.query
            .tableCoverage(state.path, tableTarget(table), {
              sessionId: state.sessionId,
              expectedRevision: state.revision,
            })
            .catch((error: unknown) => {
              if (error instanceof HwpHandsError && error.code === 'REVISION_CONFLICT') throw error;
              return undefined;
            });
          if (!coverage?.complete)
            for (const row of rows) {
              row.data.status = 'unsupported';
              row.data.reason = 'protection_unknown';
              row.receipt.status = 'unresolved';
            }
        }
      if (hasPictures) compiled.images.checkSize(compiled.commands, compiled.rows);
      const misses = ops.filter((op, i) => {
        const { status, reason } = compiled.rows[i].data;
        return op.op === 'replace' && !op.scope && status === 'unresolved' && reason === 'not_found';
      });
      const cellOnly = new Set<string>();
      if (misses.length) {
        const grids = needsTables ? tables : await env.tables(epoch);
        const texts = grids.flatMap((t) => t.cells.flatMap((c) => c.paragraphs.map((p) => p.text)));
        for (const op of misses) if (texts.some((text) => text.includes(op.find))) cellOnly.add(op.id);
      }
      const pairs = new Map<string, RightPair>();
      const selfPairs = new Map<string, RightPair>();
      for (const [i, op] of ops.entries()) {
        if (op.op !== 'table_set') continue;
        const { status, reason } = compiled.rows[i].data;
        if (status === 'resolved') continue;
        if (reason !== 'header_not_unique' && reason !== 'header_spans_columns' && reason !== 'not_found') continue;
        const pair = rightPair(op, body, tables);
        if (pair) pairs.set(op.id, pair);
        else {
          const self = selfPair(op, body, tables);
          if (self) selfPairs.set(op.id, self);
        }
      }
      const pageSummary = (rows: Page['rows']) => summary(rows, selected.emptySelections, cellOnly, pairs, selfPairs, compiled.unfit);
      id = env.token('pl-');
      const pages: Page[] = [];
      const fresh = (): Page => ({ rows: [], tokens: new Set() });
      let current = fresh();
      // SHA-256 hex has a fixed serialized width, even before the optional facts are final.
      const fits = (rows: Page['rows'], current = 1, total = 3) =>
        // The contract measures a single line. A space has the same length as the summary LF.
        pageFits(pageSummary(rows).replaceAll('\n', ' '), page(id, '0'.repeat(64), rows, current, total));
      const add = (row: Page['rows'][number]) => {
        if (!fits([...current.rows, row]) && current.rows.length) {
          pages.push(current);
          current = fresh();
        }
        if (!fits([row]) || pages.length >= 3) limit();
        current.rows.push(row);
      };
      for (const row of compiled.rows) {
        if (toc && row.data.toc) {
          const parts = tocParts(row, fits) ?? limit();
          for (const piece of parts) pages.push({ rows: [piece], tokens: new Set() });
          continue;
        }
        const data = { ...row.data };
        const before = data.before as Obj[] | undefined;
        if (!fits([row]) && data.after && !data.label && !(data.after as Obj).picture && data.op !== 'delete_picture') {
          const after = data.after as Obj;
          const texts = after.texts as string[];
          data.after = {
            lengths: texts.map((t) => t.length),
            ...(after.insertedCount ? { insertedCount: after.insertedCount } : {}),
          };
        }
        const reduced = { ...row, data };
        if ((data.candidates as Obj[] | undefined)?.some((c) => (c.before as Obj[]).length > 50)) limit();
        if (!before || (before.length <= 50 && fits([reduced]))) {
          add(reduced);
          continue;
        }
        // A fragment always carries whole paragraphs. Keep its observation proof local to that page.
        const parts: Page['rows'] = [];
        for (let start = 0; start < before.length; ) {
          let end = Math.min(start + 50, before.length);
          const part = { current: parts.length + 1, total: 3 };
          const fragment = () => ({
            ...row,
            blocks: row.blocks.slice(start, end),
            data: { ...data, part, before: before.slice(start, end) },
          });
          while (end > start && !fits([fragment()])) end--;
          if (end === start || parts.length === 3) limit();
          parts.push(fragment());
          start = end;
        }
        parts.forEach((piece, i) =>
          add({ ...piece, data: { ...piece.data, part: { current: i + 1, total: parts.length } } }),
        );
      }
      if (current.rows.length) pages.push(current);
      if (pages.length > 3) limit();

      // Optional facts may only use space left after pagination. Show them once per operation.
      let remaining = 4000;
      for (const [index, { rows }] of pages.entries()) {
        for (const { data } of rows) {
          if (data.op === 'renumber' && (!data.part || (data.part as Obj).current === 1)) {
            const facts = compiled.optional!.get(data.id as string)!;
            for (const candidate of factOptions(facts)) {
              data.renumber = candidate;
              if (fits(rows, index + 1, pages.length)) {
                compiled.rows.find((r) => r.data.id === data.id)!.data.renumber = candidate;
                break;
              }
              delete data.renumber;
            }
            continue;
          }
          if (
            data.op !== 'table_set' ||
            (data.reason !== 'not_found' && data.reason !== 'header_not_unique' && data.reason !== 'narrow_selector')
          )
            continue;
          if (data.part && (data.part as Obj).current !== 1) continue;
          const i = ops.findIndex(op => op.id === data.id);
          for (const facts of tableFacts(ops[i], tables, selected.emptySelections.has(ops[i].id))) {
            const size = JSON.stringify(facts).length;
            if (size > Math.min(1500, remaining)) continue;
            data.found = facts;
            if (fits(rows, index + 1, pages.length)) {
              compiled.rows[i].data.found = facts;
              remaining -= size;
              break;
            }
            delete data.found;
          }
        }
      }
      compiled.optional?.clear();
      const digest = await hash([
        binding,
        request,
        id,
        ops,
        [...choices],
        compiled.commands,
        compiled.rows.map((r) => r.data),
        ...(toc ? [rendering] : []),
      ]);
      await (toc ? checkLayout() : check());
      if (ctx.signal?.aborted) reject('CANCELLED');
      plan = {
        allowLabelMatch,
        rendering,
        conversation: JSON.stringify([pluginId, conversationId]),
        sessionId: state.sessionId,
        binding,
        request,
        ops,
        choices,
        compiled,
        digest,
        pages: pages.map((p) => ({ ...p, text: pageSummary(p.rows) })),
        expires: Date.now() + 300000,
      };
      if (this.items.size >= 32) this.items.delete(this.items.keys().next().value!);
      this.items.set(id, plan);
    }
    if (!plan) return reject('PLAN_EXPIRED');
    const { pages, compiled, digest } = plan;
    const layoutChanged = () => plan.rendering !== undefined && plan.rendering !== renderingEpoch(env.api, state.path);
    if (layoutChanged()) reject('OBSERVATION_REQUIRED');
    const no = () => receipt('no', { revisionAfter: state.revision, operationId: id });
    if (args.mode === 'resolve') {
      const n = Number(args.cursor ?? 1),
        p = pages[n - 1];
      if (!p || String(n) !== (args.cursor ?? '1')) fail('INVALID_ARGUMENT', LT({
        ko: () => `계획을 적용하지 않았다. 현재 원문과 계획을 다시 확인하라. 이 계획의 cursor 쪽 범위는 1~${pages.length}이다. plan_id와 범위 안의 cursor로 resolve를 호출한다.`,
        en: () => `Plan not applied. Check the current document and resolve again. The cursor page range for this plan is 1–${pages.length}. Call resolve with plan_id and a cursor in that range.`,
      }), false);
      const meta = obs.record(ctx.caller, epoch, shown(p));
      for (const item of (meta['dev.agentinterop/observations'] ?? []) as Obj[]) p.tokens.add(item.token as string);
      if (p.tokens.size > 256) p.tokens.delete(p.tokens.values().next().value!);
      return {
        content: [{ type: 'text', text: p.text }],
        structuredContent: structuredClone(page(id, digest, p.rows, n, pages.length)),
        _meta: { ...no(), ...meta },
      };
    }
    const proof = ctx.planApproval;
    if (
      pluginId === 'verbex' &&
      (!proof ||
        proof.plan_id !== id ||
        proof.planDigest !== digest ||
        proof.revision !== state.revision ||
        proof.incarnation !== ctx.target?.document.incarnation)
    )
      reject('PLAN_APPROVAL_REQUIRED');
    const result = (revision: number, meta: Obj): ToolResult => ({
      content: [{ type: 'text', text: L({ ko: '편집 계획 처리 결과 · 저장 전', en: 'Edit plan result · unsaved' }) }],
      structuredContent: { plan_id: id, planDigest: digest, revision, operations: compiled.rows.map((r) => r.receipt) },
      _meta: meta,
    });
    if (compiled.rows.some((r) => r.data.status !== 'resolved'))
      reject('PLAN_NOT_READY', {
        operations: compiled.rows.map((r) => ({ id: r.data.id, status: r.data.status })),
        receipt: {
          plan_id: id,
          planDigest: digest,
          revision: state.revision,
          operations: compiled.rows.map((r) => ({
            ...r.receipt,
            status: r.data.status === 'resolved' ? 'skipped' : 'unresolved',
            after: r.receipt.before,
          })),
        },
      });
    const missing = () =>
      pages.flatMap((p, i) => {
        const seen = obs.shown(
          ctx.caller,
          ctx.observations?.filter((t) => p.tokens.has(t)),
          state,
        );
        return shown(p).some(
          ({ address: a, text }) =>
            seen.get(JSON.stringify([a.section, a.paragraph, a.cellPath ?? []]))?.get(text) !== true,
        )
          ? [i + 1]
          : [];
      });
    const missingPages = missing();
    if (!missingPages.length && compiled.rows.some((r) => r.data.op === 'insert_like' || r.data.op === 'toc_pages')) {
      const current = await env.api.query.paragraphs(state.path, { includeCells: true, includeStories: true });
      const texts = new Map(current.map((p) => [p.nodePath, p.text]));
      pages.forEach((page, i) => {
        if (page.rows.some((row) => row.blocks.some(({ kind, p }) =>
          (kind === 'like_sample' || kind === 'toc_heading' || kind === 'toc_entry') && texts.get(p.nodePath) !== p.text)))
          missingPages.push(i + 1);
      });
    }
    if (missingPages.length) reject('OBSERVATION_REQUIRED', { missingPages });
    if (guard && !compiled.allowed(guard)) reject('OUTSIDE_SELECTION');
    this.items.delete(id);
    for (const [table, cells] of compiled.coverage) {
      const coverage = await env.api.query
        .tableCoverage(state.path, tableTarget(table), { sessionId: state.sessionId, expectedRevision: state.revision })
        .catch((error: unknown) => {
          if (error instanceof HwpHandsError && error.code === 'REVISION_CONFLICT') throw error;
          return reject('UNSUPPORTED_TARGET');
        });
      if (cells.some((c) => coverage.coveredCellIndices.includes(c.index))) reject('PROTECTED_CONTENT');
      if (!coverage.complete) reject('UNSUPPORTED_TARGET');
    }
    await check();
    if (!compiled.commands.length) return result(state.revision, no());
    if (ctx.signal?.aborted) reject('CANCELLED');
    const commands = await compiled.images
      .bind(compiled.commands, env.bridge.pictures, ctx.signal)
      .catch(() => reject(ctx.signal?.aborted ? 'CANCELLED' : 'PLAN_EXPIRED', { reason: 'image_changed' }));
    if (ctx.signal?.aborted) reject('CANCELLED');
    await probe(commands, compiled.replaced);
    await check();
    if (ctx.signal?.aborted) reject('CANCELLED');
    if (layoutChanged() || missing().length) reject('OBSERVATION_REQUIRED');
    if (plan.expires <= Date.now() || (guard && !compiled.allowed(guard))) reject('PLAN_EXPIRED');
    const { applied, meta } = await commit({ ...compiled, commands });
    for (const s of compiled.structures) guard?.cellRestructured(s.last, s.moves, applied.revision);
    guard?.rewritten(compiled.rewrites, applied.revision);
    if (compiled.moves.length) guard?.restructured(compiled.moves, applied.revision);
    return result(applied.revision, meta);
  }
}

// Verbex compares all fields except part and before. Retry the whole split
// with fewer optional facts so every page carries the same review data.
function tocParts(row: Page['rows'][number], fits: (rows: Page['rows']) => boolean) {
  const { data, blocks } = row;
  const before = data.before as Obj[] | undefined;
  const toc = data.toc as Obj;
  const unpaired = toc.unpaired as Obj[];
  function split() {
    if (blocks.length <= 50 && fits([row])) return [row];
    if (!before) return;
    const parts: Page['rows'] = [];
    for (let start = 0; start < blocks.length; ) {
      if (parts.length === 3) return;
      const part = { current: parts.length + 1, total: 3 };
      let end = Math.min(blocks.length, start + 50);
      for (; end > start; end -= 2) {
        const fragment = {
          ...row,
          blocks: blocks.slice(start, end),
          data: { ...data, part, before: before.slice(start, end) },
        };
        if (fits([fragment])) {
          parts.push(fragment);
          break;
        }
      }
      if (end === start) return;
      start = end;
    }
    for (const piece of parts) (piece.data.part as Obj).total = parts.length;
    return parts;
  }
  for (;;) {
    const parts = split();
    if (parts || !unpaired.length) return parts;
    toc.truncated = true;
    const candidates = unpaired.map((item) => item.candidates as Obj[]);
    if (candidates.some((list) => list.length)) {
      for (const list of candidates) list.pop();
    } else unpaired.pop();
  }
}
