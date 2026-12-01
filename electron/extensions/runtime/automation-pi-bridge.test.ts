import { beforeEach, describe, expect, it, vi } from 'vitest'

// Mock the database layer
const getDbMock = vi.fn(() => ({ db: true }))
const insertConversationMock = vi.fn()

vi.mock('../../db/index.js', () => ({
  getDb: getDbMock,
}))

vi.mock('../../db/repos/conversations.js', () => ({
  insertConversation: insertConversationMock,
}))

// Mock the helper so we can also assert parseModelKey is called when a model is provided
vi.mock('./helpers.js', async () => {
  const actual = await vi.importActual<typeof import('./helpers.js')>('./helpers.js')
  return {
    ...actual,
    parseModelKey: vi.fn(actual.parseModelKey),
  }
})

// Mock path module so we can assert it was required (file is path-free at runtime
// but the import exists for the future). Confirming the import path is sane is
// enough — we don't need to assert runtime path behaviour.
vi.mock('node:path', () => ({ default: { join: (...parts: string[]) => parts.join('/') } }))

type RuntimeManagerMock = {
  start: ReturnType<typeof vi.fn>
  stop: ReturnType<typeof vi.fn>
  sendCommand: ReturnType<typeof vi.fn>
  getSnapshot: ReturnType<typeof vi.fn>
}

function makeRuntimeManager(overrides: Partial<RuntimeManagerMock> = {}): RuntimeManagerMock {
  return {
    start: vi.fn(async () => ({ ok: true as const })),
    stop: vi.fn(async () => undefined),
    sendCommand: vi.fn(async () => ({ success: true as const })),
    getSnapshot: vi.fn(async () => ({ messages: [] as Array<Record<string, unknown>> })),
    ...overrides,
  }
}

describe('createPiInstructionExecutor', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    getDbMock.mockReturnValue({ db: true })
    insertConversationMock.mockReset()
  })

  describe('happy path', () => {
    it('returns ok:true with the latest assistant text content', async () => {
      const { createPiInstructionExecutor } = await import('./automation-pi-bridge.js')
      const runtime = makeRuntimeManager({
        getSnapshot: vi.fn(async () => ({
          messages: [
            { role: 'user', content: [{ type: 'text', text: 'do thing' }] },
            {
              role: 'assistant',
              content: [
                { type: 'text', text: 'first reply' },
                { type: 'text', text: 'final answer' },
              ],
            },
          ],
        })),
      })

      const executor = createPiInstructionExecutor(runtime as never)
      const result = await executor('summarize this', undefined, undefined)

      expect(result).toEqual({ ok: true, result: 'final answer' })
    })

    it('creates a unique ephemeral conversation id with the automation- prefix', async () => {
      const { createPiInstructionExecutor } = await import('./automation-pi-bridge.js')
      const runtime = makeRuntimeManager({
        getSnapshot: vi.fn(async () => ({
          messages: [
            { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
          ],
        })),
      })

      const executor = createPiInstructionExecutor(runtime as never)
      await executor('instruction text')

      expect(insertConversationMock).toHaveBeenCalledTimes(1)
      const call = insertConversationMock.mock.calls[0]
      expect(call).toBeDefined()
      const args = call?.[1] as { id: string; hiddenFromSidebar: boolean; title: string; projectId: string | null }
      expect(args.id).toMatch(/^automation-\d+-[a-z0-9]+$/)
      expect(args.title).toBe('Automation Task')
      expect(args.hiddenFromSidebar).toBe(true)
      expect(args.projectId).toBeNull()
    })

    it('passes a projectId through to the inserted conversation row when provided', async () => {
      const { createPiInstructionExecutor } = await import('./automation-pi-bridge.js')
      const runtime = makeRuntimeManager({
        getSnapshot: vi.fn(async () => ({
          messages: [
            { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
          ],
        })),
      })

      const executor = createPiInstructionExecutor(runtime as never)
      await executor('instruction', undefined, 'project-42')

      const args = insertConversationMock.mock.calls[0]?.[1] as { projectId: string | null }
      expect(args.projectId).toBe('project-42')
    })

    it('starts a Pi session, sends the instruction as a prompt, then returns the assistant message', async () => {
      const { createPiInstructionExecutor } = await import('./automation-pi-bridge.js')
      const runtime = makeRuntimeManager({
        getSnapshot: vi.fn(async () => ({
          messages: [
            { role: 'assistant', content: [{ type: 'text', text: 'reply' }] },
          ],
        })),
      })

      const executor = createPiInstructionExecutor(runtime as never)
      await executor('hello world')

      expect(runtime.start).toHaveBeenCalledTimes(1)
      const conversationId = (runtime.start.mock.calls[0]?.[0] ?? '') as string
      expect(conversationId).toMatch(/^automation-/)

      // Exactly two sendCommand calls (no set_model since modelKey is undefined)
      expect(runtime.sendCommand).toHaveBeenCalledTimes(1)
      expect(runtime.sendCommand).toHaveBeenCalledWith(
        conversationId,
        expect.objectContaining({ type: 'prompt', message: 'hello world' }),
      )
    })

    it('stops the ephemeral Pi session after a successful execution', async () => {
      const { createPiInstructionExecutor } = await import('./automation-pi-bridge.js')
      const runtime = makeRuntimeManager({
        getSnapshot: vi.fn(async () => ({
          messages: [
            { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
          ],
        })),
      })

      const executor = createPiInstructionExecutor(runtime as never)
      await executor('instruction')

      expect(runtime.stop).toHaveBeenCalledTimes(1)
      const conversationId = (runtime.stop.mock.calls[0]?.[0] ?? '') as string
      expect(conversationId).toMatch(/^automation-/)
    })
  })

  describe('model selection', () => {
    it('sends a set_model command before the prompt when a parseable modelKey is provided', async () => {
      const { createPiInstructionExecutor } = await import('./automation-pi-bridge.js')
      const { parseModelKey } = await import('./helpers.js')
      ;(parseModelKey as ReturnType<typeof vi.fn>).mockClear()
      ;(parseModelKey as ReturnType<typeof vi.fn>).mockReturnValue({
        provider: 'openai',
        modelId: 'gpt-4o-mini',
      })

      const runtime = makeRuntimeManager({
        getSnapshot: vi.fn(async () => ({
          messages: [
            { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
          ],
        })),
      })

      const executor = createPiInstructionExecutor(runtime as never)
      await executor('instruction', 'openai/gpt-4o-mini')

      expect(parseModelKey).toHaveBeenCalledWith('openai/gpt-4o-mini')
      // Two sendCommand calls: set_model, then prompt
      expect(runtime.sendCommand).toHaveBeenCalledTimes(2)
      expect(runtime.sendCommand).toHaveBeenNthCalledWith(
        1,
        expect.stringMatching(/^automation-/),
        expect.objectContaining({ type: 'set_model', provider: 'openai', modelId: 'gpt-4o-mini' }),
      )
      expect(runtime.sendCommand).toHaveBeenNthCalledWith(
        2,
        expect.stringMatching(/^automation-/),
        expect.objectContaining({ type: 'prompt', message: 'instruction' }),
      )
    })

    it('skips the set_model command when the modelKey cannot be parsed (no slash)', async () => {
      const { createPiInstructionExecutor } = await import('./automation-pi-bridge.js')
      const { parseModelKey } = await import('./helpers.js')
      ;(parseModelKey as ReturnType<typeof vi.fn>).mockClear()
      ;(parseModelKey as ReturnType<typeof vi.fn>).mockReturnValue(null)

      const runtime = makeRuntimeManager({
        getSnapshot: vi.fn(async () => ({
          messages: [
            { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
          ],
        })),
      })

      const executor = createPiInstructionExecutor(runtime as never)
      await executor('instruction', 'no-slash-here')

      expect(parseModelKey).toHaveBeenCalledWith('no-slash-here')
      // Only the prompt command — no set_model was sent
      expect(runtime.sendCommand).toHaveBeenCalledTimes(1)
      expect(runtime.sendCommand).toHaveBeenCalledWith(
        expect.stringMatching(/^automation-/),
        expect.objectContaining({ type: 'prompt' }),
      )
    })

    it('skips the set_model command when no modelKey is provided', async () => {
      const { createPiInstructionExecutor } = await import('./automation-pi-bridge.js')
      const { parseModelKey } = await import('./helpers.js')
      ;(parseModelKey as ReturnType<typeof vi.fn>).mockClear()

      const runtime = makeRuntimeManager({
        getSnapshot: vi.fn(async () => ({
          messages: [
            { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
          ],
        })),
      })

      const executor = createPiInstructionExecutor(runtime as never)
      await executor('instruction')

      expect(parseModelKey).not.toHaveBeenCalled()
      expect(runtime.sendCommand).toHaveBeenCalledTimes(1)
    })
  })

  describe('start failure', () => {
    it('returns ok:false with the start error message and does not send any commands', async () => {
      const { createPiInstructionExecutor } = await import('./automation-pi-bridge.js')
      const runtime = makeRuntimeManager({
        start: vi.fn(async () => ({
          ok: false as const,
          reason: 'start_failed' as const,
          message: 'Pi init failed',
        })),
      })

      const executor = createPiInstructionExecutor(runtime as never)
      const result = await executor('instruction')

      expect(result).toEqual({ ok: false, error: 'Pi init failed' })
      expect(runtime.sendCommand).not.toHaveBeenCalled()
      expect(runtime.getSnapshot).not.toHaveBeenCalled()
      expect(runtime.stop).not.toHaveBeenCalled()
    })

    it('returns a generic error message when start fails without a message', async () => {
      const { createPiInstructionExecutor } = await import('./automation-pi-bridge.js')
      const runtime = makeRuntimeManager({
        start: vi.fn(async () => ({
          ok: false as const,
          reason: 'conversation_not_found' as const,
          message: '',
        })),
      })

      const executor = createPiInstructionExecutor(runtime as never)
      const result = await executor('instruction')

      expect(result.ok).toBe(false)
      expect((result as { ok: false; error: string }).error).toBe('Failed to initialize Pi session')
    })
  })

  describe('prompt response failure', () => {
    it('returns ok:false with the prompt error message when sendCommand reports failure', async () => {
      const { createPiInstructionExecutor } = await import('./automation-pi-bridge.js')
      const runtime = makeRuntimeManager({
        sendCommand: vi.fn(async () => ({
          success: false as const,
          error: 'provider rejected the request',
        })),
      })

      const executor = createPiInstructionExecutor(runtime as never)
      const result = await executor('instruction')

      expect(result).toEqual({ ok: false, error: 'provider rejected the request' })
      expect(runtime.getSnapshot).not.toHaveBeenCalled()
      expect(runtime.stop).not.toHaveBeenCalled()
    })

    it('returns a generic error when prompt fails without an error string', async () => {
      const { createPiInstructionExecutor } = await import('./automation-pi-bridge.js')
      const runtime = makeRuntimeManager({
        sendCommand: vi.fn(async () => ({ success: false as const, error: undefined })),
      })

      const executor = createPiInstructionExecutor(runtime as never)
      const result = await executor('instruction')

      expect(result.ok).toBe(false)
      expect((result as { ok: false; error: string }).error).toBe('Failed to execute instruction')
    })
  })

  describe('snapshot handling', () => {
    it('returns ok:false when the snapshot has no messages', async () => {
      const { createPiInstructionExecutor } = await import('./automation-pi-bridge.js')
      const runtime = makeRuntimeManager({
        getSnapshot: vi.fn(async () => ({ messages: [] })),
      })

      const executor = createPiInstructionExecutor(runtime as never)
      const result = await executor('instruction')

      expect(result).toEqual({ ok: false, error: 'No response received from AI' })
    })

    it('returns ok:false when the snapshot is missing a messages field', async () => {
      const { createPiInstructionExecutor } = await import('./automation-pi-bridge.js')
      const runtime = makeRuntimeManager({
        getSnapshot: vi.fn(async () => ({})),
      })

      const executor = createPiInstructionExecutor(runtime as never)
      const result = await executor('instruction')

      expect(result).toEqual({ ok: false, error: 'No response received from AI' })
    })

    it('returns the most recent assistant message when multiple are present', async () => {
      const { createPiInstructionExecutor } = await import('./automation-pi-bridge.js')
      const runtime = makeRuntimeManager({
        getSnapshot: vi.fn(async () => ({
          messages: [
            { role: 'assistant', content: [{ type: 'text', text: 'first' }] },
            { role: 'user', content: [{ type: 'text', text: 'follow up' }] },
            { role: 'assistant', content: [{ type: 'text', text: 'second' }] },
          ],
        })),
      })

      const executor = createPiInstructionExecutor(runtime as never)
      const result = await executor('instruction')

      expect(result).toEqual({ ok: true, result: 'second' })
    })

    it('skips assistant messages that have no extractable text part', async () => {
      const { createPiInstructionExecutor } = await import('./automation-pi-bridge.js')
      const runtime = makeRuntimeManager({
        getSnapshot: vi.fn(async () => ({
          messages: [
            { role: 'assistant', content: [{ type: 'tool_use', id: 'x' }] },
            { role: 'user', content: [{ type: 'text', text: 'hi' }] },
            { role: 'assistant', content: [{ type: 'text', text: 'after-tool' }] },
          ],
        })),
      })

      const executor = createPiInstructionExecutor(runtime as never)
      const result = await executor('instruction')

      expect(result).toEqual({ ok: true, result: 'after-tool' })
    })

    it('falls back to a generic message when no assistant text was found', async () => {
      const { createPiInstructionExecutor } = await import('./automation-pi-bridge.js')
      const runtime = makeRuntimeManager({
        getSnapshot: vi.fn(async () => ({
          messages: [
            { role: 'user', content: [{ type: 'text', text: 'hi' }] },
            { role: 'assistant', content: [{ type: 'tool_use', id: 'x' }] },
          ],
        })),
      })

      const executor = createPiInstructionExecutor(runtime as never)
      const result = await executor('instruction')

      expect(result).toEqual({ ok: true, result: 'No result generated' })
    })

    it('skips parts that are not objects or are arrays', async () => {
      const { createPiInstructionExecutor } = await import('./automation-pi-bridge.js')
      const runtime = makeRuntimeManager({
        getSnapshot: vi.fn(async () => ({
          messages: [
            { role: 'assistant', content: ['not-an-object', null, [{ type: 'text', text: 'nested' }]] },
            { role: 'assistant', content: [{ type: 'text', text: 'real' }] },
          ],
        })),
      })

      const executor = createPiInstructionExecutor(runtime as never)
      const result = await executor('instruction')

      expect(result).toEqual({ ok: true, result: 'real' })
    })
  })

  describe('error handling', () => {
    it('returns ok:false with the error message when an exception is thrown', async () => {
      const { createPiInstructionExecutor } = await import('./automation-pi-bridge.js')
      const runtime = makeRuntimeManager({
        start: vi.fn(async () => {
          throw new Error('unexpected boom')
        }),
      })

      const executor = createPiInstructionExecutor(runtime as never)
      const result = await executor('instruction')

      expect(result).toEqual({ ok: false, error: 'unexpected boom' })
    })

    it('coerces non-Error throws to a string', async () => {
      const { createPiInstructionExecutor } = await import('./automation-pi-bridge.js')
      const runtime = makeRuntimeManager({
        start: vi.fn(async () => {
          // eslint-disable-next-line @typescript-eslint/no-throw-literal
          throw 'string thrown'
        }),
      })

      const executor = createPiInstructionExecutor(runtime as never)
      const result = await executor('instruction')

      expect(result).toEqual({ ok: false, error: 'string thrown' })
    })
  })
})
