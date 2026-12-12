import { LT, L } from '../../i18n/locale';
import type { State } from '../../api';
import type { RecoveredAiEdit } from '../../manager';

/** A working copy with unsaved changes that no editor view shows: an agent may have edited it without a person watching. */
export interface OffscreenDocument { path: string; sessionId: string; revision: number; pendingAi: number; pendingUnknown: number; conflict: boolean }

export function offscreenUnsavedDocuments(states: State[], viewPaths: Iterable<string>, pending: (sessionId: string) => { ai: number; unknown: number }): OffscreenDocument[] {
  const visible = new Set(viewPaths);
  return states.filter(state => state.dirty && !visible.has(state.path)).map(state => {
    const edits = pending(state.sessionId);
    return { path: state.path, sessionId: state.sessionId, revision: state.revision, pendingAi: edits.ai, pendingUnknown: edits.unknown, conflict: state.conflict };
  }).sort((a, b) => a.path.localeCompare(b.path));
}

/** Empty when there is nothing to show, so the status bar item can hide. */
export function offscreenStatusText(documents: OffscreenDocument[]): string {
  if (!documents.length) return '';
  const ai = documents.filter(document => document.pendingAi > 0).length;
  return LT({ ko: () => `화면에 없는 미저장 HWP 문서 ${documents.length}개${ai ? ` (AI 편집 ${ai}개)` : ''}`, en: () => `${documents.length} unsaved HWP documents without views${ai ? ` (${ai} AI edits)` : ''}` });
}

export function offscreenDocumentLabel(document: OffscreenDocument): string {
  const notes = [
    ...(document.pendingAi ? [LT({ ko: () => `사람이 저장하지 않은 AI 편집 ${document.pendingAi}건`, en: () => `${document.pendingAi} AI edits not saved by a person` })] : []),
    ...(document.pendingUnknown ? [LT({ ko: () => `주체를 모르는 편집 ${document.pendingUnknown}건`, en: () => `${document.pendingUnknown} edits with unknown actors` })] : []),
    ...(document.conflict ? [L({ ko: '파일이 밖에서 바뀜', en: "File changed externally" })] : []),
  ];
  return `${document.path}${notes.length ? ` · ${notes.join(' · ')}` : ''}`;
}

/** Shown once after start: recovery records of unopened documents that hold AI edits nobody saved, one sentence per state. Empty when there are none. */
export function recoveredAiEditsNotice(records: RecoveredAiEdit[]): string {
  const list = (state: RecoveredAiEdit['state']) => {
    const items = records.filter(record => record.state === state);
    const names = items.slice(0, 5).map(record => LT({ ko: () => `${record.path}(${record.aiEdits}건)`, en: () => `${record.path} (${record.aiEdits} edits)` })).join(', ');
    return { count: items.length, names: LT({ ko: () => `${names}${items.length > 5 ? ` 외 ${items.length - 5}개` : ''}`, en: () => `${names}${items.length > 5 ? ` and ${items.length - 5} others` : ''}` }) };
  };
  const replay = list('replay'), blocked = list('blocked'), missing = list('missing');
  return [
    replay.count ? LT({ ko: () => `저장하지 않은 AI 편집이 복구 기록에 남아 있습니다: ${replay.names}. 문서를 열면 그 편집이 다시 적용됩니다. 열어서 확인한 뒤 저장하거나 버리세요.`, en: () => `Unsaved AI edits remain in recovery records: ${replay.names}. Opening the documents reapplies those edits. Open and inspect them, then save or discard.` }) : '',
    blocked.count ? LT({ ko: () => `이전 버전이 남긴 AI 편집 기록이 있어 이 버전에서 열리지 않는 문서가 있습니다: ${blocked.names}. 문서를 열면 이유와 복구 방법을 알려 줍니다.`, en: () => `Earlier versions left AI edit records that stop some documents from opening in this version: ${blocked.names}. Opening a document explains why and how to recover it.` }) : '',
    missing.count ? LT({ ko: () => `원래 위치에 파일이 없는 문서의 AI 편집 기록이 있습니다: ${missing.names}. 이어서 쓰려면 파일을 원래 이름과 위치로 되돌리세요. 지운 문서라면 그대로 두어도 됩니다.`, en: () => `There are AI edit records for documents with no file at their original location: ${missing.names}. To continue with them, put the file back under its original name and location. If you deleted the document, you can leave them as they are.` }) : '',
  ].filter(Boolean).join('\n');
}

/** Keeps the list of already announced missing paths to strings only; anything else becomes an empty list. */
export function normalizeAnnouncedPaths(value: unknown): string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string') ? [...new Set(value)].slice(0, 500) : [];
}

/**
 * A missing document is announced once: records already announced as missing are held back, and paths that are no longer missing leave the list
 * so a file that returns and vanishes again is announced again. `changed` tells whether the stored list needs saving.
 */
export function selectRecoveryNotice(records: RecoveredAiEdit[], announced: string[]): { show: RecoveredAiEdit[]; announced: string[]; changed: boolean } {
  const missing = records.filter(record => record.state === 'missing').map(record => record.path), seen = new Set(announced);
  const next = [...announced.filter(path => missing.includes(path)), ...missing.filter(path => !seen.has(path))];
  return { show: records.filter(record => record.state !== 'missing' || !seen.has(record.path)), announced: next, changed: next.length !== announced.length || next.some((path, index) => path !== announced[index]) };
}
