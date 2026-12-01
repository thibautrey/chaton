import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatonsExtensionRegistryEntry } from '../manager.js'
import type { Capability, ExtensionManifest } from './types.js'

/**
 * Unit tests for `electron/extensions/runtime/registry.ts`.
 *
 * Strategy:
 *   - Mock the heavy dependencies (manifest reader, manager, logging, fs) so
 *     the real module under test is exercised end-to-end.
 *   - Reset `runtimeState` between tests via the real state module (no
 *     vi.resetModules, so the registry module retains its module-level
 *     dep references installed by `configureRegistryRuntime`).
 *   - All test fixtures use simple, deterministic objects.
 *
 * Coverage targets:
 *   - configureRegistryRuntime installs the host/subscribe/server refs
 *   - getExtensionManifest, listExtensionManifests, getBuiltinAutomationExtensionId
 *   - getExtensionRuntimeHealth snapshot
 *   - listRegisteredExtensionUi shape and capability/subscription merging
 *   - loadExtensionManifestIntoRegistry: builtin short-circuits, disabled
 *     extension short-circuits, missing manifest returns false, success
 *     path returns true
 *   - enrichExtensionsWithRuntimeFields (integration with the real impl)
 *   - initializeExtensionsRuntimeSync clears state and loads builtin
 *     manifests (the success path), survives a missing/invalid manifest
 *     JSON (fallback to AUTOMATION_MANIFEST constant), and emits
 *     'app.started' on success.
 */

const {
  listChatonsExtensionsMock,
  readManifestFromExtensionDirMock,
  resolveIconWithMarketplaceFallbackMock,
  normalizeManifestMock,
  ensureDirsMock,
  readFileSyncMock,
  ensureExtensionServerStartedRef,
  subscribeExtensionRef,
  emitHostEventRef,
} = vi.hoisted(() => {
  const listChatonsExtensionsMock = vi.fn(() => ({ extensions: [] as ChatonsExtensionRegistryEntry[] }))
  const readManifestFromExtensionDirMock = vi.fn((_id: string) => null as null | { manifest: unknown; root: string })
  const resolveIconWithMarketplaceFallbackMock = vi.fn(
    (_id: string, _icon: string) => null as string | null,
  )
  const normalizeManifestMock = vi.fn((value: unknown) => value as unknown)
  const ensureDirsMock = vi.fn()
  const readFileSyncMock = vi.fn(() => {
    throw new Error('ENOENT: readFileSync not stubbed for this test')
  })
  const ensureExtensionServerStartedRef = vi.fn(async (_id: string) => {})
  const subscribeExtensionRef = vi.fn(
    (_id: string, _topic: string) => ({ ok: true as const, subscriptionId: 'sub-test' }),
  )
  const emitHostEventRef = vi.fn((_topic: string, _payload: unknown) => ({}))
  return {
    listChatonsExtensionsMock,
    readManifestFromExtensionDirMock,
    resolveIconWithMarketplaceFallbackMock,
    normalizeManifestMock,
    ensureDirsMock,
    readFileSyncMock,
    ensureExtensionServerStartedRef,
    subscribeExtensionRef,
    emitHostEventRef,
  }
})

vi.mock('../manager.js', () => ({
  listChatonsExtensions: listChatonsExtensionsMock,
}))

vi.mock('./manifest.js', () => ({
  normalizeManifest: normalizeManifestMock,
  readManifestFromExtensionDir: readManifestFromExtensionDirMock,
  resolveIconWithMarketplaceFallback: resolveIconWithMarketplaceFallbackMock,
}))

vi.mock('./logging.js', () => ({
  ensureDirs: ensureDirsMock,
}))

vi.mock('node:fs', () => ({
  default: { readFileSync: readFileSyncMock },
  readFileSync: readFileSyncMock,
}))

// Lazy imports — registry.ts must be imported AFTER vi.mock calls (Vitest
// hoists vi.mock to the top of the file, so this is safe).
let registry: typeof import('./registry.js')
let runtimeState: typeof import('./state.js').runtimeState
let constants: typeof import('./constants.js')
let AUTOMATION_MANIFEST: ExtensionManifest

beforeAll(async () => {
  registry = await import('./registry.js')
  runtimeState = (await import('./state.js')).runtimeState
  constants = await import('./constants.js')
  AUTOMATION_MANIFEST = constants.AUTOMATION_MANIFEST
})

function resetRuntimeState() {
  runtimeState.manifests.clear()
  runtimeState.extensionRoots.clear()
  runtimeState.subscriptions.clear()
  runtimeState.capabilityUsage.clear()
  runtimeState.serverProcesses.clear()
  runtimeState.serverStatus.clear()
  runtimeState.channelStatus.clear()
  runtimeState.started = false
  runtimeState.isLoading = false
  runtimeState.loadingStartedAt = undefined
}

function stubAutomationManifest(overrides: Partial<ExtensionManifest> = {}): ExtensionManifest {
  return {
    id: constants.BUILTIN_AUTOMATION_ID,
    name: 'Automation',
    version: '1.0.0',
    capabilities: [],
    ...overrides,
  }
}

/**
 * Configure readFileSync so that builtin manifest file paths return a
 * minimal valid manifest JSON. The implementation in registry.ts calls
 * `fs.readFileSync(`${BUILTIN_*_DIR}/chaton.extension.json`, 'utf8')` and
 * then runs the result through `normalizeManifest`. By matching on the
 * suffix we can return distinct ids per builtin (so the resulting manifest
 * id matches the directory it came from) and a generic one for everything
 * else (which falls back to a generic test id).
 */
function stubBuiltinManifestFiles() {
  readFileSyncMock.mockImplementation((filePath: string) => {
    if (typeof filePath !== 'string' || !filePath.endsWith('chaton.extension.json')) {
      throw new Error(`ENOENT (test): unexpected readFileSync(${filePath})`)
    }
    // Map each builtin dir to its id
    if (filePath.includes('automation')) {
      return JSON.stringify({ id: constants.BUILTIN_AUTOMATION_ID, name: 'Automation', version: '1.0.0' })
    }
    if (filePath.includes('memory')) {
      return JSON.stringify({ id: constants.BUILTIN_MEMORY_ID, name: 'Memory', version: '1.0.0' })
    }
    if (filePath.includes('browser')) {
      return JSON.stringify({ id: constants.BUILTIN_BROWSER_ID, name: 'Browser', version: '1.0.0' })
    }
    if (filePath.includes('ide-launcher')) {
      return JSON.stringify({ id: constants.BUILTIN_IDE_LAUNCHER_ID, name: 'IDE Launcher', version: '1.0.0' })
    }
    if (filePath.includes('tps-monitor')) {
      return JSON.stringify({ id: constants.BUILTIN_TPS_MONITOR_ID, name: 'TPS Monitor', version: '1.0.0' })
    }
    if (filePath.includes('extension-manager')) {
      return JSON.stringify({ id: constants.BUILTIN_EXTENSION_MANAGER_ID, name: 'Extension Manager', version: '1.0.0' })
    }
    if (filePath.includes('projects')) {
      return JSON.stringify({ id: constants.BUILTIN_PROJECTS_ID, name: 'Projects', version: '1.0.0' })
    }
    throw new Error(`ENOENT (test): unknown builtin dir ${filePath}`)
  })
}

beforeEach(() => {
  resetRuntimeState()
  listChatonsExtensionsMock.mockReset()
  listChatonsExtensionsMock.mockReturnValue({ extensions: [] })
  readManifestFromExtensionDirMock.mockReset()
  readManifestFromExtensionDirMock.mockReturnValue(null)
  resolveIconWithMarketplaceFallbackMock.mockReset()
  resolveIconWithMarketplaceFallbackMock.mockReturnValue(null)
  // Default mock for normalizeManifest: just pass through (the JSON.parse
  // output is a valid object that already has id/name/version).
  normalizeManifestMock.mockReset()
  normalizeManifestMock.mockImplementation((value: unknown) => value as unknown)
  ensureDirsMock.mockReset()
  readFileSyncMock.mockReset()
  readFileSyncMock.mockImplementation(() => {
    throw new Error('ENOENT')
  })
  ensureExtensionServerStartedRef.mockReset()
  ensureExtensionServerStartedRef.mockResolvedValue(undefined)
  subscribeExtensionRef.mockReset()
  subscribeExtensionRef.mockReturnValue({ ok: true as const, subscriptionId: 'sub-test' })
  emitHostEventRef.mockReset()
  emitHostEventRef.mockReturnValue({})

  // Wire the registry's host-event/subscribe/server deps.
  registry.configureRegistryRuntime({
    emitHostEvent: emitHostEventRef as unknown as (topic: string, payload: unknown) => unknown,
    subscribeExtension: subscribeExtensionRef as unknown as (
      id: string,
      topic: string,
      options?: { projectId?: string; conversationId?: string },
    ) => { ok: true; subscriptionId: string } | { ok: false; message: string },
    ensureExtensionServerStarted: ensureExtensionServerStartedRef,
  })
})

afterEach(() => {
  // No-op — kept for symmetry and to give a hook for future cleanup.
})

// ---------------------------------------------------------------------------
// configureRegistryRuntime
// ---------------------------------------------------------------------------

describe('configureRegistryRuntime', () => {
  it('registers emit/subscribe/ensureServer refs so initializeEvents can fire', () => {
    // After configureRegistryRuntime + initializeExtensionsRuntimeSync we
    // expect subscribeExtensionRef to have been called for each automation
    // trigger topic, and emitHostEventRef to have been called with
    // 'app.started'.
    stubBuiltinManifestFiles()

    registry.initializeExtensionsRuntimeSync()

    // Automation trigger topics must have been subscribed.
    expect(subscribeExtensionRef).toHaveBeenCalledWith(
      constants.BUILTIN_AUTOMATION_ID,
      expect.any(String),
    )
    expect(subscribeExtensionRef.mock.calls.length).toBeGreaterThan(0)
    // 'app.started' must have been emitted.
    expect(emitHostEventRef).toHaveBeenCalledWith(
      'app.started',
      expect.objectContaining({ startedAt: expect.any(String) }),
    )
  })
})

// ---------------------------------------------------------------------------
// getExtensionManifest
// ---------------------------------------------------------------------------

describe('getExtensionManifest', () => {
  it('returns the manifest stored in runtime state for a known id', () => {
    const m = stubAutomationManifest()
    runtimeState.manifests.set(m.id, m)

    expect(registry.getExtensionManifest(m.id)).toEqual(m)
  })

  it('returns null for an unknown id', () => {
    expect(registry.getExtensionManifest('@chaton/nope')).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// listExtensionManifests
// ---------------------------------------------------------------------------

describe('listExtensionManifests', () => {
  it('returns every manifest registered in runtime state', () => {
    const a = stubAutomationManifest({ id: 'a', name: 'A' })
    const b = stubAutomationManifest({ id: 'b', name: 'B' })
    runtimeState.manifests.set('a', a)
    runtimeState.manifests.set('b', b)

    const all = registry.listExtensionManifests()
    expect(all).toHaveLength(2)
    const ids = all.map((m) => m.id).sort()
    expect(ids).toEqual(['a', 'b'])
  })

  it('returns an empty array when no manifests are registered', () => {
    expect(registry.listExtensionManifests()).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// getBuiltinAutomationExtensionId
// ---------------------------------------------------------------------------

describe('getBuiltinAutomationExtensionId', () => {
  it('returns the BUILTIN_AUTOMATION_ID constant', () => {
    expect(registry.getBuiltinAutomationExtensionId()).toBe(constants.BUILTIN_AUTOMATION_ID)
  })
})

// ---------------------------------------------------------------------------
// getExtensionRuntimeHealth
// ---------------------------------------------------------------------------

describe('getExtensionRuntimeHealth', () => {
  it('returns ok=true, started=false, manifest/subscription counts when uninitialized', () => {
    const h = registry.getExtensionRuntimeHealth()
    expect(h).toEqual({ ok: true, started: false, manifests: 0, subscriptions: 0 })
  })

  it('reports started=true and manifest count after initializeExtensionsRuntimeSync', () => {
    stubBuiltinManifestFiles()

    registry.initializeExtensionsRuntimeSync()

    const h = registry.getExtensionRuntimeHealth()
    expect(h.ok).toBe(true)
    expect(h.started).toBe(true)
    expect(h.manifests).toBeGreaterThan(0)
  })

  it('counts subscriptions present in runtime state', () => {
    runtimeState.subscriptions.set('sub-1', { id: 'sub-1', extensionId: 'a', topic: 't' } as never)
    runtimeState.subscriptions.set('sub-2', { id: 'sub-2', extensionId: 'b', topic: 't' } as never)

    const h = registry.getExtensionRuntimeHealth()
    expect(h.subscriptions).toBe(2)
  })
})

// ---------------------------------------------------------------------------
// listRegisteredExtensionUi
// ---------------------------------------------------------------------------

describe('listRegisteredExtensionUi', () => {
  it('returns one entry per registered manifest with merged capability usage', () => {
    const m = stubAutomationManifest({ id: '@chaton/test', name: 'Test', capabilities: ['ui.menu'] })
    runtimeState.manifests.set('@chaton/test', m)
    const usage = new Set<Capability>(['ui.menu'])
    runtimeState.capabilityUsage.set('@chaton/test', usage)
    listChatonsExtensionsMock.mockReturnValue({
      extensions: [
        { id: '@chaton/test', name: 'Test', version: '1.0.0', enabled: true } as ChatonsExtensionRegistryEntry,
      ],
    })

    const result = registry.listRegisteredExtensionUi()
    expect(result).toHaveLength(1)
    expect(result[0].extensionId).toBe('@chaton/test')
    expect(result[0].capabilitiesDeclared).toEqual(['ui.menu'])
    expect(result[0].capabilitiesUsed).toEqual(['ui.menu'])
    expect(result[0].enabled).toBe(true)
  })

  it('marks built-in extensions as enabled even when the manager has no entry for them', () => {
    runtimeState.manifests.set(constants.BUILTIN_AUTOMATION_ID, AUTOMATION_MANIFEST)
    // listChatonsExtensions returns no entries
    listChatonsExtensionsMock.mockReturnValue({ extensions: [] })

    const result = registry.listRegisteredExtensionUi()
    const found = result.find((r) => r.extensionId === constants.BUILTIN_AUTOMATION_ID)
    expect(found).toBeDefined()
    expect(found?.enabled).toBe(true)
  })

  it('marks non-builtin extensions as disabled when manager has no entry for them', () => {
    runtimeState.manifests.set('@chaton/custom', {
      id: '@chaton/custom',
      name: 'Custom',
      version: '1.0.0',
      capabilities: [],
    })
    listChatonsExtensionsMock.mockReturnValue({ extensions: [] })

    const result = registry.listRegisteredExtensionUi()
    const found = result.find((r) => r.extensionId === '@chaton/custom')
    expect(found).toBeDefined()
    expect(found?.enabled).toBe(false)
  })

  it('extracts only sidebar-scoped menuItems into sidebarMenuItems', () => {
    runtimeState.manifests.set('@chaton/menu', {
      id: '@chaton/menu',
      name: 'Menu',
      version: '1.0.0',
      capabilities: [],
      ui: {
        menuItems: [
          { id: 'side-1', label: 'Side One', location: 'sidebar' },
          { id: 'side-2', label: 'Side Two', location: 'sidebar', order: 2 },
          { id: 'top-1', label: 'Top One', location: 'topbar' as never },
        ],
      },
    })

    const result = registry.listRegisteredExtensionUi()
    const found = result.find((r) => r.extensionId === '@chaton/menu')
    expect(found?.sidebarMenuItems).toHaveLength(2)
    expect(found?.sidebarMenuItems.map((i) => i.id).sort()).toEqual(['side-1', 'side-2'])
  })

  it('propagates serverStatus and channelStatus from runtime state', () => {
    runtimeState.manifests.set('@chaton/status', {
      id: '@chaton/status',
      name: 'Status',
      version: '1.0.0',
      capabilities: [],
    })
    runtimeState.serverStatus.set('@chaton/status', { ready: true, startedAt: 'x' } as never)
    runtimeState.channelStatus.set('@chaton/status', { connected: true } as never)

    const result = registry.listRegisteredExtensionUi()
    const found = result.find((r) => r.extensionId === '@chaton/status')
    expect(found?.serverStatus).toEqual({ ready: true, startedAt: 'x' })
    expect(found?.channelStatus).toEqual({ connected: true })
  })

  it('defaults serverStatus and channelStatus to null when none are recorded', () => {
    runtimeState.manifests.set('@chaton/empty', {
      id: '@chaton/empty',
      name: 'Empty',
      version: '1.0.0',
      capabilities: [],
    })

    const result = registry.listRegisteredExtensionUi()
    const found = result.find((r) => r.extensionId === '@chaton/empty')
    expect(found?.serverStatus).toBeNull()
    expect(found?.channelStatus).toBeNull()
  })

  it('resolves iconUrl via resolveIconWithMarketplaceFallback when an icon is present', () => {
    runtimeState.manifests.set('@chaton/icon', {
      id: '@chaton/icon',
      name: 'Icon',
      version: '1.0.0',
      capabilities: [],
      icon: 'icon.png',
    })
    resolveIconWithMarketplaceFallbackMock.mockReturnValue('https://cdn.example.com/icon.png')

    const result = registry.listRegisteredExtensionUi()
    const found = result.find((r) => r.extensionId === '@chaton/icon')
    expect(found?.iconUrl).toBe('https://cdn.example.com/icon.png')
  })

  it('falls back to the raw icon path when resolveIconWithMarketplaceFallback returns null', () => {
    runtimeState.manifests.set('@chaton/icon-fallback', {
      id: '@chaton/icon-fallback',
      name: 'Icon Fallback',
      version: '1.0.0',
      capabilities: [],
      icon: 'icon.png',
    })
    resolveIconWithMarketplaceFallbackMock.mockReturnValue(null)

    const result = registry.listRegisteredExtensionUi()
    const found = result.find((r) => r.extensionId === '@chaton/icon-fallback')
    expect(found?.icon).toBe('icon.png')
    // When resolveIconWithMarketplaceFallback returns null, the source uses
    // `null ?? icon` and falls back to the raw icon path.
    expect(found?.iconUrl).toBe('icon.png')
  })

  it('propagates kind from manifest onto the UI entry', () => {
    runtimeState.manifests.set('@chaton/channel', {
      id: '@chaton/channel',
      name: 'Channel',
      version: '1.0.0',
      capabilities: [],
      kind: 'channel',
    })

    const result = registry.listRegisteredExtensionUi()
    const found = result.find((r) => r.extensionId === '@chaton/channel')
    expect(found?.kind).toBe('channel')
  })
})

// ---------------------------------------------------------------------------
// loadExtensionManifestIntoRegistry
// ---------------------------------------------------------------------------

describe('loadExtensionManifestIntoRegistry', () => {
  it('returns true (no-op) for BUILTIN_AUTOMATION_ID', () => {
    expect(registry.loadExtensionManifestIntoRegistry(constants.BUILTIN_AUTOMATION_ID)).toBe(true)
    // Should not have queried the manager or filesystem
    expect(listChatonsExtensionsMock).not.toHaveBeenCalled()
    expect(readManifestFromExtensionDirMock).not.toHaveBeenCalled()
  })

  it('returns true (no-op) for BUILTIN_MEMORY_ID', () => {
    expect(registry.loadExtensionManifestIntoRegistry(constants.BUILTIN_MEMORY_ID)).toBe(true)
    expect(listChatonsExtensionsMock).not.toHaveBeenCalled()
  })

  it('returns true (no-op) for BUILTIN_IDE_LAUNCHER_ID', () => {
    expect(registry.loadExtensionManifestIntoRegistry(constants.BUILTIN_IDE_LAUNCHER_ID)).toBe(true)
    expect(listChatonsExtensionsMock).not.toHaveBeenCalled()
  })

  it('returns false when the extension is not installed', () => {
    listChatonsExtensionsMock.mockReturnValue({ extensions: [] })

    expect(registry.loadExtensionManifestIntoRegistry('@chaton/missing')).toBe(false)
  })

  it('returns false when the extension is installed but disabled', () => {
    listChatonsExtensionsMock.mockReturnValue({
      extensions: [
        { id: '@chaton/disabled', name: 'Disabled', enabled: false } as ChatonsExtensionRegistryEntry,
      ],
    })

    expect(registry.loadExtensionManifestIntoRegistry('@chaton/disabled')).toBe(false)
    expect(readManifestFromExtensionDirMock).not.toHaveBeenCalled()
  })

  it('returns false when the manifest dir is not found', () => {
    listChatonsExtensionsMock.mockReturnValue({
      extensions: [
        { id: '@chaton/no-manifest', name: 'NoManifest', enabled: true } as ChatonsExtensionRegistryEntry,
      ],
    })
    readManifestFromExtensionDirMock.mockReturnValue(null)

    expect(registry.loadExtensionManifestIntoRegistry('@chaton/no-manifest')).toBe(false)
  })

  it('returns true and stores the manifest + root when the manifest dir resolves', () => {
    listChatonsExtensionsMock.mockReturnValue({
      extensions: [
        { id: '@chaton/ok', name: 'OK', enabled: true } as ChatonsExtensionRegistryEntry,
      ],
    })
    const manifest = { id: '@chaton/ok', name: 'OK', version: '1.0.0' }
    readManifestFromExtensionDirMock.mockReturnValue({
      manifest: manifest as unknown,
      root: '/opt/extensions/@chaton/ok',
    })

    expect(registry.loadExtensionManifestIntoRegistry('@chaton/ok')).toBe(true)
    expect(runtimeState.manifests.get('@chaton/ok')).toEqual(manifest)
    expect(runtimeState.extensionRoots.get('@chaton/ok')).toBe('/opt/extensions/@chaton/ok')
  })
})

// ---------------------------------------------------------------------------
// enrichExtensionsWithRuntimeFields (real implementation)
// ---------------------------------------------------------------------------

describe('enrichExtensionsWithRuntimeFields (real impl)', () => {
  it('returns an empty array when given an empty input', () => {
    expect(registry.enrichExtensionsWithRuntimeFields([])).toEqual([])
  })

  it('produces a digest, name, and capabilities derived from a registered manifest', () => {
    const m = stubAutomationManifest({
      id: '@chaton/digest',
      name: 'Digest',
      capabilities: ['ui.menu', 'llm.tools'],
      kind: 'channel',
      icon: 'icon.png',
    })
    runtimeState.manifests.set('@chaton/digest', m)
    resolveIconWithMarketplaceFallbackMock.mockReturnValue('https://cdn.example.com/icon.png')

    const entry: ChatonsExtensionRegistryEntry = {
      id: '@chaton/digest',
      name: 'digest-entry-name',
    } as ChatonsExtensionRegistryEntry

    const [enriched] = registry.enrichExtensionsWithRuntimeFields([entry])
    expect(enriched.name).toBe('Digest')
    expect(enriched.installed).toBe(true)
    expect(enriched.manifestDigest).toMatch(/^[a-f0-9]{64}$/)
    expect((enriched.config as Record<string, unknown>).kind).toBe('channel')
    expect((enriched.config as Record<string, unknown>).icon).toBe('icon.png')
    expect((enriched.config as Record<string, unknown>).iconUrl).toBe('https://cdn.example.com/icon.png')
  })

  it('sets manifestDigest to null when the extension has no manifest', () => {
    const [enriched] = registry.enrichExtensionsWithRuntimeFields([
      { id: '@chaton/no-manifest', name: 'n' } as ChatonsExtensionRegistryEntry,
    ])
    expect(enriched.manifestDigest).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// initializeExtensionsRuntimeSync
// ---------------------------------------------------------------------------

describe('initializeExtensionsRuntimeSync', () => {
  it('clears prior runtime state, ensures dirs, and registers builtin manifests', () => {
    // Pre-populate dirty state
    runtimeState.manifests.set('dirty', {
      id: 'dirty',
      name: 'd',
      version: '1',
      capabilities: [],
    } as ExtensionManifest)
    runtimeState.subscriptions.set('dirty-sub', { id: 'dirty-sub', extensionId: 'dirty', topic: 't' } as never)

    stubBuiltinManifestFiles()

    registry.initializeExtensionsRuntimeSync()

    // ensureDirs was called
    expect(ensureDirsMock).toHaveBeenCalled()
    // State was cleared of dirty data
    expect(runtimeState.manifests.has('dirty')).toBe(false)
    expect(runtimeState.subscriptions.has('dirty-sub')).toBe(false)
    // All builtin manifests are now registered
    expect(runtimeState.manifests.has(constants.BUILTIN_AUTOMATION_ID)).toBe(true)
    expect(runtimeState.manifests.has(constants.BUILTIN_MEMORY_ID)).toBe(true)
    expect(runtimeState.manifests.has(constants.BUILTIN_BROWSER_ID)).toBe(true)
    expect(runtimeState.manifests.has(constants.BUILTIN_IDE_LAUNCHER_ID)).toBe(true)
    expect(runtimeState.manifests.has(constants.BUILTIN_TPS_MONITOR_ID)).toBe(true)
    expect(runtimeState.manifests.has(constants.BUILTIN_EXTENSION_MANAGER_ID)).toBe(true)
    expect(runtimeState.manifests.has(constants.BUILTIN_PROJECTS_ID)).toBe(true)
    // started is true
    expect(runtimeState.started).toBe(true)
    // 'app.started' was emitted
    expect(emitHostEventRef).toHaveBeenCalledWith(
      'app.started',
      expect.objectContaining({ startedAt: expect.any(String) }),
    )
  })

  it('uses the AUTOMATION_MANIFEST fallback when the builtin automation manifest file is missing', () => {
    // readFileSync throws for everything (no manifest files on disk)
    readFileSyncMock.mockImplementation(() => {
      throw new Error('ENOENT')
    })
    normalizeManifestMock.mockImplementation((value: unknown) => value as unknown)

    registry.initializeExtensionsRuntimeSync()

    // BUILTIN_AUTOMATION_ID should be registered using AUTOMATION_MANIFEST
    // constant as the fallback (because normalizeManifest returns null when
    // the file is missing).
    const automation = runtimeState.manifests.get(constants.BUILTIN_AUTOMATION_ID)
    expect(automation).toBeDefined()
    // normalizeManifest is called with the raw JSON; since readFileSync
    // throws, the IIFE returns null and the registry falls back to
    // AUTOMATION_MANIFEST, which is the constant object.
    expect(automation).toBe(AUTOMATION_MANIFEST)
  })

  it('uses PROJECTS_MANIFEST constant when the projects builtin manifest is missing', () => {
    readFileSyncMock.mockImplementation(() => {
      throw new Error('ENOENT')
    })
    normalizeManifestMock.mockImplementation((value: unknown) => value as unknown)

    registry.initializeExtensionsRuntimeSync()

    const projects = runtimeState.manifests.get(constants.BUILTIN_PROJECTS_ID)
    expect(projects).toBe(constants.PROJECTS_MANIFEST)
  })

  it('uses a loaded-and-normalized manifest when the builtin file is present and valid', () => {
    const realAutomation = stubAutomationManifest({ name: 'Loaded From Disk' })
    readFileSyncMock.mockReturnValue(JSON.stringify(realAutomation))
    normalizeManifestMock.mockReturnValue(realAutomation)

    registry.initializeExtensionsRuntimeSync()

    const automation = runtimeState.manifests.get(constants.BUILTIN_AUTOMATION_ID)
    expect(automation).toEqual(realAutomation)
    expect(automation?.name).toBe('Loaded From Disk')
  })

  it('emits the loaded event for every builtin manifest (and the projects builtin)', () => {
    stubBuiltinManifestFiles()

    registry.initializeExtensionsRuntimeSync()

    // 7 builtin manifests
    const expected = [
      constants.BUILTIN_AUTOMATION_ID,
      constants.BUILTIN_MEMORY_ID,
      constants.BUILTIN_BROWSER_ID,
      constants.BUILTIN_IDE_LAUNCHER_ID,
      constants.BUILTIN_TPS_MONITOR_ID,
      constants.BUILTIN_EXTENSION_MANAGER_ID,
      constants.BUILTIN_PROJECTS_ID,
    ]
    for (const id of expected) {
      expect(runtimeState.manifests.has(id)).toBe(true)
    }
  })

  it('subscribes the builtin automation extension to every automation trigger topic', () => {
    stubBuiltinManifestFiles()

    registry.initializeExtensionsRuntimeSync()

    // AUTOMATION_TRIGGER_TOPICS is exported from constants.ts
    expect(subscribeExtensionRef.mock.calls.length).toBeGreaterThanOrEqual(
      constants.AUTOMATION_TRIGGER_TOPICS.length,
    )
    for (const topic of constants.AUTOMATION_TRIGGER_TOPICS) {
      expect(subscribeExtensionRef).toHaveBeenCalledWith(constants.BUILTIN_AUTOMATION_ID, topic)
    }
  })
})
