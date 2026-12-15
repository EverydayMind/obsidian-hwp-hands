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

export function anchorValid(value: unknown): boolean {
  if (!record(value)) return false
  return (
    ['text_prefix', 'text_equals', 'text_contains'].filter((key) =>
      has(value, key),
    ).length === 1
  )
}

export function operationValid(value: unknown): boolean {
  if (!record(value) || typeof value.op !== 'string') return false
  if (
    value.op !== 'delete_paragraph' &&
    record(value.anchor) &&
    value.anchor.text_equals === ''
  )
    return false
  const common = ['id', 'op']
  switch (value.op) {
    case 'insert_picture':
    case 'replace_picture':
    case 'delete_picture': {
      const insert = value.op === 'insert_picture'
      const remove = value.op === 'delete_picture'
      const selector = value.picture
      return (
        only(value, [
          ...common,
          insert ? 'anchor' : 'picture',
          ...(remove ? [] : ['image', 'width_mm', 'description']),
        ]) &&
        (remove ||
          (typeof value.image === 'string' &&
            noControl(value.image) &&
            (!has(value, 'description') ||
              (typeof value.description === 'string' &&
                noControl(value.description))))) &&
        (insert
          ? anchorValid(value.anchor)
          : record(selector) &&
            (!has(selector, 'after') || anchorValid(selector.after)))
      )
    }
    case 'replace':
      return (
        only(value, [...common, 'find', 'replace', 'scope']) &&
        has(value, 'find') &&
        has(value, 'replace') &&
        (!has(value, 'scope') ||
          (record(value.scope) && Object.keys(value.scope).length > 0))
      )
    case 'set_paragraph':
      return (
        only(value, [...common, 'anchor', 'text']) &&
        anchorValid(value.anchor) &&
        has(value, 'text')
      )
    case 'insert_after':
      return (
        only(value, [...common, 'anchor', 'paragraphs']) &&
        anchorValid(value.anchor) &&
        Array.isArray(value.paragraphs)
      )
    case 'delete_paragraph':
      return only(value, [...common, 'anchor']) && anchorValid(value.anchor)
    case 'form_set':
    case 'check_set': {
      if (
        has(value, 'table') &&
        (!record(value.table) ||
          !only(value.table, ['contains', 'caption_contains', 'nth']))
      )
        return false
      const one = (a: string, b: string) => has(value, a) !== has(value, b)
      if (value.op === 'form_set')
        return (
          only(value, [
            ...common,
            'table',
            'label',
            'label_contains',
            'position',
            'text',
            'paragraphs',
            'overwrite',
          ]) &&
          one('label', 'label_contains') &&
          one('text', 'paragraphs') &&
          (!has(value, 'paragraphs') ||
            (Array.isArray(value.paragraphs) && value.paragraphs.length <= 20))
        )
      return (
        only(value, [
          ...common,
          'table',
          'anchor',
          'option',
          'option_contains',
          'checked',
        ]) &&
        one('option', 'option_contains') &&
        typeof value.checked === 'boolean' &&
        (!has(value, 'anchor') ||
          (!has(value, 'table') && anchorValid(value.anchor)))
      )
    }
    case 'table_set': {
      if (
        !only(value, [...common, 'table', 'match', 'set', 'overwrite']) ||
        !record(value.table) ||
        has(value.table, 'contains') ||
        !record(value.match) ||
        !Array.isArray(value.set)
      )
        return false
      if (
        !has(value.table, 'header_contains') &&
        !has(value.table, 'caption_contains')
      )
        return false
      return (
        value.set.every(
          (item) =>
            record(item) &&
            typeof item.column === 'string' &&
            typeof item.text === 'string' &&
            noControl(item.text),
        ) &&
        unique(
          value.set.map((item) =>
            record(item) && typeof item.column === 'string'
              ? item.column.trim()
              : undefined,
          ),
        )
      )
    }
    default:
      return false
  }
}
