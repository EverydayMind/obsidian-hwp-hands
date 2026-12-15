/** Resolved targets and UTF-16 offsets are provider-internal; never model input. */
export type ResolvedEdit =
  | {
      id: string
      target: string
      kind: 'replace'
      checkbox?: boolean
      start: number
      end: number
      text: string
    }
  | {
      id: string
      target: string
      kind:
        | 'set'
        | 'replace_picture'
        | 'delete_picture'
        | 'delete'
        | 'table_set'
    }
  | {
      id: string
      target: string
      kind: 'insert_after' | 'insert_picture'
      paragraphs: string[]
    }

type Replacement = Extract<ResolvedEdit, { kind: 'replace' }>

/** Conflicts use original targets and original text offsets, before any edit. */
export function editConflicts(edits: ResolvedEdit[]): Record<string, string[]> {
  // A table operation can expand to several different cell paragraphs.
  const seen = new Map<string, Set<string>>()
  for (const item of edits) {
    const targets = seen.get(item.id) ?? new Set<string>()
    if (targets.has(item.target)) throw new Error('duplicate operation target')
    targets.add(item.target)
    seen.set(item.id, targets)
  }
  const result: Record<string, string[]> = Object.create(null) as Record<
    string,
    string[]
  >
  const link = (left: ResolvedEdit, right: ResolvedEdit) => {
    const leftConflicts = (result[left.id] ??= [])
    const rightConflicts = (result[right.id] ??= [])
    if (!leftConflicts.includes(right.id)) leftConflicts.push(right.id)
    if (!rightConflicts.includes(left.id)) rightConflicts.push(left.id)
  }
  for (const edit of edits)
    if (
      edit.kind === 'replace' &&
      (!Number.isSafeInteger(edit.start) ||
        !Number.isSafeInteger(edit.end) ||
        edit.start < 0 ||
        edit.end <= edit.start)
    )
      throw new Error('invalid replacement range')
  for (let i = 0; i < edits.length; i++) {
    const left = edits[i]
    for (let j = i + 1; j < edits.length; j++) {
      const right = edits[j]
      if (left.target !== right.target) continue
      if (
        left.kind === 'insert_after' ||
        right.kind === 'insert_after' ||
        left.kind === 'insert_picture' ||
        right.kind === 'insert_picture'
      ) {
        if (left.kind === 'delete' || right.kind === 'delete') link(left, right)
        continue
      }
      if (left.kind === 'replace' && right.kind === 'replace') {
        if (
          left.checkbox &&
          right.checkbox &&
          left.start === right.start &&
          left.end === right.end &&
          left.text === right.text
        )
          continue
        if (left.start < right.end && right.start < left.end) link(left, right)
      } else link(left, right)
    }
  }
  return result
}

/** Merge disjoint replacements using original offsets, never cascading edits. */
export function mergeReplacements(
  original: string,
  edits: Replacement[],
): string {
  if (Object.keys(editConflicts(edits)).length)
    throw new Error('conflicting replacements')
  if (new Set(edits.map((item) => item.target)).size > 1)
    throw new Error('replacements span targets')
  const ordered = [...edits].sort((a, b) => a.start - b.start)
  if (ordered.some((item) => item.end > original.length))
    throw new Error('replacement exceeds original')
  let result = ''
  let cursor = 0
  for (const item of ordered) {
    // Identical check requests are idempotent. All other overlaps were rejected above.
    if (item.checkbox && item.start < cursor) continue
    result += original.slice(cursor, item.start) + item.text
    cursor = item.end
  }
  return result + original.slice(cursor)
}

/** Insertion groups keep op order even though structural application is reversed. */
export function insertionGroups(edits: ResolvedEdit[]): Map<string, string[]> {
  const groups = new Map<string, string[]>()
  for (const item of edits) {
    if (item.kind !== 'insert_after' && item.kind !== 'insert_picture') continue
    const paragraphs = groups.get(item.target) ?? []
    paragraphs.push(...item.paragraphs)
    groups.set(item.target, paragraphs)
  }
  return groups
}
