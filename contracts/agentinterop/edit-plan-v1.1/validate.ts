/** Semantic restrictions beyond the agentinterop descriptor schema subset.
 * Invoke only after the corresponding input schema has accepted the value. */
import {
  anchorValid,
  has,
  only,
  operationValid,
  record,
  unique,
} from './validate-operations'

function selectorValid(value: unknown): boolean {
  if (!record(value) || Object.keys(value).length !== 1) return false
  if (has(value, 'all_body')) return value.all_body === true
  if (has(value, 'range'))
    return (
      record(value.range) &&
      anchorValid(value.range.from) &&
      anchorValid(value.range.to)
    )
  return has(value, 'prefix') || has(value, 'style')
}

export function editPlanSemanticProblem(
  tool: 'plan' | 'restyle',
  input: unknown,
): string | undefined {
  if (!record(input)) return 'input'
  const common = ['path', 'mode', 'plan_id']
  if (input.mode === 'apply')
    return only(input, common) && has(input, 'plan_id')
      ? undefined
      : 'apply_shape'
  if (input.mode !== 'resolve') return 'mode'
  if (has(input, 'plan_id')) {
    const choices = input.choices
    const hasChoices = Array.isArray(choices) && choices.length > 0
    const hasCursor = has(input, 'cursor')
    const hasSplit = tool === 'restyle' && has(input, 'split_id')
    if (
      !only(input, [
        ...common,
        'cursor',
        'choices',
        ...(tool === 'restyle' ? ['split_id'] : []),
      ]) ||
      [hasChoices, hasCursor, hasSplit].filter(Boolean).length !== 1
    )
      return 'resume_shape'
    if (
      hasChoices &&
      !unique(choices.map((item) => (record(item) ? item.question : undefined)))
    )
      return 'duplicate_question'
    if (
      tool === 'restyle' &&
      hasChoices &&
      choices.some(
        (item) =>
          !record(item) ||
          typeof item.question !== 'string' ||
          !['from', 'to'].includes(item.question),
      )
    )
      return 'choice_question'
    return undefined
  }
  if (tool === 'plan') {
    if (
      !only(input, ['path', 'mode', 'operations']) ||
      !Array.isArray(input.operations) ||
      input.operations.length === 0
    )
      return 'resolve_shape'
    if (!input.operations.every(operationValid)) return 'operation_shape'
    if (!unique(input.operations.map((op) => (record(op) ? op.id : undefined))))
      return 'duplicate_operation'
    return undefined
  }
  if (
    !only(input, ['path', 'mode', 'select', 'set', 'apply_as']) ||
    !selectorValid(input.select) ||
    !record(input.set) ||
    Object.keys(input.set).length === 0 ||
    (input.apply_as !== 'paragraphs' && input.apply_as !== 'style_definition')
  )
    return 'resolve_shape'
  if (
    input.apply_as === 'style_definition' &&
    (!record(input.select) || !has(input.select, 'style'))
  )
    return 'style_definition_selector'
  if (input.apply_as === 'style_definition' && has(input.set, 'style'))
    return 'style_definition_style_assignment'
  if (has(input.set, 'fontLanguage') && !has(input.set, 'fontFamily'))
    return 'font_language'
  for (const key of ['color', 'highlight'])
    if (
      has(input.set, key) &&
      (typeof input.set[key] !== 'string' ||
        !/^#[0-9a-f]{6}$/i.test(input.set[key]))
    )
      return 'color'
  return undefined
}
