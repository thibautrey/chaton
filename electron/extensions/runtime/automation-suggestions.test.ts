import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Test suite for `electron/extensions/runtime/automation-suggestions.ts`.
 *
 * Strategy: The module reads and writes a single `app_settings` row under
 * `automation_suggestion_history`, plus queries conversation message cache
 * and automation rules. We mock the three DB boundaries so the module's
 * pure-ish logic can be exercised in isolation.
 *
 * What we cover:
 *   - pattern matching against user text (both English and French signals)
 *   - history counter bookkeeping (first-seen, last-seen, count, lastConversationId)
 *   - threshold gates (count >= 3, first-seen > 12h ago, last-suggested cooldown 14d)
 *   - the "automation already exists" short-circuit
 *   - notification payload shape and host-call routing
 *   - history persistence (save is always called once per non-no-op invocation)
 *   - the lastSuggestedAt timestamp bookkeeping around notification
 *   - defensive parsing of malformed message payloads
 *
 * Time control: We use vi.useFakeTimers + vi.setSystemTime to make the
 *   "first seen > 12h ago" and "last suggested < 14d ago" gates deterministic.
 *
 * Note: `maybeSuggestAutomationForConversation` returns `void` — the
 *   side-effects we assert on are the prepared DB write and the hostCall.
 *
 * Important behavior to remember when writing assertions:
 *   - The function early-returns when the joined user text is < 20 chars
 *     (no DB write at all).
 *   - The function always calls saveSuggestionHistory at the end of every
 *     non-empty-text invocation, even if no pattern matched (history is
 *     serialized as `{}` in that case).
 *   - The "automation already exists" check is inside the per-pattern loop,
 *     so it skips just the entry-bookkeeping for that pattern; saveSuggestionHistory
 *     still runs after the loop.
 */

type HostCallSignature = (
  extensionId: string,
  method: string,
  params?: Record<string, unknown>,
) => { ok: true; data: unknown } | Promise<{ ok: true; data: unknown }>

// --- Mock surface ------------------------------------------------------------

const getDbMock = vi.fn<() => unknown>(() => ({ db: true }))
const prepareMock = vi.fn<() => unknown>(() => ({}))
const runMock = vi.fn<(...args: unknown[]) => unknown>(() => ({ changes: 0 }))
const getMock = vi.fn<(...args: unknown[]) => unknown>(() => undefined)
const listAutomationRulesMock = vi.fn<() => unknown[]>(() => [])
const listConversationMessagesCacheMock = vi.fn<() => unknown[]>(() => [])

vi.mock('../../db/index.js', () => ({
  getDb: getDbMock,
}))

vi.mock('../../db/repos/automation.js', () => ({
  listAutomationRules: listAutomationRulesMock,
}))

vi.mock('../../db/repos/conversations.js', () => ({
  listConversationMessagesCache: listConversationMessagesCacheMock,
}))

// --- Helpers -----------------------------------------------------------------

type MessageCacheRow = {
  id: string
  conversation_id: string
  role: string
  payload_json: string
  created_at: string
  updated_at: string
}

/**
 * Build a conversation message cache row. Mirrors the DB shape used by
 * `listConversationMessagesCache` (see electron/db/repos/conversations.ts).
 *
 * `padding` lets us round out short signal words so the joined user text
 * crosses the 20-char threshold enforced by the module.
 */
function messageRow(role: 'user' | 'assistant', content: unknown, padding = ''): MessageCacheRow {
  return {
    id: `m-${Math.random().toString(36).slice(2)}`,
    conversation_id: 'conv-1',
    role,
    payload_json: JSON.stringify({ content }),
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  }
  // `padding` is intentionally accepted for clarity in test fixtures that
  // combine a short signal word with surrounding context. The DB row does
  // not embed padding — the caller is expected to add it to the content
  // string itself before calling.
  void padding
}

type AutomationRuleRow = {
  id: string
  name: string
  enabled: number
  trigger_topic: string
  trigger_data: string | null
  conditions_json: string
  actions_json: string
  cooldown_ms: number
  run_once: number
  last_triggered_at: string | null
  created_at: string
  updated_at: string
}

/**
 * Build an automation rule row. Mirrors the DB shape used by
 * `listAutomationRules` (see electron/db/repos/automation.ts).
 */
function automationRule(
  name: string,
  opts: { enabled?: number; actionsJson?: string } = {}
): AutomationRuleRow {
  return {
    id: `rule-${name}`,
    name,
    enabled: opts.enabled ?? 1,
    trigger_topic: 'cron',
    trigger_data: null,
    conditions_json: '{}',
    actions_json: opts.actionsJson ?? JSON.stringify([{ type: 'noop' }]),
    cooldown_ms: 0,
    run_once: 0,
    last_triggered_at: null,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  }
}

/**
 * The module writes history via `db.prepare(...).run(...)` against the
 * `app_settings` table. We capture the value passed to `run` so tests can
 * inspect the persisted JSON without needing a real SQLite handle.
 */
function lastPersistedHistory(): Record<string, unknown> {
  for (const call of runMock.mock.calls) {
    const args = call as unknown as unknown[]
    if (args[0] === 'automation_suggestion_history') {
      const json = args[1] as string
      return JSON.parse(json) as Record<string, unknown>
    }
  }
  throw new Error('no history write was observed')
}

/** True if any runMock call was made with the history settings key. */
function wasHistoryPersisted(): boolean {
  return runMock.mock.calls.some((call) => {
    const args = call as unknown as unknown[]
    return args[0] === 'automation_suggestion_history'
  })
}

// --- Suite -------------------------------------------------------------------

describe('maybeSuggestAutomationForConversation', () => {
  let hostCall: ReturnType<typeof vi.fn<HostCallSignature>>
  let maybeSuggest: typeof import('./automation-suggestions.js').maybeSuggestAutomationForConversation

  beforeEach(async () => {
    vi.clearAllMocks()
    // Use a fixed clock so "now" is deterministic and time-relative gates can be advanced.
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-06-03T12:00:00.000Z'))
    getDbMock.mockReturnValue({
      db: true,
      prepare: prepareMock,
    })
    prepareMock.mockReturnValue({ run: runMock, get: getMock, all: vi.fn(() => []) })
    runMock.mockReturnValue({ changes: 0 })
    getMock.mockReturnValue(undefined)
    listAutomationRulesMock.mockReturnValue([])
    listConversationMessagesCacheMock.mockReturnValue([])
    hostCall = vi.fn<HostCallSignature>(async () => ({ ok: true as const, data: null }))
    const mod = await import('./automation-suggestions.js')
    maybeSuggest = mod.maybeSuggestAutomationForConversation
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  // --- Text extraction & early-exit ---------------------------------------

  describe('text extraction', () => {
    it('returns immediately when the conversation has no user messages', async () => {
      listConversationMessagesCacheMock.mockReturnValueOnce([])
      await maybeSuggest('conv-1', hostCall)
      expect(hostCall).not.toHaveBeenCalled()
      // No history is written for an empty conversation.
      expect(wasHistoryPersisted()).toBe(false)
    })

    it('ignores non-user messages when extracting text', async () => {
      listConversationMessagesCacheMock.mockReturnValueOnce([
        messageRow('assistant', 'I can help with that today for sure'),
      ])
      await maybeSuggest('conv-1', hostCall)
      // No text means no pattern match, but the joined assistant text is also
      // short — confirm via the early-return path.
      expect(hostCall).not.toHaveBeenCalled()
      expect(wasHistoryPersisted()).toBe(false)
    })

    it('skips messages whose payload_json is malformed JSON', async () => {
      listConversationMessagesCacheMock.mockReturnValueOnce([
        {
          id: 'm-bad',
          conversation_id: 'conv-1',
          role: 'user',
          payload_json: 'not valid json {',
          created_at: '2026-01-01T00:00:00.000Z',
          updated_at: '2026-01-01T00:00:00.000Z',
        },
      ])
      await maybeSuggest('conv-1', hostCall)
      expect(hostCall).not.toHaveBeenCalled()
      expect(wasHistoryPersisted()).toBe(false)
    })

    it('treats user text shorter than 20 chars as a no-op', async () => {
      listConversationMessagesCacheMock.mockReturnValueOnce([messageRow('user', 'weather')])
      await maybeSuggest('conv-1', hostCall)
      expect(hostCall).not.toHaveBeenCalled()
      expect(wasHistoryPersisted()).toBe(false)
    })

    it('joins array content text parts with newlines and lowercases the result', async () => {
      listConversationMessagesCacheMock.mockReturnValueOnce([
        messageRow('user', [
          { type: 'text', text: 'Tell me the WEATHER for tomorrow please' },
          { type: 'image_url', image_url: 'x' },
        ]),
      ])
      await maybeSuggest('conv-1', hostCall)
      // Pattern matched on the lowercased "weather" token. With count=1 (first time),
      // no notification fires yet — but the history entry should be persisted.
      expect(hostCall).not.toHaveBeenCalled()
      const persisted = lastPersistedHistory()
      const entry = persisted['weather-check'] as { count: number }
      expect(entry.count).toBe(1)
    })

    it('skips array content parts that are not text-typed', async () => {
      listConversationMessagesCacheMock.mockReturnValueOnce([
        messageRow('user', [{ type: 'image_url', image_url: 'x' }]),
      ])
      await maybeSuggest('conv-1', hostCall)
      expect(hostCall).not.toHaveBeenCalled()
      // No text was extracted, so the early-return path is taken.
      expect(wasHistoryPersisted()).toBe(false)
    })

    it('skips array content text parts whose text is empty/whitespace', async () => {
      listConversationMessagesCacheMock.mockReturnValueOnce([
        messageRow('user', [{ type: 'text', text: '   ' }]),
      ])
      await maybeSuggest('conv-1', hostCall)
      expect(hostCall).not.toHaveBeenCalled()
      expect(wasHistoryPersisted()).toBe(false)
    })

    it('keeps only user messages when joining across multiple rows', async () => {
      listConversationMessagesCacheMock.mockReturnValueOnce([
        messageRow('assistant', 'the weather is fine out there today'),
        messageRow('user', 'totally agree, the weather is nice today'),
      ])
      await maybeSuggest('conv-1', hostCall)
      const persisted = lastPersistedHistory()
      const entry = persisted['weather-check'] as { count: number }
      expect(entry.count).toBe(1)
    })
  })

  // --- Pattern detection ---------------------------------------------------

  describe('pattern detection', () => {
    it.each([
      'what is the weather like today',
      'will it rain later this afternoon',
      'what is the temperature in Paris right now',
      'can you give me the forecast for tomorrow',
      'meteo pour demain s il vous plait',
    ])('detects the weather-check pattern in: %s', async (text) => {
      listConversationMessagesCacheMock.mockReturnValueOnce([messageRow('user', text)])
      await maybeSuggest('conv-1', hostCall)
      const persisted = lastPersistedHistory()
      expect(persisted['weather-check']).toBeDefined()
      expect(persisted['meeting-summary']).toBeUndefined()
    })

    it.each([
      'give me a meeting summary from yesterday please',
      'I need a summary of a meeting I missed yesterday',
      'please summarize meeting notes from the team standup',
      'can you draft a meeting recap for the design review',
      'review the meeting notes I have from last week',
    ])('detects the meeting-summary pattern in: %s', async (text) => {
      listConversationMessagesCacheMock.mockReturnValueOnce([messageRow('user', text)])
      await maybeSuggest('conv-1', hostCall)
      const persisted = lastPersistedHistory()
      expect(persisted['meeting-summary']).toBeDefined()
      expect(persisted['weather-check']).toBeUndefined()
    })

    it('does not match any pattern when no signal is present (but still saves empty history)', async () => {
      listConversationMessagesCacheMock.mockReturnValueOnce([
        messageRow('user', 'please translate this paragraph into French for me today'),
      ])
      await maybeSuggest('conv-1', hostCall)
      expect(hostCall).not.toHaveBeenCalled()
      // History is still saved (as `{}`) so that the getSuggestionHistory call
      // is exercised in a steady state — the function always persists.
      expect(wasHistoryPersisted()).toBe(true)
      const persisted = lastPersistedHistory()
      expect(persisted['weather-check']).toBeUndefined()
      expect(persisted['meeting-summary']).toBeUndefined()
    })

    it('counts both patterns independently when both signals appear', async () => {
      listConversationMessagesCacheMock.mockReturnValueOnce([
        messageRow(
          'user',
          'after the meeting summary I want to discuss the weather forecast for tomorrow',
        ),
      ])
      await maybeSuggest('conv-1', hostCall)
      const persisted = lastPersistedHistory()
      expect((persisted['weather-check'] as { count: number }).count).toBe(1)
      expect((persisted['meeting-summary'] as { count: number }).count).toBe(1)
    })
  })

  // --- History counter -----------------------------------------------------

  describe('history counter', () => {
    it('starts a fresh entry on first sighting of a pattern', async () => {
      getMock.mockReturnValueOnce(undefined) // no prior history row
      listConversationMessagesCacheMock.mockReturnValueOnce([
        messageRow('user', 'tell me the weather forecast for next week please'),
      ])
      await maybeSuggest('conv-1', hostCall)
      const persisted = lastPersistedHistory()
      const entry = persisted['weather-check'] as Record<string, unknown>
      expect(entry.count).toBe(1)
      expect(entry.firstSeenAt).toBe('2026-06-03T12:00:00.000Z')
      expect(entry.lastSeenAt).toBe('2026-06-03T12:00:00.000Z')
      expect(entry.lastConversationId).toBe('conv-1')
      expect(entry.lastSuggestedAt).toBeUndefined()
    })

    it('increments the counter and updates lastSeenAt on subsequent sightings', async () => {
      // Seed history with a 2-count entry first seen long ago.
      getMock.mockReturnValueOnce({
        value: JSON.stringify({
          'weather-check': {
            patternId: 'weather-check',
            count: 2,
            firstSeenAt: '2026-05-01T00:00:00.000Z',
            lastSeenAt: '2026-05-01T00:00:00.000Z',
            lastConversationId: 'conv-prev',
          },
        }),
      })
      listConversationMessagesCacheMock.mockReturnValueOnce([
        messageRow('user', 'will it rain tomorrow afternoon for the trip'),
      ])
      await maybeSuggest('conv-2', hostCall)
      const persisted = lastPersistedHistory()
      const entry = persisted['weather-check'] as Record<string, unknown>
      expect(entry.count).toBe(3)
      expect(entry.firstSeenAt).toBe('2026-05-01T00:00:00.000Z')
      expect(entry.lastSeenAt).toBe('2026-06-03T12:00:00.000Z')
      expect(entry.lastConversationId).toBe('conv-2')
    })

    it('tolerates a stored history whose value is invalid JSON', async () => {
      getMock.mockReturnValueOnce({ value: 'not valid json' })
      listConversationMessagesCacheMock.mockReturnValueOnce([
        messageRow('user', 'can you check the weather forecast for me today'),
      ])
      await maybeSuggest('conv-1', hostCall)
      // Should fall back to empty history and create a fresh entry.
      const persisted = lastPersistedHistory()
      const entry = persisted['weather-check'] as { count: number }
      expect(entry.count).toBe(1)
    })

    it('tolerates a stored history whose parsed value is not an object', async () => {
      getMock.mockReturnValueOnce({ value: JSON.stringify(['not', 'an', 'object']) })
      listConversationMessagesCacheMock.mockReturnValueOnce([
        messageRow('user', 'can you check the weather forecast for me today'),
      ])
      await maybeSuggest('conv-1', hostCall)
      const persisted = lastPersistedHistory()
      const entry = persisted['weather-check'] as { count: number }
      expect(entry.count).toBe(1)
    })

    it('tolerates a stored history whose row has an empty value string', async () => {
      getMock.mockReturnValueOnce({ value: '' })
      listConversationMessagesCacheMock.mockReturnValueOnce([
        messageRow('user', 'can you check the weather forecast for me today'),
      ])
      await maybeSuggest('conv-1', hostCall)
      const persisted = lastPersistedHistory()
      const entry = persisted['weather-check'] as { count: number }
      expect(entry.count).toBe(1)
    })
  })

  // --- Threshold gates for notification -----------------------------------

  describe('notification threshold', () => {
    it('does not notify before the pattern has been seen at least 3 times', async () => {
      // One prior sighting — this new sighting brings the count to 2, which
      // is still below the MIN_PATTERN_COUNT=3 threshold.
      getMock.mockReturnValueOnce({
        value: JSON.stringify({
          'weather-check': {
            patternId: 'weather-check',
            count: 1,
            firstSeenAt: '2026-05-01T00:00:00.000Z', // > 12h ago
            lastSeenAt: '2026-06-02T00:00:00.000Z',
            lastConversationId: 'conv-prev',
          },
        }),
      })
      listConversationMessagesCacheMock.mockReturnValueOnce([
        messageRow('user', 'how is the weather today for my hike'),
      ])
      await maybeSuggest('conv-1', hostCall)
      expect(hostCall).not.toHaveBeenCalled()
      // History is still updated but lastSuggestedAt is NOT set.
      const persisted = lastPersistedHistory()
      const entry = persisted['weather-check'] as { count: number; lastSuggestedAt?: string }
      expect(entry.count).toBe(2)
      expect(entry.lastSuggestedAt).toBeUndefined()
    })

    it('does not notify when the first sighting was less than 12h ago', async () => {
      // 3 sightings, but firstSeenAt is only 1h old.
      getMock.mockReturnValueOnce({
        value: JSON.stringify({
          'weather-check': {
            patternId: 'weather-check',
            count: 3,
            firstSeenAt: '2026-06-03T11:00:00.000Z', // 1h before now
            lastSeenAt: '2026-06-03T11:00:00.000Z',
            lastConversationId: 'conv-prev',
          },
        }),
      })
      listConversationMessagesCacheMock.mockReturnValueOnce([
        messageRow('user', 'how is the weather today for my hike'),
      ])
      await maybeSuggest('conv-1', hostCall)
      expect(hostCall).not.toHaveBeenCalled()
    })

    it('does not notify when the previous suggestion is within the 14-day cooldown', async () => {
      // 3 sightings, first long ago, but lastSuggestedAt was 2d ago.
      getMock.mockReturnValueOnce({
        value: JSON.stringify({
          'weather-check': {
            patternId: 'weather-check',
            count: 3,
            firstSeenAt: '2026-05-01T00:00:00.000Z',
            lastSeenAt: '2026-06-01T00:00:00.000Z',
            lastConversationId: 'conv-prev',
            lastSuggestedAt: '2026-06-01T12:00:00.000Z', // 2d before now
          },
        }),
      })
      listConversationMessagesCacheMock.mockReturnValueOnce([
        messageRow('user', 'how is the weather today for my hike'),
      ])
      await maybeSuggest('conv-1', hostCall)
      expect(hostCall).not.toHaveBeenCalled()
    })

    it('notifies when the count, span, and cooldown gates are all met', async () => {
      getMock.mockReturnValueOnce({
        value: JSON.stringify({
          'weather-check': {
            patternId: 'weather-check',
            count: 3,
            firstSeenAt: '2026-05-15T00:00:00.000Z', // 19d before now
            lastSeenAt: '2026-06-02T00:00:00.000Z',
            lastConversationId: 'conv-prev',
            lastSuggestedAt: '2026-05-20T00:00:00.000Z', // 14d before now
          },
        }),
      })
      listConversationMessagesCacheMock.mockReturnValueOnce([
        messageRow('user', 'how is the weather today for my hike'),
      ])
      await maybeSuggest('conv-1', hostCall)
      expect(hostCall).toHaveBeenCalledTimes(1)
      const persisted = lastPersistedHistory()
      const entry = persisted['weather-check'] as { count: number; lastSuggestedAt?: string }
      expect(entry.count).toBe(4)
      expect(entry.lastSuggestedAt).toBe('2026-06-03T12:00:00.000Z')
    })
  })

  // --- Existing-automation short-circuit ----------------------------------

  describe('existing automation', () => {
    it('skips the entry-bookkeeping but still persists history when a matching enabled rule already exists', async () => {
      // The pattern is detected, but the rule exists, so the inner loop
      // body is skipped via `continue`. The saveSuggestionHistory call still
      // runs at the end of the function with whatever history was loaded.
      getMock.mockReturnValueOnce(undefined) // empty history
      listAutomationRulesMock.mockReturnValueOnce([
        automationRule('Weather check', {
          enabled: 1,
          actionsJson: JSON.stringify([{ type: 'notify' }]),
        }),
      ])
      listConversationMessagesCacheMock.mockReturnValueOnce([
        messageRow('user', 'how is the weather today for my hike'),
      ])
      await maybeSuggest('conv-1', hostCall)
      expect(hostCall).not.toHaveBeenCalled()
      // History is still saved (as `{}`) — the function persists unconditionally
      // after a non-empty text.
      expect(wasHistoryPersisted()).toBe(true)
      const persisted = lastPersistedHistory()
      expect(persisted['weather-check']).toBeUndefined()
    })

    it('does not match against disabled rules', async () => {
      // The needle "weather check" matches the rule's name, but the rule is disabled,
      // so the pattern should still be processed normally.
      getMock.mockReturnValueOnce(undefined) // no history yet
      listAutomationRulesMock.mockReturnValueOnce([automationRule('Weather check', { enabled: 0 })])
      listConversationMessagesCacheMock.mockReturnValueOnce([
        messageRow('user', 'how is the weather today for my hike'),
      ])
      await maybeSuggest('conv-1', hostCall)
      // No notify (count is 1), but a history entry was written.
      expect(hostCall).not.toHaveBeenCalled()
      const persisted = lastPersistedHistory()
      const entry = persisted['weather-check'] as { count: number }
      expect(entry.count).toBe(1)
    })

    it('matches case-insensitively against the rule name and actions JSON', async () => {
      getMock.mockReturnValueOnce(undefined)
      listAutomationRulesMock.mockReturnValueOnce([
        {
          ...automationRule('placeholder', { enabled: 1, actionsJson: '[]' }),
          name: 'WEATHER CHECK custom',
        },
      ])
      listConversationMessagesCacheMock.mockReturnValueOnce([
        messageRow('user', 'how is the weather today for my hike'),
      ])
      await maybeSuggest('conv-1', hostCall)
      expect(hostCall).not.toHaveBeenCalled()
      // The pattern was short-circuited, so no history entry is written.
      const persisted = lastPersistedHistory()
      expect(persisted['weather-check']).toBeUndefined()
    })
  })

  // --- Notification payload -------------------------------------------------

  describe('notification payload', () => {
    type NotifyArgs = [string, string, Record<string, unknown>]

    function firstCallArgs(): NotifyArgs {
      const call = hostCall.mock.calls[0]
      if (!call) throw new Error('hostCall was not invoked')
      return call as unknown as NotifyArgs
    }

    function setupWeatherNotifyGate() {
      // Seed history with a weather-check entry that meets all notification gates.
      getMock.mockReturnValueOnce({
        value: JSON.stringify({
          'weather-check': {
            patternId: 'weather-check',
            count: 5,
            firstSeenAt: '2026-05-01T00:00:00.000Z',
            lastSeenAt: '2026-06-02T00:00:00.000Z',
            lastConversationId: 'conv-prev',
            lastSuggestedAt: '2026-05-01T00:00:00.000Z', // well outside the 14d window
          },
        }),
      })
      listConversationMessagesCacheMock.mockReturnValueOnce([
        messageRow('user', 'how is the weather today for my hike'),
      ])
    }

    function setupMeetingNotifyGate() {
      getMock.mockReturnValueOnce({
        value: JSON.stringify({
          'meeting-summary': {
            patternId: 'meeting-summary',
            count: 4,
            firstSeenAt: '2026-05-01T00:00:00.000Z',
            lastSeenAt: '2026-06-02T00:00:00.000Z',
            lastConversationId: 'conv-prev',
            lastSuggestedAt: '2026-05-01T00:00:00.000Z',
          },
        }),
      })
      listConversationMessagesCacheMock.mockReturnValueOnce([
        messageRow('user', 'please give me a meeting summary from yesterday'),
      ])
    }

    it('routes the call to the @chaton/automation extension and notifications.notify method', async () => {
      setupWeatherNotifyGate()
      await maybeSuggest('conv-1', hostCall)
      expect(hostCall).toHaveBeenCalledTimes(1)
      const [extId, method] = firstCallArgs()
      expect(extId).toBe('@chaton/automation')
      expect(method).toBe('notifications.notify')
    })

    it('includes the pattern title, body, and deeplink link in the params', async () => {
      setupWeatherNotifyGate()
      await maybeSuggest('conv-1', hostCall)
      const params = firstCallArgs()[2]
      expect(params.title).toBe('You often ask for the weather')
      expect(params.body).toContain('check the weather on a schedule')
      expect(params.link).toEqual({
        type: 'deeplink',
        href: 'automation-suggestion:open',
        label: 'Review automation',
      })
    })

    it('embeds a fully-populated automationSuggestionDraft in the meta payload', async () => {
      setupWeatherNotifyGate()
      await maybeSuggest('conv-1', hostCall)
      const params = firstCallArgs()[2]
      const draft = (params.meta as { automationSuggestionDraft: Record<string, unknown> })
        .automationSuggestionDraft
      expect(draft).toEqual({
        name: 'Weather check',
        instruction:
          'Check the weather forecast for the user and send a concise notification with the conditions and important changes.',
        trigger: 'cron',
        actionType: 'executeAndNotify',
        cooldown: 86_400_000,
      })
    })

    it('embeds a fully-populated automationSuggestionDraft for the meeting-summary pattern', async () => {
      setupMeetingNotifyGate()
      await maybeSuggest('conv-1', hostCall)
      const draft = (
        firstCallArgs()[2].meta as { automationSuggestionDraft: Record<string, unknown> }
      ).automationSuggestionDraft
      expect(draft.name).toBe('Meeting summary')
      expect(draft.trigger).toBe('cron')
      expect(draft.actionType).toBe('executeAndNotify')
      expect(draft.cooldown).toBe(86_400_000)
      expect(typeof draft.instruction).toBe('string')
    })

    it('does not throw when hostCall rejects (the fire-and-forget path is swallowed)', async () => {
      setupWeatherNotifyGate()
      const rejecting = vi.fn<HostCallSignature>(async () => {
        throw new Error('not available')
      })
      // The fire-and-forget Promise.catch() swallows the rejection, so the
      // caller never sees it.
      await expect(Promise.resolve(maybeSuggest('conv-1', rejecting))).resolves.toBeUndefined()
    })
  })

  // --- History persistence --------------------------------------------------

  describe('history persistence', () => {
    it('persists the history row after every non-no-op invocation, even when nothing notifies', async () => {
      getMock.mockReturnValueOnce(undefined)
      listConversationMessagesCacheMock.mockReturnValueOnce([
        messageRow('user', 'how is the weather today for my hike'),
      ])
      await maybeSuggest('conv-1', hostCall)
      // Count is 1, so no notify. But the history row was still written.
      expect(hostCall).not.toHaveBeenCalled()
      const persisted = lastPersistedHistory()
      expect(persisted['weather-check']).toBeDefined()
    })

    it('persists an empty history object when no pattern is detected', async () => {
      listConversationMessagesCacheMock.mockReturnValueOnce([
        messageRow('user', 'help me write a poem about cats today please'),
      ])
      await maybeSuggest('conv-1', hostCall)
      expect(hostCall).not.toHaveBeenCalled()
      expect(wasHistoryPersisted()).toBe(true)
      const persisted = lastPersistedHistory()
      expect(persisted['weather-check']).toBeUndefined()
      expect(persisted['meeting-summary']).toBeUndefined()
    })

    it('passes the settings key, serialized JSON, and a now-iso timestamp to .run()', async () => {
      getMock.mockReturnValueOnce(undefined)
      listConversationMessagesCacheMock.mockReturnValueOnce([
        messageRow('user', 'how is the weather today for my hike'),
      ])
      await maybeSuggest('conv-1', hostCall)
      const saveCall = runMock.mock.calls.find((call) => {
        const args = call as unknown as unknown[]
        return args[0] === 'automation_suggestion_history'
      })
      expect(saveCall).toBeDefined()
      const args = saveCall as unknown as unknown[]
      expect(args[0]).toBe('automation_suggestion_history')
      expect(typeof args[1]).toBe('string')
      expect(JSON.parse(args[1] as string)).toBeTypeOf('object')
      // The third arg is a now-iso timestamp captured before serialization.
      expect(typeof args[2]).toBe('string')
      expect(() => new Date(args[2] as string).toISOString()).not.toThrow()
    })
  })
})
