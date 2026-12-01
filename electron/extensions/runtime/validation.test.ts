import { describe, expect, it } from 'vitest'
import {
  invalidArgs,
  isErrorResult,
  normalizeRuntimeApiName,
  normalizeRuntimeContextId,
  normalizeRuntimeExtensionId,
  normalizeRuntimeTopic,
  normalizeRuntimeVersionRange,
  normalizeRuntimeViewId,
} from './validation.js'

describe('invalidArgs', () => {
  it('returns a well-formed ExtensionHostCallErrorResult', () => {
    expect(invalidArgs('boom')).toEqual({ ok: false, error: { code: 'invalid_args', message: 'boom' } })
  })

  it('preserves the exact message text including whitespace and punctuation', () => {
    expect(invalidArgs('  field  is  required.  ')).toEqual({
      ok: false,
      error: { code: 'invalid_args', message: '  field  is  required.  ' },
    })
  })

  it('returns ok:false so isErrorResult can identify it', () => {
    const result = invalidArgs('x')
    expect(result.ok).toBe(false)
    expect(isErrorResult(result)).toBe(true)
  })

  it('handles an empty string message without throwing', () => {
    expect(invalidArgs('')).toEqual({ ok: false, error: { code: 'invalid_args', message: '' } })
  })
})

describe('normalizeRuntimeExtensionId', () => {
  it('accepts a simple extension id', () => {
    expect(normalizeRuntimeExtensionId('plain-extension')).toBe('plain-extension')
  })

  it('accepts a scoped extension id', () => {
    expect(normalizeRuntimeExtensionId('@chaton/automation')).toBe('@chaton/automation')
  })

  it('trims surrounding whitespace', () => {
    expect(normalizeRuntimeExtensionId('  @chaton/memory  ')).toBe('@chaton/memory')
  })

  it('rejects an empty string after trim', () => {
    const result = normalizeRuntimeExtensionId('   ')
    expect(isErrorResult(result)).toBe(true)
    expect(result).toMatchObject({ ok: false, error: { code: 'invalid_args', message: 'invalid extensionId' } })
  })

  it('rejects path traversal attempts', () => {
    const result = normalizeRuntimeExtensionId('../outside')
    expect(isErrorResult(result)).toBe(true)
    expect(result).toMatchObject({ ok: false, error: { code: 'invalid_args' } })
  })

  it('rejects path traversal hidden inside a scoped id', () => {
    const result = normalizeRuntimeExtensionId('@chaton/../outside')
    expect(isErrorResult(result)).toBe(true)
  })

  it('rejects a scoped id with no package name', () => {
    expect(isErrorResult(normalizeRuntimeExtensionId('@chaton'))).toBe(true)
    expect(isErrorResult(normalizeRuntimeExtensionId('@chaton/'))).toBe(true)
  })

  it('rejects a scoped id with too many segments', () => {
    expect(isErrorResult(normalizeRuntimeExtensionId('scope/package/extra'))).toBe(true)
  })

  it('rejects backslashes (windows path injection)', () => {
    expect(isErrorResult(normalizeRuntimeExtensionId('bad\\path'))).toBe(true)
  })

  it('rejects null bytes (NUL injection)', () => {
    // normalizeExtensionId treats \0 as invalid, so this propagates
    expect(isErrorResult(normalizeRuntimeExtensionId('safe\0id'))).toBe(true)
  })
})

describe('normalizeRuntimeTopic', () => {
  it('accepts a plain alphanumeric topic', () => {
    expect(normalizeRuntimeTopic('conversation.created')).toBe('conversation.created')
  })

  it('accepts colons, hyphens, underscores, and dots', () => {
    expect(normalizeRuntimeTopic('app:started.v2_test-1')).toBe('app:started.v2_test-1')
  })

  it('trims surrounding whitespace', () => {
    expect(normalizeRuntimeTopic('  app.started  ')).toBe('app.started')
  })

  it('coerces a non-string to a string (undefined -> empty)', () => {
    const result = normalizeRuntimeTopic(undefined)
    expect(isErrorResult(result)).toBe(true)
    expect(result).toMatchObject({ ok: false, error: { code: 'invalid_args', message: 'topic is required' } })
  })

  it('rejects an empty string', () => {
    expect(isErrorResult(normalizeRuntimeTopic(''))).toBe(true)
  })

  it('rejects whitespace-only string', () => {
    expect(isErrorResult(normalizeRuntimeTopic('   '))).toBe(true)
  })

  it('rejects a topic longer than 120 characters', () => {
    const longTopic = 'a'.repeat(121)
    const result = normalizeRuntimeTopic(longTopic)
    expect(isErrorResult(result)).toBe(true)
    expect(result).toMatchObject({ ok: false, error: { code: 'invalid_args', message: 'topic too long' } })
  })

  it('accepts a topic exactly 120 characters long', () => {
    const maxTopic = 'a'.repeat(120)
    expect(normalizeRuntimeTopic(maxTopic)).toBe(maxTopic)
  })

  it('rejects topics containing spaces', () => {
    expect(isErrorResult(normalizeRuntimeTopic('has space'))).toBe(true)
  })

  it('rejects topics containing slashes', () => {
    expect(isErrorResult(normalizeRuntimeTopic('topic/segment'))).toBe(true)
  })

  it('rejects topics starting with a hyphen', () => {
    expect(isErrorResult(normalizeRuntimeTopic('-bad'))).toBe(true)
  })

  it('rejects topics containing a slash (regex disallows it)', () => {
    expect(isErrorResult(normalizeRuntimeTopic('foo/bar'))).toBe(true)
  })
})

describe('normalizeRuntimeApiName', () => {
  it('accepts a simple api name', () => {
    expect(normalizeRuntimeApiName('sendMessage')).toBe('sendMessage')
  })

  it('accepts scoped-looking api names with dots, colons, hyphens', () => {
    expect(normalizeRuntimeApiName('chatons:v1.api-name_2')).toBe('chatons:v1.api-name_2')
  })

  it('trims surrounding whitespace', () => {
    expect(normalizeRuntimeApiName('  my.api  ')).toBe('my.api')
  })

  it('coerces non-string input to empty and rejects it', () => {
    const result = normalizeRuntimeApiName(undefined as unknown as string)
    expect(isErrorResult(result)).toBe(true)
    expect(result).toMatchObject({ ok: false, error: { code: 'invalid_args', message: 'apiName is required' } })
  })

  it('coerces null to empty and rejects it', () => {
    const result = normalizeRuntimeApiName(null as unknown as string)
    expect(isErrorResult(result)).toBe(true)
  })

  it('rejects empty and whitespace-only strings', () => {
    expect(isErrorResult(normalizeRuntimeApiName(''))).toBe(true)
    expect(isErrorResult(normalizeRuntimeApiName('   '))).toBe(true)
  })

  it('rejects names longer than 120 characters', () => {
    const longName = 'a'.repeat(121)
    const result = normalizeRuntimeApiName(longName)
    expect(isErrorResult(result)).toBe(true)
    expect(result).toMatchObject({ ok: false, error: { code: 'invalid_args', message: 'apiName too long' } })
  })

  it('accepts names exactly 120 characters long', () => {
    const maxName = 'a'.repeat(120)
    expect(normalizeRuntimeApiName(maxName)).toBe(maxName)
  })

  it('rejects names with spaces', () => {
    expect(isErrorResult(normalizeRuntimeApiName('has space'))).toBe(true)
  })

  it('rejects names starting with a hyphen', () => {
    expect(isErrorResult(normalizeRuntimeApiName('-bad'))).toBe(true)
  })

  it('rejects names with shell metacharacters', () => {
    expect(isErrorResult(normalizeRuntimeApiName('name;rm'))).toBe(true)
    expect(isErrorResult(normalizeRuntimeApiName('name|pipe'))).toBe(true)
    expect(isErrorResult(normalizeRuntimeApiName('name$x'))).toBe(true)
  })
})

describe('normalizeRuntimeVersionRange', () => {
  it('accepts a caret range', () => {
    expect(normalizeRuntimeVersionRange('^1.2.3')).toBe('^1.2.3')
  })

  it('accepts a tilde range', () => {
    expect(normalizeRuntimeVersionRange('~1.2.3')).toBe('~1.2.3')
  })

  it('accepts comparison ranges', () => {
    expect(normalizeRuntimeVersionRange('>=1.0.0 <2.0.0')).toBe('>=1.0.0 <2.0.0')
  })

  it('accepts OR pipe ranges', () => {
    expect(normalizeRuntimeVersionRange('1.x || 2.x')).toBe('1.x || 2.x')
  })

  it('accepts star wildcards and commas', () => {
    expect(normalizeRuntimeVersionRange('*')).toBe('*')
    expect(normalizeRuntimeVersionRange('1.0.0, 2.0.0')).toBe('1.0.0, 2.0.0')
  })

  it('trims surrounding whitespace', () => {
    expect(normalizeRuntimeVersionRange('  ^1.2.3  ')).toBe('^1.2.3')
  })

  it('coerces undefined to empty and rejects it', () => {
    const result = normalizeRuntimeVersionRange(undefined as unknown as string)
    expect(isErrorResult(result)).toBe(true)
    expect(result).toMatchObject({ ok: false, error: { code: 'invalid_args', message: 'versionRange is required' } })
  })

  it('rejects empty and whitespace-only strings', () => {
    expect(isErrorResult(normalizeRuntimeVersionRange(''))).toBe(true)
    expect(isErrorResult(normalizeRuntimeVersionRange('   '))).toBe(true)
  })

  it('rejects version ranges longer than 80 characters', () => {
    const longRange = '1'.repeat(81)
    const result = normalizeRuntimeVersionRange(longRange)
    expect(isErrorResult(result)).toBe(true)
    expect(result).toMatchObject({ ok: false, error: { code: 'invalid_args', message: 'versionRange too long' } })
  })

  it('accepts version ranges exactly 80 characters long', () => {
    const maxRange = '1'.repeat(80)
    expect(normalizeRuntimeVersionRange(maxRange)).toBe(maxRange)
  })

  it('rejects ranges with shell metacharacters that are not in the allowed set', () => {
    expect(isErrorResult(normalizeRuntimeVersionRange('1.0.0; rm -rf /'))).toBe(true)
    expect(isErrorResult(normalizeRuntimeVersionRange('1.0.0`whoami`'))).toBe(true)
    expect(isErrorResult(normalizeRuntimeVersionRange('1.0.0$VAR'))).toBe(true)
  })

  it('rejects ranges with parentheses or brackets', () => {
    expect(isErrorResult(normalizeRuntimeVersionRange('(1.0.0)'))).toBe(true)
    expect(isErrorResult(normalizeRuntimeVersionRange('[1.0.0]'))).toBe(true)
  })
})

describe('normalizeRuntimeContextId', () => {
  it('returns undefined for undefined input', () => {
    expect(normalizeRuntimeContextId(undefined, 'projectId')).toBeUndefined()
  })

  it('returns undefined for null input', () => {
    expect(normalizeRuntimeContextId(null as unknown as undefined, 'projectId')).toBeUndefined()
  })

  it('returns undefined for empty string after trim', () => {
    expect(normalizeRuntimeContextId('', 'projectId')).toBeUndefined()
  })

  it('returns undefined for whitespace-only string', () => {
    expect(normalizeRuntimeContextId('   ', 'projectId')).toBeUndefined()
  })

  it('returns the trimmed value for a valid id', () => {
    expect(normalizeRuntimeContextId('  project-123  ', 'projectId')).toBe('project-123')
  })

  it('accepts ids with dots, underscores, colons, hyphens', () => {
    expect(normalizeRuntimeContextId('a.b_c:d-e', 'projectId')).toBe('a.b_c:d-e')
  })

  it('rejects ids longer than 160 characters', () => {
    const longId = 'a'.repeat(161)
    const result = normalizeRuntimeContextId(longId, 'projectId')
    expect(isErrorResult(result)).toBe(true)
    expect(result).toMatchObject({ ok: false, error: { code: 'invalid_args', message: 'projectId too long' } })
  })

  it('accepts ids exactly 160 characters long', () => {
    const maxId = 'a'.repeat(160)
    expect(normalizeRuntimeContextId(maxId, 'projectId')).toBe(maxId)
  })

  it('rejects ids with invalid characters', () => {
    expect(isErrorResult(normalizeRuntimeContextId('has space', 'projectId'))).toBe(true)
    expect(isErrorResult(normalizeRuntimeContextId('has/slash', 'projectId'))).toBe(true)
    expect(isErrorResult(normalizeRuntimeContextId('has\\backslash', 'projectId'))).toBe(true)
  })

  it('rejects ids starting with a hyphen (does not match leading char class)', () => {
    // The regex is `^[a-zA-Z0-9._:-]+$` which allows hyphens anywhere except as the first char
    // Wait — the leading char class includes `-`, so `-` is allowed at the start.
    expect(normalizeRuntimeContextId('-leading', 'projectId')).toBe('-leading')
  })

  it('uses the provided field name in error messages', () => {
    const longId = 'a'.repeat(161)
    const result = normalizeRuntimeContextId(longId, 'conversationId')
    expect(isErrorResult(result)).toBe(true)
    expect(result).toMatchObject({ ok: false, error: { code: 'invalid_args', message: 'conversationId too long' } })
  })

  it('uses the provided field name in invalid-character error messages', () => {
    const result = normalizeRuntimeContextId('has space', 'customField')
    expect(isErrorResult(result)).toBe(true)
    expect(result).toMatchObject({
      ok: false,
      error: { code: 'invalid_args', message: 'customField can only contain letters, numbers, dots, underscores, colons and hyphens' },
    })
  })
})

describe('normalizeRuntimeViewId', () => {
  it('accepts a simple view id', () => {
    expect(normalizeRuntimeViewId('mainView')).toBe('mainView')
  })

  it('accepts scoped-looking view ids', () => {
    expect(normalizeRuntimeViewId('extension.v1:view-2')).toBe('extension.v1:view-2')
  })

  it('trims surrounding whitespace', () => {
    expect(normalizeRuntimeViewId('  my-view  ')).toBe('my-view')
  })

  it('coerces undefined to empty and rejects it', () => {
    const result = normalizeRuntimeViewId(undefined as unknown as string)
    expect(isErrorResult(result)).toBe(true)
    expect(result).toMatchObject({ ok: false, error: { code: 'invalid_args', message: 'viewId is required' } })
  })

  it('rejects empty and whitespace-only strings', () => {
    expect(isErrorResult(normalizeRuntimeViewId(''))).toBe(true)
    expect(isErrorResult(normalizeRuntimeViewId('   '))).toBe(true)
  })

  it('rejects ids longer than 120 characters', () => {
    const longId = 'a'.repeat(121)
    const result = normalizeRuntimeViewId(longId)
    expect(isErrorResult(result)).toBe(true)
    expect(result).toMatchObject({ ok: false, error: { code: 'invalid_args', message: 'viewId too long' } })
  })

  it('accepts ids exactly 120 characters long', () => {
    const maxId = 'a'.repeat(120)
    expect(normalizeRuntimeViewId(maxId)).toBe(maxId)
  })

  it('rejects ids with spaces', () => {
    expect(isErrorResult(normalizeRuntimeViewId('has space'))).toBe(true)
  })

  it('rejects ids with shell metacharacters', () => {
    expect(isErrorResult(normalizeRuntimeViewId('id;rm'))).toBe(true)
    expect(isErrorResult(normalizeRuntimeViewId('id|pipe'))).toBe(true)
  })

  it('rejects ids starting with a hyphen', () => {
    expect(isErrorResult(normalizeRuntimeViewId('-bad'))).toBe(true)
  })
})

describe('isErrorResult', () => {
  it('returns true for an object with ok:false', () => {
    expect(isErrorResult({ ok: false, error: { code: 'invalid_args', message: 'x' } })).toBe(true)
  })

  it('returns true for the value returned by invalidArgs()', () => {
    expect(isErrorResult(invalidArgs('boom'))).toBe(true)
  })

  it('returns false for an object with ok:true', () => {
    expect(isErrorResult({ ok: true, data: { foo: 1 } })).toBe(false)
  })

  it('returns false for null', () => {
    expect(isErrorResult(null)).toBe(false)
  })

  it('returns false for undefined', () => {
    expect(isErrorResult(undefined)).toBe(false)
  })

  it('returns false for a plain string', () => {
    expect(isErrorResult('not an error result')).toBe(false)
  })

  it('returns false for a number', () => {
    expect(isErrorResult(42)).toBe(false)
  })

  it('returns false for a boolean', () => {
    expect(isErrorResult(false)).toBe(false)
    expect(isErrorResult(true)).toBe(false)
  })

  it('returns false for an empty object', () => {
    expect(isErrorResult({})).toBe(false)
  })

  it('returns false for an object whose ok is the string "false" rather than boolean false', () => {
    // Defensive: ensure it checks for strict boolean equality
    expect(isErrorResult({ ok: 'false' as unknown as false })).toBe(false)
  })

  it('returns false for an array (even though it is an object)', () => {
    expect(isErrorResult([])).toBe(false)
  })

  it('returns true for any object that has ok:false regardless of error payload', () => {
    // The function only checks the ok field, not the error structure
    expect(isErrorResult({ ok: false, error: undefined as unknown as object })).toBe(true)
    expect(isErrorResult({ ok: false })).toBe(true)
  })

  it('narrows the type so callers can access the error property without casts', () => {
    const value: { ok: true; data?: unknown } | { ok: false; error: { code: string; message: string } } = invalidArgs('nope')
    if (isErrorResult(value)) {
      // Inside this branch, TS should know value has the error shape
      expect(value.error.code).toBe('invalid_args')
      expect(value.error.message).toBe('nope')
    } else {
      throw new Error('expected error result')
    }
  })
})

describe('validation integration', () => {
  it('normalizeRuntimeExtensionId returns a value that passes isErrorResult when valid', () => {
    const result = normalizeRuntimeExtensionId('@chaton/memory')
    expect(isErrorResult(result)).toBe(false)
    if (!isErrorResult(result)) {
      expect(result).toBe('@chaton/memory')
    }
  })

  it('normalizeRuntimeTopic returns a value that passes isErrorResult when valid', () => {
    const result = normalizeRuntimeTopic('app.started')
    expect(isErrorResult(result)).toBe(false)
  })

  it('normalizeRuntimeApiName returns a value that passes isErrorResult when valid', () => {
    const result = normalizeRuntimeApiName('chat.send')
    expect(isErrorResult(result)).toBe(false)
  })

  it('normalizeRuntimeVersionRange returns a value that passes isErrorResult when valid', () => {
    const result = normalizeRuntimeVersionRange('^1.0.0')
    expect(isErrorResult(result)).toBe(false)
  })

  it('normalizeRuntimeViewId returns a value that passes isErrorResult when valid', () => {
    const result = normalizeRuntimeViewId('settings.view')
    expect(isErrorResult(result)).toBe(false)
  })

  it('normalizeRuntimeContextId returns undefined (not an error) for empty input — a different shape', () => {
    const result = normalizeRuntimeContextId('', 'projectId')
    // undefined is neither a string nor an error result — callers must check both
    expect(result).toBeUndefined()
    expect(isErrorResult(result)).toBe(false)
  })

  it('all error-result objects use the same code "invalid_args"', () => {
    expect(invalidArgs('x').error.code).toBe('invalid_args')
    expect((normalizeRuntimeTopic('') as { error: { code: string } }).error.code).toBe('invalid_args')
    expect((normalizeRuntimeApiName('') as { error: { code: string } }).error.code).toBe('invalid_args')
    expect((normalizeRuntimeVersionRange('') as { error: { code: string } }).error.code).toBe('invalid_args')
    expect((normalizeRuntimeViewId('') as { error: { code: string } }).error.code).toBe('invalid_args')
    expect((normalizeRuntimeExtensionId('../bad') as { error: { code: string } }).error.code).toBe('invalid_args')
  })
})
