import { mergeReplacements, type ResolvedEdit } from '../../contracts/agentinterop/edit-plan-v1.3/conflicts';
import type { Json, Paragraph } from '../api';
import { addressKey } from './formOps';
import type { Hit } from './planCompiler';

type Replacement = Extract<ResolvedEdit, { kind: 'replace' }>;
type ReviewRow = {
  data: Record<string, Json>;
  blocks: Hit['blocks'];
  receipt: { id: string; status: string };
};

// Blocks come from the document traversal, independently of token or operation order.
// Keep the observation blocks aligned with before, including paired heading evidence.
export function assembleReplacements(
  edits: ResolvedEdit[],
  refs: Map<string, Paragraph>,
  rows: ReviewRow[],
  values: Map<string, string>,
) {
  const groups = new Map<string, Replacement[]>();
  const targets = new Map<string, Set<string>>();
  for (const edit of edits) {
    if (edit.kind !== 'replace') continue;
    const group = groups.get(edit.target) ?? [];
    group.push(edit);
    groups.set(edit.target, group);
    const keys = targets.get(edit.id) ?? new Set<string>();
    keys.add(edit.target);
    targets.set(edit.id, keys);
  }
  for (const [key, ranges] of groups) values.set(key, mergeReplacements(refs.get(key)!.text, ranges));

  for (const row of rows) {
    const { data, blocks, receipt } = row;
    const keys = targets.get(receipt.id);
    if (!keys) continue;
    // Keep ties in traversal order (nested containers share a body address).
    const evidence = blocks.filter(({ p, kind }) => kind === 'toc_heading' || keys.delete(addressKey(p.address)));
    if (keys.size) throw new Error('missing replacement evidence');
    if (data.op !== 'toc_pages')
      evidence.sort(
        (a, b) => a.p.address.section - b.p.address.section || a.p.address.paragraph - b.p.address.paragraph,
      );
    row.blocks = evidence;
    const texts: string[] = [];
    let changed = false;
    for (const { p, kind } of evidence) {
      if (kind === 'toc_heading') continue;
      const key = addressKey(p.address);
      const text = values.get(key)!;
      texts.push(text);
      changed ||= text !== p.text;
    }
    data.before = evidence.map(({ kind, location, p }) => ({ kind, location, text: p.text }));
    data.after = { ...(data.after as Record<string, Json>), texts };
    // A no-op replace or already checked box stays skipped even if a neighbour changed.
    if (!changed) receipt.status = 'skipped';
    else if (data.op === 'renumber' || data.op === 'toc_pages') receipt.status = 'applied';
  }
  return groups;
}
