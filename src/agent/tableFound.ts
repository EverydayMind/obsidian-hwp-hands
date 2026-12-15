import type { Table } from '../api';
import { cellText } from './formOps';
import type { Op } from './planCompiler';

type Location = { at: string; exact: boolean };

// Yield progressively smaller facts without changing the selector or its evidence.
export function* tableFacts(op: Op, tables: Table[], emptySelection: boolean) {
  const terms = [...(op.table.header_contains ?? []), op.match.column, op.match.equals, ...op.set.map((s) => s.column)];
  const queries = [...new Set(terms.map(s => s.trim()).filter(Boolean))];
  const direct = tables.filter((t) => !t.address.cellPath?.length);
  let truncated = queries.length > 12 || direct.length > 5;
  const searches = queries.slice(0, 12).map((query) => ({ query, cells: [] as Location[] }));
  const summaries = direct.map((t) => {
    const at = 'T' + (tables.indexOf(t) + 1);
    for (const cell of t.cells) {
      const text = cellText(cell);
      for (const { query, cells } of searches) {
        if (!text.includes(query)) continue;
        const exact = text === query;
        const location = { at: at + ' R' + (cell.row + 1) + ' C' + (cell.col + 1), exact };
        const partial = exact ? cells.findIndex((c) => !c.exact) : -1;
        if (partial < 0) cells.push(location);
        else cells.splice(partial, 0, location);
        if (cells.length > 3) {
          truncated = true;
          cells.pop();
        }
      }
    }
    return { at, rows: t.rows, cols: t.cols };
  });
  const matches = searches.map(({ query, cells }) => {
    if (query.length > 64) truncated = true;
    return { query: query.slice(0, 64).replace(/[\uD800-\uDBFF]$/, ''), cells };
  });
  do {
    const visible = new Set(matches.flatMap((m) => m.cells.map((c) => c.at.split(' ')[0])));
    const ranked = summaries.filter((t) => visible.has(t.at)).concat(summaries.filter((t) => !visible.has(t.at)));
    yield { ...(emptySelection ? { tableCondition: { matched: 0 } } : {}), matches, tables: ranked.slice(0, 5), truncated };
    truncated = true;
    const counts = matches.map((m) => m.cells.length);
    const most = Math.max(...counts);
    if (most > 1) matches[counts.lastIndexOf(most)].cells.pop();
    else matches.pop();
  } while (matches.length);
}
