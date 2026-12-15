import { operationProblem, type PlanProblem } from '../../contracts/agentinterop/edit-plan-v1.3/validate-operations';
import { L } from '../i18n/locale';

export type { PlanProblem };

const MAX_STEPS_PER_OPERATION = 10;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function deleteDeepKeys(root: unknown, parentPath: string, keys: string[]): boolean {
  let current: unknown = root;
  for (const part of parentPath.match(/[^.[\]]+|\[\d+\]/g) ?? []) {
    if (part.startsWith('[')) {
      if (!Array.isArray(current)) return false;
      current = current[Number(part.slice(1, -1))];
    } else {
      if (!isRecord(current)) return false;
      current = current[part];
    }
  }
  if (!isRecord(current)) return false;
  let removed = false;
  for (const key of keys) {
    if (Object.hasOwn(current, key)) {
      delete current[key];
      removed = true;
    }
  }
  return removed;
}

function isUnderPlaceholder(relPath: string, placeholders: Set<string>): boolean {
  for (const key of placeholders) {
    if (relPath === key || relPath.startsWith(key + '.') || relPath.startsWith(key + '[')) return true;
  }
  return false;
}

function formatSummaryLine(index: number, op: string, unknown: string[], missing: string[], allowed: string[]): string {
  const root = `$.operations[${index}]`;
  const allowedText = allowed.join(', ');
  const unknownText = unknown.join(', ');
  const missingText = missing.join(', ');
  if (unknown.length && missing.length) {
    return L({
      ko: `${root}: ${op}에서 받지 않는 필드 (${unknownText}), 필수 필드 누락 (${missingText}). 받는 필드: ${allowedText}`,
      en: `${root}: ${op} unknown field (${unknownText}), missing required field (${missingText}). Fields: ${allowedText}`,
    });
  }
  if (unknown.length) {
    return L({
      ko: `${root}: ${op}에서 받지 않는 필드 (${unknownText}). 받는 필드: ${allowedText}`,
      en: `${root}: ${op} unknown field (${unknownText}). Fields: ${allowedText}`,
    });
  }
  return L({
    ko: `${root}: ${op} 필수 필드 누락 (${missingText}). 받는 필드: ${allowedText}`,
    en: `${root}: ${op} missing required field (${missingText}). Fields: ${allowedText}`,
  });
}

function collectOperationProblems(
  value: unknown,
  index: number,
  host: boolean,
  formatSingle: (problem: PlanProblem) => string,
): { lines: string[]; count: number } {
  const root = `$.operations[${index}]`;
  const prefix = root + '.';
  const copy = structuredClone(value);
  const unknown: string[] = [];
  const missing: string[] = [];
  const placeholders = new Set<string>();
  const otherLines: string[] = [];
  let opName: string | undefined;
  let opAllowed: string[] | undefined;

  for (let step = 0; step < MAX_STEPS_PER_OPERATION; step++) {
    const problem = operationProblem(copy, index, host);
    if (!problem) break;
    const rel = problem.path.startsWith(prefix) ? problem.path.slice(prefix.length) : undefined;

    if (problem.kind === 'unknown_field' && problem.unknown?.length && rel !== undefined) {
      const first = problem.unknown[0];
      if (rel === first) {
        opName = problem.op;
        opAllowed = problem.allowed;
        unknown.push(...problem.unknown);
        if (!isRecord(copy)) break;
        let removed = false;
        for (const key of problem.unknown) {
          if (Object.hasOwn(copy, key)) {
            delete copy[key];
            removed = true;
          }
        }
        if (!removed) break;
        continue;
      }
      if (rel.endsWith('.' + first)) {
        if (isUnderPlaceholder(rel, placeholders)) break;
        const parentPath = rel.slice(0, -(first.length + 1));
        otherLines.push(formatSingle(problem));
        if (!deleteDeepKeys(copy, parentPath, problem.unknown)) break;
        continue;
      }
    }

    if (problem.kind === 'missing_field' && rel !== undefined && !rel.includes('.') && !rel.includes('[') && rel !== 'op' && problem.op) {
      opName = problem.op;
      opAllowed = problem.allowed;
      missing.push(rel);
      if (!isRecord(copy) || Object.hasOwn(copy, rel)) break;
      copy[rel] = null;
      placeholders.add(rel);
      continue;
    }

    if (rel !== undefined && isUnderPlaceholder(rel, placeholders)) break;
    otherLines.push(formatSingle(problem));
    break;
  }

  const lines: string[] = [];
  if ((unknown.length || missing.length) && opName && opAllowed) {
    lines.push(formatSummaryLine(index, opName, unknown, missing, opAllowed));
  }
  lines.push(...otherLines);
  const count = (unknown.length ? 1 : 0) + missing.length + otherLines.length;
  return { lines, count };
}

export function planOperationShapeMessage(
  operations: unknown[],
  host: boolean,
  formatSingle: (problem: PlanProblem) => string,
): string | undefined {
  const lines: string[] = [];
  let totalCount = 0;
  for (const [index, operation] of operations.entries()) {
    const collected = collectOperationProblems(operation, index, host, formatSingle);
    lines.push(...collected.lines);
    totalCount += collected.count;
  }
  if (totalCount < 2) return undefined;
  return lines.join('\n');
}
