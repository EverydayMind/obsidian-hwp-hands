import { HwpHandsError } from '../api';
import type { HwpHandsApiV1, PageLayout, Paragraph, State } from '../api';
import { addressKey } from './formOps';
import { coverRun } from './paragraph-layout';

export type Coverage = { markers?: number[]; chars: string[]; covered: Set<number>; pages: Set<number> };

export async function collectMarkers(api: HwpHandsApiV1, path: string, coverage: Map<string, Coverage>) {
  const counts = new Map<string, number>();
  for (const control of await api.query.controls(path)) {
    const key = addressKey(control.address),
      row = coverage.get(key);
    if (!row) continue;
    const count = counts.get(key) ?? 0;
    counts.set(key, count + 1);
    if (!['gso', 'tbl', 'fn', 'en', 'eqed'].includes(control.ctrlId)) continue;
    const markers = (row.markers ??= []);
    // Control positions count eight UTF-16 units per preceding control.
    const units = control.pos - count * 8;
    let i = 0,
      width = 0;
    while (i < row.chars.length && width < units) width += row.chars[i++].length;
    markers.push(i + markers.length);
  }
}

export function collect(layout: PageLayout, coverage: Map<string, Coverage>, check: boolean) {
  for (const run of layout.runs) {
    const own = run.documentAddress ?? run.address;
    if (own?.kind !== 'body') continue;
    const row = coverage.get(addressKey(own));
    if (!row) continue;
    if (run.text) row.pages.add(layout.page + 1);
    if (!check) continue;
    // RHWP counts inline objects and note anchors in charStart but not in paragraph text.
    // Only translate offsets when the complete run agrees with the source at that position.
    const offset = run.offset;
    if (offset !== undefined && row.markers?.length && run.text) {
      const start = offset - row.markers.filter((pos) => pos < offset).length;
      if (
        start >= 0 &&
        start !== offset &&
        row.chars.slice(start, start + Array.from(run.text).length).join('') === run.text
      ) {
        coverRun(row.chars, row.covered, { offset: start, text: run.text });
        continue;
      }
    }
    coverRun(row.chars, row.covered, run);
  }
}

type Page = Pick<PageLayout['info'], 'pageNumber' | 'pageNumberFormat' | 'pageNumberHidden'> & {
  header: string;
  footer: string;
};

function pageEvidence({ info, runs, headerFooterText }: PageLayout): Page {
  const { pageNumber, pageNumberFormat, pageNumberHidden } = info;
  const page = { pageNumber, pageNumberFormat, pageNumberHidden, header: '', footer: '' };
  if (headerFooterText) return { ...page, ...headerFooterText };
  // Generated fields need not occur literally in the story. RHWP marks these
  // runs with the header/footer paragraph sentinel even without an address.
  for (const run of runs) {
    const a = run.documentAddress ?? run.address;
    const header =
      a?.kind === 'headerFooter' ? a.isHeader : !a && run.paraIdx === 0xffff_ffff ? run.y < info.height / 2 : undefined;
    if (header !== undefined) page[header ? 'header' : 'footer'] += run.text;
  }
  return page;
}

export function pageNumber(page?: Page) {
  if (!page) return { reason: 'heading_not_rendered' } as const;
  if (page.pageNumberHidden) return { reason: 'page_hidden' } as const;
  const { pageNumber: n, pageNumberFormat: format } = page;
  if (format !== undefined && format !== 0) return { reason: 'page_format' } as const;
  if (!Number.isSafeInteger(n) || n < 0) return { reason: 'page_format_unknown' } as const;
  if (format === undefined && ![page.header, page.footer].some((text) => text.match(/\d+/g)?.includes(String(n))))
    return { reason: 'page_format_unknown' } as const;
  if (n > 9999) return { reason: 'page_too_long' } as const;
  return { page: n, source: format === 0 ? 'position' : 'header_footer' } as const;
}

// The 10s target is a benchmark. Stop at the first page boundary past 30s.
export async function layoutIndex(
  api: HwpHandsApiV1,
  state: State,
  targets: Iterable<Paragraph>,
  check: () => Promise<void>,
) {
  const deadline = performance.now() + 30_000;
  const coverage = new Map<string, Coverage>();
  const first = new Map<Coverage, number>();
  const pages: Page[] = [];
  const found = new Map<string, Page>();
  for (const p of targets) {
    const key = addressKey(p.address);
    if (coverage.has(key)) continue;
    const chars = Array.from(p.text);
    const row = { chars, covered: new Set<number>(), pages: new Set<number>() };
    coverage.set(key, row);
    first.set(
      row,
      chars.findIndex((c) => !/[\s\u00ad\u200b]/u.test(c)),
    );
  }
  await collectMarkers(api, state.path, coverage);
  let lastYield = performance.now();
  await check();
  for (let i = 0; i < state.pageCount; i++) {
    if (performance.now() >= deadline) return { measuredPages: pages.length };
    let layout: PageLayout;
    try {
      layout = await api.query.layout(state.path, i);
    } catch (error) {
      await check();
      if (error instanceof HwpHandsError && error.code !== 'ENGINE_ERROR') throw error;
      return { measuredPages: pages.length };
    }
    const page = pageEvidence(layout);
    pages.push(page);
    collect(layout, coverage, true);
    for (const run of layout.runs) {
      const a = run.documentAddress ?? run.address;
      if (a?.kind !== 'body') continue;
      const key = addressKey(a),
        row = coverage.get(key);
      if (row?.covered.has(first.get(row)!)) {
        found.set(key, page);
        coverage.delete(key);
      }
    }
    if (performance.now() - lastYield >= 50) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      lastYield = performance.now();
    }
    await check();
    if (performance.now() >= deadline) return { measuredPages: pages.length };
  }
  return { pages, at: (p: Paragraph) => found.get(addressKey(p.address)) };
}
