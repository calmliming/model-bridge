import { describe, expect, it } from 'vitest'
import { sanitizeGeminiBody } from './relay'

describe('sanitizeGeminiBody', () => {
  it('converts tuple schemas and null required without mutating the input', () => {
    const parameters = { type: 'object', required: null, properties: {
      modern: { type: 'array', prefixItems: [{ type: 'string' }, { type: 'number' }], items: false },
      legacy: { type: 'array', items: [{ type: 'string' }, { type: 'string' }] },
      missing: { type: 'array' },
      required: { type: 'string' },
    } }
    const body = { tools: [{ functionDeclarations: [{ name: 'tuple', parameters }] }] }
    const before = structuredClone(body)
    const cleaned = (sanitizeGeminiBody(body).tools as typeof body.tools)[0]!.functionDeclarations[0]!.parameters
    expect(cleaned).toEqual({ type: 'object', properties: {
      modern: { type: 'array', items: { anyOf: [{ type: 'string' }, { type: 'number' }] } },
      legacy: { type: 'array', items: { type: 'string' } },
      missing: { type: 'array', items: { type: 'string' } },
      required: { type: 'string' },
    } })
    expect(body).toEqual(before)
  })

  it('retains both tuple prefixes and the explicit trailing item schema', () => {
    const body = { tools: [{ functionDeclarations: [{ name: 'tuple', parameters: {
      type: 'array', prefixItems: [{ type: 'number' }], items: { type: 'string' },
    } }] }] }
    expect((sanitizeGeminiBody(body).tools as typeof body.tools)[0]!.functionDeclarations[0]!.parameters).toEqual({
      type: 'array', items: { anyOf: [{ type: 'number' }, { type: 'string' }] },
    })
  })
  it('strips unsupported JSON Schema fields from function declaration parameters', () => {
    const body = {
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      tools: [
        {
          functionDeclarations: [
            {
              name: 'get_weather',
              description: 'Look up weather',
              parameters: {
                $schema: 'https://json-schema.org/draft/2020-12/schema',
                $id: 'weather',
                additionalProperties: false,
                title: 'WeatherArgs',
                type: 'object',
                properties: {
                  city: { type: 'string', description: 'City name', default: 'NYC', examples: ['LA'] },
                  unit: { type: 'string', enum: ['c', 'f'], nullable: true },
                },
                required: ['city'],
              },
            },
          ],
        },
      ],
    }
    const cleaned = sanitizeGeminiBody(body)
    const params = (cleaned.tools as any)[0].functionDeclarations[0].parameters
    expect(params).toEqual({
      type: 'object',
      properties: {
        city: { type: 'string', description: 'City name' },
        unit: { type: 'string', enum: ['c', 'f'] },
      },
      required: ['city'],
    })
  })

  it('recurses into nested objects and array items', () => {
    const body = {
      tools: [
        {
          functionDeclarations: [
            {
              name: 'nested',
              parameters: {
                type: 'object',
                additionalProperties: true,
                properties: {
                  filters: {
                    type: 'array',
                    title: 'Filters',
                    items: {
                      type: 'object',
                      $defs: {},
                      properties: {
                        field: { type: 'string', default: 'x' },
                        ranges: {
                          type: 'array',
                          items: { type: 'number', nullable: true },
                        },
                      },
                    },
                  },
                },
              },
            },
          ],
        },
      ],
    }
    const params = (sanitizeGeminiBody(body).tools as any)[0].functionDeclarations[0].parameters
    expect(params).toEqual({
      type: 'object',
      properties: {
        filters: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              field: { type: 'string' },
              ranges: { type: 'array', items: { type: 'number' } },
            },
          },
        },
      },
    })
  })

  it('cleans schemas inside anyOf/oneOf branches', () => {
    const body = {
      tools: [
        {
          functionDeclarations: [
            {
              name: 'union',
              parameters: {
                type: 'object',
                properties: {
                  value: {
                    anyOf: [
                      { type: 'string', title: 'asString' },
                      { type: 'number', default: 0 },
                    ],
                  },
                },
              },
            },
          ],
        },
      ],
    }
    const params = (sanitizeGeminiBody(body).tools as any)[0].functionDeclarations[0].parameters
    expect(params.properties.value.anyOf).toEqual([{ type: 'string' }, { type: 'number' }])
  })

  it('drops unsupported constraint fields and normalizes scalar enums', () => {
    const body = {
      tools: [{
        functionDeclarations: [{
          name: 'configure',
          parameters: {
            type: 'object',
            properties: {
              mode: {
                type: 'string',
                minLength: 1,
                maxLength: 12,
                deprecated: true,
                enum: ['safe', false, 1, null],
              },
              count: {
                type: 'array',
                minItems: 1,
                maxItems: 3,
                items: { type: 'number', exclusiveMinimum: 0 },
              },
            },
          },
        }],
      }],
    }

    const params = (sanitizeGeminiBody(body).tools as any)[0].functionDeclarations[0].parameters
    expect(params).toEqual({
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['safe', 'false', '1', 'null'] },
        count: { type: 'array', items: { type: 'number' } },
      },
    })
  })

  it('drops an enum containing compound values instead of sending an invalid schema', () => {
    const body = {
      tools: [{
        functionDeclarations: [{
          name: 'invalid_enum',
          parameters: { type: 'string', enum: ['ok', { nested: true }] },
        }],
      }],
    }

    const params = (sanitizeGeminiBody(body).tools as any)[0].functionDeclarations[0].parameters
    expect(params).toEqual({ type: 'string' })
  })

  it('turns const into a single-value enum that keeps the constraint', () => {
    const parameters = { type: 'object', properties: {
      kind: { const: 'search' },
      mode: { type: 'string', enum: ['fast', 'safe'], const: 'safe' },
      disjoint: { type: 'string', enum: ['a'], const: 'b' },
      level: { type: 'integer', const: 3 },
      shape: { const: { nested: true }, description: 'compound' },
      const: { type: 'string' },
    }, required: ['kind'] }
    const body = { tools: [{ functionDeclarations: [{ name: 'pick', parameters }] }] }
    const params = (sanitizeGeminiBody(body).tools as any)[0].functionDeclarations[0].parameters
    expect(params.properties).toEqual({
      kind: { type: 'string', enum: ['search'] },
      mode: { type: 'string', enum: ['safe'] },
      disjoint: { type: 'string', enum: ['b'] },
      level: { type: 'integer' },
      shape: { description: 'compound' },
      const: { type: 'string' },
    })
    expect(parameters.properties.kind).toEqual({ const: 'search' })
  })

  it('keeps unsupported conditional constraints as hints on Vertex parameters', () => {
    const parameters = {
      type: 'object',
      dependentSchemas: {
        mode: { type: 'object', additionalProperties: false, properties: { sub: { const: 'x', examples: ['x'] } } },
      },
      dependencies: {
        a: ['b'],
        c: { type: 'object', additionalProperties: false, properties: { flag: { const: 'on' } } },
      },
      if: { properties: { kind: { const: 'v1', deprecated: true } } },
      then: { properties: { target: { type: 'string', minLength: 1 } } },
      else: { properties: { fallback: { const: 'none' } } },
      propertyNames: { type: 'string', maxLength: 32 },
      contains: { type: 'string', const: 'needle' },
    }
    const body = { tools: [{ functionDeclarations: [{ name: 'complex', parameters }] }] }
    const params = (sanitizeGeminiBody(body).tools as any)[0].functionDeclarations[0].parameters
    expect(Object.keys(params).sort()).toEqual(['description', 'type'])
    for (const [key, value] of Object.entries(parameters)) {
      if (key !== 'type') expect(params.description).toContain(`${key}: ${JSON.stringify(value)}`)
    }
  })

  it('returns the body unchanged when there are no tools', () => {
    const body = { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }
    expect(sanitizeGeminiBody(body)).toBe(body)
  })

  it('keeps named properties and supported formats while converting Vertex unions', () => {
    const parameters = { type: 'object', properties: {
      propertyNames: { type: 'string', format: 'date' }, definitions: { type: 'integer', format: 'int64' },
      id: { type: 'string', format: 'uuid', description: 'ID.' },
      variant: { oneOf: [{ type: 'string' }, { type: 'integer' }] },
    }, propertyNames: { type: 'string' } }
    const declarations = [{ name: 'lookup', parameters, parametersJsonSchema: parameters }]
    const result = sanitizeGeminiBody({ tools: [{ function_declarations: declarations }] })
    const decl = (result.tools as Array<{ function_declarations: typeof declarations }>)[0]!.function_declarations[0]!
    expect(decl.parameters).toMatchObject({ properties: {
      propertyNames: { type: 'string', format: 'date' }, definitions: { type: 'integer', format: 'int64' },
      id: { type: 'string', description: 'ID. [Constraint: format: uuid]' },
      variant: { anyOf: [{ type: 'string' }, { type: 'integer' }] },
    } })
    expect(decl.parameters).not.toHaveProperty('propertyNames')
    expect(decl.parameters.properties.id).not.toHaveProperty('format')
    expect(decl.parametersJsonSchema.properties.id.format).toBe('uuid')
  })

  it('does not mutate the original body', () => {
    const params = { type: 'object', additionalProperties: false, properties: {} }
    const body = { tools: [{ functionDeclarations: [{ name: 'f', parameters: params }] }] }
    sanitizeGeminiBody(body)
    expect(params.additionalProperties).toBe(false) // original untouched
  })

  it('leaves tools without functionDeclarations alone', () => {
    const body = { tools: [{ googleSearch: {} }] }
    expect(sanitizeGeminiBody(body)).toEqual({ tools: [{ googleSearch: {} }] })
  })

  it('removes Gemini 3.8-incompatible generation settings', () => {
    const generationConfig = {
      temperature: 0.2,
      topP: 0.9,
      topK: 20,
      candidateCount: 2,
      maxOutputTokens: 8192,
      thinkingConfig: { thinkingBudget: 4096, thinkingLevel: 'high' },
    }
    const body = { contents: [{ role: 'user', parts: [{ text: 'hi' }] }], generationConfig }

    expect(sanitizeGeminiBody(body, 'gemini-3.8-flash')).toEqual({
      contents: body.contents,
      generationConfig: {
        maxOutputTokens: 8192,
        thinkingConfig: { thinkingLevel: 'high' },
      },
    })
    expect(generationConfig).toHaveProperty('temperature', 0.2)
    expect(generationConfig.thinkingConfig).toHaveProperty('thinkingBudget', 4096)
  })

  it('strips the same settings on Gemini 3.7 Flash, which shipped the same breaking change', () => {
    const body = {
      generationConfig: {
        temperature: 0.2,
        topP: 0.9,
        topK: 20,
        candidateCount: 2,
        maxOutputTokens: 8192,
        thinkingConfig: { thinkingBudget: 4096, thinkingLevel: 'high' },
      },
    }
    // The antigravity path synthesizes a numeric thinkingBudget, so a miss here
    // 400s every request that enables thinking rather than a rare edge case.
    expect(sanitizeGeminiBody(body, 'gemini-3.7-flash')).toEqual({
      generationConfig: {
        maxOutputTokens: 8192,
        thinkingConfig: { thinkingLevel: 'high' },
      },
    })
    expect(sanitizeGeminiBody({ ...body, generationConfig: { ...body.generationConfig } }, 'models/gemini-3.7-flash')).toEqual({
      generationConfig: {
        maxOutputTokens: 8192,
        thinkingConfig: { thinkingLevel: 'high' },
      },
    })
  })

  it('keeps legacy generation settings on older Gemini models', () => {
    const body = { generationConfig: { temperature: 0.2, thinkingConfig: { thinkingBudget: 1024 } } }
    expect(sanitizeGeminiBody(body, 'gemini-3.6-flash')).toBe(body)
    expect(sanitizeGeminiBody(body, 'gemini-3.5-flash')).toBe(body)
  })

  it('normalizes array type declarations and strips items from non-array schemas', () => {
    const body = {
      tools: [{
        functionDeclarations: [{
          name: 'search',
          parameters: {
            type: 'object',
            properties: {
              query: { type: ['string', 'array'], items: { type: 'string' } },
              nullableTags: { type: ['null', 'array'] },
              impliedList: { items: { type: 'number' } },
              badStringItems: { type: 'string', items: { type: 'string' } },
            },
          },
        }],
      }],
    }
    const params = (sanitizeGeminiBody(body).tools as any)[0].functionDeclarations[0].parameters
    expect(params).toEqual({
      type: 'object',
      properties: {
        query: { type: 'string' },
        nullableTags: { type: 'array', items: { type: 'string' } },
        impliedList: { type: 'array', items: { type: 'number' } },
        badStringItems: { type: 'string' },
      },
    })
  })
})
