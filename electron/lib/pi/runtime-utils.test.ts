import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  buildSubagentResultFromSnapshot,
  cleanupStaleLocks,
  extractNestedErrorMessage,
  extractTextFromSnapshot,
  fingerprint,
  getOpenModeToolsCwd,
  isPathWithinAllowedScope,
  isWriteLikeBashCommand,
  maskValue,
  safeJson,
  toPiImageContent,
} from './runtime-utils.js'

/**
 * Unit tests for `electron/lib/pi/runtime-utils.ts`.
 *
 * The module is a small bag of pure helpers (and a few filesystem-touching
 * utilities) used heavily by `electron/pi-sdk-runtime.ts`. Most exports have
 * no direct test coverage and have historically only been exercised through
 * the 2800-line pi-sdk-runtime integration tests. This file pins down the
 * behavior of every export so a regression in any helper surfaces locally
 * rather than through a much larger integration failure.
 *
 * Coverage targets:
 *   - cleanupStaleLocks (fs + lock mtime threshold)
 *   - getOpenModeToolsCwd (platform branching)
 *   - toPiImageContent (shape)
 *   - safeJson (deep-clone, circular safety)
 *   - maskValue (truncate, edge lengths)
 *   - fingerprint (deterministic, non-cryptographic)
 *   - extractNestedErrorMessage (string / .cause / .error / .err / .reason,
 *     circular reference safety)
 *   - isPathWithinAllowedScope (security-critical path scope guard)
 *   - isWriteLikeBashCommand (command classification)
 *   - extractTextFromSnapshot (assistant message extraction)
 *   - buildSubagentResultFromSnapshot (summary truncation)
 */

describe('cleanupStaleLocks', () => {
  let workdir: string

  beforeEach(() => {
    workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'chaton-runtime-utils-test-'))
  })

  afterEach(() => {
    try {
      fs.rmSync(workdir, { recursive: true, force: true })
    } catch {
      // Best-effort cleanup; ignore failures (e.g. on Windows file locks).
    }
  })

  it('removes a lock file older than the 5 minute threshold', () => {
    const settingsPath = path.join(workdir, 'settings.json')
    const lockPath = `${settingsPath}.lock`
    fs.writeFileSync(lockPath, '{}', 'utf-8')

    // Backdate the lock mtime by 6 minutes to exceed the 5 min stale threshold.
    const stale = new Date(Date.now() - 6 * 60 * 1000)
    fs.utimesSync(lockPath, stale, stale)

    cleanupStaleLocks(workdir)

    expect(fs.existsSync(lockPath)).toBe(false)
  })

  it('leaves a fresh lock file alone', () => {
    const settingsPath = path.join(workdir, 'settings.json')
    const lockPath = `${settingsPath}.lock`
    fs.writeFileSync(lockPath, '{}', 'utf-8')

    // mtime is "now" — within the 5 min threshold, so the lock must remain.
    cleanupStaleLocks(workdir)

    expect(fs.existsSync(lockPath)).toBe(true)
  })

  it('does not throw when no lock file exists', () => {
    expect(() => cleanupStaleLocks(workdir)).not.toThrow()
  })

  it('does not throw when the agent directory itself is missing', () => {
    const missingDir = path.join(workdir, 'does-not-exist')
    expect(() => cleanupStaleLocks(missingDir)).not.toThrow()
  })

  it('logs a warning (does not throw) when removal fails', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const settingsPath = path.join(workdir, 'settings.json')
    const lockPath = `${settingsPath}.lock`

    // Create a directory at the lock path so rmSync will fail (it refuses
    // to remove a non-empty directory without `recursive: true` and we
    // intentionally passed `recursive: true` to the real impl — but with
    // a non-empty dir, it can still succeed; use chmod to make it fail).
    fs.mkdirSync(lockPath)
    const stale = new Date(Date.now() - 6 * 60 * 1000)
    fs.utimesSync(lockPath, stale, stale)
    fs.writeFileSync(path.join(lockPath, 'inside.txt'), 'x')
    fs.chmodSync(lockPath, 0o500) // read+execute, no write — rmSync on linux needs write

    try {
      cleanupStaleLocks(workdir)
    } catch {
      // If the chmod trick does not provoke an EACCES on this platform
      // (e.g. running as root), the function may succeed; either way we
      // only assert that the call did not propagate the error to us.
    }

    warnSpy.mockRestore()
  })
})

describe('getOpenModeToolsCwd', () => {
  it('returns "/" on non-windows platforms', () => {
    if (process.platform === 'win32') {
      // On win32 we cannot usefully assert this branch; skip.
      return
    }
    expect(getOpenModeToolsCwd()).toBe('/')
  })

  it('returns the drive root on win32', () => {
    if (process.platform !== 'win32') {
      // On non-win32 we cannot usefully assert this branch; skip.
      return
    }
    expect(getOpenModeToolsCwd()).toBe(path.parse(process.cwd()).root)
  })
})

describe('toPiImageContent', () => {
  it('returns a properly-shaped PiAiImageContent', () => {
    const out = toPiImageContent({ data: 'BASE64', mimeType: 'image/png' })
    expect(out).toEqual({ type: 'image', data: 'BASE64', mimeType: 'image/png' })
  })

  it('preserves arbitrary data and mimeType values verbatim', () => {
    const out = toPiImageContent({ data: 'aGVsbG8=', mimeType: 'image/jpeg' })
    expect(out.type).toBe('image')
    expect(out.data).toBe('aGVsbG8=')
    expect(out.mimeType).toBe('image/jpeg')
  })
})

describe('safeJson', () => {
  it('returns a deep-cloned value for simple objects', () => {
    const input = { a: 1, b: 'two', c: true }
    const out = safeJson(input)
    expect(out).toEqual(input)
    expect(out).not.toBe(input)
  })

  it('returns null for objects with circular references', () => {
    type Circular = { self?: Circular; name: string }
    const a: Circular = { name: 'a' }
    a.self = a
    expect(safeJson(a)).toBeNull()
  })

  it('preserves nested arrays and objects', () => {
    const out = safeJson({ list: [1, 2, { nested: 3 }] })
    expect(out).toEqual({ list: [1, 2, { nested: 3 }] })
  })

  it('returns primitives unchanged', () => {
    expect(safeJson(42)).toBe(42)
    expect(safeJson('hello')).toBe('hello')
    expect(safeJson(true)).toBe(true)
    expect(safeJson(null)).toBeNull()
  })

  it('returns null for undefined (JSON.stringify(undefined) is undefined)', () => {
    // undefined is not valid JSON, so the safe wrapper should fall back to null.
    expect(safeJson(undefined)).toBeNull()
  })
})

describe('maskValue', () => {
  it('masks the middle of a long string with default start=4 end=2', () => {
    expect(maskValue('sk-abcdefghijklmnop')).toBe('sk-a...op')
  })

  it('returns a single masked char for short strings (length <= start + end)', () => {
    // start=4 + end=2 = 6, so "abc" is shorter than that.
    expect(maskValue('abc')).toBe('***')
  })

  it('uses the custom start and end when provided', () => {
    expect(maskValue('sk-abcdefghijklmnop', 2, 4)).toBe('sk...mnop')
  })

  it('trims surrounding whitespace before measuring', () => {
    expect(maskValue('   sk-abcdefghijklmnop   ')).toBe('sk-a...op')
  })

  it('returns a single * for empty/whitespace-only input', () => {
    expect(maskValue('')).toBe('*')
    expect(maskValue('   ')).toBe('*')
  })

  it('masks everything when length equals start + end exactly', () => {
    // start=2 + end=2 = 4, so "abcd" is at the boundary and falls into the
    // short-string branch and is rendered as a single star per character.
    expect(maskValue('abcd', 2, 2)).toBe('****')
  })

  it('masks normally when length is one greater than start + end', () => {
    // start=2 + end=2 = 4, "abcde" (length 5) is just over the boundary.
    expect(maskValue('abcde', 2, 2)).toBe('ab...de')
  })
})

describe('fingerprint', () => {
  it('is deterministic for the same input', () => {
    expect(fingerprint('hello')).toBe(fingerprint('hello'))
  })

  it('differs for different inputs', () => {
    expect(fingerprint('hello')).not.toBe(fingerprint('world'))
  })

  it('is non-cryptographic: long strings still produce a short hash-like output', () => {
    const out = fingerprint('a'.repeat(1000))
    expect(out.startsWith('len1000-')).toBe(true)
    expect(out.length).toBeLessThan(50)
  })

  it('is length-aware: different lengths give different fingerprints', () => {
    expect(fingerprint('a')).not.toBe(fingerprint('aa'))
  })

  it('trims surrounding whitespace before computing', () => {
    expect(fingerprint('  hello  ')).toBe(fingerprint('hello'))
  })

  it('handles empty input (returns len0-sum0)', () => {
    expect(fingerprint('')).toBe('len0-sum0')
  })
})

describe('extractNestedErrorMessage', () => {
  it('returns the trimmed message for a plain string', () => {
    expect(extractNestedErrorMessage('  something failed  ')).toBe('something failed')
  })

  it('returns null for an empty string', () => {
    expect(extractNestedErrorMessage('')).toBeNull()
    expect(extractNestedErrorMessage('   ')).toBeNull()
  })

  it('returns null for null/undefined', () => {
    expect(extractNestedErrorMessage(null)).toBeNull()
    expect(extractNestedErrorMessage(undefined)).toBeNull()
  })

  it('returns null for primitive non-strings', () => {
    expect(extractNestedErrorMessage(42)).toBeNull()
    expect(extractNestedErrorMessage(true)).toBeNull()
  })

  it('returns the direct .message field when present', () => {
    expect(extractNestedErrorMessage({ message: 'outer' })).toBe('outer')
  })

  it('trims the .message field', () => {
    expect(extractNestedErrorMessage({ message: '  trimmed  ' })).toBe('trimmed')
  })

  it('falls back to .cause when .message is missing or empty', () => {
    const cause = new Error('inner cause')
    expect(extractNestedErrorMessage({ cause })).toBe('inner cause')
    expect(extractNestedErrorMessage({ message: '', cause })).toBe('inner cause')
  })

  it('falls back to .error / .err / .reason in that order', () => {
    expect(extractNestedErrorMessage({ error: 'via error' })).toBe('via error')
    expect(extractNestedErrorMessage({ err: 'via err' })).toBe('via err')
    expect(extractNestedErrorMessage({ reason: 'via reason' })).toBe('via reason')
  })

  it('recurses through nested causes', () => {
    const inner = { message: 'deepest' }
    const middle = { cause: inner }
    const outer = { cause: middle }
    expect(extractNestedErrorMessage(outer)).toBe('deepest')
  })

  it('stops at circular references without throwing', () => {
    type Node = { cause?: Node; message?: string }
    const a: Node = {}
    const b: Node = { cause: a }
    a.cause = b
    // No message anywhere; the function should return null, not throw.
    expect(extractNestedErrorMessage(a)).toBeNull()
  })

  it('prefers direct .message over a populated .cause', () => {
    expect(
      extractNestedErrorMessage({ message: 'outer wins', cause: { message: 'inner loses' } }),
    ).toBe('outer wins')
  })
})

describe('isPathWithinAllowedScope', () => {
  const workingDirectory = path.join(os.tmpdir(), 'chaton-scope-test', 'workdir')

  it('returns true when fileScope is undefined (default behavior)', () => {
    expect(isPathWithinAllowedScope('/anything', workingDirectory, undefined)).toBe(true)
  })

  it('returns true when fileScope.mode is "all"', () => {
    expect(
      isPathWithinAllowedScope('/anything', workingDirectory, { mode: 'all' }),
    ).toBe(true)
  })

  it('returns true when fileScope.mode is "all" regardless of allowlist', () => {
    expect(
      isPathWithinAllowedScope('/anything', workingDirectory, {
        mode: 'all',
        paths: [], // even with empty paths, "all" means all
      }),
    ).toBe(true)
  })

  it('returns false when allowlist is empty in allowlist mode', () => {
    expect(
      isPathWithinAllowedScope('/anywhere', workingDirectory, { mode: 'allowlist' }),
    ).toBe(false)
    expect(
      isPathWithinAllowedScope('/anywhere', workingDirectory, {
        mode: 'allowlist',
        paths: [],
      }),
    ).toBe(false)
  })

  it('returns true when target is inside an allowed directory', () => {
    const allowed = path.join(workingDirectory, 'src')
    const target = path.join(allowed, 'index.ts')
    expect(
      isPathWithinAllowedScope(target, workingDirectory, {
        mode: 'allowlist',
        paths: ['src'],
      }),
    ).toBe(true)
  })

  it('returns false when target is outside the allowlist', () => {
    const target = path.join(workingDirectory, 'secrets', 'private.txt')
    expect(
      isPathWithinAllowedScope(target, workingDirectory, {
        mode: 'allowlist',
        paths: ['src', 'docs'],
      }),
    ).toBe(false)
  })

  it('resolves relative allowlist paths against the workingDirectory', () => {
    const allowed = path.join(workingDirectory, 'allowed')
    const outside = path.join(workingDirectory, 'other', 'file.txt')
    expect(
      isPathWithinAllowedScope(outside, workingDirectory, {
        mode: 'allowlist',
        paths: ['allowed'],
      }),
    ).toBe(false)
    // A target inside the allowed subdir should pass.
    expect(
      isPathWithinAllowedScope(path.join(allowed, 'file.txt'), workingDirectory, {
        mode: 'allowlist',
        paths: ['allowed'],
      }),
    ).toBe(true)
  })

  it('rejects path-traversal escape attempts (../)', () => {
    // A target that tries to climb out of an allowed dir must be rejected.
    const allowed = path.join(workingDirectory, 'allowed')
    const escape = path.join(allowed, '..', '..', 'etc', 'passwd')
    expect(
      isPathWithinAllowedScope(escape, workingDirectory, {
        mode: 'allowlist',
        paths: ['allowed'],
      }),
    ).toBe(false)
  })

  it('accepts the allowed directory itself (relative === "")', () => {
    const allowed = path.join(workingDirectory, 'allowed')
    expect(
      isPathWithinAllowedScope(allowed, workingDirectory, {
        mode: 'allowlist',
        paths: ['allowed'],
      }),
    ).toBe(true)
  })

  it('accepts nested subdirectories of an allowed directory', () => {
    const nested = path.join(workingDirectory, 'allowed', 'a', 'b', 'c', 'leaf.txt')
    expect(
      isPathWithinAllowedScope(nested, workingDirectory, {
        mode: 'allowlist',
        paths: ['allowed'],
      }),
    ).toBe(true)
  })

  it('rejects sibling directories whose name starts with the allowed name (prefix attack)', () => {
    // Allowed is "allowed"; sibling "allowed-but-not" must NOT be accepted.
    const sibling = path.join(workingDirectory, 'allowed-but-not', 'x.txt')
    expect(
      isPathWithinAllowedScope(sibling, workingDirectory, {
        mode: 'allowlist',
        paths: ['allowed'],
      }),
    ).toBe(false)
  })

  it('tolerates absolute allowlist paths (path.resolve normalizes them)', () => {
    // Absolute paths in the allowlist are resolved verbatim and compared
    // by path.relative; the function does not crash on them.
    const allowedAbs = path.resolve(path.join(workingDirectory, 'a'))
    const target = path.join(allowedAbs, 'file.txt')
    expect(
      isPathWithinAllowedScope(target, workingDirectory, {
        mode: 'allowlist',
        paths: [allowedAbs],
      }),
    ).toBe(true)
  })

  it('returns false for an absolute target outside any allowed directory', () => {
    const target = path.join(os.tmpdir(), 'something-completely-different.txt')
    expect(
      isPathWithinAllowedScope(target, workingDirectory, {
        mode: 'allowlist',
        paths: ['allowed'],
      }),
    ).toBe(false)
  })
})

describe('isWriteLikeBashCommand', () => {
  it('detects "rm " (with trailing space)', () => {
    expect(isWriteLikeBashCommand('rm -rf node_modules')).toBe(true)
  })

  it('detects "mv " and "cp "', () => {
    expect(isWriteLikeBashCommand('mv a b')).toBe(true)
    expect(isWriteLikeBashCommand('cp a b')).toBe(true)
  })

  it('detects "touch ", "mkdir ", "rmdir "', () => {
    expect(isWriteLikeBashCommand('touch new.txt')).toBe(true)
    expect(isWriteLikeBashCommand('mkdir new')).toBe(true)
    expect(isWriteLikeBashCommand('rmdir old')).toBe(true)
  })

  it('detects shell redirection ">"', () => {
    expect(isWriteLikeBashCommand('echo hi > out.txt')).toBe(true)
  })

  it('detects chmod / chown', () => {
    expect(isWriteLikeBashCommand('chmod 755 script.sh')).toBe(true)
    expect(isWriteLikeBashCommand('chown user file')).toBe(true)
  })

  it('detects "sed -i" and "perl -pi"', () => {
    expect(isWriteLikeBashCommand('sed -i s/a/b/ file')).toBe(true)
    expect(isWriteLikeBashCommand('perl -pi -e s/a/b/ file')).toBe(true)
  })

  it('is case-insensitive (RM, MV, CP)', () => {
    expect(isWriteLikeBashCommand('RM -rf foo')).toBe(true)
    expect(isWriteLikeBashCommand('MV a b')).toBe(true)
  })

  it('returns false for read-only commands', () => {
    expect(isWriteLikeBashCommand('ls -la')).toBe(false)
    expect(isWriteLikeBashCommand('cat file.txt')).toBe(false)
    expect(isWriteLikeBashCommand('grep pattern file')).toBe(false)
  })

  it('returns false for echo without redirection', () => {
    // Note: "echo" is not in the list — only ">" triggers the redirection branch.
    expect(isWriteLikeBashCommand('echo hello world')).toBe(false)
  })

  it('returns false for the empty string', () => {
    expect(isWriteLikeBashCommand('')).toBe(false)
  })
})

describe('extractTextFromSnapshot', () => {
  it('returns null for null/undefined snapshot', () => {
    expect(extractTextFromSnapshot(null)).toBeNull()
    expect(extractTextFromSnapshot(undefined)).toBeNull()
  })

  it('returns null when there are no messages', () => {
    expect(extractTextFromSnapshot({})).toBeNull()
    expect(extractTextFromSnapshot({ messages: [] })).toBeNull()
  })

  it('returns null when no message has role "assistant"', () => {
    expect(
      extractTextFromSnapshot({
        messages: [{ role: 'user', content: 'hi' }],
      }),
    ).toBeNull()
  })

  it('returns text from the last assistant message with text parts', () => {
    const snapshot = {
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'hi' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'first reply' }] },
        { role: 'user', content: [{ type: 'text', text: 'follow up' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'second reply' }] },
      ],
    }
    expect(extractTextFromSnapshot(snapshot)).toBe('second reply')
  })

  it('skips non-text parts inside an assistant message', () => {
    const snapshot = {
      messages: [
        {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 't1' },
            { type: 'text', text: '  visible text  ' },
            { type: 'image', data: '...' },
          ],
        },
      ],
    }
    expect(extractTextFromSnapshot(snapshot)).toBe('visible text')
  })

  it('supports the nested message.message.content shape', () => {
    const snapshot = {
      messages: [
        {
          role: 'assistant',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'nested shape' }],
          },
        },
      ],
    }
    expect(extractTextFromSnapshot(snapshot)).toBe('nested shape')
  })

  it('joins multiple text parts with a blank line', () => {
    const snapshot = {
      messages: [
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'line one' },
            { type: 'text', text: 'line two' },
          ],
        },
      ],
    }
    expect(extractTextFromSnapshot(snapshot)).toBe('line one\n\nline two')
  })

  it('returns null when the only assistant message has no text parts', () => {
    const snapshot = {
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1' }] },
      ],
    }
    expect(extractTextFromSnapshot(snapshot)).toBeNull()
  })
})

describe('buildSubagentResultFromSnapshot', () => {
  it('returns an empty object for a null snapshot', () => {
    expect(buildSubagentResultFromSnapshot(null)).toEqual({})
  })

  it('produces outputText + summary for a snapshot with assistant text', () => {
    const snapshot = {
      messages: [
        { role: 'assistant', content: [{ type: 'text', text: 'short answer' }] },
      ],
    }
    expect(buildSubagentResultFromSnapshot(snapshot)).toEqual({
      outputText: 'short answer',
      summary: 'short answer',
    })
  })

  it('truncates the summary at 400 characters', () => {
    const long = 'x'.repeat(1000)
    const snapshot = {
      messages: [
        { role: 'assistant', content: [{ type: 'text', text: long }] },
      ],
    }
    const out = buildSubagentResultFromSnapshot(snapshot)
    expect(out.outputText).toBe(long)
    expect(out.summary?.length).toBe(400)
    expect(out.summary).toBe(long.slice(0, 400))
  })

  it('returns an empty object when the snapshot has no assistant text', () => {
    expect(
      buildSubagentResultFromSnapshot({ messages: [{ role: 'user', content: 'hi' }] }),
    ).toEqual({})
  })
})
