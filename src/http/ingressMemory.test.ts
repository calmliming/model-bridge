import { EventEmitter } from 'node:events'
import { PassThrough, type Transform } from 'node:stream'
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { config } from '../config'
import { ingressMemoryBytes, registerIngressMemory } from './ingressMemory'

async function uploadWithoutParser() {
  const addHook = vi.fn()
  registerIngressMemory({ addHook } as unknown as FastifyInstance)
  const guard = addHook.mock.calls.find(([name]) => name === 'preParsing')![1] as (
    request: FastifyRequest, reply: FastifyReply, payload: PassThrough,
  ) => Promise<Transform>
  const request = { method: 'POST', raw: new EventEmitter() } as unknown as FastifyRequest
  const response = Object.assign(new EventEmitter(), { writableEnded: true })
  const reply = { raw: response } as unknown as FastifyReply
  const input = new PassThrough()
  const stream = await guard(request, reply, input)
  const closed = new Promise<void>(resolve => stream.once('close', resolve))
  const endResponse = () => {
    response.emit('close')
    input.destroy()
  }
  return { input, stream, closed, endResponse }
}

afterEach(() => vi.useRealTimers())

describe('upload timeout and cleanup', () => {
  it('contains an upload timeout with no body parser listening', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { stream, closed, endResponse } = await uploadWithoutParser()
    try {
      await vi.advanceTimersByTimeAsync(config.UPLOAD_TIMEOUT_MS)
      await closed
      expect(stream.errored).toMatchObject({ statusCode: 408, message: 'Upload timed out' })
    } finally { endResponse() }
    expect(ingressMemoryBytes()).toBe(0)
  })

  it('stops timing a finished input and closes the unread stream when the response ends', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { input, stream, closed, endResponse } = await uploadWithoutParser()
    try {
      const finished = new Promise<void>(resolve => stream.once('finish', resolve))
      input.end('fixture')
      await finished
      await vi.advanceTimersByTimeAsync(config.UPLOAD_TIMEOUT_MS)
      expect(stream.errored).toBeNull()
    } finally { endResponse() }
    await closed
    expect(ingressMemoryBytes()).toBe(0)
  })

  it('responds with 408 and accepts a subsequent upload', async () => {
    const app = Fastify()
    registerIngressMemory(app)
    let startParsing!: () => void
    const parserReady = new Promise<void>(resolve => { startParsing = resolve })
    app.addHook('preParsing', (_request, _reply, payload, done) => {
      done(null, payload)
      startParsing()
    })
    const handler = vi.fn(async (request: FastifyRequest) => request.body)
    app.post('/fixture', handler)
    const input = new PassThrough()
    try {
      await app.ready()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const timedOut = app.inject({
        method: 'POST', url: '/fixture', headers: { 'content-type': 'application/json' }, payload: input,
      }).then(response => response)
      await parserReady
      await vi.advanceTimersByTimeAsync(config.UPLOAD_TIMEOUT_MS)
      const response = await timedOut
      expect(response.statusCode).toBe(408)
      expect(response.json()).toMatchObject({ message: 'Upload timed out' })
      expect(handler).not.toHaveBeenCalled()
      expect(ingressMemoryBytes()).toBe(0)

      const next = await app.inject({ method: 'POST', url: '/fixture', payload: { complete: true } })
      expect(next.statusCode).toBe(200)
      expect(next.json()).toEqual({ complete: true })
      expect(ingressMemoryBytes()).toBe(0)
    } finally {
      input.destroy()
      await app.close()
    }
  })
})
