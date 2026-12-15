import type { Cell, Paragraph, StoryParagraph, Table } from '../api';
import type { EditEnvironment } from './edit';
import { addressKey, location } from './formOps';

export type Entry = { p: Paragraph; depth: number; kind: string; location: string; table?: Table; cell?: Cell };
export type PlanParagraphs = { entries: Entry[]; stories: StoryParagraph[]; unsearched: number };

export async function planParagraphs(
  query: EditEnvironment['api']['query'],
  path: string,
  tables: Table[],
): Promise<PlanParagraphs> {
  const paragraphs = await query.paragraphs(path, { includeCells: true, includeStories: true });
  const owners = new Map<string, { table: Table; cell: Cell; location: string }>();
  tables.forEach((table, i) => {
    for (const cell of table.cells)
      cell.paragraphs.forEach((p, j) => {
        owners.set(addressKey(p.address), {
          table,
          cell,
          location: location(i + 1, cell) + (cell.paragraphs.length > 1 ? ' P' + (j + 1) : ''),
        });
      });
  });
  const entries: Entry[] = [],
    stories: StoryParagraph[] = [];
  const boxes = new Map<string, number>();
  for (const p of paragraphs) {
    if (!('kind' in p)) {
      stories.push(p);
      continue;
    }
    const a = p.address,
      depth = a.cellPath?.length ?? 0;
    const owner = owners.get(addressKey(a));
    let label = 'S' + (a.section + 1) + ' P' + (a.paragraph + 1);
    if (owner) label = owner.location;
    else if (a.containerKinds?.at(-1) === 'textBox') {
      const step = a.cellPath!.at(-1)!;
      const key = JSON.stringify([a.section, a.paragraph, a.cellPath!.slice(0, -1), step.controlIndex]);
      if (!boxes.has(key)) boxes.set(key, boxes.size + 1);
      label = 'X' + boxes.get(key) + ' P' + (step.cellParaIndex + 1);
    }
    entries.push({ p, depth, kind: owner ? 'table_target' : 'paragraph', location: label, ...owner });
  }
  let unsearched = 0;
  for (let offset = 0; ; ) {
    const page = await query.structure(path, { collection: 'stories', offset, limit: 500 });
    if (page.collection !== 'stories') throw new Error('Missing stories');
    for (const story of page.items) if ('availability' in story && story.availability !== 'available') unsearched++;
    offset += page.items.length;
    if (offset >= page.total) break;
    if (!page.items.length) {
      unsearched += page.total - offset;
      break;
    }
  }
  return { entries, stories, unsearched };
}

export function tableTarget(table: Table) {
  const { section, paragraph, cellPath, containerKinds } = table.address;
  return { section, paragraph, control: table.control, ...(cellPath?.length ? { cellPath, containerKinds } : {}) };
}
