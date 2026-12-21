import { expandLocalSchemaReferences } from './schema'
import { fetchWithConnectTimeout } from '../../http/upstream'
import { ProviderRequestError } from '../requestError'

const CODE_ASSIST_BASE = 'https://cloudcode-pa.googleapis.com/v1internal'

// JSON Schema fields the Gemini / Code Assist tool API rejects or ignores.
// Clients (e.g. Claude Code, some MCP tools) often emit these, causing 400s.
const UNSUPPORTED_SCHEMA_KEYS = new Set([
  '$schema',
  '$id',
  '$ref',
  '$defs',
  '$comment',
  'definitions',
  'additionalProperties',
  'unevaluatedProperties',
  'patternProperties',
  // The Code Assist schema dialect accepts only a small JSON-Schema subset.
  // Length/cardinality constraints are valid JSON Schema but are rejected by
  // the Gemini compatibility endpoint (the same fields are stripped by the
  // upstream Sub2API compatibility layer).
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'exclusiveMinimum',
  'title',
  'default',
  'examples',
  'nullable',
  'deprecated',
])

// Nested schema containers to recurse into. `properties` and `dependentSchemas`
// hold named sub-schemas; the rest hold a schema or an array of schemas.
const SCHEMA_MAP_KEYS = new Set(['properties', 'dependentSchemas'])
const SCHEMA_LIST_OR_NODE_KEYS = new Set([
  'items',
  'additionalItems',
  'unevaluatedItems',
  'contains',
  'propertyNames',
  'anyOf',
  'allOf',
  'oneOf',
  'prefixItems',
  'not',
  'if',
  'then',
  'else',
  'contentSchema',
])

// Code Assist accepts a subset of Vertex Schema. const, oneOf and prefixItems
// are intermediate keys consumed by the conversions below.
const VERTEX_FIELDS = new Set(['type', 'description', 'format', 'enum', 'required', 'properties',
  'propertyOrdering', 'minimum', 'maximum', 'minProperties', 'maxProperties', 'pattern', 'example',
  'items', 'anyOf', 'ref', 'defs', 'const', 'oneOf', 'prefixItems'])
const VERTEX_FORMATS = new Map([
  ['string', new Set(['email', 'byte', 'date', 'date-time', 'password', 'enum'])],
  ['integer', new Set(['int32', 'int64'])],
  ['number', new Set(['float', 'double'])],
])

/**
 * Gemini enums are string-valued even when the incoming JSON Schema contains
 * scalar numbers/booleans. Keep scalar values losslessly as strings and drop
 * the enum when it contains a compound value that cannot be represented by
 * the Gemini dialect. This avoids an upstream 400 while preserving the
 * useful part of mixed scalar enums.
 */
function normalizeGeminiEnum(value: unknown): unknown[] | null {
  if (!Array.isArray(value)) return null
  const normalized: unknown[] = []
  for (const item of value) {
    if (typeof item === 'string') {
      normalized.push(item)
      continue
    }
    if (item === null || typeof item === 'boolean') {
      normalized.push(String(item))
      continue
    }
    if (typeof item === 'number' && Number.isFinite(item)) {
      normalized.push(String(item))
      continue
    }
    return null
  }
  return normalized
}

/** Recursively strips Gemini-incompatible JSON Schema fields from a tool schema. */
function cleanSchema(value: unknown, vertex: boolean): unknown {
  if (Array.isArray(value)) return value.map(child => cleanSchema(child, vertex))
  if (!value || typeof value !== 'object') return value
  const input = value as Record<string, unknown>
  const out: Record<string, unknown> = {}
  const constraints: string[] = []
  for (const [sourceKey, val] of Object.entries(input)) {
    if (UNSUPPORTED_SCHEMA_KEYS.has(sourceKey)) continue
    if (vertex && (!VERTEX_FIELDS.has(sourceKey) || (sourceKey === 'oneOf' && 'anyOf' in input))) {
      if (!sourceKey.startsWith('$')) constraints.push(`${sourceKey}: ${typeof val === 'string' ? val : JSON.stringify(val)}`)
      continue
    }
    const key = vertex && sourceKey === 'oneOf' ? 'anyOf' : sourceKey
    if (key === 'required' && val === null) continue
    if ((SCHEMA_MAP_KEYS.has(key) || key === 'defs') && val && typeof val === 'object' && !Array.isArray(val)) {
      out[key] = Object.fromEntries(Object.entries(val).map(([name, child]) => [name, cleanSchema(child, vertex)]))
    } else if (key === 'dependencies' && val && typeof val === 'object' && !Array.isArray(val)) {
      const deps: Record<string, unknown> = {}
      for (const [depName, depSchema] of Object.entries(val as Record<string, unknown>)) {
        deps[depName] = depSchema && typeof depSchema === 'object' && !Array.isArray(depSchema)
          ? cleanSchema(depSchema, vertex)
          : depSchema
      }
      out[key] = deps
    } else if (SCHEMA_LIST_OR_NODE_KEYS.has(key)) {
      out[key] = cleanSchema(val, vertex)
    } else {
      // Scalars (type, description, enum, required, format, …) pass through.
      out[key] = val
    }
  }
  // Gemini requires a single scalar type string, not a JSON Schema type array
  // such as ["string", "array"] or ["string", "null"].
  if (Array.isArray(out.type)) {
    const selected = out.type.find(
      (item): item is string => typeof item === 'string' && item.trim() !== '' && item.trim().toLowerCase() !== 'null',
    )
    if (selected) out.type = selected
    else delete out.type
  }
  // Gemini expects homogeneous items, not tuple keywords. Keep every tuple
  // member as an item alternative instead of arbitrarily narrowing to one.
  const tuple = Array.isArray(out.prefixItems) ? out.prefixItems : Array.isArray(out.items) ? out.items : null
  if (tuple) {
    const candidates = [...tuple]
    if (out.prefixItems && out.items && typeof out.items === 'object' && !Array.isArray(out.items)) candidates.push(out.items)
    const schemas = candidates.filter(item => item && typeof item === 'object' && !Array.isArray(item))
    const unique = [...new Map(schemas.map(item => [JSON.stringify(item), item])).values()]
    out.items = unique.length === 1 ? unique[0] : unique.length ? { anyOf: unique } : { type: 'string' }
    delete out.prefixItems
    out.type ??= 'array'
  }
  const hasValidItems =
    !!out.items && typeof out.items === 'object' && !Array.isArray(out.items) && Object.keys(out.items).length > 0
  if (out.type == null && hasValidItems) {
    out.type = 'array'
  }
  if (typeof out.type === 'string' && out.type.toLowerCase() === 'array') {
    if (!hasValidItems) out.items = { type: 'string' }
  } else {
    // Gemini rejects `items` on non-array schemas (e.g. `type: ["string", "array"]` narrowed to string).
    delete out.items
  }
  // Gemini has no `const`, and its enum only constrains strings. A string
  // const becomes a single-value enum; other consts are dropped. With an
  // existing enum both apply, so keep the intersection instead of widening.
  // A disjoint pair keeps the const alone, because an empty enum is rejected.
  if (Object.prototype.hasOwnProperty.call(out, 'const')) {
    const constant = typeof out.const === 'string' ? [out.const] : null
    delete out.const
    if (constant) {
      const existing = Object.prototype.hasOwnProperty.call(out, 'enum') && Array.isArray(out.enum)
        ? out.enum.filter((value): value is string => typeof value === 'string' && value === constant[0])
        : null
      out.enum = existing?.length ? existing : constant
      out.type ??= 'string'
    }
  }
  if (Object.prototype.hasOwnProperty.call(out, 'enum')) {
    const normalized = normalizeGeminiEnum(out.enum)
    if (normalized) out.enum = normalized
    else delete out.enum
  }
  if (vertex && 'format' in out && !(typeof out.type === 'string' && typeof out.format === 'string' &&
      VERTEX_FORMATS.get(out.type.toLowerCase())?.has(out.format))) {
    if (typeof out.format === 'string') constraints.push(`format: ${out.format}`)
    delete out.format
  }
  if (constraints.length) {
    const prefix = typeof out.description === 'string' && out.description ? out.description + ' ' : ''
    out.description = `${prefix}[Constraint: ${constraints.sort().join(', ')}]`
  }
  return out
}

function sanitizeSchema(value: unknown, vertex = true): unknown {
  return cleanSchema(expandLocalSchemaReferences(value), vertex)
}

/**
 * Cleans tool/function-declaration JSON schemas in a Gemini request body so
 * fields the Code Assist backend rejects (e.g. `$schema`, `additionalProperties`)
 * don't 400 the request. Gemini 3.7/3.8/4 generation settings are also
 * normalized when a model is supplied. The original body is not mutated.
 */
export function sanitizeGeminiBody(
  body: Record<string, unknown>,
  model = '',
): Record<string, unknown> {
  let cleaned = body
  if (Array.isArray(body.tools)) {
    const tools = body.tools.map((tool) => {
      if (!tool || typeof tool !== 'object' || Array.isArray(tool)) return tool
      const t = tool as Record<string, unknown>
      const key = Array.isArray(t.functionDeclarations) ? 'functionDeclarations' : 'function_declarations'
      const declarations = t[key]
      if (!Array.isArray(declarations)) return tool
      const functionDeclarations = declarations.map((decl) => {
        if (!decl || typeof decl !== 'object' || Array.isArray(decl)) return decl
        const d = decl as Record<string, unknown>
        const next: Record<string, unknown> = { ...d }
        if (d.parameters && typeof d.parameters === 'object') {
          next.parameters = sanitizeSchema(d.parameters)
        }
        for (const jsonKey of ['parametersJsonSchema', 'parameters_json_schema']) {
          if (d[jsonKey] && typeof d[jsonKey] === 'object') next[jsonKey] = sanitizeSchema(d[jsonKey], false)
        }
        if (d.response && typeof d.response === 'object') {
          next.response = sanitizeSchema(d.response)
        }
        return next
      })
      return { ...t, [key]: functionDeclarations }
    })
    cleaned = { ...body, tools }
  }

  // Gemini 3.7 and 3.8 Flash reject the legacy sampling/candidate fields and
  // the numeric thinking budget; 3.6 and earlier accept them. Omit the fields
  // so older clients use the model's supported default (`thinkingLevel:
  // medium`) instead of receiving a 400. 3.7 shipped with the same breaking
  // change as 3.8, so leaving it out here means every antigravity request with
  // thinking enabled 400s — that path synthesizes a numeric thinkingBudget
  // (antigravity/converter.ts) that only this strip removes.
  const normalizedModel = model.toLowerCase().replace(/^models\//, '')
  const gemini4 = /^gemini-(?:4-(?:argon|carbon|hydrogen|neon|helium)|neon|helium)(?:$|-)/.test(normalizedModel)
  if (gemini4 && (body.cachedContent != null || body.cached_content != null)) {
    const label = normalizedModel.startsWith('gemini-4-carbon')
      ? 'Gemini 4 Carbon'
      : normalizedModel.startsWith('gemini-4-hydrogen')
        ? 'Gemini 4 Hydrogen'
        : /^gemini-(?:4-)?neon(?:$|-)/.test(normalizedModel)
          ? 'Gemini 4 Neon'
          : /^gemini-(?:4-)?helium(?:$|-)/.test(normalizedModel)
            ? 'Gemini Helium'
            : 'Gemini 4 Argon'
    throw new ProviderRequestError('unsupported_explicit_cache', `${label} supports implicit caching only; remove cachedContent and supply the original content.`)
  }
  if (!gemini4 && !/^gemini-3\.[78]-flash/.test(normalizedModel)) return cleaned
  const configKey = cleaned.generationConfig ? 'generationConfig' : 'generation_config'
  const generationConfig = cleaned[configKey]
  if (!generationConfig || typeof generationConfig !== 'object' || Array.isArray(generationConfig)) {
    return cleaned
  }

  const nextConfig = { ...(generationConfig as Record<string, unknown>) }
  let changed = false
  for (const key of ['temperature', 'topP', 'top_p', 'topK', 'top_k', 'candidateCount', 'candidate_count']) {
    if (key in nextConfig) {
      delete nextConfig[key]
      changed = true
    }
  }
  const thinkingKey = nextConfig.thinkingConfig ? 'thinkingConfig' : 'thinking_config'
  const thinkingConfig = nextConfig[thinkingKey]
  if (thinkingConfig && typeof thinkingConfig === 'object' && !Array.isArray(thinkingConfig)) {
    const nextThinking = { ...(thinkingConfig as Record<string, unknown>) }
    const budget = nextThinking.thinkingBudget ?? nextThinking.thinking_budget
    if (gemini4 && nextThinking.thinkingLevel == null && nextThinking.thinking_level == null
      && typeof budget === 'number' && Number.isFinite(budget) && budget >= 0) {
      nextThinking[thinkingKey === 'thinking_config' ? 'thinking_level' : 'thinkingLevel'] = budget <= 1024 ? 'low' : budget <= 8192 ? 'medium' : 'high'
      changed = true
    }
    for (const key of ['thinkingBudget', 'thinking_budget']) {
      if (key in nextThinking) {
        delete nextThinking[key]
        changed = true
      }
    }
    if (changed) nextConfig[thinkingKey] = nextThinking
  }
  return changed ? { ...cleaned, [configKey]: nextConfig } : cleaned
}

/** Builds the cloudcode-pa endpoint URL for a given client-requested action. */
function endpointFor(action: string): string {
  // Map standard Gemini API actions onto cloudcode-pa equivalents.
  // `:streamGenerateContent` needs `?alt=sse` for SSE framing.
  if (action === 'streamGenerateContent') {
    return `${CODE_ASSIST_BASE}:streamGenerateContent?alt=sse`
  }
  return `${CODE_ASSIST_BASE}:${action}`
}

/**
 * cloudcode-pa expects every request wrapped in
 *   { model, project, request: <standard Gemini request> }
 * and returns responses wrapped in `{ response: <standard chunk> }`.
 * We adapt both directions so the client sees the public Gemini API shape.
 */
function wrapRequest(
  model: string,
  project: string,
  body: Record<string, unknown>,
): Record<string, unknown> {
  return { model, project, request: body }
}

export interface GeminiRelayContext {
  model: string
  action: string
  project: string
}

export function relayGemini(
  accessToken: string,
  body: Record<string, unknown>,
  ctx: GeminiRelayContext,
): Promise<Response> {
  const cleaned = sanitizeGeminiBody(body, ctx.model)
  return fetchWithConnectTimeout(endpointFor(ctx.action), {
    method: 'POST',
    headers: {
      authorization: `Bearer ${accessToken}`,
      'content-type': 'application/json',
      accept: ctx.action === 'streamGenerateContent' ? 'text/event-stream' : 'application/json',
    },
    body: JSON.stringify(wrapRequest(ctx.model, ctx.project, cleaned)),
  })
}

/** Unwraps `{response: X}` to `X` for both SSE event payloads and full JSON bodies. */
export function unwrapResponseEnvelope(payload: unknown): unknown {
  if (payload && typeof payload === 'object' && 'response' in payload) {
    return (payload as { response: unknown }).response
  }
  return payload
}
