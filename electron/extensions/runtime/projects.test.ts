import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Unit tests for `electron/extensions/runtime/projects.ts`.
 *
 * The projects runtime module exposes 6 host-call entrypoints to extensions,
 * plus a few private hydration/validation helpers. The DB layer is fully
 * mocked so the tests focus on:
 *   - input validation (payload shape, missing fields, wrong types)
 *   - repository call arguments (correct db handle, correct filter args)
 *   - row → DTO hydration (snake_case → camelCase, archive/hidden booleans,
 *     cloud repository shape, defaults)
 *   - hidden/visible filters and the includeArchived flag
 *
 * Behavior pinned in these tests:
 *   - `chatonsListProjects` filters by `is_archived === 0` UNLESS
 *     `includeArchived === true` (strict `=== true`, truthy strings fail).
 *   - `normalizeOptionalLimit` returns `undefined` for `undefined`/`null`
 *     and an error for NaN/non-integer/out-of-range numbers.
 *   - `hydrateProject` collapses `cloud_repository_*` to `null` when the
 *     clone URL is null, and defaults `authMode` to `'none'` when null.
 *   - `chatonsUpdateProjectVisibility` returns `not_found` when the
 *     underlying update returns `false`.
 */

const getDbMock = vi.fn(() => ({ db: true }))
const listProjectsMock = vi.fn()
const findProjectByIdMock = vi.fn()
const updateProjectIsHiddenMock = vi.fn()
const listConversationsMock = vi.fn()
const listConversationsByProjectIdMock = vi.fn()

vi.mock('../../db/index.js', () => ({
  getDb: getDbMock,
}))

vi.mock('../../db/repos/projects.js', () => ({
  findProjectById: findProjectByIdMock,
  listProjects: listProjectsMock,
  updateProjectIsHidden: updateProjectIsHiddenMock,
}))

vi.mock('../../db/repos/conversations.js', () => ({
  listConversations: listConversationsMock,
  listConversationsByProjectId: listConversationsByProjectIdMock,
}))

const projectRow = (id: string, overrides: Partial<{
  name: string
  repo_path: string | null
  repo_name: string
  is_archived: number
  is_hidden: number
  icon: string | null
  location: 'local' | 'cloud'
  cloud_instance_id: string | null
  organization_id: string | null
  organization_name: string | null
  cloud_status: 'connected' | 'connecting' | 'disconnected' | 'error' | null
  cloud_project_kind: 'repository' | 'conversation_only' | null
  cloud_workspace_capability: 'full_tools' | 'chat_only' | null
  cloud_repository_clone_url: string | null
  cloud_repository_default_branch: string | null
  cloud_repository_auth_mode: 'none' | 'token' | null
  created_at: string
  updated_at: string
}> = {}) => ({
  id,
  name: id,
  repo_path: null,
  repo_name: id,
  is_archived: 0,
  is_hidden: 0,
  icon: null,
  location: 'local',
  cloud_instance_id: null,
  organization_id: null,
  organization_name: null,
  cloud_status: null,
  cloud_project_kind: null,
  cloud_workspace_capability: null,
  cloud_repository_clone_url: null,
  cloud_repository_default_branch: null,
  cloud_repository_auth_mode: null,
  created_at: '2026-05-27T00:00:00.000Z',
  updated_at: '2026-05-27T00:00:00.000Z',
  ...overrides,
})

const conversationRow = (id: string, projectId: string | null = 'project-a', overrides: Partial<{
  title: string
  created_at: string
  updated_at: string
  last_message_at: string
  model_provider: string | null
  model_id: string | null
}> = {}) => ({
  id,
  project_id: projectId,
  title: `Title for ${id}`,
  created_at: '2026-05-27T00:00:00.000Z',
  updated_at: '2026-05-27T00:00:00.000Z',
  last_message_at: '2026-05-27T00:00:00.000Z',
  model_provider: null,
  model_id: null,
  ...overrides,
})

describe('projects runtime API — list', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    getDbMock.mockReturnValue({ db: true })
    listProjectsMock.mockReturnValue([projectRow('project-a'), projectRow('project-b'), projectRow('archived', { is_archived: 1 })])
    findProjectByIdMock.mockReturnValue(null)
    updateProjectIsHiddenMock.mockReturnValue(false)
    listConversationsMock.mockReturnValue([])
    listConversationsByProjectIdMock.mockReturnValue([])
  })

  describe('chatonsListProjects', () => {
    it('rejects malformed project list limits before reading projects', async () => {
      const { chatonsListProjects } = await import('./projects.js')

      expect(chatonsListProjects({ limit: Number.NaN })).toEqual({
        ok: false,
        error: { code: 'invalid_args', message: 'limit must be a finite number' },
      })
      expect(chatonsListProjects({ limit: 1.5 })).toEqual({
        ok: false,
        error: { code: 'invalid_args', message: 'limit must be an integer' },
      })
      expect(chatonsListProjects({ limit: 0 })).toEqual({
        ok: false,
        error: { code: 'invalid_args', message: 'limit must be at least 1' },
      })
      expect(chatonsListProjects({ limit: 501 })).toEqual({
        ok: false,
        error: { code: 'invalid_args', message: 'limit must be at most 500' },
      })

      expect(getDbMock).not.toHaveBeenCalled()
      expect(listProjectsMock).not.toHaveBeenCalled()
    })

    it('applies valid project list limits after archive filtering', async () => {
      const { chatonsListProjects } = await import('./projects.js')

      expect(chatonsListProjects({ limit: 1 })).toEqual({
        ok: true,
        data: [expect.objectContaining({ id: 'project-a' })],
      })
      expect(listProjectsMock).toHaveBeenCalledWith({ db: true })
    })

    it('accepts undefined limit and null limit (treated as "no limit")', async () => {
      const { chatonsListProjects } = await import('./projects.js')

      const resultUndefined = chatonsListProjects({})
      const resultNull = chatonsListProjects({ limit: null })

      expect(resultUndefined.ok).toBe(true)
      if (resultUndefined.ok) {
        // 2 non-archived projects out of 3
        expect((resultUndefined.data as unknown[])).toHaveLength(2)
      }
      expect(resultNull.ok).toBe(true)
    })

    it('excludes archived projects by default', async () => {
      const { chatonsListProjects } = await import('./projects.js')

      const result = chatonsListProjects({})
      expect(result.ok).toBe(true)
      if (result.ok) {
        const ids = (result.data as Array<{ id: string }>).map((p) => p.id)
        expect(ids).toEqual(['project-a', 'project-b'])
      }
    })

    it('includes archived projects when includeArchived is true', async () => {
      const { chatonsListProjects } = await import('./projects.js')

      const result = chatonsListProjects({ includeArchived: true })
      expect(result.ok).toBe(true)
      if (result.ok) {
        const ids = (result.data as Array<{ id: string }>).map((p) => p.id)
        expect(ids).toEqual(['project-a', 'project-b', 'archived'])
      }
    })

    it('treats truthy non-boolean includeArchived as "false" (strict equality)', async () => {
      const { chatonsListProjects } = await import('./projects.js')

      const result = chatonsListProjects({ includeArchived: 'true' })
      expect(result.ok).toBe(true)
      if (result.ok) {
        // Strict `=== true` means 'true' (string) does NOT include archived
        const ids = (result.data as Array<{ id: string }>).map((p) => p.id)
        expect(ids).toEqual(['project-a', 'project-b'])
      }
    })

    it('treats an array payload as empty options (filters archived)', async () => {
      const { chatonsListProjects } = await import('./projects.js')

      // arrays are not "object but not array" — the function falls back to {}
      const result = chatonsListProjects(['not', 'a', 'payload'])
      expect(result.ok).toBe(true)
      if (result.ok) {
        const ids = (result.data as Array<{ id: string }>).map((p) => p.id)
        expect(ids).toEqual(['project-a', 'project-b'])
      }
    })

    it('treats null/undefined/primitive payloads as empty options', async () => {
      const { chatonsListProjects } = await import('./projects.js')

      for (const payload of [null, undefined, 'string', 42, true]) {
        const result = chatonsListProjects(payload)
        expect(result.ok).toBe(true)
      }
    })

    it('combines includeArchived and limit (limit applies after filtering)', async () => {
      const { chatonsListProjects } = await import('./projects.js')

      const result = chatonsListProjects({ includeArchived: true, limit: 2 })
      expect(result.ok).toBe(true)
      if (result.ok) {
        const ids = result.data.map((p: { id: string }) => p.id)
        expect(ids).toEqual(['project-a', 'project-b'])
      }
    })

    it('hydrates archive and hidden booleans from integer columns', async () => {
      listProjectsMock.mockReturnValueOnce([
        projectRow('hidden-1', { is_hidden: 1 }),
        projectRow('archived-1', { is_archived: 1 }),
        projectRow('both', { is_archived: 1, is_hidden: 1 }),
        projectRow('plain'),
      ])
      const { chatonsListProjects } = await import('./projects.js')

      const result = chatonsListProjects({ includeArchived: true })
      expect(result.ok).toBe(true)
      if (result.ok) {
        const byId: Record<string, { isArchived: boolean; isHidden: boolean }> = {}
        for (const p of result.data as Array<{ id: string; isArchived: boolean; isHidden: boolean }>) {
          byId[p.id] = p
        }
        expect(byId['hidden-1']?.isHidden).toBe(true)
        expect(byId['hidden-1']?.isArchived).toBe(false)
        expect(byId['archived-1']?.isArchived).toBe(true)
        expect(byId['archived-1']?.isHidden).toBe(false)
        expect(byId['both']?.isArchived).toBe(true)
        expect(byId['both']?.isHidden).toBe(true)
        expect(byId['plain']?.isArchived).toBe(false)
        expect(byId['plain']?.isHidden).toBe(false)
      }
    })

    it('hydrates cloud fields (status, kind, workspaceCapability, repository)', async () => {
      listProjectsMock.mockReturnValueOnce([
        projectRow('cloud-repo', {
          location: 'cloud',
          cloud_instance_id: 'inst-1',
          organization_id: 'org-1',
          organization_name: 'Acme',
          cloud_status: 'connected',
          cloud_project_kind: 'repository',
          cloud_workspace_capability: 'full_tools',
          cloud_repository_clone_url: 'https://example.com/repo.git',
          cloud_repository_default_branch: 'main',
          cloud_repository_auth_mode: 'token',
        }),
        projectRow('cloud-no-repo', {
          location: 'cloud',
          organization_name: 'Acme',
          cloud_status: 'connecting',
          cloud_project_kind: 'conversation_only',
          cloud_workspace_capability: 'chat_only',
        }),
      ])
      const { chatonsListProjects } = await import('./projects.js')

      const result = chatonsListProjects({ includeArchived: true })
      expect(result.ok).toBe(true)
      if (result.ok) {
        const repo = (result.data as Array<{ id: string; repository: unknown }>).find((p) => p.id === 'cloud-repo')
        expect(repo).toBeDefined()
        expect(repo?.repository).toEqual({
          cloneUrl: 'https://example.com/repo.git',
          defaultBranch: 'main',
          authMode: 'token',
        })
        const noRepo = (result.data as Array<{
          id: string
          repository: unknown
          cloudStatus: string
          kind: string
          workspaceCapability: string
          organizationName: string
        }>).find((p) => p.id === 'cloud-no-repo')
        expect(noRepo?.repository).toBeNull()
        expect(noRepo?.cloudStatus).toBe('connecting')
        expect(noRepo?.kind).toBe('conversation_only')
        expect(noRepo?.workspaceCapability).toBe('chat_only')
        expect(noRepo?.organizationName).toBe('Acme')
      }
    })

    it('defaults cloud repository authMode to "none" when null', async () => {
      listProjectsMock.mockReturnValueOnce([
        projectRow('cloud-no-auth', {
          location: 'cloud',
          cloud_repository_clone_url: 'https://example.com/repo.git',
          cloud_repository_default_branch: 'main',
          cloud_repository_auth_mode: null,
        }),
      ])
      const { chatonsListProjects } = await import('./projects.js')

      const result = chatonsListProjects({ includeArchived: true })
      expect(result.ok).toBe(true)
      if (result.ok) {
        const repo = (result.data as Array<{ id: string; repository: { authMode: string } | null }>)[0]
        expect(repo.repository).toEqual({
          cloneUrl: 'https://example.com/repo.git',
          defaultBranch: 'main',
          authMode: 'none',
        })
      }
    })

    it('preserves repo_path and repo_name in the hydrated output', async () => {
      listProjectsMock.mockReturnValueOnce([
        projectRow('with-repo', { repo_path: '/Users/foo/proj', repo_name: 'proj' }),
      ])
      const { chatonsListProjects } = await import('./projects.js')

      const result = chatonsListProjects({})
      expect(result.ok).toBe(true)
      if (result.ok) {
        const proj = (result.data as Array<{ id: string; repoPath: string | null; repoName: string }>)[0]
        expect(proj.repoPath).toBe('/Users/foo/proj')
        expect(proj.repoName).toBe('proj')
      }
    })

    it('returns an empty array when the repository has no projects', async () => {
      listProjectsMock.mockReturnValueOnce([])
      const { chatonsListProjects } = await import('./projects.js')

      const result = chatonsListProjects({})
      expect(result).toEqual({ ok: true, data: [] })
    })
  })
})

describe('projects runtime API — get by id', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    getDbMock.mockReturnValue({ db: true })
    listProjectsMock.mockReturnValue([])
    findProjectByIdMock.mockReturnValue(null)
    updateProjectIsHiddenMock.mockReturnValue(false)
    listConversationsMock.mockReturnValue([])
    listConversationsByProjectIdMock.mockReturnValue([])
  })

  describe('chatonsGetProject', () => {
    it('rejects null/undefined/array/primitive payloads', async () => {
      const { chatonsGetProject } = await import('./projects.js')

      for (const bad of [null, undefined, 'string', 42, ['array'], true]) {
        const result = chatonsGetProject(bad)
        expect(result).toEqual({
          ok: false,
          error: { code: 'invalid_args', message: 'payload object expected' },
        })
      }
      expect(getDbMock).not.toHaveBeenCalled()
    })

    it('rejects a missing projectId', async () => {
      const { chatonsGetProject } = await import('./projects.js')

      for (const id of [undefined, null, 42, '', '   ']) {
        const result = chatonsGetProject({ projectId: id })
        expect(result).toEqual({
          ok: false,
          error: { code: 'invalid_args', message: 'projectId is required' },
        })
      }
      expect(findProjectByIdMock).not.toHaveBeenCalled()
    })

    it('returns not_found when the project does not exist', async () => {
      findProjectByIdMock.mockReturnValueOnce(null)
      const { chatonsGetProject } = await import('./projects.js')

      const result = chatonsGetProject({ projectId: 'missing' })
      expect(result).toEqual({
        ok: false,
        error: { code: 'not_found', message: 'Project not found' },
      })
      expect(findProjectByIdMock).toHaveBeenCalledWith({ db: true }, 'missing')
    })

    it('trims whitespace from projectId before lookup', async () => {
      findProjectByIdMock.mockReturnValueOnce(projectRow('p1'))
      const { chatonsGetProject } = await import('./projects.js')

      chatonsGetProject({ projectId: '  p1  ' })
      expect(findProjectByIdMock).toHaveBeenCalledWith({ db: true }, 'p1')
    })

    it('returns the hydrated project when found', async () => {
      findProjectByIdMock.mockReturnValueOnce(
        projectRow('p1', { name: 'My Project', is_archived: 1, is_hidden: 1 }),
      )
      const { chatonsGetProject } = await import('./projects.js')

      const result = chatonsGetProject({ projectId: 'p1' })
      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(result.data).toMatchObject({
          id: 'p1',
          name: 'My Project',
          isArchived: true,
          isHidden: true,
        })
      }
    })
  })
})

describe('projects runtime API — conversations', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    getDbMock.mockReturnValue({ db: true })
    listProjectsMock.mockReturnValue([])
    findProjectByIdMock.mockReturnValue(null)
    updateProjectIsHiddenMock.mockReturnValue(false)
    listConversationsMock.mockReturnValue([])
    listConversationsByProjectIdMock.mockReturnValue([])
  })

  describe('chatonsGetProjectConversations', () => {
    it('rejects null/undefined/array/primitive payloads', async () => {
      const { chatonsGetProjectConversations } = await import('./projects.js')

      for (const bad of [null, undefined, 'string', ['array']]) {
        const result = chatonsGetProjectConversations(bad)
        expect(result).toEqual({
          ok: false,
          error: { code: 'invalid_args', message: 'payload object expected' },
        })
      }
      expect(listConversationsByProjectIdMock).not.toHaveBeenCalled()
    })

    it('rejects a missing projectId', async () => {
      const { chatonsGetProjectConversations } = await import('./projects.js')

      for (const id of [undefined, '', '   ']) {
        const result = chatonsGetProjectConversations({ projectId: id })
        expect(result).toEqual({
          ok: false,
          error: { code: 'invalid_args', message: 'projectId is required' },
        })
      }
      expect(listConversationsByProjectIdMock).not.toHaveBeenCalled()
    })

    it('returns empty array when project has no conversations', async () => {
      listConversationsByProjectIdMock.mockReturnValueOnce([])
      const { chatonsGetProjectConversations } = await import('./projects.js')

      const result = chatonsGetProjectConversations({ projectId: 'p1' })
      expect(result).toEqual({ ok: true, data: [] })
      expect(listConversationsByProjectIdMock).toHaveBeenCalledWith({ db: true }, 'p1')
    })

    it('hydrates conversation rows into camelCase DTOs', async () => {
      listConversationsByProjectIdMock.mockReturnValueOnce([
        conversationRow('c1', 'p1', {
          title: 'First chat',
          last_message_at: '2026-06-01T00:00:00.000Z',
          model_provider: 'anthropic',
          model_id: 'claude-opus-4',
        }),
        conversationRow('c2', 'p1'),
      ])
      const { chatonsGetProjectConversations } = await import('./projects.js')

      const result = chatonsGetProjectConversations({ projectId: 'p1' })
      expect(result.ok).toBe(true)
      if (result.ok) {
        const items = result.data as Array<{
          id: string
          projectId: string | null
          title: string
          lastMessageAt: string
          modelProvider: string | null
          modelId: string | null
        }>
        expect(items).toHaveLength(2)
        expect(items[0]).toEqual({
          id: 'c1',
          projectId: 'p1',
          title: 'First chat',
          createdAt: '2026-05-27T00:00:00.000Z',
          updatedAt: '2026-05-27T00:00:00.000Z',
          lastMessageAt: '2026-06-01T00:00:00.000Z',
          modelProvider: 'anthropic',
          modelId: 'claude-opus-4',
        })
        expect(items[1]?.modelProvider).toBeNull()
        expect(items[1]?.modelId).toBeNull()
      }
    })

    it('preserves null projectId for orphan conversations', async () => {
      listConversationsByProjectIdMock.mockReturnValueOnce([conversationRow('c1', null)])
      const { chatonsGetProjectConversations } = await import('./projects.js')

      const result = chatonsGetProjectConversations({ projectId: 'p1' })
      expect(result.ok).toBe(true)
      if (result.ok) {
        expect((result.data as Array<{ projectId: string | null }>)[0]?.projectId).toBeNull()
      }
    })
  })
})

describe('projects runtime API — hidden/visible filters', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    getDbMock.mockReturnValue({ db: true })
    findProjectByIdMock.mockReturnValue(null)
    updateProjectIsHiddenMock.mockReturnValue(false)
    listConversationsMock.mockReturnValue([])
    listConversationsByProjectIdMock.mockReturnValue([])
  })

  describe('chatonsGetHiddenProjects', () => {
    it('returns only projects with is_hidden === 1', async () => {
      listProjectsMock.mockReturnValueOnce([
        projectRow('visible-1', { is_hidden: 0 }),
        projectRow('hidden-1', { is_hidden: 1 }),
        projectRow('hidden-2', { is_hidden: 1, is_archived: 1 }),
        projectRow('visible-2', { is_hidden: 0, is_archived: 1 }),
      ])
      const { chatonsGetHiddenProjects } = await import('./projects.js')

      const result = chatonsGetHiddenProjects()
      expect(result.ok).toBe(true)
      if (result.ok) {
        const ids = (result.data as Array<{ id: string }>).map((p) => p.id)
        expect(ids).toEqual(['hidden-1', 'hidden-2'])
      }
    })

    it('returns empty array when no projects are hidden', async () => {
      listProjectsMock.mockReturnValueOnce([projectRow('a'), projectRow('b')])
      const { chatonsGetHiddenProjects } = await import('./projects.js')

      expect(chatonsGetHiddenProjects()).toEqual({ ok: true, data: [] })
    })

    it('reads projects via the database handle', async () => {
      listProjectsMock.mockReturnValueOnce([])
      const { chatonsGetHiddenProjects } = await import('./projects.js')

      chatonsGetHiddenProjects()
      expect(listProjectsMock).toHaveBeenCalledWith({ db: true })
    })
  })

  describe('chatonsGetVisibleProjects', () => {
    it('returns only non-hidden, non-archived projects', async () => {
      listProjectsMock.mockReturnValueOnce([
        projectRow('visible-1', { is_hidden: 0, is_archived: 0 }),
        projectRow('visible-2', { is_hidden: 0, is_archived: 0 }),
        projectRow('hidden', { is_hidden: 1, is_archived: 0 }),
        projectRow('archived', { is_hidden: 0, is_archived: 1 }),
        projectRow('both', { is_hidden: 1, is_archived: 1 }),
      ])
      const { chatonsGetVisibleProjects } = await import('./projects.js')

      const result = chatonsGetVisibleProjects()
      expect(result.ok).toBe(true)
      if (result.ok) {
        const ids = (result.data as Array<{ id: string }>).map((p) => p.id)
        expect(ids).toEqual(['visible-1', 'visible-2'])
      }
    })

    it('returns empty array when no projects are visible', async () => {
      listProjectsMock.mockReturnValueOnce([projectRow('hidden', { is_hidden: 1 })])
      const { chatonsGetVisibleProjects } = await import('./projects.js')

      expect(chatonsGetVisibleProjects()).toEqual({ ok: true, data: [] })
    })
  })
})

describe('projects runtime API — update visibility', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    getDbMock.mockReturnValue({ db: true })
    listProjectsMock.mockReturnValue([])
    findProjectByIdMock.mockReturnValue(null)
    updateProjectIsHiddenMock.mockReturnValue(false)
    listConversationsMock.mockReturnValue([])
    listConversationsByProjectIdMock.mockReturnValue([])
  })

  describe('chatonsUpdateProjectVisibility', () => {
    it('rejects null/undefined/array/primitive payloads', async () => {
      const { chatonsUpdateProjectVisibility } = await import('./projects.js')

      for (const bad of [null, undefined, 'x', 42, ['array']]) {
        const result = chatonsUpdateProjectVisibility(bad)
        expect(result).toEqual({
          ok: false,
          error: { code: 'invalid_args', message: 'payload object expected' },
        })
      }
      expect(updateProjectIsHiddenMock).not.toHaveBeenCalled()
    })

    it('rejects a missing projectId', async () => {
      const { chatonsUpdateProjectVisibility } = await import('./projects.js')

      for (const id of [undefined, null, 42, '', '   ']) {
        const result = chatonsUpdateProjectVisibility({ projectId: id, hidden: true })
        expect(result).toEqual({
          ok: false,
          error: { code: 'invalid_args', message: 'projectId is required' },
        })
      }
      expect(updateProjectIsHiddenMock).not.toHaveBeenCalled()
    })

    it('returns not_found when the underlying update fails', async () => {
      updateProjectIsHiddenMock.mockReturnValueOnce(false)
      const { chatonsUpdateProjectVisibility } = await import('./projects.js')

      const result = chatonsUpdateProjectVisibility({ projectId: 'missing', hidden: true })
      expect(result).toEqual({
        ok: false,
        error: { code: 'not_found', message: 'Project not found' },
      })
    })

    it('forwards the project id (trimmed) and hidden flag to the repo', async () => {
      updateProjectIsHiddenMock.mockReturnValueOnce(true)
      const { chatonsUpdateProjectVisibility } = await import('./projects.js')

      const result = chatonsUpdateProjectVisibility({ projectId: '  p1  ', hidden: true })
      expect(result).toEqual({ ok: true, data: { projectId: 'p1', hidden: true } })
      expect(updateProjectIsHiddenMock).toHaveBeenCalledWith({ db: true }, 'p1', true)
    })

    it('treats truthy non-boolean hidden as "false" (strict equality)', async () => {
      updateProjectIsHiddenMock.mockReturnValueOnce(true)
      const { chatonsUpdateProjectVisibility } = await import('./projects.js')

      const result = chatonsUpdateProjectVisibility({ projectId: 'p1', hidden: 'true' as unknown as boolean })
      expect(result).toEqual({ ok: true, data: { projectId: 'p1', hidden: false } })
      expect(updateProjectIsHiddenMock).toHaveBeenCalledWith({ db: true }, 'p1', false)
    })

    it('accepts hidden=false (un-hiding a project)', async () => {
      updateProjectIsHiddenMock.mockReturnValueOnce(true)
      const { chatonsUpdateProjectVisibility } = await import('./projects.js')

      const result = chatonsUpdateProjectVisibility({ projectId: 'p1', hidden: false })
      expect(result).toEqual({ ok: true, data: { projectId: 'p1', hidden: false } })
      expect(updateProjectIsHiddenMock).toHaveBeenCalledWith({ db: true }, 'p1', false)
    })
  })
})
