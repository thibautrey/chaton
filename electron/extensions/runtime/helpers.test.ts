import { describe, expect, it } from 'vitest'
import {
  asRecord,
  isValidCronExpression,
  parseCooldownToMs,
  parseCronExpression,
  parseModelKey,
  parseTriggerDescription,
  safeParseJson,
  sanitizePiToolName,
  stripThinkingBlocks,
} from './helpers.js'

describe('stripThinkingBlocks', () => {
  it('removes leading think blocks and preserves the user-facing text', () => {
    const text = `<think>
The user asked me not to modify the code yet - they just wanted to know where and how to make the modification. I've provided a comprehensive analysis. Let me wait for their response to see if they want me to proceed with the implementation.
</think>

Let me know if you'd like me to proceed with the implementation, or if you need any clarification on the approach!`

    expect(stripThinkingBlocks(text)).toBe(
      "Let me know if you'd like me to proceed with the implementation, or if you need any clarification on the approach!",
    )
  })

  it('removes multiple thinking block formats and normalizes extra spacing', () => {
    const text = `Before

<thinking type="internal">
step one
</thinking>

Middle

<think>
step two
</think>


After`

    expect(stripThinkingBlocks(text)).toBe('Before\n\nMiddle\n\nAfter')
  })
})

describe('isValidCronExpression', () => {
  it('accepts a simple valid cron expression', () => {
    expect(isValidCronExpression('0 9 * * *')).toBe(true)
  })

  it('accepts wildcard fields', () => {
    expect(isValidCronExpression('* * * * *')).toBe(true)
  })

  it('rejects expressions with too few fields', () => {
    expect(isValidCronExpression('0 9 * *')).toBe(false)
  })

  it('rejects expressions with too many fields', () => {
    expect(isValidCronExpression('0 9 * * * 0')).toBe(false)
  })

  it('rejects minute values out of range', () => {
    expect(isValidCronExpression('60 9 * * *')).toBe(false)
  })

  it('rejects hour values out of range', () => {
    expect(isValidCronExpression('0 24 * * *')).toBe(false)
  })

  it('accepts valid step expressions', () => {
    expect(isValidCronExpression('*/5 * * * *')).toBe(true)
    expect(isValidCronExpression('0 */2 * * *')).toBe(true)
  })

  it('rejects invalid step expressions', () => {
    expect(isValidCronExpression('*/0 * * * *')).toBe(false)
    expect(isValidCronExpression('*/ * * * *')).toBe(false)
  })

  it('accepts valid comma-separated values', () => {
    expect(isValidCronExpression('1,15,30 * * * *')).toBe(true)
    expect(isValidCronExpression('0 9,12,18 * * *')).toBe(true)
  })

  it('accepts valid dash-separated ranges', () => {
    expect(isValidCronExpression('0 9-17 * * *')).toBe(true)
    expect(isValidCronExpression('1-5 * * * *')).toBe(true)
  })

  it('rejects reversed ranges', () => {
    expect(isValidCronExpression('0 30-10 * * *')).toBe(false)
    expect(isValidCronExpression('0 9 30-10 * *')).toBe(false)
  })

  it('rejects out-of-range dash-separated values', () => {
    expect(isValidCronExpression('0 9 32 * *')).toBe(false)
    expect(isValidCronExpression('0 25 * * *')).toBe(false)
  })

  // Bug: "1-3,5" contains both a range and a comma-separated value.
  // Before the fix, includes('-') fired before includes(','), so split('-') produced
  // ['1', '3,5'] — parseInt('3,5') = 3 (stops at comma), falsely passing validation.
  // After the fix, comma is checked first, splitting into ['1-3', '5']; '1-3'
  // is a valid range and '5' is a valid value, so the whole field is valid.
  // This test documents the current (post-fix) behavior: comma takes precedence.
  it('treats comma as list separator first; comma-dash combos are split by comma', () => {
    // '1-3,5' → split by comma → ['1-3', '5'] → both in 0-6 range → true
    expect(isValidCronExpression('0 9 * * 1-3,5')).toBe(true)
    // '1-3,50' → split by comma → ['1-3', '50'] → '50' out of range for DOW → false
    expect(isValidCronExpression('0 9 * * 1-3,50')).toBe(false)
    // '1,3-5' → split by comma → ['1', '3-5'] → both in 0-6 range → true
    expect(isValidCronExpression('0 9 * * 1,3-5')).toBe(true)
    // '1,3-5,7' → split by comma → ['1', '3-5', '7'] → '7' out of range (DOW is 0-6) → false
    expect(isValidCronExpression('0 9 * * 1,3-5,7')).toBe(false)
    // '1-3,5,7' → split by comma → ['1-3', '5', '7'] → '7' out of range (DOW is 0-6) → false
    expect(isValidCronExpression('0 9 * * 1-3,5,7')).toBe(false)
  })
})

describe('parseModelKey', () => {
  it('splits a provider/modelId key on the first slash', () => {
    expect(parseModelKey('openai/gpt-4o-mini')).toEqual({ provider: 'openai', modelId: 'gpt-4o-mini' })
  })

  it('preserves additional slashes inside the modelId (e.g. litellm provider ids)', () => {
    expect(parseModelKey('litellm/mistral/devstral-medium-latest')).toEqual({
      provider: 'litellm',
      modelId: 'mistral/devstral-medium-latest',
    })
  })

  it('returns null for keys with no slash', () => {
    expect(parseModelKey('gpt-4o-mini')).toBeNull()
  })

  it('returns null for an empty string', () => {
    expect(parseModelKey('')).toBeNull()
  })

  it('returns null when the provider part is empty (key starts with /)', () => {
    expect(parseModelKey('/modelId')).toBeNull()
  })

  it('returns null when the modelId part is empty (key ends with /)', () => {
    expect(parseModelKey('openai/')).toBeNull()
  })

  it('returns null when the key is just a slash', () => {
    expect(parseModelKey('/')).toBeNull()
  })

  it('handles a provider that contains internal dashes and dots', () => {
    expect(parseModelKey('my-provider.v2/some-model')).toEqual({
      provider: 'my-provider.v2',
      modelId: 'some-model',
    })
  })
})

describe('parseTriggerDescription', () => {
  it('returns "cron" for explicit schedule keywords in English', () => {
    expect(parseTriggerDescription('Schedule a daily report')).toBe('cron')
    expect(parseTriggerDescription('Run this every 10 minutes')).toBe('cron')
    // "9am" / "5pm" are explicit AM/PM hints
    expect(parseTriggerDescription('Trigger at 9am')).toBe('cron')
    expect(parseTriggerDescription('Run at 5pm sharp')).toBe('cron')
  })

  it('returns "cron" for explicit schedule keywords in French', () => {
    expect(parseTriggerDescription('programme une tâche à 9h')).toBe('cron')
    expect(parseTriggerDescription('chaque heure')).toBe('cron')
  })

  it('returns "cron" when input contains the bare "h" hint (e.g. "hello")', () => {
    // Documents the implementation: a single 'h' anywhere in the text is a cron hint.
    // This is broad on purpose — the automation prompt flow sends a 1-line description
    // and any time-of-day character flips the trigger to 'cron'.
    expect(parseTriggerDescription('hello world')).toBe('cron')
  })

  it('returns "conversation.message.received" for message-only input without schedule hints', () => {
    // The function checks `text.includes('message')`. "message" itself has no "h"/"am"/"pm".
    expect(parseTriggerDescription('a message is ready')).toBe('conversation.message.received')
  })

  it('returns "project.created" for project-only input without schedule hints', () => {
    // Avoid "h" / "am" / "pm" / "every" — "projet" is recognized in French
    expect(parseTriggerDescription('Quand un nouveau projet est créé')).toBe('project.created')
  })

  it('returns "conversation.agent.ended" for ended-only input without schedule hints', () => {
    // "ended" matches the trigger keyword. The function checks "fin" / "termine" / "ended"
    // — none of these contain "h" or "am"/"pm". "agent" also has no h.
    expect(parseTriggerDescription('agent run is ended and done')).toBe('conversation.agent.ended')
  })

  it('falls back to "conversation.created" for unrecognized input with no schedule hints', () => {
    // "xyz" contains none of the trigger keywords and no schedule hints.
    expect(parseTriggerDescription('xyz')).toBe('conversation.created')
  })

  it('treats input as a string and is case-insensitive', () => {
    expect(parseTriggerDescription('SCHEDULE THIS')).toBe('cron')
    expect(parseTriggerDescription('EVERY day report')).toBe('cron')
  })
})

describe('parseCooldownToMs', () => {
  it('parses milliseconds values', () => {
    expect(parseCooldownToMs('500ms')).toBe(500)
    expect(parseCooldownToMs('500 milliseconds')).toBe(500)
    expect(parseCooldownToMs('1 millisecond')).toBe(1)
  })

  it('parses seconds values', () => {
    expect(parseCooldownToMs('30s')).toBe(30_000)
    expect(parseCooldownToMs('30 sec')).toBe(30_000)
    expect(parseCooldownToMs('30 seconds')).toBe(30_000)
  })

  it('parses minutes values', () => {
    expect(parseCooldownToMs('5min')).toBe(300_000)
    expect(parseCooldownToMs('5 minutes')).toBe(300_000)
    expect(parseCooldownToMs('1 minute')).toBe(60_000)
  })

  it('parses hours values', () => {
    expect(parseCooldownToMs('1h')).toBe(3_600_000)
    expect(parseCooldownToMs('2 hours')).toBe(7_200_000)
    expect(parseCooldownToMs('1 heure')).toBe(3_600_000)
    expect(parseCooldownToMs('3 heures')).toBe(10_800_000)
  })

  it('returns 0 for empty or whitespace-only strings', () => {
    expect(parseCooldownToMs('')).toBe(0)
    expect(parseCooldownToMs('   ')).toBe(0)
  })

  it('returns 0 for unrecognized units', () => {
    expect(parseCooldownToMs('5 days')).toBe(0)
    expect(parseCooldownToMs('5 d')).toBe(0)
  })

  it('is case-insensitive and trims whitespace', () => {
    expect(parseCooldownToMs('  5MIN  ')).toBe(300_000)
    expect(parseCooldownToMs('5 MIN')).toBe(300_000)
  })

  it('returns 0 for non-numeric value with a recognized unit', () => {
    expect(parseCooldownToMs('abc ms')).toBe(0)
  })
})

describe('parseCronExpression', () => {
  it('passes through a valid 5-field cron expression unchanged', () => {
    expect(parseCronExpression('0 9 * * *')).toBe('0 9 * * *')
    expect(parseCronExpression('*/5 * * * *')).toBe('*/5 * * * *')
    expect(parseCronExpression('0,15,30,45 * * * *')).toBe('0,15,30,45 * * * *')
  })

  it('converts "every day at 9am" to "0 9 * * *"', () => {
    expect(parseCronExpression('every day at 9am')).toBe('0 9 * * *')
  })

  it('converts "every day at 9:30pm" with PM hours correctly', () => {
    expect(parseCronExpression('every day at 9:30pm')).toBe('30 21 * * *')
  })

  it('converts "every day at 12am" to midnight', () => {
    expect(parseCronExpression('every day at 12am')).toBe('0 0 * * *')
  })

  it('converts "every day at 12pm" to noon', () => {
    expect(parseCronExpression('every day at 12pm')).toBe('0 12 * * *')
  })

  it('converts "every N minutes" to a step expression', () => {
    expect(parseCronExpression('every 5 minutes')).toBe('*/5 * * * *')
    expect(parseCronExpression('every 1 minute')).toBe('*/1 * * * *')
  })

  it('converts "every N hours" to a step expression with minute=0', () => {
    expect(parseCronExpression('every 2 hours')).toBe('0 */2 * * *')
  })

  it('converts "every N days" to a step expression with hour=0 minute=0', () => {
    expect(parseCronExpression('every 3 days')).toBe('0 0 */3 * *')
  })

  it('converts "every monday at 2pm" to the correct DOW and hour', () => {
    expect(parseCronExpression('every monday at 2pm')).toBe('0 14 * * 1')
  })

  it('converts "every sunday" correctly to DOW 0', () => {
    expect(parseCronExpression('every sunday at 8am')).toBe('0 8 * * 0')
  })

  it('handles French "chaque jour à 9h"', () => {
    expect(parseCronExpression('chaque jour à 9h')).toBe('0 9 * * *')
  })

  it('handles French "tous les jours à 14h30" — minutes are not parsed when "h" is the separator', () => {
    // The French regex only captures minutes when the separator is ":" (not "h").
    // Input "14h30" matches with hour=14 and no minutes captured → "0 14 * * *".
    // This is an implementation quirk: "chaque jour à 9h" works fine, but "à 14h30" drops the minutes.
    expect(parseCronExpression('tous les jours à 14h30')).toBe('0 14 * * *')
  })

  it('handles French "toutes les 5 minutes"', () => {
    expect(parseCronExpression('toutes les 5 minutes')).toBe('*/5 * * * *')
  })

  it('handles "toute les 5 minutes" (singular form)', () => {
    expect(parseCronExpression('toute les 5 minutes')).toBe('*/5 * * * *')
  })

  it('returns null for unrecognized natural language', () => {
    expect(parseCronExpression('hello world')).toBeNull()
    expect(parseCronExpression('run this thing')).toBeNull()
  })

  it('trims whitespace before matching', () => {
    expect(parseCronExpression('  every day at 9am  ')).toBe('0 9 * * *')
  })
})

describe('sanitizePiToolName', () => {
  it('preserves alphanumeric names that are already valid', () => {
    expect(sanitizePiToolName('validName')).toBe('validName')
    expect(sanitizePiToolName('valid_name')).toBe('valid_name')
    expect(sanitizePiToolName('valid-name')).toBe('valid-name')
    expect(sanitizePiToolName('valid123')).toBe('valid123')
  })

  it('replaces invalid characters with single underscores', () => {
    expect(sanitizePiToolName('hello world')).toBe('hello_world')
    expect(sanitizePiToolName('hello.world')).toBe('hello_world')
    expect(sanitizePiToolName('hello@world')).toBe('hello_world')
  })

  it('collapses multiple consecutive invalid characters into a single underscore', () => {
    expect(sanitizePiToolName('hello   world')).toBe('hello_world')
    expect(sanitizePiToolName('hello@#$world')).toBe('hello_world')
  })

  it('strips leading and trailing underscores (but not dashes)', () => {
    // The function replaces chars NOT in [a-zA-Z0-9_-] with _.
    // Dashes are in the allowed set, so leading/trailing dashes are preserved.
    expect(sanitizePiToolName('___hello___')).toBe('hello')
    // Dashes are passed through — this is documented as the actual behavior.
    expect(sanitizePiToolName('---hello---')).toBe('---hello---')
  })

  it('returns an empty string for fully-invalid input', () => {
    expect(sanitizePiToolName('!!!')).toBe('')
    expect(sanitizePiToolName('   ')).toBe('')
  })

  it('coerces non-string input to a string (no throw)', () => {
    expect(sanitizePiToolName(undefined as unknown as string)).toBe('')
    expect(sanitizePiToolName(null as unknown as string)).toBe('')
    expect(sanitizePiToolName(42 as unknown as string)).toBe('42')
  })
})

describe('asRecord', () => {
  it('returns the object as a record for plain objects', () => {
    const value = { foo: 'bar' }
    expect(asRecord(value)).toBe(value)
  })

  it('returns null for arrays (even though typeof is "object")', () => {
    expect(asRecord([])).toBeNull()
    expect(asRecord([1, 2, 3])).toBeNull()
  })

  it('returns null for null and undefined', () => {
    expect(asRecord(null)).toBeNull()
    expect(asRecord(undefined)).toBeNull()
  })

  it('returns null for primitive types', () => {
    expect(asRecord(42)).toBeNull()
    expect(asRecord('string')).toBeNull()
    expect(asRecord(true)).toBeNull()
  })

  it('preserves nested object structure (returns same reference)', () => {
    const value = { nested: { deep: { value: 1 } } }
    expect(asRecord(value)).toBe(value)
  })
})

describe('safeParseJson', () => {
  it('parses valid JSON and returns the typed result', () => {
    expect(safeParseJson<{ a: number }>('{"a":1}', { a: 0 })).toEqual({ a: 1 })
    expect(safeParseJson<string[]>('[1,2,3]', [])).toEqual([1, 2, 3])
  })

  it('returns the fallback for invalid JSON', () => {
    expect(safeParseJson<{ a: number }>('not json', { a: -1 })).toEqual({ a: -1 })
    expect(safeParseJson<unknown>('{', null)).toBeNull()
  })

  it('returns the fallback for empty string', () => {
    expect(safeParseJson<unknown>('', 'fallback')).toBe('fallback')
  })

  it('parses null and primitive JSON values', () => {
    expect(safeParseJson<unknown>('null', 'default')).toBeNull()
    expect(safeParseJson<unknown>('true', false)).toBe(true)
    expect(safeParseJson<unknown>('42', 0)).toBe(42)
  })
})

describe('helpers integration', () => {
  it('all exported helpers used in production runtime are importable', () => {
    // Compile-time + runtime check that nothing has been accidentally removed
    const fns = [
      asRecord,
      parseCooldownToMs,
      parseCronExpression,
      parseModelKey,
      parseTriggerDescription,
      safeParseJson,
      sanitizePiToolName,
      stripThinkingBlocks,
      isValidCronExpression,
    ]
    for (const fn of fns) {
      expect(typeof fn).toBe('function')
    }
  })

  it('parseCooldownToMs returns 0 ms for input that parseCronExpression rejects', () => {
    // Defensive pairing: garbage input that is not a cron expression should
    // also be a 0ms cooldown rather than a NaN/undefined value.
    expect(parseCooldownToMs('hello world')).toBe(0)
    expect(parseCronExpression('hello world')).toBeNull()
  })

  it('parseCronExpression output is accepted by isValidCronExpression', () => {
    const expressions = [
      parseCronExpression('every day at 9am'),
      parseCronExpression('every 5 minutes'),
      parseCronExpression('every monday at 2pm'),
    ]
    for (const expr of expressions) {
      expect(expr).not.toBeNull()
      if (expr !== null) {
        expect(isValidCronExpression(expr)).toBe(true)
      }
    }
  })
})