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
  const groups = new Map<string, ResolvedEdit[]>()
  const order = new Map<ResolvedEdit, number>()
  for (const edit of edits) {
    order.set(edit, order.size)
    const group = groups.get(edit.target) ?? []
    group.push(edit)
    groups.set(edit.target, group)
  }
  // Preserve the first conflicting pair's original order even for multi-cell operations.
  const links = new Map<string, Map<string, number>>()
  function link(a: string, b: string, rank: number) {
    const ids = links.get(a) ?? new Map<string, number>()
    if (rank < (ids.get(b) ?? Infinity)) ids.set(b, rank)
    links.set(a, ids)
  }
  function conflict(a: ResolvedEdit, b: ResolvedEdit) {
    const i = order.get(a) ?? 0
    const j = order.get(b) ?? 0
    const rank = Math.min(i, j) * edits.length + Math.max(i, j)
    link(a.id, b.id, rank)
    link(b.id, a.id, rank)
  }
  for (const group of groups.values()) {
    const owners = new Map<string, ResolvedEdit>()
    const ranges: Replacement[] = []
    for (const edit of group) {
      const other = owners.get(edit.id)
      if (other && (other.kind !== 'replace' || edit.kind !== 'replace'))
        throw new Error('duplicate operation target')
      owners.set(edit.id, edit)
      if (edit.kind !== 'replace') continue
      if (
        !Number.isSafeInteger(edit.start) ||
        !Number.isSafeInteger(edit.end) ||
        edit.start < 0 ||
        edit.end <= edit.start
      )
        throw new Error('invalid replacement range')
      ranges.push(edit)
    }
    // Each active interval overlaps the next start. At most one per operation.
    const active = new Map<string, Replacement>()
    for (const range of ranges.sort((a, b) => a.start - b.start)) {
      for (const [id, other] of active) {
        if (other.end <= range.start) {
          active.delete(id)
          continue
        }
        if (id === range.id) throw new Error('overlapping operation ranges')
        if (
          other.checkbox &&
          range.checkbox &&
          other.start === range.start &&
          other.end === range.end &&
          other.text === range.text
        )
          continue
        conflict(range, other)
      }
      active.set(range.id, range)
    }
    // Non-range edits need only one comparison per distinct owner.
    for (const edit of owners.values()) {
      if (edit.kind === 'replace') continue
      for (const other of owners.values()) {
        if (edit === other) continue
        if (
          ('paragraphs' in edit || 'paragraphs' in other) &&
          edit.kind !== 'delete' &&
          other.kind !== 'delete'
        )
          continue
        conflict(edit, other)
      }
    }
  }
  const result: Record<string, string[]> = Object.create(null) as Record<
    string,
    string[]
  >
  for (const [id, ids] of links)
    result[id] = [...ids].sort((a, b) => a[1] - b[1]).map(([key]) => key)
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
