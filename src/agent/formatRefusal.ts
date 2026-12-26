import type { Json } from '../api';
import { L, LT } from '../i18n/locale';
import type { OwnWord } from './keptFormats';

/** A paragraph whose new text cannot keep the formats, and a call that deletes the first of these words. */
export interface Unfit { handle: string; why: 'gone' | 'moved' | 'no-place'; words: OwnWord[]; drop?: { [key: string]: Json } }

/** A word in at most `most` UTF-16 units, with a mark where it was cut. */
export const shortWord = (word: string, most: number): string => word.length > most ? `${word.slice(0, most - 1).replace(/[\ud800-\udbff]$/, '')}…` : word;
const quoted = (words: string[], most: number, length = 200): string => words.slice(0, most).map(word => JSON.stringify(shortWord(word, length))).join(', ') + (words.length > most ? ' …' : '');
export const ownFormatNotice = (words: string[]): string => words.length
  ? LT({ ko: () => `글자 서식(굵게·색·크기 등)이 따로 있는 낱말은 이렇게 남았다: ${quoted(words, 10)}.`, en: () => `Words in a character format of their own (bold, colour, size …) are now: ${quoted(words, 10)}.` })
  : L({ ko: '글자 서식이 따로 있는 낱말은 남지 않았다.', en: 'No words in a character format of their own are left.' });
/** Names the words that stand in the way, and what works instead. */
export function ownFormatRefusal(unfit: Unfit[], most = 20, length = 200): { reason: string; ways: string } {
  const reasons = unfit.slice(0, 5).map(({ handle, why, words }) => {
    const where = unfit.length > 1 ? `[${handle}] ` : '', names = quoted(words.map(word => word.text), most, length);
    const other = [...new Set(words.filter(word => word.elsewhere).map(word => word.text))];
    if (why === 'moved') return where + LT({ ko: () => `글자 서식이 서로 다른 낱말의 순서가 바뀌었다. 지금 순서는 ${names}이다.`, en: () => `Words in different character formats changed places. Their order now is ${names}.` });
    if (why === 'no-place') return where + (words[0]?.side === 'after'
      ? LT({ ko: () => `글자 서식이 따로 있는 ${names} 뒤에 보통 글자가 없어, 거기 넣는 새 글도 그 서식을 받는다.`, en: () => `No plain text follows ${names}, which has a character format of its own, so new text there would take that format.` })
      : LT({ ko: () => `글자 서식이 따로 있는 ${names} 앞에 보통 글자가 없어, 거기 넣는 새 글도 그 서식을 받는다.`, en: () => `No plain text stands before ${names}, which has a character format of its own, so new text there would take that format.` }));
    return where + LT({ ko: () => `글자 서식(굵게·색·크기 등)이 따로 있는 낱말이 새 글에 없어 그 서식을 둘 곳이 없다: ${names}.${other.length ? ` 새 글에 남은 ${quoted(other, 5, length)}는 서식이 따로 없던 같은 낱말이다.` : ''}`,
      en: () => `The new text does not have these words, which have a character format of their own (bold, colour, size …), so that format has no place: ${names}.${other.length ? ` The ${quoted(other, 5, length)} left in the new text is the same word without a format of its own.` : ''}` });
  });
  const { why, words, drop } = unfit[0];
  const keep = why === 'moved' ? L({ ko: '이 낱말들을 지금 순서대로 넣은 글로 다시 보낸다.', en: 'Send a text that has these words in this order.' })
    : why === 'no-place' ? words[0]?.side === 'after' ? L({ ko: '새 글을 그 낱말 앞으로 옮긴 글로 다시 보낸다.', en: 'Send a text that has the new words before it.' }) : L({ ko: '새 글을 그 낱말 뒤로 옮긴 글로 다시 보낸다.', en: 'Send a text that has the new words after it.' })
    : L({ ko: '그 낱말을 모두 글자 그대로 넣은 글로 다시 보낸다.', en: 'Send a text that has all of these words exactly as they are.' });
  return {
    reason: reasons.join(' ') + (unfit.length > 5 ? ' …' : ''),
    ways: keep + (drop ? LT({ ko: () => ` 낱말을 없앨 때는 replace_text로 먼저 지우고(예: ${JSON.stringify(drop)}) 다시 고친다. 그때 expectedText는 지운 뒤의 글이다.`,
      en: () => ` To drop a word, delete it first with replace_text (example: ${JSON.stringify(drop)}) and send the change again; expectedText is then the text after the deletion.` }) : ''),
  };
}
