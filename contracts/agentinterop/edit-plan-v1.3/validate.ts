/** Semantic restrictions supplement the descriptor schema. */
import {
  type PlanProblem,
  anchorKeys,
  anchorValid,
  has,
  operationProblem,
  record,
} from './validate-operations'

export function editPlanSemanticProblem(
  tool: 'plan' | 'restyle',
  input: unknown,
): string | undefined {
  return editPlanProblem(tool, input)?.rule
}

export function editPlanProblem(
  tool: 'plan' | 'restyle',
  input: unknown,
  host = true,
): PlanProblem | undefined {
  const problem = (
    rule: string,
    path: string,
    allowed: string[],
    kind: PlanProblem['kind'] = 'field_value',
  ): PlanProblem => ({ rule, path, allowed, kind })
  if (!record(input)) return problem('input', '$', ['object'], 'field_type')
  const common = ['path', 'mode', 'plan_id']
  const resume = has(input, 'plan_id')
  const options = [
    'cursor',
    'choices',
    ...(tool === 'restyle' ? ['split_id'] : []),
  ]
  if (input.mode !== 'apply' && input.mode !== 'resolve')
    return problem(
      'mode',
      '$.mode',
      ['resolve', 'apply'],
      has(input, 'mode') ? 'field_value' : 'missing_field',
    )
  const apply = input.mode === 'apply'
  const rule = apply ? 'apply_shape' : resume ? 'resume_shape' : 'resolve_shape'
  const shapes = ['resolve_shape', 'resume_shape', 'apply_shape'] as const
  const allowedFor = (shape: (typeof shapes)[number]) => {
    if (shape === 'apply_shape') return common
    if (shape === 'resume_shape') return [...common, ...options]
    return tool === 'plan'
      ? ['path', 'mode', 'operations', ...(host ? ['expected_revision'] : [])]
      : ['path', 'mode', 'select', 'set', 'apply_as']
  }
  const allowed = allowedFor(rule)
  const unknown = Object.keys(input).filter((key) => !allowed.includes(key))
  if (unknown.length) {
    const others = shapes
      .filter((shape) => shape !== rule)
      .map((shape) => ({ shape, fields: allowedFor(shape) }))
    const acceptedBy: Record<string, string[]> = {}
    for (const key of unknown) {
      const matches = others
        .filter(({ fields }) => fields.includes(key))
        .map(({ shape }) => shape)
      if (matches.length) acceptedBy[key] = matches
    }
    return {
      ...problem(rule, '$.' + unknown[0], allowed, 'unknown_field'),
      unknown,
      ...(Object.keys(acceptedBy).length ? { acceptedBy } : {}),
    }
  }
  const missing = (key: string) =>
    problem(rule, '$.' + key, allowed, 'missing_field')
  if (!has(input, 'path')) return missing('path')
  if (apply) return resume ? undefined : missing('plan_id')
  if (resume) {
    const choices = input.choices
    const present = options.filter((key) =>
      key === 'choices'
        ? Array.isArray(choices) && choices.length
        : has(input, key),
    )
    if (present.length !== 1)
      return {
        ...problem(
          rule,
          present.length ? '$.' + present[1] : '$',
          allowed,
          'selector_shape',
        ),
        options,
      }
    if (Array.isArray(choices)) {
      const seen = new Set<unknown>()
      for (const [i, item] of choices.entries()) {
        const question = record(item) ? item.question : undefined
        const path = `$.choices[${i}].question`
        if (seen.has(question))
          return problem(
            'duplicate_question',
            path,
            ['unique question'],
            'duplicate',
          )
        seen.add(question)
      }
      if (tool === 'restyle') {
        const i = choices.findIndex(
          (item) =>
            !record(item) ||
            (item.question !== 'from' && item.question !== 'to'),
        )
        if (i >= 0)
          return problem('choice_question', `$.choices[${i}].question`, [
            'from',
            'to',
          ])
      }
    }
    return undefined
  }
  if (tool === 'plan') {
    if (!has(input, 'operations')) return missing('operations')
    if (!Array.isArray(input.operations) || !input.operations.length)
      return problem(rule, '$.operations', ['nonempty array'], 'field_type')
    if (
      host &&
      input.operations.some((op) => record(op) && has(op, 'at')) &&
      !has(input, 'expected_revision')
    )
      return problem(
        'revision_required',
        '$.expected_revision',
        allowed,
        'missing_field',
      )
    if (
      input.operations.length > 1 &&
      input.operations.some((op) => record(op) && op.op === 'toc_pages')
    )
      return problem(
        'toc_pages_alone',
        '$.operations',
        ['toc_pages alone'],
        'exclusive',
      )
    const ids = new Set<unknown>()
    let duplicate: PlanProblem | undefined
    for (const [index, op] of input.operations.entries()) {
      const issue = operationProblem(op, index, host)
      if (issue) return issue
      if (record(op)) {
        if (ids.has(op.id) && !duplicate)
          duplicate = {
            ...problem(
              'duplicate_operation',
              `$.operations[${index}].id`,
              ['unique id'],
              'duplicate',
            ),
            index,
            op: String(op.op),
          }
        ids.add(op.id)
      }
    }
    return duplicate
  }
  for (const key of ['select', 'set', 'apply_as'])
    if (!has(input, key)) return missing(key)
  const select = input.select
  const selectors = ['all_body', 'prefix', 'style', 'range']
  if (
    !record(select) ||
    Object.keys(select).length !== 1 ||
    !selectors.some((key) => has(select, key))
  )
    return problem(rule, '$.select', selectors, 'selector_shape')
  if (has(select, 'all_body') && select.all_body !== true)
    return problem(rule, '$.select.all_body', ['true'])
  if (has(select, 'range')) {
    for (const key of ['from', 'to'])
      if (!record(select.range) || !anchorValid(select.range[key]))
        return problem(
          rule,
          '$.select.range.' + key,
          anchorKeys,
          'selector_shape',
        )
  }
  if (!record(input.set) || !Object.keys(input.set).length)
    return problem(rule, '$.set', ['nonempty object'])
  if (input.apply_as !== 'paragraphs' && input.apply_as !== 'style_definition')
    return problem(rule, '$.apply_as', ['paragraphs', 'style_definition'])
  if (input.apply_as === 'style_definition' && !has(select, 'style'))
    return problem('style_definition_selector', '$.select', ['style'])
  if (input.apply_as === 'style_definition' && has(input.set, 'style'))
    return problem(
      'style_definition_style_assignment',
      '$.set.style',
      [],
      'unknown_field',
    )
  if (has(input.set, 'fontLanguage') && !has(input.set, 'fontFamily'))
    return problem(
      'font_language',
      '$.set.fontFamily',
      ['fontFamily'],
      'missing_field',
    )
  for (const key of ['color', 'highlight']) {
    const value = input.set[key]
    if (
      has(input.set, key) &&
      (typeof value !== 'string' || !/^#[0-9a-f]{6}$/i.test(value))
    )
      return problem('color', '$.set.' + key, ['#RRGGBB'])
  }
  return undefined
}
