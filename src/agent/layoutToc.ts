export interface TocOptions {
  targets?: string[];
  contains?: string;
  find?: { target: string; text: string }[];
}

export function tocTitle(text: string, explicit = false) {
  const suffix = /(\d{1,4})$/u.exec(text.trimEnd());
  if (suffix) {
    const before = text.slice(0, suffix.index);
    const end = before.trimEnd();
    let start = end.length;
    while (start && /[.·…‥]/u.test(end[start - 1])) start--;
    const leader = end.length - start >= 3;
    const title = (leader ? end.slice(0, start) : end).trim();
    if (title && (leader || before.slice(end.length).includes('\t') ||
      (explicit && before.length > end.length))) {
      return { title, shown: Number(suffix[1]), shownText: suffix[1] };
    }
  }
  return explicit ? { title: text.trim(), shown: null, shownText: null } : undefined;
}

const compact = (text: string) => text.replace(/[\s\u00ad\u200b]/gu, '');
export function titleKeys(text: string) {
  const source = text.normalize('NFC').replace(/[\u00ad\u200b]/gu, '').trim();
  const stripped = source.replace(/^(?:\d+(?:\.\d+)+\.?|\d+\.|[가-힣Ⅰ-Ⅻⅰ-ⅻ]\.|\(\d+\)|\[참고\s*\d+\])\s*/u, '');
  const full = compact(source);
  return { full, bare: compact(stripped), prefix: Array.from(full).length >= 4 };
}
export function matchTitle(title: ReturnType<typeof titleKeys>, candidate: ReturnType<typeof titleKeys>) {
  if (!title.full) return;
  if (title.full === candidate.full) return 'exact';
  if (title.prefix && candidate.full.startsWith(title.full)) return 'prefix';
  if (title.bare && title.bare === candidate.bare) return 'without_numbering';
}
