const MAP_KEYS = new Set(['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas'])
const NODE_KEYS = new Set(['items', 'additionalProperties', 'additionalItems', 'contains', 'not', 'if', 'then', 'else',
  'propertyNames', 'unevaluatedProperties', 'unevaluatedItems', 'contentSchema'])
const LIST_KEYS = new Set(['allOf', 'anyOf', 'oneOf', 'prefixItems'])

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

/**
 * Detects regex syntax rejected by OpenAI's Python `re` / restricted schema
 * validator (lookaround, atomic groups, non-Python named groups, `\p{...}` / `\P{...}`).
 */
export function isUnsupportedOpenAIPattern(pattern: string): boolean {
  let inCharClass = false
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!
    if (c === '\\') {
      const next = pattern[i + 1]
      if (!inCharClass && (next === 'p' || next === 'P') && pattern[i + 2] === '{') return true
      i++
      continue
    }
    if (c === '[') {
      inCharClass = true
      continue
    }
    if (c === ']' && inCharClass) {
      inCharClass = false
      continue
    }
    if (!inCharClass && c === '(' && pattern[i + 1] === '?') {
      const third = pattern[i + 2]
      if (third === '=' || third === '!' || third === '>') return true
      if (third === '<') return true // (?<=, (?<!, or non-Python (?<name>
    }
  }
  return false
}

export interface SanitizeSchemaOptions {
  dropUnsupportedOpenAIPatterns?: boolean
}

/** Visit schema positions only: defaults, enum values and property names are user data. */
export function cleanNullRequired(value: unknown, options: SanitizeSchemaOptions = {}): unknown {
  if (Array.isArray(value)) {
    let changed = false
    const next = value.map(item => {
      const cleaned = cleanNullRequired(item, options)
      if (cleaned !== item) changed = true
      return cleaned
    })
    return changed ? next : value
  }
  const schema = record(value)
  if (!schema) return value

  let changed = false
  let droppedPatternProperty = false
  const entries: Array<[string, unknown]> = []

  for (const [key, child] of Object.entries(schema)) {
    if (key === 'required' && child === null) {
      changed = true
      continue
    }
    if (options.dropUnsupportedOpenAIPatterns && key === 'pattern' && typeof child === 'string' && isUnsupportedOpenAIPattern(child)) {
      changed = true
      continue
    }
    if (key === 'patternProperties' && record(child)) {
      const mapObj = child as Record<string, unknown>
      let mapChanged = false
      const kept: Array<[string, unknown]> = []
      for (const [name, item] of Object.entries(mapObj)) {
        if (options.dropUnsupportedOpenAIPatterns && isUnsupportedOpenAIPattern(name)) {
          mapChanged = true
          droppedPatternProperty = true
          continue
        }
        const cleaned = cleanNullRequired(item, options)
        if (cleaned !== item) mapChanged = true
        kept.push([name, cleaned])
      }
      if (mapChanged) {
        changed = true
        if (kept.length > 0) entries.push([key, Object.fromEntries(kept)])
      } else {
        entries.push([key, child])
      }
      continue
    }
    if (MAP_KEYS.has(key) && record(child)) {
      const mapObj = child as Record<string, unknown>
      let mapChanged = false
      const mapped = Object.entries(mapObj).map(([name, item]) => {
        const cleaned = cleanNullRequired(item, options)
        if (cleaned !== item) mapChanged = true
        return [name, cleaned] as const
      })
      if (mapChanged) {
        changed = true
        entries.push([key, Object.fromEntries(mapped)])
      } else {
        entries.push([key, child])
      }
      continue
    }
    // Draft-07 dependencies can contain either schemas or lists of names.
    if (key === 'dependencies' && record(child)) {
      const mapObj = child as Record<string, unknown>
      let mapChanged = false
      const mapped = Object.entries(mapObj).map(([name, item]) => {
        if (!record(item)) return [name, item] as const
        const cleaned = cleanNullRequired(item, options)
        if (cleaned !== item) mapChanged = true
        return [name, cleaned] as const
      })
      if (mapChanged) {
        changed = true
        entries.push([key, Object.fromEntries(mapped)])
      } else {
        entries.push([key, child])
      }
      continue
    }
    if (NODE_KEYS.has(key) || LIST_KEYS.has(key)) {
      const cleaned = cleanNullRequired(child, options)
      if (cleaned !== child) changed = true
      entries.push([key, cleaned])
      continue
    }
    entries.push([key, child])
  }

  if (!changed) return value
  const out = Object.fromEntries(entries)
  // Reopen additionalProperties:false when dropping a patternProperties entry
  // would otherwise forbid arguments that previously matched that pattern.
  if (droppedPatternProperty && out.additionalProperties === false) {
    delete out.additionalProperties
  }
  return out
}

/** Normalize only tool schemas; leave prompts, tool arguments and gateway passthrough untouched. */
export function sanitizeToolSchemas(
  body: Record<string, unknown>,
  options: SanitizeSchemaOptions = {},
): Record<string, unknown> {
  if (!Array.isArray(body.tools)) return body
  let changed = false
  const tools = body.tools.map(raw => {
    const tool = record(raw)
    if (!tool) return raw
    let toolChanged = false
    let next: Record<string, unknown> | null = null
    const ensureNext = () => (next ??= { ...tool })
    for (const key of ['parameters', 'input_schema']) {
      if (record(tool[key])) {
        const cleaned = cleanNullRequired(tool[key], options)
        if (cleaned !== tool[key]) {
          ensureNext()[key] = cleaned
          toolChanged = true
        }
      }
    }
    const fn = record(tool.function)
    if (fn && record(fn.parameters)) {
      const cleaned = cleanNullRequired(fn.parameters, options)
      if (cleaned !== fn.parameters) {
        ensureNext().function = { ...fn, parameters: cleaned }
        toolChanged = true
      }
    }
    if (toolChanged) {
      changed = true
      return next!
    }
    return raw
  })
  return changed ? { ...body, tools } : body
}

/**
 * Anthropic disallows root unions. Project their object fields into one object;
 * variant-specific required fields become optional. Nested unions stay intact.
 * Cross-property branch correlations cannot be expressed by this projection.
 */
export function anthropicToolSchema(value: unknown): Record<string, unknown> {
  const cleaned = record(cleanNullRequired(value))
  const schema: Record<string, unknown> = cleaned ? { ...cleaned } : { type: 'object', properties: {} }
  const properties: Record<string, unknown> = Object.assign(Object.create(null), record(schema.properties))
  const required = new Set(Array.isArray(schema.required) ? schema.required.filter((name): name is string => typeof name === 'string') : [])
  let changed = false
  for (const keyword of ['allOf', 'anyOf', 'oneOf']) {
    if (!(keyword in schema)) continue
    changed = true
    const branches = Array.isArray(schema[keyword]) ? schema[keyword] as unknown[] : []
    delete schema[keyword]
    const objects = branches.map(branch => {
      const item = record(branch)
      return item && (item.type == null || item.type === 'object') ? anthropicToolSchema(item) : null
    })
    const names = new Set(objects.flatMap(item => Object.keys(record(item?.properties) ?? {})))
    for (const name of names) {
      const variants = objects.flatMap(item => {
        const props = record(item?.properties)
        return props && Object.hasOwn(props, name) ? [props[name]] : []
      })
      const unique = [...new Map(variants.map(item => [JSON.stringify(item), item])).values()]
      const merged = unique.length === 1 ? unique[0] : { [keyword === 'allOf' ? 'allOf' : 'anyOf']: unique }
      properties[name] = Object.hasOwn(properties, name) ? { allOf: [properties[name], merged] } : merged
    }
    const lists = objects.map(item => Array.isArray(item?.required) ? item.required as string[] : [])
    const common = keyword === 'allOf' ? lists.flat() : (lists[0] ?? []).filter(name => lists.every(list => list.includes(name)))
    for (const name of common) required.add(name)
  }
  if (schema.type == null) schema.type = 'object'
  if (changed) {
    schema.properties = properties
    if (required.size) schema.required = [...required]
    else delete schema.required
  }
  return schema
}
