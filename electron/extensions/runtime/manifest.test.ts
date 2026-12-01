import { beforeEach, describe, expect, it } from 'vitest'
import {
  getExtensionRoot,
  getExtensionRootCandidates,
  normalizeManifest,
  setMarketplaceIconUrlLookup,
} from './manifest.js'
import { runtimeState } from './state.js'
import { BUILTIN_AUTOMATION_DIR, BUILTIN_AUTOMATION_ID, EXTENSIONS_DIR } from './constants.js'
import type { ExtensionManifest } from './types.js'

function resetRuntimeState() {
  runtimeState.manifests.clear()
  runtimeState.extensionRoots.clear()
  runtimeState.subscriptions.clear()
  runtimeState.capabilityUsage.clear()
  runtimeState.serverProcesses.clear()
  runtimeState.serverStatus.clear()
  runtimeState.channelStatus.clear()
}

function validBase(): ExtensionManifest {
  return {
    id: 'plain.extension',
    name: 'Plain Extension',
    version: '1.2.3',
    capabilities: [],
  }
}

beforeEach(() => {
  resetRuntimeState()
  // Clear the module-level marketplace icon lookup between tests so previous
  // test mocks don't leak into unrelated cases.
  setMarketplaceIconUrlLookup(null)
})

describe('normalizeManifest', () => {
  describe('rejects non-object input', () => {
    it('returns null for null', () => {
      expect(normalizeManifest(null)).toBeNull()
    })

    it('returns null for undefined', () => {
      expect(normalizeManifest(undefined)).toBeNull()
    })

    it('returns null for booleans', () => {
      expect(normalizeManifest(true)).toBeNull()
      expect(normalizeManifest(false)).toBeNull()
    })

    it('returns null for numbers', () => {
      expect(normalizeManifest(0)).toBeNull()
      expect(normalizeManifest(42)).toBeNull()
      expect(normalizeManifest(NaN)).toBeNull()
      expect(normalizeManifest(Infinity)).toBeNull()
    })

    it('returns null for bigints', () => {
      expect(normalizeManifest(BigInt(1))).toBeNull()
    })

    it('returns null for strings', () => {
      expect(normalizeManifest('manifest')).toBeNull()
      expect(normalizeManifest('')).toBeNull()
    })

    it('returns null for symbols', () => {
      expect(normalizeManifest(Symbol('manifest'))).toBeNull()
    })

    it('returns null for arrays (even if they look like manifests)', () => {
      expect(normalizeManifest([])).toBeNull()
      expect(normalizeManifest([validBase()])).toBeNull()
    })

    it('returns null for functions', () => {
      expect(normalizeManifest(() => validBase())).toBeNull()
    })
  })

  describe('rejects objects missing required top-level fields', () => {
    it('returns null for an empty object', () => {
      expect(normalizeManifest({})).toBeNull()
    })

    it('returns null when id is missing', () => {
      expect(normalizeManifest({ name: 'x', version: '1.0.0' })).toBeNull()
    })

    it('returns null when name is missing', () => {
      expect(normalizeManifest({ id: 'plain.extension', version: '1.0.0' })).toBeNull()
    })

    it('returns null when version is missing', () => {
      expect(normalizeManifest({ id: 'plain.extension', name: 'x' })).toBeNull()
    })

    it('returns null when id is a non-string', () => {
      expect(normalizeManifest({ id: 1, name: 'x', version: '1.0.0' })).toBeNull()
      expect(normalizeManifest({ id: null, name: 'x', version: '1.0.0' })).toBeNull()
      expect(normalizeManifest({ id: true, name: 'x', version: '1.0.0' })).toBeNull()
    })

    it('returns null when name is a non-string', () => {
      expect(normalizeManifest({ id: 'plain.extension', name: 1, version: '1.0.0' })).toBeNull()
      expect(normalizeManifest({ id: 'plain.extension', name: null, version: '1.0.0' })).toBeNull()
    })

    it('returns null when version is a non-string', () => {
      expect(normalizeManifest({ id: 'plain.extension', name: 'x', version: 1 })).toBeNull()
      expect(normalizeManifest({ id: 'plain.extension', name: 'x', version: null })).toBeNull()
    })

    it('returns null when id is an empty string', () => {
      expect(normalizeManifest({ id: '', name: 'x', version: '1.0.0' })).toBeNull()
    })
  })

  describe('rejects malformed extension ids', () => {
    it('rejects path traversal ids', () => {
      expect(normalizeManifest({ id: '../escape', name: 'x', version: '1.0.0' })).toBeNull()
    })

    it('rejects scoped ids without a package name', () => {
      expect(normalizeManifest({ id: '@chaton', name: 'x', version: '1.0.0' })).toBeNull()
      expect(normalizeManifest({ id: '@chaton/', name: 'x', version: '1.0.0' })).toBeNull()
    })

    it('rejects scoped ids with too many segments', () => {
      expect(normalizeManifest({ id: '@chaton/foo/extra', name: 'x', version: '1.0.0' })).toBeNull()
    })

    it('rejects ids containing null bytes', () => {
      expect(normalizeManifest({ id: 'safe\0id', name: 'x', version: '1.0.0' })).toBeNull()
    })

    it('rejects ids containing backslashes', () => {
      expect(normalizeManifest({ id: 'bad\\path', name: 'x', version: '1.0.0' })).toBeNull()
    })
  })

  describe('accepts valid manifests', () => {
    it('returns a manifest for a minimal valid object', () => {
      const result = normalizeManifest(validBase())
      expect(result).toEqual({
        id: 'plain.extension',
        name: 'Plain Extension',
        version: '1.2.3',
        kind: undefined,
        icon: undefined,
        entrypoints: undefined,
        ui: undefined,
        capabilities: [],
        hooks: undefined,
        apis: undefined,
        llm: undefined,
        compat: undefined,
        server: undefined,
      })
    })

    it('accepts a scoped extension id and preserves it', () => {
      const result = normalizeManifest({ id: '@chaton/automation', name: 'Auto', version: '1.0.0' })
      expect(result?.id).toBe('@chaton/automation')
    })

    it('trims whitespace from icon and accepts non-empty icons', () => {
      const result = normalizeManifest({ ...validBase(), icon: '  icon.png  ' })
      expect(result?.icon).toBe('icon.png')
    })

    it('rejects empty and whitespace-only icons', () => {
      const emptyIcon = normalizeManifest({ ...validBase(), icon: '' })
      expect(emptyIcon?.icon).toBeUndefined()

      const wsIcon = normalizeManifest({ ...validBase(), icon: '   ' })
      expect(wsIcon?.icon).toBeUndefined()
    })

    it('rejects non-string icon values', () => {
      const result = normalizeManifest({ ...validBase(), icon: 42 })
      expect(result?.icon).toBeUndefined()
    })

    it('sets kind=channel only when literally the string "channel"', () => {
      expect(normalizeManifest({ ...validBase(), kind: 'channel' })?.kind).toBe('channel')
      expect(normalizeManifest({ ...validBase(), kind: 'tool' })?.kind).toBeUndefined()
      expect(normalizeManifest({ ...validBase(), kind: 'Channel' })?.kind).toBeUndefined()
      expect(normalizeManifest({ ...validBase(), kind: 1 })?.kind).toBeUndefined()
      expect(normalizeManifest({ ...validBase(), kind: null })?.kind).toBeUndefined()
      expect(normalizeManifest({ ...validBase(), kind: ['channel'] })?.kind).toBeUndefined()
    })
  })

  describe('capabilities filter', () => {
    it('returns an empty array when capabilities is missing or not an array', () => {
      expect(normalizeManifest({ ...validBase(), capabilities: undefined })?.capabilities).toEqual([])
      expect(normalizeManifest({ ...validBase(), capabilities: 'foo' as never })?.capabilities).toEqual([])
      expect(normalizeManifest({ ...validBase(), capabilities: { foo: 'bar' } as never })?.capabilities).toEqual([])
    })

    it('keeps string capabilities and drops non-strings', () => {
      const result = normalizeManifest({
        ...validBase(),
        capabilities: ['ui.menu', 42, 'events.subscribe', null, true, 'llm.tools'] as never,
      })
      expect(result?.capabilities).toEqual(['ui.menu', 'events.subscribe', 'llm.tools'])
    })

    it('keeps an empty array verbatim', () => {
      expect(normalizeManifest({ ...validBase(), capabilities: [] })?.capabilities).toEqual([])
    })
  })

  describe('optional object fields', () => {
    it('passes entrypoints through when it is a plain object', () => {
      const entrypoints = { main: 'dist/index.js' }
      const result = normalizeManifest({ ...validBase(), entrypoints })
      expect(result?.entrypoints).toEqual(entrypoints)
    })

    it('rejects non-object entrypoints', () => {
      expect(normalizeManifest({ ...validBase(), entrypoints: 'main' as never })?.entrypoints).toBeUndefined()
      expect(normalizeManifest({ ...validBase(), entrypoints: 42 as never })?.entrypoints).toBeUndefined()
      expect(normalizeManifest({ ...validBase(), entrypoints: null as never })?.entrypoints).toBeUndefined()
    })

    it('rejects array-typed entrypoints', () => {
      expect(normalizeManifest({ ...validBase(), entrypoints: [] as never })?.entrypoints).toBeUndefined()
      expect(normalizeManifest({ ...validBase(), entrypoints: ['main'] as never })?.entrypoints).toBeUndefined()
    })

    it('passes ui through when it is a plain object', () => {
      const ui = { menuItems: [{ id: 'm1', label: 'M' }] }
      const result = normalizeManifest({ ...validBase(), ui })
      expect(result?.ui).toEqual(ui)
    })

    it('rejects non-object ui, hooks, apis, llm, compat, server', () => {
      const fields = ['ui', 'hooks', 'apis', 'llm', 'compat', 'server'] as const
      for (const field of fields) {
        expect(normalizeManifest({ ...validBase(), [field]: 'string' as never })?.[field]).toBeUndefined()
        expect(normalizeManifest({ ...validBase(), [field]: 42 as never })?.[field]).toBeUndefined()
        expect(normalizeManifest({ ...validBase(), [field]: null as never })?.[field]).toBeUndefined()
        expect(normalizeManifest({ ...validBase(), [field]: [1, 2] as never })?.[field]).toBeUndefined()
      }
    })

    it('passes hooks/apis/llm/compat/server through as-is when they are objects', () => {
      const hooks = { onStart: 'hook.start' }
      const apis = { exposes: [], consumes: [] }
      const llm = { tools: [] }
      const compat = { runtime: '1.0.0' }
      const server = { start: { command: 'node' } }
      const result = normalizeManifest({ ...validBase(), hooks, apis, llm, compat, server })
      expect(result?.hooks).toEqual(hooks)
      expect(result?.apis).toEqual(apis)
      expect(result?.llm).toEqual(llm)
      expect(result?.compat).toEqual(compat)
      expect(result?.server).toEqual(server)
    })
  })

  describe('unknown fields are dropped', () => {
    it('does not propagate unknown top-level fields', () => {
      const result = normalizeManifest({ ...validBase(), extra: 'value', debug: true } as never)
      expect(result).not.toHaveProperty('extra')
      expect(result).not.toHaveProperty('debug')
    })
  })

  describe('id normalization', () => {
    it('trims whitespace from id', () => {
      const result = normalizeManifest({ id: '  plain.extension  ', name: 'x', version: '1.0.0' })
      expect(result?.id).toBe('plain.extension')
    })
  })
})

describe('setMarketplaceIconUrlLookup', () => {
  it('accepts a callback without throwing', () => {
    expect(() => setMarketplaceIconUrlLookup(() => 'https://example.test/icon.png')).not.toThrow()
  })

  it('accepts null to clear the lookup', () => {
    setMarketplaceIconUrlLookup(() => 'https://example.test/icon.png')
    expect(() => setMarketplaceIconUrlLookup(null)).not.toThrow()
  })
})

describe('getExtensionRoot', () => {
  beforeEach(() => {
    resetRuntimeState()
  })

  it('returns the EXTENSIONS_DIR fallback for an invalid extension id', () => {
    expect(getExtensionRoot('../escape')).toBe(EXTENSIONS_DIR)
  })

  it('returns the EXTENSIONS_DIR fallback for an empty string after trim', () => {
    expect(getExtensionRoot('   ')).toBe(EXTENSIONS_DIR)
  })

  it('returns the registered root from runtime state when present', () => {
    runtimeState.extensionRoots.set('plain.extension', '/custom/root/path')
    expect(getExtensionRoot('plain.extension')).toBe('/custom/root/path')
  })

  it('falls back to EXTENSIONS_DIR/<id> when no root is registered', () => {
    const expected = require('node:path').join(EXTENSIONS_DIR, 'plain.extension')
    expect(getExtensionRoot('plain.extension')).toBe(expected)
  })

  it('uses the registered root in preference to the fallback for scoped ids', () => {
    runtimeState.extensionRoots.set('@chaton/automation', '/special/automation/root')
    expect(getExtensionRoot('@chaton/automation')).toBe('/special/automation/root')
  })

  it('falls back to EXTENSIONS_DIR/<id> for scoped ids that are not registered', () => {
    const expected = require('node:path').join(EXTENSIONS_DIR, '@chaton', 'automation')
    expect(getExtensionRoot('@chaton/automation')).toBe(expected)
  })
})

describe('getExtensionRootCandidates', () => {
  beforeEach(() => {
    resetRuntimeState()
  })

  it('returns an empty list for invalid extension ids', () => {
    expect(getExtensionRootCandidates('../escape')).toEqual([])
    expect(getExtensionRootCandidates('')).toEqual([])
    expect(getExtensionRootCandidates('   ')).toEqual([])
  })

  it('puts the builtin dir first when the id is a known builtin', () => {
    const candidates = getExtensionRootCandidates(BUILTIN_AUTOMATION_ID)
    expect(candidates[0]).toBe(BUILTIN_AUTOMATION_DIR)
  })

  it('does not include a builtin dir for non-builtin extension ids', () => {
    const candidates = getExtensionRootCandidates('plain.extension')
    expect(candidates).not.toContain(BUILTIN_AUTOMATION_DIR)
  })

  it('prepends the registered runtime root when present', () => {
    runtimeState.extensionRoots.set('plain.extension', '/custom/root')
    const candidates = getExtensionRootCandidates('plain.extension')
    expect(candidates).toContain('/custom/root')
  })

  it('always includes both EXTENSIONS_DIR/<id> and EXTENSIONS_DIR/extensions/<id> candidates', () => {
    const path = require('node:path') as typeof import('node:path')
    const candidates = getExtensionRootCandidates('plain.extension')
    expect(candidates).toContain(path.join(EXTENSIONS_DIR, 'plain.extension'))
    expect(candidates).toContain(path.join(EXTENSIONS_DIR, 'extensions', 'plain.extension'))
  })

  it('includes the scoped node_modules lookup for scoped ids', () => {
    const path = require('node:path') as typeof import('node:path')
    const candidates = getExtensionRootCandidates('@chaton/foo')
    const expectedA = path.join(EXTENSIONS_DIR, '@chaton', 'foo', 'node_modules', '@chaton', 'foo')
    const expectedB = path.join(EXTENSIONS_DIR, 'extensions', '@chaton', 'foo', 'node_modules', '@chaton', 'foo')
    expect(candidates).toContain(expectedA)
    expect(candidates).toContain(expectedB)
  })

  it('deduplicates repeated candidate paths', () => {
    runtimeState.extensionRoots.set('plain.extension', require('node:path').join(EXTENSIONS_DIR, 'plain.extension'))
    const candidates = getExtensionRootCandidates('plain.extension')
    const unique = new Set(candidates)
    expect(candidates.length).toBe(unique.size)
  })

  it('preserves the candidate order: builtin, registered, EXTENSIONS_DIR/<id>, extensions/<id>, node_modules paths', () => {
    runtimeState.extensionRoots.set('plain.extension', '/custom/root')
    const path = require('node:path') as typeof import('node:path')
    const candidates = getExtensionRootCandidates('plain.extension')
    expect(candidates[0]).toBe('/custom/root')
    expect(candidates[1]).toBe(path.join(EXTENSIONS_DIR, 'plain.extension'))
    expect(candidates[2]).toBe(path.join(EXTENSIONS_DIR, 'extensions', 'plain.extension'))
  })

  it('builtin id candidate order: builtin dir, EXTENSIONS_DIR/<id>, extensions/<id>, node_modules paths', () => {
    const path = require('node:path') as typeof import('node:path')
    const candidates = getExtensionRootCandidates(BUILTIN_AUTOMATION_ID)
    expect(candidates[0]).toBe(BUILTIN_AUTOMATION_DIR)
    expect(candidates[1]).toBe(path.join(EXTENSIONS_DIR, BUILTIN_AUTOMATION_ID))
    expect(candidates[2]).toBe(path.join(EXTENSIONS_DIR, 'extensions', BUILTIN_AUTOMATION_ID))
  })
})
