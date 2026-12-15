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
}

export interface PlanProblem {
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
    ...fields[op]!.filter((key) => host || key !== 'at'),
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
  const one = (...options: string[]) => {
    const present = options.filter((key) => has(value, key))
    if (present.length !== 1)
      return fail(present[1] ?? options[0]!, 'selector_shape', options)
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
      : ['paragraphs', 'set'].includes(key)
        ? 'array'
        : ['overwrite', 'checked'].includes(key)
          ? 'boolean'
          : key === 'width_mm'
            ? 'number'
            : 'string'
    const child = value[key]
    if (
      expected === 'object'
        ? !record(child)
        : expected === 'array'
          ? !Array.isArray(child)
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
  for (const key of ['image', 'description']) {
    const child = value[key]
    if (typeof child === 'string' && !noControl(child))
      return fail(key, 'field_value', ['no control characters'])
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
      !has(value.table, 'caption_contains')
    )
      return fail('table', 'at_least_one', [
        'header_contains',
        'caption_contains',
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
