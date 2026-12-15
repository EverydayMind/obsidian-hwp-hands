import type { FormattingModel, Paragraph, Table } from '../api';
import type { Hit, Op } from './planCompiler';
import { addressKey, location, selectedTables, spaces } from './formOps';

const pairs = ['□■', '☐☑☒', '▢▣', '◻◼'];
const glyphs = pairs.join('') + '❑';
export function bulletChecks(format: FormattingModel) {
  const bullets = new Map(format.bullets.map((b) => [b.id, b.char]));
  return new Set(
    format.paragraphs.flatMap(({ address, properties: p }) => {
      if (address.kind !== 'body' || p?.headType !== 'Bullet') return [];
      const char = bullets.get(p.numberingId ?? -1);
      return char && glyphs.includes(char) ? [addressKey(address)] : [];
    }),
  );
}

export function checkHits(
  op: Op,
  body: Paragraph[],
  tables: Table[],
  anchors: Hit[],
  bullets: Set<string>,
  protectedCell: (p: Paragraph) => boolean,
): Hit[] {
  const scope: Hit[] = op.table ? [] : anchors;
  if (!op.anchor)
    for (const table of selectedTables(op, body, tables))
      for (const cell of table.cells)
        for (const p of cell.paragraphs)
          scope.push({
            table,
            cells: [cell],
            targets: [p],
            blocks: [{ p, kind: 'table_target', location: location(tables.indexOf(table) + 1, cell) }],
          });
  const needle = spaces(op.option ?? op.option_contains!);
  const matches = (label: string) =>
    !!needle && (op.option !== undefined ? spaces(label) === needle : spaces(label).includes(needle));
  const hits: Hit[] = [];
  let bullet = false;
  for (const hit of scope) {
    const p = hit.targets[0],
      text = p.text;
    if (bullets.has(addressKey(p.address)) && matches(text)) bullet = true;
    const indices: number[] = [];
    for (let i = 0; i < text.length; i++) if (glyphs.includes(text[i])) indices.push(i);
    for (const [i, at] of indices.entries()) {
      const label = text.slice(at + 1, indices[i + 1]).trim() || text.slice((indices[i - 1] ?? -1) + 1, at).trim();
      if (!matches(label)) continue;
      const pair = pairs.find((s) => s.includes(text[at]));
      const glyph = pair && (op.checked ? (pair[0] === text[at] ? pair[1] : text[at]) : pair[0]);
      hits.push({
        ...hit,
        at,
        glyph,
        label: { text: label, location: hit.blocks[0].location },
        reason: !pair ? 'no_glyph_pair' : protectedCell(p) ? 'protected_cell' : undefined,
      });
    }
  }
  return !hits.length && bullet ? [{ blocks: [], targets: [], reason: 'bullet_checkbox' }] : hits;
}

export function checkChange(hit: Hit) {
  const at = hit.at!,
    from = hit.targets[0].text[at],
    to = hit.glyph!;
  return { at, from, to, contextBefore: '', contextAfter: '' };
}
