// Node 24 exposes the original primitive token to the reviver. rawJSON keeps
// an integer numeric on the wire even when it cannot be held in a JS number.
const { rawJSON, isRawJSON } = JSON as JSON & {
  rawJSON: (source: string) => unknown
  isRawJSON: (value: unknown) => boolean
}
export { isRawJSON }

export function parseToolJson(text: string): unknown {
  if (!/\d{16}/.test(text)) return JSON.parse(text)
  return JSON.parse(text, (_key: string, value: unknown, context?: { source?: string }) => {
    if (typeof value === 'number' && !Number.isSafeInteger(value) && context?.source &&
        /^-?\d+$/.test(context.source)) return rawJSON(context.source)
    return value
  })
}
