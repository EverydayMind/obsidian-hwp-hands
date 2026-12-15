import type { Paragraph, Table } from '../api';

export function inspectTableCells(input: Table[], body: Paragraph[], queries: string[]) {
  let remaining = 2000, units = 300_000, truncated = input.length > 20;
  // Keep the per-item code point limit while accounting for UTF-16 across the result.
  function takeText(value: string): { text: string; clipped?: true } {
    let end = 0, count = 0;
    for (const char of value) {
      if (count === 2000) break;
      if (char.length > units) {
        units = 0;
        break;
      }
      units -= char.length;
      end += char.length;
      count++;
    }
    if (end === value.length) return { text: value };
    truncated = true;
    return { text: value.slice(0, end), clipped: true };
  }
  const tables = input.slice(0, 20).map((table, index) => {
    const { section, paragraph, cellPath } = table.address;
    const cells = [];
    for (const { row, col, rowSpan, colSpan, paragraphs } of table.cells) {
      if (!remaining || !units) break;
      remaining--;
      const content = takeText(paragraphs.map(p => p.text).join('\n'));
      cells.push({ row, col, rowSpan, colSpan, ...content, paragraphCount: paragraphs.length });
    }
    const partial = cells.length < table.cells.length || (!units && !!cells.at(-1)?.clipped);
    truncated ||= partial;
    const following = [];
    if (!cellPath?.length) {
      const next = input.find(t => !t.address.cellPath?.length && t.address.section === section
        && t.address.paragraph > paragraph);
      for (const { address, text } of body) {
        if (address.cellPath?.length || address.section !== section || address.paragraph <= paragraph) continue;
        if (next && address.paragraph >= next.address.paragraph) break;
        if (!text.trim()) continue;
        following.push({ section, paragraph: address.paragraph, ...takeText(text) });
        if (following.length === 5 || !units) break;
      }
    }
    return { index, address: { section, paragraph }, following, nested: !!cellPath?.length, rowCount: table.rows,
      colCount: table.cols, cells, ...(partial ? { partial } : {}) };
  });
  const paragraphs = queries.map(query => {
    const matches = [];
    for (const { address, text } of body) {
      if (address.cellPath?.length || !text.includes(query)) continue;
      if (matches.length === 20 || !units) {
        truncated = true;
        return { query, matches, truncated: true };
      }
      matches.push({ section: address.section, paragraph: address.paragraph, ...takeText(text) });
    }
    return { query, matches, truncated: false };
  });
  return { tables, paragraphs, truncated };
}
