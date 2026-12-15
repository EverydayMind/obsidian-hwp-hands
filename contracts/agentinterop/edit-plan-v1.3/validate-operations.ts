type ObjectValue = Record<string, unknown>
export const record = (value: unknown): value is ObjectValue =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
export const has = (value: ObjectValue, key: string) =>
  Object.prototype.hasOwnProperty.call(value, key) === true
export const only = (value: ObjectValue, keys: string[]) =>
  Object.keys(value).every((key) => keys.includes(key))
export const unique = (values: unknown[]) =>
  new Set(values).size === values.length
const noControl = (value: string) =>
  [...value].every((character) => {
    const code = character.charCodeAt(0)
    return code >= 32 && code !== 127
  })

export const anchorKeys = ['text_prefix', 'text_equals', 'text_contains']
export function anchorValid(value: unknown): boolean {
  return (
    record(value) && anchorKeys.filter((key) => has(value, key)).length === 1
  )
}

const fields: Record<string, string[]> = {
  replace: ['find', 'replace', 'scope', 'at'],
  set_paragraph: ['anchor', 'at', 'text'],
  insert_after: ['anchor', 'paragraphs'],
  delete_paragraph: ['anchor'],
  table_set: ['table', 'match', 'set', 'overwrite'],
  form_set: [
    'table',
    'label',
    'label_contains',
    'position',
    'text',
    'paragraphs',
    'overwrite',
  ],
  check_set: ['table', 'anchor', 'option', 'option_contains', 'checked'],
  insert_picture: ['anchor', 'image', 'width_mm', 'description'],
  replace_picture: ['picture', 'image', 'width_mm', 'description'],
  delete_picture: ['picture'],
  renumber: ['map', 'prefix', 'suffix', 'start', 'scope'],
  toc_pages: ['pairs', 'auto'],
  insert_like: ['anchor', 'paragraphs', 'like'],
}

export type PlanProblem = {
  rule: string
  kind:
    | 'unknown_field'
    | 'missing_field'
    | 'unknown_op'
    | 'selector_shape'
    | 'at_least_one'
    | 'exclusive'
    | 'duplicate'
    | 'field_type'
    | 'field_value'
  path: string
  allowed: string[]
  index?: number
  op?: string
  fields?: string[]
  options?: string[]
  unknown?: string[]
  acceptedBy?: Record<string, string[]>
}

export function operationProblem(
  value: unknown,
  index: number,
  host = true,
): PlanProblem | undefined {
  const root = `$.operations[${index}]`
  const rule = 'operation_shape'
  if (!record(value))
    return { rule, index, path: root, kind: 'field_type', allowed: ['object'] }
  const op = value.op
  if (typeof op !== 'string' || !has(fields, op))
    return {
      rule,
      index,
      path: root + '.op',
      kind: !has(value, 'op') ? 'missing_field' : 'unknown_op',
      ...(typeof op === 'string' ? { op } : {}),
      allowed: Object.keys(fields),
    }
  const keys = [
    'id',
    'op',
    ...(fields[op] ?? []).filter((key) => host || key !== 'at'),
  ]
  const fail = (
    key: string,
    kind: PlanProblem['kind'],
    allowed = keys,
  ): PlanProblem => ({
    rule,
    op,
    index,
    path: key ? root + '.' + key : root,
    kind,
    allowed,
    fields: keys,
  })
  const extra = (object: ObjectValue, allowed: string[], prefix = '') => {
    const unknown = Object.keys(object).filter((key) => !allowed.includes(key))
    if (unknown.length)
      return { ...fail(prefix + unknown[0], 'unknown_field', allowed), unknown }
    return undefined
  }
  const one = (first: string, ...rest: string[]) => {
    const options = [first, ...rest]
    const present = options.filter((key) => has(value, key))
    if (present.length !== 1)
      return fail(present[1] ?? first, 'selector_shape', options)
    return undefined
  }
  const unknown = extra(value, keys)
  if (unknown) return unknown
  const required: Record<string, string[]> = {
    replace: ['find', 'replace'],
    set_paragraph: has(value, 'at') ? ['text'] : ['anchor', 'text'],
    insert_after: ['anchor', 'paragraphs'],
    delete_paragraph: ['anchor'],
    table_set: ['table', 'match', 'set'],
    check_set: ['checked'],
    insert_picture: ['anchor', 'image'],
    replace_picture: ['picture', 'image'],
    delete_picture: ['picture'],
    insert_like: ['anchor', 'paragraphs', 'like'],
  }
  for (const key of ['id', ...(required[op] ?? [])])
    if (!has(value, key)) return fail(key, 'missing_field')
  for (const key of keys) {
    if (!has(value, key)) continue
    const expected = [
      'anchor',
      'at',
      'scope',
      'picture',
      'table',
      'match',
    ].includes(key)
      ? 'object'
      : ['paragraphs', 'set', 'map', 'pairs'].includes(key)
        ? 'array'
        : ['overwrite', 'checked', 'auto'].includes(key)
          ? 'boolean'
          : key === 'start'
            ? 'integer'
            : key === 'width_mm'
              ? 'number'
              : 'string'
    const child = value[key]
    if (
      expected === 'object'
        ? !record(child)
        : expected === 'array'
          ? !Array.isArray(child)
          : expected === 'integer'
            ? !Number.isInteger(child)
            : typeof child !== expected
    )
      return fail(key, 'field_type', [expected])
  }
  if (has(value, 'at') && has(value, 'scope'))
    return fail('scope', 'exclusive', ['at', 'scope'])
  if (has(value, 'at') && has(value, 'anchor'))
    return fail('anchor', 'exclusive', ['at', 'anchor'])
  if (has(value, 'anchor') && has(value, 'table'))
    return fail('anchor', 'exclusive', ['table', 'anchor'])
  if (record(value.anchor)) {
    if (!anchorValid(value.anchor))
      return fail('anchor', 'selector_shape', anchorKeys)
    if (op !== 'delete_paragraph' && value.anchor.text_equals === '')
      return fail('anchor.text_equals', 'field_value', ['nonempty string'])
  }
  if (
    record(value.picture) &&
    has(value.picture, 'after') &&
    !anchorValid(value.picture.after)
  )
    return fail('picture.after', 'selector_shape', anchorKeys)
  for (const key of ['image', 'description', 'prefix', 'suffix', 'like']) {
    const child = value[key]
    if (typeof child === 'string' && !noControl(child))
      return fail(key, 'field_value', ['no control characters'])
  }
  if (
    op === 'insert_like' &&
    typeof value.like === 'string' &&
    !value.like.trim()
  )
    return fail('like', 'field_value', ['non-blank prefix'])
  if (op === 'renumber') {
    const issue = one('map', 'prefix')
    if (issue) return issue
    for (const key of ['suffix', 'start'])
      if (has(value, key) && !has(value, 'prefix'))
        return fail(key, 'selector_shape', ['prefix'])
    if (typeof value.suffix === 'string' && /^\d/.test(value.suffix))
      return fail('suffix', 'field_value', ['no leading digit'])
  }
  if (op === 'toc_pages') {
    const issue = one('pairs', 'auto')
    if (issue) return issue
    if (has(value, 'auto') && value.auto !== true)
      return fail('auto', 'field_value', ['true'])
  }
  for (const name of ['map', 'pairs']) {
    const items = value[name]
    if (!Array.isArray(items)) continue
    const fields = name === 'map' ? ['from', 'to'] : ['entry', 'heading']
    const seen = new Set<string>()
    for (const [i, item] of items.entries()) {
      const path = `${name}[${i}]`
      if (!record(item)) return fail(path, 'field_type', ['object'])
      const unknown = extra(item, fields, path + '.')
      if (unknown) return unknown
      for (const key of fields) {
        const child = item[key]
        const field = path + '.' + key
        if (!has(item, key)) {
          if (key === 'heading') continue
          return fail(field, 'missing_field', fields)
        }
        if (typeof child !== 'string')
          return fail(field, 'field_type', ['string'])
        if (!noControl(child))
          return fail(field, 'field_value', ['no control characters'])
        if (key !== fields[0]) continue
        const identity = key === 'entry' ? child.replace(/\s/g, '') : child
        if (seen.has(identity))
          return fail(field, 'duplicate', ['unique ' + key])
        seen.add(identity)
      }
    }
  }
  if (record(value.scope) && !Object.keys(value.scope).length)
    return fail('scope', 'at_least_one', [
      'paragraph_contains',
      'after_heading',
    ])
  if (record(value.table)) {
    const column = op === 'table_set'
    const problem = extra(
      value.table,
      [column ? 'header_contains' : 'contains', 'caption_contains', 'nth'],
      'table.',
    )
    if (problem) return problem
    if (
      column &&
      !has(value.table, 'header_contains') &&
      !has(value.table, 'caption_contains') &&
      !has(value.table, 'nth')
    )
      return fail('table', 'at_least_one', [
        'header_contains',
        'caption_contains',
        'nth',
      ])
  }
  if (op === 'form_set') {
    if (Array.isArray(value.paragraphs) && value.paragraphs.length > 20)
      return fail('paragraphs', 'field_value', ['maxItems 20'])
    return one('label', 'label_contains') ?? one('text', 'paragraphs')
  }
  if (op === 'check_set') return one('option', 'option_contains')
  if (Array.isArray(value.set)) {
    const seen = new Set<string>()
    for (const [i, item] of value.set.entries()) {
      const path = `set[${i}]`
      if (!record(item)) return fail(path, 'field_type', ['object'])
      for (const key of ['column', 'text'])
        if (!has(item, key))
          return fail(path + '.' + key, 'missing_field', ['column', 'text'])
      if (typeof item.column !== 'string')
        return fail(path + '.column', 'field_type', ['string'])
      if (typeof item.text !== 'string')
        return fail(path + '.text', 'field_type', ['string'])
      if (!noControl(item.text))
        return fail(path + '.text', 'field_value', ['no control characters'])
      const column = item.column.trim()
      if (seen.has(column))
        return fail(path + '.column', 'duplicate', ['unique column'])
      seen.add(column)
    }
  }
  return undefined
}

export function operationValid(value: unknown): boolean {
  return operationProblem(value, 0) === undefined
}
