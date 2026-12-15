/** Host counts one summary text part, a newline, and serialized structured JSON. */
export const EDIT_PLAN_PAGE_LIMIT = 11_000

export function serializedPageLength(
  content: string,
  structured: unknown,
): number {
  if (!content || /[\r\n]/.test(content))
    throw new Error('content must be one nonempty summary line')
  if (
    !structured ||
    typeof structured !== 'object' ||
    Array.isArray(structured)
  )
    throw new Error('structured result must be an object')
  const json = JSON.stringify(structured)
  if (json === undefined) throw new Error('structured result is not JSON')
  return content.length + 1 + json.length
}

export function pageFits(content: string, structured: unknown): boolean {
  return serializedPageLength(content, structured) <= EDIT_PLAN_PAGE_LIMIT
}
