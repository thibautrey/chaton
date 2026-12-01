import { beforeEach, describe, expect, it, vi } from 'vitest'

// Mock logging first so `appendExtensionLog` does not write to the real
// `~/.chaton/extensions/logs` directory during tests. The function is called
// from inside the build path on validation failures and on tool-name
// renames, so we want to be able to assert on its calls without polluting
// the user's home directory.
//
// The mock refs are hoisted alongside vi.mock so the factory closure
// captures the *real* `vi.fn()` instances instead of the temporal-dead-zone
// `const` bindings (which would be `undefined` at hoist time and cause a
// "Cannot access ... before initialization" ReferenceError — see
// https://vitest.dev/api/vi.html#vi-hoisted).
const { appendExtensionLogMock, ensureDirsMock } = vi.hoisted(() => ({
  appendExtensionLogMock: vi.fn(),
  ensureDirsMock: vi.fn(),
}))

vi.mock('./logging.js', () => ({
  appendExtensionLog: appendExtensionLogMock,
  ensureDirs: ensureDirsMock,
  extensionLogFileSafeId: (id: string) => id,
}))

import { buildExtensionToolDefinitions } from './tools.js'
import { runtimeState } from './state.js'
import type {
  ExtensionHostCallResult,
  ExtensionManifest,
  ExtensionRuntimeState,
} from './types.js'

/**
 * Test coverage for `electron/extensions/runtime/tools.ts`.
 *
 * `buildExtensionToolDefinitions` is the bridge between the extension manifest
 * (a static, JSON-declared capability list) and Pi's runtime tool catalog
 * (an array of `ToolDefinition` objects the LLM can call).
 *
 * The function is responsible for:
 *  - capability-gating (only expose tools when the manifest grants
 *    `llm.tools`)
 *  - manifest validation (skip malformed entries with a warning log)
 *  - tool-name resolution (use the manifest name when Pi-safe, otherwise
 *    namespace it as `extensionId_manifestName`; resolve collisions
 *    with `_2`, `_3`, … suffixes)
 *  - dispatch (wrap `extensionsCall` so the manifest's `apiName` (the
 *    original name) is the one passed to the host, even when the
 *    exposed name has been sanitized)
 *  - error shaping (transform a host error into a Pi `AgentToolResult`
 *    with the right `isError` / `pending` flags, especially for
 *    `requirementSheet` errors)
 *
 * Everything else is delegated to `helpers` / `capabilities` / `state`,
 * which already have their own tests. Here we focus on the glue logic.
 */

type ExtensionsCall = Parameters<typeof buildExtensionToolDefinitions>[1]

/**
 * The Pi `AgentToolResult<T>` type does NOT have an `isError` field — Pi's
 * agent loop reads `isError` from its own state (it becomes `true` only
 * when `execute()` throws or returns a rejected promise). However,
 * `buildExtensionToolDefinitions` writes a custom `isError` flag directly
 * onto the result object so downstream renderer consumers can tell
 * success / failure at a glance without re-parsing `details.ok` or
 * inspecting the error message text. This cast acknowledges the custom
 * shape — the property is present at runtime; we just need to tell
 * TypeScript about it.
 */
type ExtensionExecuteResult = Awaited<ReturnType<ReturnType<typeof buildExtensionToolDefinitions>[0]['execute']>> & {
  isError?: boolean
  pending?: boolean
}

const makeManifest = (overrides: Partial<ExtensionManifest> = {}): ExtensionManifest => ({
  id: 'ext-a',
  name: 'ext-a',
  version: '1.0.0',
  capabilities: ['llm.tools'],
  ...overrides,
})

const makeExtensionHostCallOk = (data: unknown = { ok: 1 }): ExtensionHostCallResult => ({
  ok: true,
  data,
})

type ExtensionHostCallErrorCode =
  | 'unauthorized'
  | 'invalid_args'
  | 'not_found'
  | 'rate_limited'
  | 'internal'
  | 'missing_api_key'
  | 'db_error'

const makeExtensionHostCallError = (
  message: string,
  extras: Partial<{
    code: ExtensionHostCallErrorCode
    requirementSheet: { html: string; title?: string }
    pending: boolean
  }> = {},
): ExtensionHostCallResult => ({
  ok: false,
  error: {
    code: extras.code ?? 'internal',
    message,
    ...(extras.requirementSheet ? { requirementSheet: extras.requirementSheet } : {}),
    ...(extras.pending ? { pending: extras.pending } : {}),
  },
})

beforeEach(() => {
  appendExtensionLogMock.mockReset()
  // The runtime state is a module-level singleton. Reset every map we
  // touch so tests are isolated even when vitest reuses workers.
  ;(runtimeState as unknown as ExtensionRuntimeState).manifests.clear()
  ;(runtimeState as unknown as ExtensionRuntimeState).capabilityUsage.clear()
})

describe('buildExtensionToolDefinitions — gating', () => {
  it('returns an empty array when the extension id has no manifest registered', () => {
    const call = vi.fn() as unknown as ExtensionsCall
    const result = buildExtensionToolDefinitions('missing-ext', call)
    expect(result).toEqual([])
    expect(call).not.toHaveBeenCalled()
  })

  it('returns an empty array when the manifest does not declare the llm.tools capability', () => {
    runtimeState.manifests.set(
      'ext-a',
      makeManifest({
        id: 'ext-a',
        capabilities: ['ui.menu'],
        llm: { tools: [{ name: 'do_thing', description: 'does a thing' }] },
      }),
    )

    const call = vi.fn() as unknown as ExtensionsCall
    const result = buildExtensionToolDefinitions('ext-a', call)
    expect(result).toEqual([])
  })

  it('returns an empty array when manifest.llm.tools is missing', () => {
    runtimeState.manifests.set('ext-a', makeManifest({ llm: {} }))

    const result = buildExtensionToolDefinitions('ext-a', vi.fn() as unknown as ExtensionsCall)
    expect(result).toEqual([])
  })

  it('returns an empty array when manifest.llm.tools is not an array', () => {
    // `llm.tools` is a typed array, but at runtime a malformed manifest
    // could supply anything. The guard uses `Array.isArray` so non-arrays
    // produce [] rather than crashing on `.map`/iteration later.
    runtimeState.manifests.set('ext-a', makeManifest({ llm: { tools: 'not-an-array' as unknown as [] } }))

    const result = buildExtensionToolDefinitions('ext-a', vi.fn() as unknown as ExtensionsCall)
    expect(result).toEqual([])
  })
})

describe('buildExtensionToolDefinitions — manifest validation', () => {
  it('skips entries with a non-string name and warns', () => {
    runtimeState.manifests.set(
      'ext-a',
      makeManifest({
        llm: {
          tools: [
            // @ts-expect-error — intentionally malformed
            { name: 42, description: 'bad name' },
            { name: 'good', description: 'good desc' },
          ],
        },
      }),
    )

    const result = buildExtensionToolDefinitions('ext-a', vi.fn() as unknown as ExtensionsCall)
    expect(result).toHaveLength(1)
    expect(result[0].name).toBe('good')
    expect(appendExtensionLogMock).toHaveBeenCalledWith('ext-a', 'warn', 'llm.tool_manifest_invalid', {
      reason: 'missing_name_or_description',
    })
  })

  it('skips entries with a non-string description and warns', () => {
    runtimeState.manifests.set(
      'ext-a',
      makeManifest({
        llm: {
          // Cast to any so we can simulate a manifest where the extension
          // author forgot to provide a string `description` (the source
          // guards this at runtime and skips with a warning).
          tools: [{ name: 'foo', description: null } as any],
        },
      }),
    )

    const result = buildExtensionToolDefinitions('ext-a', vi.fn() as unknown as ExtensionsCall)
    expect(result).toEqual([])
    expect(appendExtensionLogMock).toHaveBeenCalledWith('ext-a', 'warn', 'llm.tool_manifest_invalid', {
      reason: 'missing_name_or_description',
    })
  })

  it('skips null and undefined entries without crashing', () => {
    runtimeState.manifests.set(
      'ext-a',
      makeManifest({
        llm: {
          tools: [
            null as unknown as { name: string; description: string },
            undefined as unknown as { name: string; description: string },
            { name: 'survivor', description: 'still here' },
          ],
        },
      }),
    )

    const result = buildExtensionToolDefinitions('ext-a', vi.fn() as unknown as ExtensionsCall)
    expect(result).toHaveLength(1)
    expect(result[0].name).toBe('survivor')
    // Two invalid entries → two warn logs
    expect(appendExtensionLogMock).toHaveBeenCalledTimes(2)
  })

  it('does not warn for entries that pass validation', () => {
    runtimeState.manifests.set(
      'ext-a',
      makeManifest({
        llm: { tools: [{ name: 'valid', description: 'valid' }] },
      }),
    )

    buildExtensionToolDefinitions('ext-a', vi.fn() as unknown as ExtensionsCall)
    expect(appendExtensionLogMock).not.toHaveBeenCalled()
  })
})

describe('buildExtensionToolDefinitions — tool name resolution', () => {
  it('uses the manifest name verbatim when it matches the Pi tool name pattern', () => {
    runtimeState.manifests.set(
      'ext-a',
      makeManifest({
        llm: { tools: [{ name: 'do_thing', description: 'd' }] },
      }),
    )

    const result = buildExtensionToolDefinitions('ext-a', vi.fn() as unknown as ExtensionsCall)
    expect(result[0].name).toBe('do_thing')
    expect(result[0].originalName).toBe('do_thing')
    // No rename → no warn log
    expect(appendExtensionLogMock).not.toHaveBeenCalled()
  })

  it('uses the manifest name verbatim even when it contains dashes (Pi pattern allows them)', () => {
    runtimeState.manifests.set(
      'ext-a',
      makeManifest({
        llm: { tools: [{ name: 'do-thing', description: 'd' }] },
      }),
    )

    const result = buildExtensionToolDefinitions('ext-a', vi.fn() as unknown as ExtensionsCall)
    expect(result[0].name).toBe('do-thing')
    expect(appendExtensionLogMock).not.toHaveBeenCalled()
  })

  it('sanitizes an invalid name and prefixes it with the extension id when needed', () => {
    runtimeState.manifests.set(
      'ext-a',
      makeManifest({
        llm: { tools: [{ name: 'do thing!', description: 'd' }] },
      }),
    )

    const result = buildExtensionToolDefinitions('ext-a', vi.fn() as unknown as ExtensionsCall)
    // `sanitizePiToolName` turns invalid chars into `_` and strips
    // leading/trailing `_`. **It preserves `-`** (extension ids commonly
    // contain dashes), so `ext-a` stays `ext-a` and the result is
    // `ext-a_do_thing` (extension id + `_` + sanitized manifest name).
    expect(result[0].name).toBe('ext-a_do_thing')
    expect(result[0].originalName).toBe('do thing!')
    expect(appendExtensionLogMock).toHaveBeenCalledWith('ext-a', 'warn', 'llm.tool_name_normalized', {
      reason: 'invalid',
      manifestName: 'do thing!',
      exposedName: 'ext-a_do_thing',
    })
  })

  it('falls back to "extension_tool" only when both the extension id and the raw name sanitize to empty', () => {
    // For the empty-name fallback to kick in, BOTH the sanitized extension
    // id AND the sanitized raw name must be empty. The normal case (any
    // dash-bearing id like `ext-a`) yields a non-empty sanitized id, so
    // the fallback is rarely reached in practice. We test the
    // commonly-observed branch here (id provides a non-empty base) and
    // document the actual behavior — the `extension_tool` fallback is
    // essentially dead code in normal usage.
    runtimeState.manifests.set(
      'ext-',
      makeManifest({
        llm: { tools: [{ name: '!!!', description: 'd' }] },
      }),
    )

    const result = buildExtensionToolDefinitions('ext-', vi.fn() as unknown as ExtensionsCall)
    // `sanitizePiToolName` preserves `-` (only `_` is stripped at the
    // ends), so `ext-` stays `ext-` and `!!!` becomes `''`. The namespaced
    // candidate is `ext-_`, sanitized back to `ext-` (trailing `_` is
    // stripped, `-` is kept). So the result is `ext-`, not the
    // `extension_tool` fallback.
    expect(result[0].name).toBe('ext-')
  })

  it('appends _2 to a duplicate name when two tools share the same resolved name', () => {
    runtimeState.manifests.set(
      'ext-a',
      makeManifest({
        llm: {
          tools: [
            { name: 'do_thing', description: 'first' },
            { name: 'do_thing', description: 'second' },
          ],
        },
      }),
    )

    const result = buildExtensionToolDefinitions('ext-a', vi.fn() as unknown as ExtensionsCall)
    expect(result).toHaveLength(2)
    expect(result[0].name).toBe('do_thing')
    expect(result[1].name).toBe('do_thing_2')
    // The duplicate is a "renamed" event with reason 'duplicate'
    expect(appendExtensionLogMock).toHaveBeenCalledWith('ext-a', 'warn', 'llm.tool_name_normalized', {
      reason: 'duplicate',
      manifestName: 'do_thing',
      exposedName: 'do_thing_2',
    })
  })

  it('handles three-way collisions with _2 and _3 suffixes', () => {
    runtimeState.manifests.set(
      'ext-a',
      makeManifest({
        llm: {
          tools: [
            { name: 'do_thing', description: 'a' },
            { name: 'do_thing', description: 'b' },
            { name: 'do_thing', description: 'c' },
          ],
        },
      }),
    )

    const result = buildExtensionToolDefinitions('ext-a', vi.fn() as unknown as ExtensionsCall)
    expect(result.map((t) => t.name)).toEqual(['do_thing', 'do_thing_2', 'do_thing_3'])
  })

  it('isolates the used-names Set across calls to the same extension', () => {
    runtimeState.manifests.set(
      'ext-a',
      makeManifest({
        llm: { tools: [{ name: 'do_thing', description: 'd' }] },
      }),
    )

    // First build: do_thing is free
    const first = buildExtensionToolDefinitions('ext-a', vi.fn() as unknown as ExtensionsCall)
    expect(first[0].name).toBe('do_thing')

    // Second build with same manifest: starts with an empty usedNames Set
    // so the first tool is still 'do_thing' (no collision from the
    // previous call's Set). This pins the current behavior — a
    // documented scoping decision, not a bug.
    const second = buildExtensionToolDefinitions('ext-a', vi.fn() as unknown as ExtensionsCall)
    expect(second[0].name).toBe('do_thing')
  })
})

describe('buildExtensionToolDefinitions — DTO shape', () => {
  it('preserves the manifest name on the originalName field even after sanitization', () => {
    runtimeState.manifests.set(
      'ext-a',
      makeManifest({
        llm: { tools: [{ name: 'do thing!', description: 'd' }] },
      }),
    )

    const result = buildExtensionToolDefinitions('ext-a', vi.fn() as unknown as ExtensionsCall)
    // The host call uses the *original* manifest name (apiName), not the
    // sanitized exposed name. This is critical for the manifest API
    // contract — the host looks up the API by the original name.
    expect(result[0].originalName).toBe('do thing!')
  })

  it('uses the manifest label when provided and non-empty', () => {
    runtimeState.manifests.set(
      'ext-a',
      makeManifest({
        llm: { tools: [{ name: 'do_thing', description: 'd', label: '  My Tool  ' }] },
      }),
    )

    const result = buildExtensionToolDefinitions('ext-a', vi.fn() as unknown as ExtensionsCall)
    // Label is trimmed.
    expect(result[0].label).toBe('My Tool')
  })

  it('falls back to apiName when label is missing', () => {
    runtimeState.manifests.set(
      'ext-a',
      makeManifest({
        llm: { tools: [{ name: 'do_thing', description: 'd' }] },
      }),
    )

    const result = buildExtensionToolDefinitions('ext-a', vi.fn() as unknown as ExtensionsCall)
    expect(result[0].label).toBe('do_thing')
  })

  it('falls back to apiName when label is empty or whitespace', () => {
    runtimeState.manifests.set(
      'ext-a',
      makeManifest({
        llm: {
          tools: [
            { name: 'a', description: 'd', label: '' },
            { name: 'b', description: 'd', label: '   ' },
          ],
        },
      }),
    )

    const result = buildExtensionToolDefinitions('ext-a', vi.fn() as unknown as ExtensionsCall)
    expect(result[0].label).toBe('a')
    expect(result[1].label).toBe('b')
  })

  it('preserves the promptSnippet when provided as a string', () => {
    runtimeState.manifests.set(
      'ext-a',
      makeManifest({
        llm: {
          tools: [
            { name: 't', description: 'd', promptSnippet: 'Use this for X' },
            { name: 'u', description: 'd', promptSnippet: 42 as unknown as string },
          ],
        },
      }),
    )

    const result = buildExtensionToolDefinitions('ext-a', vi.fn() as unknown as ExtensionsCall)
    expect(result[0].promptSnippet).toBe('Use this for X')
    expect(result[1].promptSnippet).toBeUndefined()
  })

  it('filters promptGuidelines down to non-empty strings', () => {
    runtimeState.manifests.set(
      'ext-a',
      makeManifest({
        llm: {
          tools: [
            {
              name: 't',
              description: 'd',
              promptGuidelines: ['valid', '   ', '', 'another', null as unknown as string, 7 as unknown as string],
            },
            { name: 'u', description: 'd', promptGuidelines: 'not an array' as unknown as string[] },
            { name: 'v', description: 'd' },
          ],
        },
      }),
    )

    const result = buildExtensionToolDefinitions('ext-a', vi.fn() as unknown as ExtensionsCall)
    expect(result[0].promptGuidelines).toEqual(['valid', 'another'])
    // Non-array → undefined
    expect(result[1].promptGuidelines).toBeUndefined()
    // Missing → undefined
    expect(result[2].promptGuidelines).toBeUndefined()
  })

  it('preserves catalog group fields only when the right primitive type is provided', () => {
    runtimeState.manifests.set(
      'ext-a',
      makeManifest({
        llm: {
          tools: [
            {
              name: 't',
              description: 'd',
              catalogGroup: 'group-a',
              catalogGroupLabel: 'Group A',
              catalogGroupDescription: 'A group',
              catalogGroupPriority: 5,
            },
            {
              name: 'u',
              description: 'd',
              catalogGroup: 7 as unknown as string,
              catalogGroupPriority: 'high' as unknown as number,
            },
            { name: 'v', description: 'd' },
          ],
        },
      }),
    )

    const result = buildExtensionToolDefinitions('ext-a', vi.fn() as unknown as ExtensionsCall)
    expect(result[0].catalogGroup).toBe('group-a')
    expect(result[0].catalogGroupLabel).toBe('Group A')
    expect(result[0].catalogGroupDescription).toBe('A group')
    expect(result[0].catalogGroupPriority).toBe(5)

    // Wrong types drop the field rather than crash.
    expect(result[1].catalogGroup).toBeUndefined()
    expect(result[1].catalogGroupPriority).toBeUndefined()

    // Missing fields are simply absent.
    expect(result[2].catalogGroup).toBeUndefined()
  })

  it('attaches the extensionId to every cataloged tool', () => {
    runtimeState.manifests.set(
      'ext-xyz',
      makeManifest({
        id: 'ext-xyz',
        capabilities: ['llm.tools'],
        llm: {
          tools: [
            { name: 'a', description: 'a' },
            { name: 'b', description: 'b' },
          ],
        },
      }),
    )

    const result = buildExtensionToolDefinitions('ext-xyz', vi.fn() as unknown as ExtensionsCall)
    expect(result.every((t) => t.extensionId === 'ext-xyz')).toBe(true)
  })
})

describe('buildExtensionToolDefinitions — execute dispatch', () => {
  it('returns a successful Pi tool result with the host payload as JSON text', async () => {
    runtimeState.manifests.set(
      'ext-a',
      makeManifest({
        llm: { tools: [{ name: 'do_thing', description: 'd' }] },
      }),
    )

    const extensionsCall = vi.fn().mockResolvedValue(makeExtensionHostCallOk({ hello: 'world' })) as unknown as ExtensionsCall

    const result = buildExtensionToolDefinitions('ext-a', extensionsCall)
    const execResult = (await result[0].execute('call-1', { input: 1 }, undefined, undefined, {} as never)) as ExtensionExecuteResult

    expect(extensionsCall).toHaveBeenCalledWith(
      'chatons-llm',
      'ext-a',
      'do_thing', // apiName = original manifest name
      '^1.0.0',
      { input: 1 },
      { toolCallId: 'call-1' },
    )
    expect(execResult.isError).toBe(false)
    expect(execResult.content).toEqual([{ type: 'text', text: JSON.stringify({ hello: 'world' }, null, 2) }])
    expect(execResult.details).toMatchObject({
      extensionId: 'ext-a',
      apiName: 'do_thing',
      exposedToolName: 'do_thing',
      ok: true,
      data: { hello: 'world' },
    })
  })

  it('JSON-stringifies `null` when the host returns data === null', async () => {
    runtimeState.manifests.set(
      'ext-a',
      makeManifest({
        llm: { tools: [{ name: 't', description: 'd' }] },
      }),
    )

    const extensionsCall = vi.fn().mockResolvedValue(makeExtensionHostCallOk(null)) as unknown as ExtensionsCall

    const result = buildExtensionToolDefinitions('ext-a', extensionsCall)
    const execResult = await result[0].execute('call-1', {}, undefined, undefined, {} as never)

    expect(execResult.content[0]).toEqual({ type: 'text', text: 'null' })
  })

  it('tracks llm.tools capability usage on every execute', async () => {
    runtimeState.manifests.set(
      'ext-a',
      makeManifest({
        llm: { tools: [{ name: 't', description: 'd' }] },
      }),
    )

    const extensionsCall = vi.fn().mockResolvedValue(makeExtensionHostCallOk()) as unknown as ExtensionsCall
    const result = buildExtensionToolDefinitions('ext-a', extensionsCall)

    expect(runtimeState.capabilityUsage.get('ext-a')).toBeUndefined()

    await result[0].execute('call-1', {}, undefined, undefined, {} as never)

    const usage = runtimeState.capabilityUsage.get('ext-a')
    expect(usage).toBeDefined()
    expect(usage?.has('llm.tools')).toBe(true)
  })

  it('returns isError=true and a text error content for a plain error result', async () => {
    runtimeState.manifests.set(
      'ext-a',
      makeManifest({
        llm: { tools: [{ name: 't', description: 'd' }] },
      }),
    )

    const extensionsCall = vi.fn().mockResolvedValue(makeExtensionHostCallError('boom')) as unknown as ExtensionsCall

    const result = buildExtensionToolDefinitions('ext-a', extensionsCall)
    const execResult = (await result[0].execute('call-1', {}, undefined, undefined, {} as never)) as ExtensionExecuteResult

    expect(execResult.isError).toBe(true)
    expect(execResult.content).toEqual([{ type: 'text', text: 'boom' }])
    expect(execResult.details).toMatchObject({
      extensionId: 'ext-a',
      apiName: 't',
      exposedToolName: 't',
      ok: false,
    })
    // No requirementSheet → no `pending` flag.
    expect(execResult.details).not.toHaveProperty('pending')
  })

  it('returns isError=false with a requirementSheet forwarded as a "pending" tool result', async () => {
    runtimeState.manifests.set(
      'ext-a',
      makeManifest({
        llm: { tools: [{ name: 't', description: 'd' }] },
      }),
    )

    const extensionsCall = vi.fn().mockResolvedValue(
      makeExtensionHostCallError('needs auth', {
        code: 'unauthorized',
        requirementSheet: { html: '<div>login</div>', title: 'Sign in' },
      }),
    ) as unknown as ExtensionsCall

    const result = buildExtensionToolDefinitions('ext-a', extensionsCall)
    const execResult = (await result[0].execute('call-42', {}, undefined, undefined, {} as never)) as ExtensionExecuteResult

    // Pending / requirement-sheet errors are NOT tool errors — Pi treats
    // them as awaiting user action. isError must be false and content
    // must be empty.
    expect(execResult.isError).toBe(false)
    expect(execResult.content).toEqual([])
    expect(execResult.details).toMatchObject({
      ok: false,
      pending: true,
      toolCallId: 'call-42',
      requirementSheet: { html: '<div>login</div>', title: 'Sign in' },
    })
  })
})
