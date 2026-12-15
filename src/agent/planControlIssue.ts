import { L } from '../i18n/locale';

export type PlanTextOperation = { op: string; text?: string; replace?: string; paragraphs?: string[] };
type Occurrence = { index: number; op: string; path: string; character: string; position: number; name?: string };

// Only direct output fields are restricted. In particular, find can match real tabs.
export function planControlIssue(operations: PlanTextOperation[]) {
  const occurrences: Occurrence[] = [];
  let truncated = false;
  scan: for (const [index, operation] of operations.entries()) {
    const { op, text, replace, paragraphs } = operation;
    const fields: [string, string | undefined][] = [['text', text], ['replace', replace]];
    paragraphs?.forEach((value, i) => fields.push([`paragraphs[${i}]`, value]));
    for (const [field, value] of fields) {
      let position = 0;
      for (const char of value ?? '') {
        position++;
        const code = char.codePointAt(0)!;
        if (code > 31 && code !== 127) continue;
        if (occurrences.length === 20) {
          truncated = true;
          break scan;
        }
        occurrences.push({
          index, op, path: `$.operations[${index}].${field}`, position,
          character: 'U+' + code.toString(16).toUpperCase().padStart(4, '0'),
          ...(code === 9 ? { name: L({ ko: '탭', en: 'tab' }) } : {}),
        });
      }
    }
  }
  if (!occurrences.length) return;
  let suggestion = L({
    ko: 'replace·text·paragraphs는 제어 문자(U+0000–U+001F, U+007F)를 받지 않는다.',
    en: 'replace, text and paragraphs do not accept control characters (U+0000–U+001F, U+007F).',
  });
  if (occurrences.some(({ character }) => character === 'U+0009')) {
    suggestion += ' ' + L({
      ko: '목차 쪽 번호는 toc_pages가 고친다(탭·채움은 그대로 둔다).',
      en: 'toc_pages fixes TOC page numbers (tabs and leaders stay).',
    });
  }
  const facts = occurrences.map(({ path, op, character, position, name }) => {
    const label = character + (name ? ` (${name})` : '');
    return L({
      ko: `${path} (${op}) ${position}번째 글자는 ${label}이다.`,
      en: `${path} (${op}) character ${position} is ${label}.`,
    });
  });
  if (truncated) facts.push(L({ ko: '처음 20곳만 표시했다.', en: 'Only the first 20 occurrences are shown.' }));
  return {
    message: [...facts, suggestion].join(' '),
    details: { rule: 'input', kind: 'control_character', ...occurrences[0], occurrences, truncated, suggestion },
  };
}
