import { L } from './locale';

const modes: Record<string, { ko: string; en: string }> = {
  resolve_shape: { ko: 'plan_id 없는 resolve', en: 'resolve without plan_id' },
  resume_shape: { ko: 'plan_id가 있는 resolve', en: 'resolve with plan_id' },
  apply_shape: { ko: 'apply', en: 'apply' },
};

export function formatAcceptedBy(fields: Record<string, string[]>) {
  const acceptedBy: Record<string, string> = {};
  const sentences: string[] = [];
  for (const [field, rules] of Object.entries(fields)) {
    const names = rules.map(rule => modes[rule]);
    const english = names.map(name => name.en);
    acceptedBy[field] = english.join(', ');
    sentences.push(L({
      ko: `${field} 필드는 ${names.map(name => name.ko).join('·')}가 받는다.`,
      en: `${english.join(' or ')} accepts ${field}.`,
    }));
  }
  return { message: sentences.join(' '), acceptedBy };
}
