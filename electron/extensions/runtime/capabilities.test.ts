import { beforeEach, describe, expect, it } from 'vitest'
import {
  capabilityUnauthorized,
  hasCapability,
  trackCapability,
} from './capabilities.js'
import { runtimeState } from './state.js'
import { isErrorResult } from './validation.js'
import type { Capability, ExtensionManifest } from './types.js'

/**
 * The capability module is the gatekeeper for almost every host API call an
 * extension can make. It is small (3 functions) but it sits on the trust
 * boundary between the extension runtime and the host. We want every branch
 * pinned so a future refactor cannot quietly widen access.
 */

function makeManifest(capabilities: ExtensionManifest['capabilities']): ExtensionManifest {
  return {
    id: 'ext-a',
    name: 'ext-a',
    version: '1.0.0',
    capabilities,
  }
}

describe('hasCapability', () => {
  beforeEach(() => {
    runtimeState.manifests.clear()
    runtimeState.capabilityUsage.clear()
  })

  it('returns false when no manifest is registered for the extension id', () => {
    expect(hasCapability('unknown', 'llm.tools')).toBe(false)
  })

  it('returns true when the capability is in the manifest capabilities array', () => {
    runtimeState.manifests.set('ext-a', makeManifest(['llm.tools', 'ui.menu']))
    expect(hasCapability('ext-a', 'llm.tools')).toBe(true)
    expect(hasCapability('ext-a', 'ui.menu')).toBe(true)
  })

  it('returns false when the capability is missing from the manifest', () => {
    runtimeState.manifests.set('ext-a', makeManifest(['ui.menu']))
    expect(hasCapability('ext-a', 'llm.tools')).toBe(false)
  })

  it('returns false for an empty capabilities array', () => {
    runtimeState.manifests.set('ext-a', makeManifest([]))
    expect(hasCapability('ext-a', 'ui.menu')).toBe(false)
    expect(hasCapability('ext-a', 'storage.kv')).toBe(false)
  })

  it('isolates state between different extension ids', () => {
    runtimeState.manifests.set('ext-a', makeManifest(['llm.tools']))
    runtimeState.manifests.set('ext-b', makeManifest(['storage.kv']))

    expect(hasCapability('ext-a', 'storage.kv')).toBe(false)
    expect(hasCapability('ext-b', 'llm.tools')).toBe(false)
    expect(hasCapability('ext-a', 'llm.tools')).toBe(true)
    expect(hasCapability('ext-b', 'storage.kv')).toBe(true)
  })

  it('distinguishes every Capability literal', () => {
    const every: Capability[] = [
      'ui.menu',
      'ui.mainView',
      'llm.tools',
      'events.subscribe',
      'events.publish',
      'queue.publish',
      'queue.consume',
      'storage.kv',
      'storage.files',
      'host.notifications',
      'host.conversations.read',
      'host.projects.read',
      'host.conversations.write',
    ]
    runtimeState.manifests.set('ext-a', makeManifest(every))

    // Every literal must be detected individually — a typo in the Capability
    // union would surface as a missing-true here.
    for (const cap of every) {
      expect(hasCapability('ext-a', cap)).toBe(true)
    }
  })

  it('does not leak across test cases via the global manifest map', () => {
    // If a previous test left a manifest behind, this would still pass even
    // with a fresh id. We assert the negative case to pin the lookup.
    expect(hasCapability('definitely-not-installed', 'llm.tools')).toBe(false)
  })
})

describe('trackCapability', () => {
  beforeEach(() => {
    runtimeState.manifests.clear()
    runtimeState.capabilityUsage.clear()
  })

  it('records a capability usage entry for a previously unseen extension id', () => {
    trackCapability('ext-a', 'llm.tools')
    const set = runtimeState.capabilityUsage.get('ext-a')
    expect(set).toBeDefined()
    expect(set?.has('llm.tools')).toBe(true)
  })

  it('adds a new capability to an existing usage set', () => {
    trackCapability('ext-a', 'ui.menu')
    trackCapability('ext-a', 'llm.tools')

    const set = runtimeState.capabilityUsage.get('ext-a')
    expect(set?.has('ui.menu')).toBe(true)
    expect(set?.has('llm.tools')).toBe(true)
    expect(set?.size).toBe(2)
  })

  it('is idempotent — calling with the same capability does not duplicate', () => {
    trackCapability('ext-a', 'llm.tools')
    trackCapability('ext-a', 'llm.tools')
    trackCapability('ext-a', 'llm.tools')

    const set = runtimeState.capabilityUsage.get('ext-a')
    expect(set?.size).toBe(1)
  })

  it('isolates state between different extension ids', () => {
    trackCapability('ext-a', 'llm.tools')
    trackCapability('ext-b', 'storage.kv')

    expect(runtimeState.capabilityUsage.get('ext-a')?.has('storage.kv')).toBe(false)
    expect(runtimeState.capabilityUsage.get('ext-b')?.has('llm.tools')).toBe(false)
  })

  it('does not touch the manifest map (capability tracking is separate from authorization)', () => {
    trackCapability('ext-a', 'llm.tools')
    // Manifests map is unaffected — hasCapability() should still return false
    // unless a manifest has been registered.
    expect(hasCapability('ext-a', 'llm.tools')).toBe(false)
  })

  it('preserves usage across subsequent manifest registrations (debug / audit data)', () => {
    trackCapability('ext-a', 'llm.tools')
    runtimeState.manifests.set('ext-a', makeManifest(['llm.tools']))

    // Usage was tracked before the manifest was registered, but the Set is
    // keyed by extension id and is not invalidated.
    expect(runtimeState.capabilityUsage.get('ext-a')?.has('llm.tools')).toBe(true)
  })
})

describe('capabilityUnauthorized', () => {
  it('returns a structured ok:false result with the unauthorized error code', () => {
    const result = capabilityUnauthorized('ext-a', 'llm.tools')
    expect(isErrorResult(result)).toBe(true)
    expect(result).toMatchObject({ ok: false, error: { code: 'unauthorized' } })
  })

  it('embeds the extension id and capability name in the error message', () => {
    const result = capabilityUnauthorized('my-extension', 'host.conversations.write')
    expect(isErrorResult(result)).toBe(true)
    if (!isErrorResult(result)) throw new Error('expected error result')

    expect(result.error.message).toContain('my-extension')
    expect(result.error.message).toContain('host.conversations.write')
    // And it should be a single, human-readable line.
    expect(result.error.message).toMatch(/^Extension .+ missing capability .+$/)
  })

  it('produces stable, unique messages for distinct inputs', () => {
    // We narrow through isErrorResult to get the message field — same pattern
    // as validation.test.ts. capabilityUnauthorized always returns ok:false,
    // but the public type is the full ExtensionHostCallResult union.
    const a = capabilityUnauthorized('ext-a', 'llm.tools')
    const b = capabilityUnauthorized('ext-a', 'storage.kv')
    const c = capabilityUnauthorized('ext-b', 'llm.tools')

    expect(isErrorResult(a)).toBe(true)
    expect(isErrorResult(b)).toBe(true)
    expect(isErrorResult(c)).toBe(true)
    if (!isErrorResult(a) || !isErrorResult(b) || !isErrorResult(c)) {
      throw new Error('all three should be error results')
    }

    expect(a.error.message).not.toBe(b.error.message)
    expect(a.error.message).not.toBe(c.error.message)
    expect(b.error.message).not.toBe(c.error.message)
  })

  it('is a pure function — does not mutate runtime state', () => {
    runtimeState.manifests.clear()
    runtimeState.capabilityUsage.clear()

    capabilityUnauthorized('ext-a', 'llm.tools')
    expect(runtimeState.capabilityUsage.size).toBe(0)
    expect(runtimeState.manifests.size).toBe(0)
  })
})

describe('capability gate — integration with host API surface', () => {
  beforeEach(() => {
    runtimeState.manifests.clear()
    runtimeState.capabilityUsage.clear()
  })

  it('the typical host.ts pattern: hasCapability() gates, trackCapability() records', () => {
    // This mirrors how host.ts uses the two helpers back-to-back.
    runtimeState.manifests.set('ext-a', makeManifest(['host.notifications']))

    if (!hasCapability('ext-a', 'host.notifications')) {
      throw new Error('expected authorized')
    }
    trackCapability('ext-a', 'host.notifications')

    // After the call, the usage map records the access.
    expect(runtimeState.capabilityUsage.get('ext-a')?.has('host.notifications')).toBe(true)
  })

  it('the denied path returns the capabilityUnauthorized shape and does not record usage', () => {
    runtimeState.manifests.set('ext-a', makeManifest(['ui.menu'])) // missing host.conversations.write

    const result = hasCapability('ext-a', 'host.conversations.write')
      ? null
      : capabilityUnauthorized('ext-a', 'host.conversations.write')

    expect(result).not.toBeNull()
    expect(isErrorResult(result)).toBe(true)
    // Crucially, denied access must not pollute the usage map.
    // (The Map entry simply does not exist — that is the correct "no record" shape.)
    expect(runtimeState.capabilityUsage.has('ext-a')).toBe(false)
  })

  it('the allowed path records usage so audit/debug consumers can see the call happened', () => {
    runtimeState.manifests.set('ext-a', makeManifest(['host.conversations.write']))

    const denied = hasCapability('ext-a', 'host.conversations.write')
      ? null
      : capabilityUnauthorized('ext-a', 'host.conversations.write')
    expect(denied).toBeNull()
    if (!hasCapability('ext-a', 'host.conversations.write')) {
      throw new Error('expected authorized')
    }
    trackCapability('ext-a', 'host.conversations.write')

    expect(runtimeState.capabilityUsage.get('ext-a')?.has('host.conversations.write')).toBe(true)
  })
})
