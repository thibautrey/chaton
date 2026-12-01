import { describe, expect, it } from 'vitest'
import {
  buildToolCatalogFromExposedTools,
  buildToolCatalogFromManifests,
  getToolCatalogEntry,
  searchToolCatalog,
  type ToolCatalogEntry,
} from './tool-catalog.js'
import type { ExposedExtensionToolDefinition, ExtensionLlmToolManifest, ExtensionManifest } from './types.js'

function makeManifest(overrides: Partial<ExtensionManifest> & { id: string; name: string; version: string }): ExtensionManifest {
  return {
    capabilities: [],
    ...overrides,
  }
}

function makeLlmTool(overrides: Partial<ExtensionLlmToolManifest> & { name: string; description: string }): ExtensionLlmToolManifest {
  return { ...overrides }
}

function makeExposedTool(overrides: Partial<ExposedExtensionToolDefinition> & { name: string; description: string; extensionId: string }): ExposedExtensionToolDefinition {
  return {
    label: overrides.name,
    parameters: undefined as any,
    execute: (async () => ({ content: [] })) as any,
    ...overrides,
  } as ExposedExtensionToolDefinition
}

describe('tool-catalog > buildToolCatalogFromManifests', () => {
  it('returns an empty array when no manifests are provided', () => {
    expect(buildToolCatalogFromManifests([])).toEqual([])
  })

  it('skips manifests with no llm.tools entry', () => {
    const manifest = makeManifest({ id: 'plain', name: 'Plain', version: '1.0.0' })
    expect(buildToolCatalogFromManifests([manifest])).toEqual([])
  })

  it('skips manifests whose llm.tools is not an array', () => {
    const manifest = makeManifest({ id: 'plain', name: 'Plain', version: '1.0.0', llm: { tools: 'not-an-array' as any } })
    expect(buildToolCatalogFromManifests([manifest])).toEqual([])
  })

  it('skips tools with no name', () => {
    const manifest = makeManifest({
      id: 'plain',
      name: 'Plain',
      version: '1.0.0',
      llm: { tools: [{ name: '', description: 'd' } as any] },
    })
    expect(buildToolCatalogFromManifests([manifest])).toEqual([])
  })

  it('skips tools with no description', () => {
    const manifest = makeManifest({
      id: 'plain',
      name: 'Plain',
      version: '1.0.0',
      llm: { tools: [{ name: 'tool' } as any] },
    })
    expect(buildToolCatalogFromManifests([manifest])).toEqual([])
  })

  it('skips tools whose name is not a string', () => {
    const manifest = makeManifest({
      id: 'plain',
      name: 'Plain',
      version: '1.0.0',
      llm: { tools: [{ name: 42, description: 'd' } as any] },
    })
    expect(buildToolCatalogFromManifests([manifest])).toEqual([])
  })

  it('builds one entry per tool for a single manifest', () => {
    // Both 'toolA' and 'toolB' are valid PI_TOOL_NAME_PATTERN entries, so the
    // resolved names are passed through as-is (no extensionId prefix).
    const manifest = makeManifest({
      id: 'plain',
      name: 'Plain',
      version: '1.0.0',
      llm: { tools: [makeLlmTool({ name: 'toolA', description: 'Tool A' }), makeLlmTool({ name: 'toolB', description: 'Tool B' })] },
    })
    const result = buildToolCatalogFromManifests([manifest])
    expect(result).toHaveLength(2)
    expect(result.map((e) => e.name).sort()).toEqual(['toolA', 'toolB'])
  })

  it('marks the source as "builtin" for @chaton/ scoped manifests', () => {
    const manifest = makeManifest({
      id: '@chaton/memory',
      name: 'Memory',
      version: '1.0.0',
      llm: { tools: [makeLlmTool({ name: 'search', description: 'Search memory' })] },
    })
    const result = buildToolCatalogFromManifests([manifest])
    expect(result[0]?.source).toBe('builtin')
  })

  it('marks the source as "extension" for non-builtin manifests', () => {
    const manifest = makeManifest({
      id: '@acme/widget',
      name: 'Widget',
      version: '1.0.0',
      llm: { tools: [makeLlmTool({ name: 'go', description: 'Go' })] },
    })
    const result = buildToolCatalogFromManifests([manifest])
    expect(result[0]?.source).toBe('extension')
  })

  it('attaches the manifest name and extension id to each entry', () => {
    const manifest = makeManifest({
      id: '@acme/widget',
      name: 'Widget',
      version: '1.0.0',
      llm: { tools: [makeLlmTool({ name: 'go', description: 'Go' })] },
    })
    const result = buildToolCatalogFromManifests([manifest])
    expect(result[0]?.extensionId).toBe('@acme/widget')
    expect(result[0]?.extensionName).toBe('Widget')
    expect(result[0]?.manifestName).toBe('go')
  })

  it('trims label and uses manifestName as the fallback label', () => {
    const manifest = makeManifest({
      id: 'plain',
      name: 'Plain',
      version: '1.0.0',
      llm: { tools: [makeLlmTool({ name: 'go', description: 'Go', label: '  Go Tool  ' })] },
    })
    const result = buildToolCatalogFromManifests([manifest])
    expect(result[0]?.label).toBe('Go Tool')
  })

  it('falls back to manifestName when label is empty or whitespace', () => {
    const manifest = makeManifest({
      id: 'plain',
      name: 'Plain',
      version: '1.0.0',
      llm: { tools: [makeLlmTool({ name: 'go', description: 'Go', label: '   ' })] },
    })
    const result = buildToolCatalogFromManifests([manifest])
    expect(result[0]?.label).toBe('go')
  })

  it('falls back to manifestName when label is not a string', () => {
    const manifest = makeManifest({
      id: 'plain',
      name: 'Plain',
      version: '1.0.0',
      llm: { tools: [makeLlmTool({ name: 'go', description: 'Go', label: 42 as any })] },
    })
    const result = buildToolCatalogFromManifests([manifest])
    expect(result[0]?.label).toBe('go')
  })

  it('preserves a valid promptSnippet and filters empty/non-string promptGuidelines (does not trim values)', () => {
    // The function only FILTERS non-string and whitespace-only entries — it does
    // NOT trim the surviving values. Document the actual behavior.
    const manifest = makeManifest({
      id: 'plain',
      name: 'Plain',
      version: '1.0.0',
      llm: {
        tools: [
          makeLlmTool({
            name: 'go',
            description: 'Go',
            promptSnippet: '  Use this to do X  ',
            promptGuidelines: [' Keep it short', '   ', 'Be safe', 42 as any, ''],
          }),
        ],
      },
    })
    const result = buildToolCatalogFromManifests([manifest])
    expect(result[0]?.promptSnippet).toBe('Use this to do X') // promptSnippet uses normalizeText which trims
    expect(result[0]?.promptGuidelines).toEqual([' Keep it short', 'Be safe']) // guidelines: leading space preserved
  })

  it('omits promptSnippet when it is not a string', () => {
    const manifest = makeManifest({
      id: 'plain',
      name: 'Plain',
      version: '1.0.0',
      llm: { tools: [makeLlmTool({ name: 'go', description: 'Go', promptSnippet: 7 as any })] },
    })
    const result = buildToolCatalogFromManifests([manifest])
    expect(result[0]?.promptSnippet).toBeUndefined()
  })

  it('omits promptGuidelines when not an array', () => {
    const manifest = makeManifest({
      id: 'plain',
      name: 'Plain',
      version: '1.0.0',
      llm: { tools: [makeLlmTool({ name: 'go', description: 'Go', promptGuidelines: 'nope' as any })] },
    })
    const result = buildToolCatalogFromManifests([manifest])
    expect(result[0]?.promptGuidelines).toBeUndefined()
  })

  it('forwards catalogGroup fields when present and trims strings', () => {
    const manifest = makeManifest({
      id: 'plain',
      name: 'Plain',
      version: '1.0.0',
      llm: {
        tools: [
          makeLlmTool({
            name: 'go',
            description: 'Go',
            catalogGroup: '  group  ',
            catalogGroupLabel: '  Group Label  ',
            catalogGroupDescription: '  Group Desc  ',
            catalogGroupPriority: 12,
          }),
        ],
      },
    })
    const result = buildToolCatalogFromManifests([manifest])
    expect(result[0]?.catalogGroup).toBe('group')
    expect(result[0]?.catalogGroupLabel).toBe('Group Label')
    expect(result[0]?.catalogGroupDescription).toBe('Group Desc')
    expect(result[0]?.catalogGroupPriority).toBe(12)
  })

  it('drops catalogGroupPriority when not a number', () => {
    const manifest = makeManifest({
      id: 'plain',
      name: 'Plain',
      version: '1.0.0',
      llm: { tools: [makeLlmTool({ name: 'go', description: 'Go', catalogGroupPriority: '12' as any })] },
    })
    const result = buildToolCatalogFromManifests([manifest])
    expect(result[0]?.catalogGroupPriority).toBeUndefined()
  })

  it('preserves parameters object', () => {
    const params = { type: 'object', properties: { x: { type: 'string' } } }
    const manifest = makeManifest({
      id: 'plain',
      name: 'Plain',
      version: '1.0.0',
      llm: { tools: [makeLlmTool({ name: 'go', description: 'Go', parameters: params })] },
    })
    const result = buildToolCatalogFromManifests([manifest])
    expect(result[0]?.parameters).toEqual(params)
  })

  it('uses scoped naming for tools with names that violate PI_TOOL_NAME_PATTERN', () => {
    const manifest = makeManifest({
      id: 'plain',
      name: 'Plain',
      version: '1.0.0',
      llm: { tools: [makeLlmTool({ name: 'go fast!', description: 'Go fast' })] },
    })
    const result = buildToolCatalogFromManifests([manifest])
    expect(result[0]?.name).toBe('plain_go_fast')
  })

  it('keeps the original name as an alias when the manifest name differs from the resolved name', () => {
    const manifest = makeManifest({
      id: 'plain',
      name: 'Plain',
      version: '1.0.0',
      llm: { tools: [makeLlmTool({ name: 'go fast!', description: 'Go fast' })] },
    })
    const result = buildToolCatalogFromManifests([manifest])
    expect(result[0]?.manifestName).toBe('go fast!')
    expect(result[0]?.aliases).toEqual(['go fast!'])
  })

  it('does not set an alias when the manifest name matches the resolved name', () => {
    const manifest = makeManifest({
      id: 'plain',
      name: 'Plain',
      version: '1.0.0',
      llm: { tools: [makeLlmTool({ name: 'go', description: 'Go' })] },
    })
    const result = buildToolCatalogFromManifests([manifest])
    expect(result[0]?.aliases).toBeUndefined()
  })

  it('appends numeric suffixes to resolve duplicate resolved names within one manifest', () => {
    const manifest = makeManifest({
      id: 'plain',
      name: 'Plain',
      version: '1.0.0',
      llm: {
        tools: [
          makeLlmTool({ name: 'go fast!', description: 'A' }),
          makeLlmTool({ name: 'go fast?', description: 'B' }),
          makeLlmTool({ name: 'go fast.', description: 'C' }),
        ],
      },
    })
    const result = buildToolCatalogFromManifests([manifest])
    const names = result.map((e) => e.name).sort()
    expect(names).toContain('plain_go_fast')
    expect(names).toContain('plain_go_fast_2')
    expect(names).toContain('plain_go_fast_3')
  })

  it('falls back to "extension_tool" only when both extensionId and tool name sanitize to empty', () => {
    // The sanitize step: `${sanitizePiToolName(extensionId)}_${sanitizePiToolName(raw)}`
    // extensionId 'plain' stays as 'plain', then '_' then '___' from '!!!', then
    // collapse '_+' → '_' and trim '_' → 'plain_'. Final result: 'plain_' →
    // trailing trim removes '_' → 'plain'. So the fallback is NOT triggered.
    // Document this: the fallback only fires when both sides collapse to empty.
    const manifest = makeManifest({
      id: 'plain',
      name: 'Plain',
      version: '1.0.0',
      llm: { tools: [makeLlmTool({ name: '!!!', description: 'Go' })] },
    })
    const result = buildToolCatalogFromManifests([manifest])
    expect(result[0]?.name).toBe('plain')
  })

  it('falls back to "extension_tool" when both extensionId and tool name are all invalid chars', () => {
    const manifest = makeManifest({
      id: '!!!',
      name: 'Plain',
      version: '1.0.0',
      llm: { tools: [makeLlmTool({ name: '???', description: 'Go' })] },
    })
    const result = buildToolCatalogFromManifests([manifest])
    expect(result[0]?.name).toBe('extension_tool')
  })

  it('does not add suffixes across manifests (per-manifest dedup only)', () => {
    // The dedup logic is per-manifest. Each manifest gets its own `usedNames` set,
    // so two manifests may legitimately expose the same resolved name.
    const a = makeManifest({
      id: 'plain',
      name: 'Plain',
      version: '1.0.0',
      llm: { tools: [makeLlmTool({ name: 'go', description: 'A' })] },
    })
    const b = makeManifest({
      id: 'plain2',
      name: 'Plain2',
      version: '1.0.0',
      llm: { tools: [makeLlmTool({ name: 'go', description: 'B' })] },
    })
    const result = buildToolCatalogFromManifests([a, b])
    expect(result).toHaveLength(2)
    // Both end up named 'go' because 'go' is a valid PI_TOOL_NAME_PATTERN entry
    expect(result[0]?.name).toBe('go')
    expect(result[1]?.name).toBe('go')
  })

  it('handles a tool with name that is whitespace-only by skipping it (no name from normalizeText)', () => {
    const manifest = makeManifest({
      id: 'plain',
      name: 'Plain',
      version: '1.0.0',
      llm: { tools: [makeLlmTool({ name: '   ', description: 'Whitespace' })] },
    })
    const result = buildToolCatalogFromManifests([manifest])
    expect(result).toEqual([])
  })
})

describe('tool-catalog > buildToolCatalogFromManifests > group collapsing', () => {
  it('injects a default catalog group for @chaton/browser tools', () => {
    const manifest = makeManifest({
      id: '@chaton/browser',
      name: 'Browser',
      version: '1.0.0',
      llm: { tools: [makeLlmTool({ name: 'navigate', description: 'Go to URL' })] },
    })
    const result = buildToolCatalogFromManifests([manifest])
    expect(result[0]?.catalogGroup).toBe('@chaton/browser')
    expect(result[0]?.catalogGroupLabel).toBe('Browser')
    expect(result[0]?.catalogGroupDescription).toBe('Browser and web navigation tools.')
    expect(result[0]?.catalogGroupPriority).toBe(100)
  })

  it('does not inject a default group for a tool that already declared one', () => {
    const manifest = makeManifest({
      id: '@chaton/browser',
      name: 'Browser',
      version: '1.0.0',
      llm: { tools: [makeLlmTool({ name: 'navigate', description: 'Go to URL', catalogGroup: 'custom' })] },
    })
    const result = buildToolCatalogFromManifests([manifest])
    expect(result[0]?.catalogGroup).toBe('custom')
  })

  it('collapses all browser tools into a single representative entry', () => {
    const manifest = makeManifest({
      id: '@chaton/browser',
      name: 'Browser',
      version: '1.0.0',
      llm: {
        tools: [
          makeLlmTool({ name: 'navigate', description: 'Go to URL' }),
          makeLlmTool({ name: 'click', description: 'Click an element' }),
        ],
      },
    })
    const result = buildToolCatalogFromManifests([manifest])
    expect(result).toHaveLength(1)
    expect(result[0]?.name).toBe('@chaton/browser')
    expect(result[0]?.parameters).toBeUndefined()
  })

  it('keeps ungrouped entries as separate items in the output', () => {
    // 'go' is a valid PI_TOOL_NAME_PATTERN entry, so its resolved name is just 'go'
    // (not 'plain_go'). The browser manifest's tool gets collapsed to its
    // @chaton/browser group representative.
    const plain = makeManifest({
      id: 'plain',
      name: 'Plain',
      version: '1.0.0',
      llm: { tools: [makeLlmTool({ name: 'go', description: 'Go' })] },
    })
    const browser = makeManifest({
      id: '@chaton/browser',
      name: 'Browser',
      version: '1.0.0',
      llm: { tools: [makeLlmTool({ name: 'navigate', description: 'Go to URL' })] },
    })
    const result = buildToolCatalogFromManifests([plain, browser])
    expect(result).toHaveLength(2)
    const names = result.map((e) => e.name).sort()
    expect(names).toContain('go')
    expect(names).toContain('@chaton/browser')
  })

  it('sorts the output by descending catalogGroupPriority, then by name', () => {
    const plain = makeManifest({
      id: 'plain',
      name: 'Plain',
      version: '1.0.0',
      llm: { tools: [makeLlmTool({ name: 'a', description: 'A' })] },
    })
    const browser = makeManifest({
      id: '@chaton/browser',
      name: 'Browser',
      version: '1.0.0',
      llm: { tools: [makeLlmTool({ name: 'b', description: 'B' })] },
    })
    const result = buildToolCatalogFromManifests([plain, browser])
    // browser has priority 100 (injected); plain has 0. browser must come first.
    expect(result[0]?.name).toBe('@chaton/browser')
  })

  it('sorts ungrouped entries by name when priorities are equal', () => {
    // 'x' and 'y' are valid PI_TOOL_NAME_PATTERN entries, so they don't get
    // prefixed. Sort by name still produces x before y.
    const a = makeManifest({ id: 'a', name: 'A', version: '1.0.0', llm: { tools: [makeLlmTool({ name: 'x', description: 'X' })] } })
    const b = makeManifest({ id: 'b', name: 'B', version: '1.0.0', llm: { tools: [makeLlmTool({ name: 'y', description: 'Y' })] } })
    const result = buildToolCatalogFromManifests([a, b])
    expect(result[0]?.name).toBe('x')
    expect(result[1]?.name).toBe('y')
  })
})

describe('tool-catalog > buildToolCatalogFromExposedTools', () => {
  it('returns an empty array for empty input', () => {
    expect(buildToolCatalogFromExposedTools([])).toEqual([])
  })

  it('builds a single entry per exposed tool', () => {
    const tools: ExposedExtensionToolDefinition[] = [
      makeExposedTool({ name: 'go', description: 'Go', extensionId: 'plain' }),
    ]
    const result = buildToolCatalogFromExposedTools(tools)
    expect(result).toHaveLength(1)
    expect(result[0]?.name).toBe('go')
    expect(result[0]?.extensionId).toBe('plain')
  })

  it('marks the source as "builtin" for @chaton/ scoped extension ids', () => {
    const tools: ExposedExtensionToolDefinition[] = [
      makeExposedTool({ name: 'go', description: 'Go', extensionId: '@chaton/memory' }),
    ]
    const result = buildToolCatalogFromExposedTools(tools)
    expect(result[0]?.source).toBe('builtin')
  })

  it('marks the source as "extension" for non-builtin extension ids', () => {
    const tools: ExposedExtensionToolDefinition[] = [
      makeExposedTool({ name: 'go', description: 'Go', extensionId: '@acme/widget' }),
    ]
    const result = buildToolCatalogFromExposedTools(tools)
    expect(result[0]?.source).toBe('extension')
  })

  it('uses tool.name as the fallback label and description when missing', () => {
    const tools: ExposedExtensionToolDefinition[] = [
      { ...makeExposedTool({ name: 'go', description: '' as any, extensionId: 'plain' }), label: '' as any, description: '' as any } as any,
    ]
    const result = buildToolCatalogFromExposedTools(tools)
    expect(result[0]?.label).toBe('go')
    expect(result[0]?.description).toBe('go')
  })

  it('preserves the originalName as the manifestName', () => {
    const tools: ExposedExtensionToolDefinition[] = [
      { ...makeExposedTool({ name: 'go_fast', description: 'Go fast', extensionId: 'plain' }), originalName: 'go fast' } as any,
    ]
    const result = buildToolCatalogFromExposedTools(tools)
    expect(result[0]?.manifestName).toBe('go fast')
    expect(result[0]?.aliases).toEqual(['go fast'])
  })

  it('does not set aliases when originalName is empty', () => {
    const tools: ExposedExtensionToolDefinition[] = [
      { ...makeExposedTool({ name: 'go', description: 'Go', extensionId: 'plain' }), originalName: '' } as any,
    ]
    const result = buildToolCatalogFromExposedTools(tools)
    expect(result[0]?.aliases).toBeUndefined()
  })

  it('does not set aliases when originalName matches name', () => {
    const tools: ExposedExtensionToolDefinition[] = [
      { ...makeExposedTool({ name: 'go', description: 'Go', extensionId: 'plain' }), originalName: 'go' } as any,
    ]
    const result = buildToolCatalogFromExposedTools(tools)
    expect(result[0]?.aliases).toBeUndefined()
  })

  it('filters non-string promptGuidelines', () => {
    const tools: ExposedExtensionToolDefinition[] = [
      {
        ...makeExposedTool({ name: 'go', description: 'Go', extensionId: 'plain' }),
        promptGuidelines: ['ok', 7, '', '   '] as any,
      } as any,
    ]
    const result = buildToolCatalogFromExposedTools(tools)
    expect(result[0]?.promptGuidelines).toEqual(['ok'])
  })

  it('collapses browser tools into a single representative entry', () => {
    const tools: ExposedExtensionToolDefinition[] = [
      makeExposedTool({ name: 'navigate', description: 'Go to URL', extensionId: '@chaton/browser' }),
      makeExposedTool({ name: 'click', description: 'Click an element', extensionId: '@chaton/browser' }),
    ]
    const result = buildToolCatalogFromExposedTools(tools)
    expect(result).toHaveLength(1)
    expect(result[0]?.name).toBe('@chaton/browser')
  })
})

describe('tool-catalog > searchToolCatalog', () => {
  function makeEntry(overrides: Partial<ToolCatalogEntry>): ToolCatalogEntry {
    return {
      name: 'tool',
      label: 'Tool',
      description: 'A tool',
      source: 'extension',
      ...overrides,
    }
  }

  it('returns the first `limit` entries when query is empty', () => {
    const entries = [makeEntry({ name: 'a' }), makeEntry({ name: 'b' }), makeEntry({ name: 'c' })]
    const result = searchToolCatalog(entries, '', 2)
    expect(result.map((e) => e.name)).toEqual(['a', 'b'])
  })

  it('returns the first `limit` entries when query is whitespace', () => {
    const entries = [makeEntry({ name: 'a' }), makeEntry({ name: 'b' })]
    const result = searchToolCatalog(entries, '   ', 10)
    expect(result.map((e) => e.name)).toEqual(['a', 'b'])
  })

  it('coerces a default limit of 1 when limit is 0 or negative', () => {
    const entries = [makeEntry({ name: 'a' }), makeEntry({ name: 'b' })]
    expect(searchToolCatalog(entries, '', 0)).toHaveLength(1)
    expect(searchToolCatalog(entries, '', -5)).toHaveLength(1)
  })

  it('uses the default limit (20) when none is provided', () => {
    const entries = Array.from({ length: 30 }, (_, i) => makeEntry({ name: `t${i}` }))
    expect(searchToolCatalog(entries, '')).toHaveLength(20)
  })

  it('filters out entries that score 0', () => {
    const entries = [
      makeEntry({ name: 'foo', label: 'Foo', description: 'a foo tool' }),
      makeEntry({ name: 'bar', label: 'Bar', description: 'a bar tool' }),
    ]
    const result = searchToolCatalog(entries, 'zzz nothing matches', 10)
    expect(result).toEqual([])
  })

  it('prefers an exact name match (highest score)', () => {
    const entries = [
      makeEntry({ name: 'foo', label: 'Foo', description: 'a thing' }),
      makeEntry({ name: 'fooish', label: 'Fooish', description: 'almost a foo' }),
    ]
    const result = searchToolCatalog(entries, 'foo', 10)
    expect(result[0]?.name).toBe('foo')
  })

  it('prefers exact label match (90) over manifestName match (88) over alias match (86)', () => {
    const entries = [
      makeEntry({ name: 'n1', label: 'Other', description: 'd', manifestName: 'alpha' }),
      makeEntry({ name: 'n2', label: 'alpha', description: 'd' }),
      makeEntry({ name: 'n3', label: 'Other', description: 'd', aliases: ['alpha'] }),
    ]
    const result = searchToolCatalog(entries, 'alpha', 10)
    expect(result[0]?.name).toBe('n2') // label
    expect(result[1]?.name).toBe('n1') // manifestName
    expect(result[2]?.name).toBe('n3') // alias
  })

  it('matches on partial name (60 points) and partial label (50 points)', () => {
    // Three entries with overlapping signals:
    //   'foo' (name): exact match (100) + name.includes (60) = 160
    //   'fool' (name): name.includes only = 60
    //   'L' (name) with 'foobar' (label): label.includes only = 50
    // Sort key: score desc, then name asc. So 'fool' beats 'L' on score.
    const entries = [
      makeEntry({ name: 'foo', label: 'L', description: 'd' }),
      makeEntry({ name: 'fool', label: 'L', description: 'd' }),
      makeEntry({ name: 'L', label: 'foobar', description: 'd' }),
    ]
    const result = searchToolCatalog(entries, 'foo', 10)
    expect(result[0]?.name).toBe('foo') // exact name
    expect(result[1]?.name).toBe('fool') // name.includes beats label.includes
    expect(result[2]?.name).toBe('L') // label.includes
  })

  it('matches on description and promptSnippet and promptGuidelines', () => {
    const entries = [
      makeEntry({ name: 'n1', label: 'L', description: 'matches by description here' }),
      makeEntry({ name: 'n2', label: 'L', description: 'd', promptSnippet: 'matches by snippet here' }),
      makeEntry({ name: 'n3', label: 'L', description: 'd', promptGuidelines: ['matches by guideline here'] }),
    ]
    const result = searchToolCatalog(entries, 'matches', 10)
    expect(result.map((e) => e.name)).toEqual(['n1', 'n2', 'n3'])
  })

  it('matches on catalogGroup and catalogGroupLabel and catalogGroupDescription', () => {
    const entries = [
      makeEntry({ name: 'n1', label: 'L', description: 'd', catalogGroup: 'groupA' }),
      makeEntry({ name: 'n2', label: 'L', description: 'd', catalogGroupLabel: 'labelA' }),
      makeEntry({ name: 'n3', label: 'L', description: 'd', catalogGroupDescription: 'descA' }),
    ]
    const result = searchToolCatalog(entries, 'a', 10)
    expect(result).toHaveLength(3)
  })

  it('scores higher when matching multiple fields', () => {
    const entries = [
      makeEntry({ name: 'foo', label: 'foo', description: 'foo', manifestName: 'foo', aliases: ['foo'] }),
      makeEntry({ name: 'foo', label: 'L', description: 'd', manifestName: 'm' }),
    ]
    const result = searchToolCatalog(entries, 'foo', 10)
    // The first entry should be first because it scores higher (multiple field matches)
    expect(result[0]).toBe(entries[0])
  })

  it('tokenizes the query and searches each token plus the full query', () => {
    const entries = [
      makeEntry({ name: 'foo', label: 'L', description: 'd' }),
      makeEntry({ name: 'bar', label: 'L', description: 'd' }),
      makeEntry({ name: 'baz', label: 'L', description: 'd' }),
    ]
    const result = searchToolCatalog(entries, 'foo bar', 10)
    expect(result).toHaveLength(2)
    expect(result.map((e) => e.name).sort()).toEqual(['bar', 'foo'])
  })

  it('uses the highest score across query tokens', () => {
    // 'foo bar' is the full query. 'foo' and 'bar' are tokens.
    // Entry 1: name='foo bar'. Full query matches name (100+60) and 'foo' token matches
    //   name (100+60), 'bar' token matches name (100+60). All three candidates hit.
    //   Best score is 160 (or 200 if we count name===q twice — but we use reduce(Math.max))
    // Entry 2: name='foo'. 'foo' token matches name (100+60). Score: 160.
    // Both entries have the same best score (160). Sort key then breaks ties by
    // name ascending: 'foo' < 'foo bar', so 'foo' wins.
    const entries = [
      makeEntry({ name: 'foo bar', label: 'L', description: 'd' }),
      makeEntry({ name: 'foo', label: 'L', description: 'd' }),
    ]
    const result = searchToolCatalog(entries, 'foo bar', 10)
    expect(result[0]?.name).toBe('foo')
    expect(result[1]?.name).toBe('foo bar')
  })

  it('accepts a single-string query and a string-array query', () => {
    const entries = [
      makeEntry({ name: 'a', label: 'L', description: 'd' }),
      makeEntry({ name: 'b', label: 'L', description: 'd' }),
    ]
    const r1 = searchToolCatalog(entries, 'a', 10)
    const r2 = searchToolCatalog(entries, ['a'], 10)
    expect(r1).toEqual(r2)
  })

  it('combines scores from multiple queries and keeps the best per entry', () => {
    const entries = [
      makeEntry({ name: 'foo', label: 'L', description: 'd' }),
      makeEntry({ name: 'bar', label: 'L', description: 'd' }),
    ]
    const result = searchToolCatalog(entries, ['foo', 'bar'], 10)
    expect(result).toHaveLength(2)
  })

  it('skips non-string entries in the array query', () => {
    const entries = [makeEntry({ name: 'foo', label: 'L', description: 'd' })]
    const result = searchToolCatalog(entries, ['foo', 7 as any, null as any, '   '], 10)
    expect(result).toHaveLength(1)
  })

  it('skips duplicate and empty queries in the array', () => {
    const entries = [makeEntry({ name: 'foo', label: 'L', description: 'd' })]
    const result = searchToolCatalog(entries, ['foo', 'foo', '  ', ''], 10)
    expect(result).toHaveLength(1)
  })

  it('returns results sorted by score desc, then by name asc', () => {
    const entries = [
      makeEntry({ name: 'b', label: 'L', description: 'd' }),
      makeEntry({ name: 'a', label: 'a', description: 'a' }),
      makeEntry({ name: 'c', label: 'L', description: 'd' }),
    ]
    const result = searchToolCatalog(entries, 'a', 10)
    // 'a' wins by exact name match
    expect(result[0]?.name).toBe('a')
  })

  it('caps results at the requested limit', () => {
    const entries = Array.from({ length: 50 }, (_, i) => makeEntry({ name: `t${i}`, label: 'L', description: 'd' }))
    const result = searchToolCatalog(entries, 't', 5)
    expect(result).toHaveLength(5)
  })

  it('treats a query of "." as a regex-special character safely (tokenization skips)', () => {
    const entries = [makeEntry({ name: 'foo', label: 'L', description: 'd' })]
    const result = searchToolCatalog(entries, '...', 10)
    // 'foo' doesn't include '...' anywhere, so 0 results
    expect(result).toEqual([])
  })
})

describe('tool-catalog > getToolCatalogEntry', () => {
  function makeEntry(overrides: Partial<ToolCatalogEntry>): ToolCatalogEntry {
    return {
      name: 'tool',
      label: 'Tool',
      description: 'A tool',
      source: 'extension',
      ...overrides,
    }
  }

  it('returns null for empty entries', () => {
    expect(getToolCatalogEntry([], 'foo')).toBeNull()
  })

  it('returns the matching entry by exact name', () => {
    const e = makeEntry({ name: 'foo' })
    expect(getToolCatalogEntry([e], 'foo')).toBe(e)
  })

  it('returns the matching entry by exact manifestName', () => {
    const e = makeEntry({ name: 'normalized', manifestName: 'manifest' })
    expect(getToolCatalogEntry([e], 'manifest')).toBe(e)
  })

  it('returns the matching entry by exact alias', () => {
    const e = makeEntry({ name: 'normalized', aliases: ['old-name'] })
    expect(getToolCatalogEntry([e], 'old-name')).toBe(e)
  })

  it('returns the matching entry by case-insensitive name', () => {
    const e = makeEntry({ name: 'FOO' })
    expect(getToolCatalogEntry([e], 'foo')).toBe(e)
  })

  it('returns the matching entry by case-insensitive manifestName', () => {
    const e = makeEntry({ name: 'normalized', manifestName: 'MANIFEST' })
    expect(getToolCatalogEntry([e], 'manifest')).toBe(e)
  })

  it('returns the matching entry by case-insensitive alias', () => {
    const e = makeEntry({ name: 'normalized', aliases: ['OLD'] })
    expect(getToolCatalogEntry([e], 'old')).toBe(e)
  })

  it('trims surrounding whitespace from the lookup query', () => {
    const e = makeEntry({ name: 'foo' })
    expect(getToolCatalogEntry([e], '  foo  ')).toBe(e)
  })

  it('returns null when query is empty or whitespace', () => {
    const e = makeEntry({ name: 'foo' })
    expect(getToolCatalogEntry([e], '')).toBeNull()
    expect(getToolCatalogEntry([e], '   ')).toBeNull()
  })

  it('returns null when no entry matches', () => {
    const e = makeEntry({ name: 'foo' })
    expect(getToolCatalogEntry([e], 'bar')).toBeNull()
  })

  it('prefers the exact-match branch over the case-insensitive branch', () => {
    const e = makeEntry({ name: 'foo' })
    const found = getToolCatalogEntry([e], 'foo')
    expect(found).toBe(e)
  })
})
