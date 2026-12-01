import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { isPathInsideRoot } from './path-safety.js'

// Common real-world roots used across the test cases. We deliberately avoid
// relying on the presence or absence of any specific directory on disk — the
// function is purely lexical via path.resolve / path.relative, so it must work
// for paths that do not exist yet (e.g. validating a not-yet-written file).
const TMP_ROOT = path.join(os.tmpdir(), 'chaton-extension-path-safety-tests')
const NESTED_ROOT = path.join(TMP_ROOT, 'nested', 'extension')
const SIBLING_PREFIX_ROOT = path.join(os.tmpdir(), 'chaton-extension')

describe('isPathInsideRoot — basic containment', () => {
  it('returns true when the candidate equals the root', () => {
    expect(isPathInsideRoot(TMP_ROOT, TMP_ROOT)).toBe(true)
  })

  it('returns true for a direct child of the root', () => {
    expect(isPathInsideRoot(TMP_ROOT, path.join(TMP_ROOT, 'index.html'))).toBe(true)
  })

  it('returns true for a deeply nested descendant', () => {
    expect(isPathInsideRoot(TMP_ROOT, path.join(TMP_ROOT, 'dist', 'assets', 'js', 'main.js'))).toBe(true)
  })

  it('returns true for a nested root whose candidate is the nested root itself', () => {
    expect(isPathInsideRoot(NESTED_ROOT, NESTED_ROOT)).toBe(true)
  })

  it('returns true for a child of a nested root', () => {
    expect(isPathInsideRoot(NESTED_ROOT, path.join(NESTED_ROOT, 'dist', 'index.html'))).toBe(true)
  })
})

describe('isPathInsideRoot — sibling prefix attacks', () => {
  it('rejects a sibling whose name starts with the root name (prefix attack)', () => {
    const candidate = path.join(os.tmpdir(), 'chaton-extension-malicious', 'index.html')
    expect(isPathInsideRoot(SIBLING_PREFIX_ROOT, candidate)).toBe(false)
  })

  it('rejects a sibling at the same level as the root', () => {
    const candidate = path.join(os.tmpdir(), 'chaton-something-else', 'file.txt')
    expect(isPathInsideRoot(SIBLING_PREFIX_ROOT, candidate)).toBe(false)
  })

  it('rejects a sibling with the same parent directory', () => {
    const root = path.join(os.tmpdir(), 'chatons')
    const candidate = path.join(os.tmpdir(), 'chaton-other', 'index.html')
    expect(isPathInsideRoot(root, candidate)).toBe(false)
  })

  it('rejects the exact same prefix character-by-character (case sensitive on Linux/macOS)', () => {
    // On case-sensitive filesystems (the default for vitest on Linux), differing
    // case makes the candidate a different directory entirely.
    const root = path.join(os.tmpdir(), 'Chaton-Extension')
    const candidate = path.join(os.tmpdir(), 'chaton-extension', 'file.txt')
    expect(isPathInsideRoot(root, candidate)).toBe(false)
  })
})

describe('isPathInsideRoot — parent traversal', () => {
  it('rejects a direct parent traversal', () => {
    expect(isPathInsideRoot(TMP_ROOT, path.join(TMP_ROOT, '..', 'outside.html'))).toBe(false)
  })

  it('rejects a candidate that is the parent directory itself', () => {
    expect(isPathInsideRoot(TMP_ROOT, path.join(TMP_ROOT, '..'))).toBe(false)
  })

  it('rejects a candidate that goes up two levels then sideways', () => {
    const root = path.join(os.tmpdir(), 'a', 'b')
    const candidate = path.join(os.tmpdir(), 'a', 'b', '..', '..', 'c', 'file.txt')
    expect(isPathInsideRoot(root, candidate)).toBe(false)
  })

  it('rejects a candidate that emerges from `..` and then descends back into the root', () => {
    // A path that escapes via `..` and then re-enters via a new segment is
    // not the same as a nested descendant — `path.relative` returns a path
    // starting with `..`, so the candidate must be rejected.
    const candidate = path.join(TMP_ROOT, '..', 'chaton-extension', 'index.html')
    expect(isPathInsideRoot(TMP_ROOT, candidate)).toBe(false)
  })
})

describe('isPathInsideRoot — embedded traversal', () => {
  it('accepts a path that traverses and returns inside the root (path.normalize semantics)', () => {
    // path.normalize collapses `a/../b/file.txt` to `b/file.txt`, which is a
    // legitimate nested child of the root. The function relies on path.resolve
    // which calls normalize internally.
    const candidate = path.join(TMP_ROOT, 'a', '..', 'b', 'file.txt')
    expect(isPathInsideRoot(TMP_ROOT, candidate)).toBe(true)
  })

  it('rejects a path that contains a traversal segment that escapes the root', () => {
    const candidate = path.join(TMP_ROOT, 'a', '..', '..', 'b', 'file.txt')
    expect(isPathInsideRoot(TMP_ROOT, candidate)).toBe(false)
  })
})

describe('isPathInsideRoot — relative and unusual inputs', () => {
  it('rejects a bare relative path that resolves to the cwd (not the root)', () => {
    // A relative candidate is resolved against process.cwd(), so it should
    // be outside the root unless cwd happens to be inside the root.
    const cwd = process.cwd()
    if (cwd === TMP_ROOT || cwd.startsWith(TMP_ROOT + path.sep)) {
      // Skip the test if the test runner's cwd is inside the root — the
      // function would return true and the test would be vacuous.
      return
    }
    expect(isPathInsideRoot(TMP_ROOT, 'index.html')).toBe(false)
  })

  it('rejects a relative path with a leading `./`', () => {
    const cwd = process.cwd()
    if (cwd === TMP_ROOT || cwd.startsWith(TMP_ROOT + path.sep)) {
      return
    }
    expect(isPathInsideRoot(TMP_ROOT, './index.html')).toBe(false)
  })

  it('rejects a candidate equal to the empty string (path.resolve returns cwd)', () => {
    const cwd = process.cwd()
    if (cwd === TMP_ROOT || cwd.startsWith(TMP_ROOT + path.sep)) {
      return
    }
    expect(isPathInsideRoot(TMP_ROOT, '')).toBe(false)
  })

  it('rejects a whitespace-only candidate', () => {
    const cwd = process.cwd()
    if (cwd === TMP_ROOT || cwd.startsWith(TMP_ROOT + path.sep)) {
      return
    }
    expect(isPathInsideRoot(TMP_ROOT, '   ')).toBe(false)
  })
})

describe('isPathInsideRoot — path with trailing separators', () => {
  it('handles a root with a trailing separator (treated identically to no separator)', () => {
    expect(isPathInsideRoot(TMP_ROOT + path.sep, TMP_ROOT)).toBe(true)
    expect(isPathInsideRoot(TMP_ROOT + path.sep, path.join(TMP_ROOT, 'file.txt'))).toBe(true)
  })

  it('rejects a candidate with a trailing separator that is outside the root', () => {
    const candidate = path.join(os.tmpdir(), 'chaton-extension-malicious') + path.sep
    expect(isPathInsideRoot(SIBLING_PREFIX_ROOT, candidate)).toBe(false)
  })
})

describe('isPathInsideRoot — null bytes and control characters', () => {
  it('rejects a candidate containing a null byte (path.resolve keeps the byte, so the relative path escapes the root)', () => {
    // path.resolve does not strip null bytes; instead it preserves them
    // verbatim. That means a candidate like `${root}\u0000/etc/passwd`
    // resolves to a string that path.relative turns into a path starting
    // with `..`, so isPathInsideRoot correctly returns false.
    //
    // Note: this is the lexical behavior only. Real filesystem operations on
    // a path containing \u0000 will fail on POSIX (the kernel treats \u0000 as
    // a string terminator), so the function's reject is the right outcome
    // even though the reason is path.relative, not actual I/O.
    const candidate = `${TMP_ROOT}\u0000/etc/passwd`
    expect(isPathInsideRoot(TMP_ROOT, candidate)).toBe(false)
  })

  it('rejects a root containing a null byte that has a candidate outside the corrupted root', () => {
    const weirdRoot = `${TMP_ROOT}\u0000/extra`
    const candidate = '/etc/passwd'
    expect(isPathInsideRoot(weirdRoot, candidate)).toBe(false)
  })
})

describe('isPathInsideRoot — absolute paths (drive letters on Windows)', () => {
  it('rejects a Windows-style absolute path on a Unix host (or vice versa)', () => {
    // On macOS/Linux a Windows path like C:\foo is just a relative filename,
    // so it is not absolute. We only assert what the function returns under
    // the current host's path semantics. The important guarantee is that the
    // function never returns true for a candidate that is *clearly* a different
    // filesystem root.
    const candidate = path.sep === '/' ? '/etc/passwd' : 'C:\\Windows\\System32'
    expect(isPathInsideRoot(TMP_ROOT, candidate)).toBe(false)
  })
})

describe('isPathInsideRoot — same-path equality and id variation', () => {
  it('returns true for the root passed as both arguments regardless of separators', () => {
    expect(isPathInsideRoot(TMP_ROOT, TMP_ROOT)).toBe(true)
    expect(isPathInsideRoot(TMP_ROOT + path.sep, TMP_ROOT)).toBe(true)
    expect(isPathInsideRoot(TMP_ROOT, TMP_ROOT + path.sep)).toBe(true)
  })

  it('returns true for deeply nested paths', () => {
    let nested = TMP_ROOT
    for (let i = 0; i < 10; i++) {
      nested = path.join(nested, `level-${i}`)
    }
    expect(isPathInsideRoot(TMP_ROOT, nested)).toBe(true)
    expect(isPathInsideRoot(nested, nested)).toBe(true)
  })
})

describe('isPathInsideRoot — known security regression tests', () => {
  it('rejects a candidate that would have passed a naive string startsWith check', () => {
    // The classic bug: `candidate.startsWith(root)` would say true for
    // `${root}-other/file`. The function must NOT do that.
    const root = '/var/lib/chaton/extensions/automation'
    const candidate = '/var/lib/chaton/extensions/automation-evil/file.js'
    expect(isPathInsideRoot(root, candidate)).toBe(false)
  })

  it('rejects /etc/passwd even when the root happens to be /var', () => {
    expect(isPathInsideRoot('/var', '/etc/passwd')).toBe(false)
  })

  it('rejects /var when the root is /var/log', () => {
    expect(isPathInsideRoot('/var/log', '/var')).toBe(false)
  })

  it('rejects a candidate that is a literal traversal segment as the entire path', () => {
    expect(isPathInsideRoot(TMP_ROOT, '..')).toBe(false)
    expect(isPathInsideRoot(TMP_ROOT, '../something')).toBe(false)
  })
})
