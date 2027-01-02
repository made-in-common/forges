import { describe, expect, it } from 'vitest'
import { azureDevOps } from '../../src/azure-devops/index.ts'
import { NotFoundError, UnsupportedOperationError } from '../../src/errors.ts'
import { fixtureFetch, hangingFetch, payloadFixture } from '../utils/fixtures.ts'

const repo = {
  forge: 'azure-devops',
  instance: 'dev.azure.com',
  owner: 'acme/Widgets',
  name: 'widgets',
} as const
const pull = {
  forge: 'azure-devops',
  instance: 'dev.azure.com',
  repo,
  kind: 'pull_request',
  number: '42',
} as const
const me = {
  'GET https://dev.azure.com/acme/_apis/connectionData?api-version=7.1-preview.1': {
    status: 200,
    body: {
      authenticatedUser: { id: 'me-0000' },
    },
  },
}

function provider(overrides = {}) {
  const { fetch, calls } = fixtureFetch('azure-devops', overrides)
  return {
    instance: azureDevOps({
      auth: { type: 'token', token: 'pat' },
      organization: 'acme',
      fetch,
    }),
    calls,
  }
}

describe('azure devops', () => {
  it('sends the PAT as basic auth and the API version on every request', async () => {
    const { instance, calls } = provider()
    await instance.repos.get(repo)

    expect(calls[0]!.authorization).toBe(`Basic ${btoa(':pat')}`)
    expect(new URL(calls[0]!.url).searchParams.get('api-version')).toBe('7.1')
  })

  it('reads the visibility of a repository from its project', async () => {
    const raw = (name: string, visibility?: 'public' | 'private') => ({
      id: name,
      name,
      project: { id: 'p', name: 'Widgets', visibility },
    })
    const instance = azureDevOps({
      auth: { type: 'token', token: 'pat' },
      organization: 'acme',
      fetch: async url => new URL(url).pathname.endsWith('/repositories')
        ? Response.json({
            value: [
              raw('site', 'public'),
              raw('vault', 'private'),
              raw('legacy'),
            ],
          })
        : Response.json(raw('widgets', 'public')),
    })

    expect((await instance.repos.get(repo)).visibility).toBe('public')
    expect((await instance.repos.list().page()).items.map(item => item.visibility)).toEqual(['public', 'private', 'private'])
  })

  it('reads a tag or branch by its full ref in content requests', async () => {
    const sha = 'a'.repeat(40)
    const urls: URL[] = []
    const instance = azureDevOps({
      auth: { type: 'token', token: 'pat' },
      organization: 'acme',
      fetch: async (url) => {
        urls.push(new URL(url))
        return new URL(url).pathname.endsWith('/commits')
          ? Response.json({
              value: [
                { commitId: sha },
              ],
            })
          : Response.json({ value: [], aheadCount: 0, behindCount: 0 })
      },
    })

    await instance.contents.getFile(repo, 'README.md', { ref: 'refs/tags/v1.0.0', as: 'text', metadata: false })
    await instance.contents.resolveRef(repo, 'refs/tags/v1.0.0')
    await instance.contents.compare(repo, 'refs/tags/v1.0.0', `refs/heads/${sha}`)

    const [file, commits, diffs] = urls.map(url => Object.fromEntries(url.searchParams))
    expect(file).toMatchObject({ 'versionDescriptor.version': 'v1.0.0', 'versionDescriptor.versionType': 'tag' })
    expect(commits).toMatchObject({ 'searchCriteria.itemVersion.version': 'v1.0.0', 'searchCriteria.itemVersion.versionType': 'tag' })
    expect(diffs).toMatchObject({
      baseVersion: 'v1.0.0',
      baseVersionType: 'tag',
      targetVersion: sha,
      targetVersionType: 'branch',
    })
  })

  it('lists work items through WIQL with state from the type\'s categories, scoped to the project', async () => {
    const { instance, calls } = provider()
    const page = await instance.threads.list(repo, { kind: 'issue' }).page()

    expect(JSON.parse(calls[0]!.body!).query).toContain('[System.TeamProject] = @project')
    expect(page.items.map(thread => [
      thread.ref.number,
      thread.state,
      thread.labels.map(label => label.name),
    ])).toEqual([
      [
        '101',
        'open',
        ['bug', 'networking'],
      ],
    ])
    expect(page.items[0]!.ref.repo).toMatchObject({ owner: 'acme/Widgets', name: '', kind: 'namespace' })
  })

  it('lists pull requests only, with a warning, when anonymous and no kind is given', async () => {
    const { fetch, calls } = fixtureFetch('azure-devops')
    const page = await azureDevOps({ organization: 'acme', fetch }).threads.list(repo).page()

    expect(calls.some(call => call.url.includes('/wiql'))).toBe(false)
    expect(page.items.every(thread => thread.ref.kind === 'pull_request')).toBe(true)
    expect(page.warnings).toContainEqual(expect.objectContaining({ code: 'kind_unsupported' }))
  })

  it('reads a pull request without its checks when anonymous', async () => {
    const { fetch, calls } = fixtureFetch('azure-devops')
    const thread = await azureDevOps({ organization: 'acme', fetch }).threads.get(pull)

    expect(thread.checks).toBeUndefined()
    expect(thread.branches?.head.repo).toEqual({
      forge: 'azure-devops',
      instance: 'dev.azure.com',
      owner: 'acme/Widgets',
      name: 'widgets',
      externalId: 'a4c8e7d2-0000-4000-8000-0000000000aa',
    })
    expect(calls.some(call => call.url.includes('/statuses') || call.url.includes('/policy/'))).toBe(false)
  })

  it('reads the head branch repository of a fork from forkSource', async () => {
    const { fetch } = fixtureFetch('azure-devops', {
      'GET https://dev.azure.com/acme/Widgets/_apis/git/repositories/widgets/pullRequests/42?api-version=7.1': {
        status: 200,
        body: {
          pullRequestId: 42,
          status: 'active',
          title: 'Fork change',
          sourceRefName: 'refs/heads/feature',
          targetRefName: 'refs/heads/main',
          repository: {
            id: 'a4c8e7d2-0000-4000-8000-0000000000aa',
            name: 'widgets',
            project: { id: 'b1f9e0c4-0000-4000-8000-000000000001', name: 'Widgets' },
          },
          forkSource: {
            repository: {
              id: 'f0f0f0f0-0000-4000-8000-000000000001',
              name: 'widgets-fork',
              project: { id: 'f0f0f0f0-0000-4000-8000-000000000002', name: 'Forks' },
            },
          },
        },
      },
    })

    const thread = await azureDevOps({ organization: 'acme', fetch }).threads.get(pull)

    expect(thread.branches?.head.repo).toEqual({
      forge: 'azure-devops',
      instance: 'dev.azure.com',
      owner: 'acme/Forks',
      name: 'widgets-fork',
      externalId: 'f0f0f0f0-0000-4000-8000-000000000001',
    })
    expect(thread.warnings).toBeUndefined()
  })

  it('leaves the head branch repository unset and warns when the fork repository is unreadable', async () => {
    const { fetch } = fixtureFetch('azure-devops', {
      'GET https://dev.azure.com/acme/Widgets/_apis/git/repositories/widgets/pullRequests/42?api-version=7.1': {
        status: 200,
        body: {
          pullRequestId: 42,
          status: 'active',
          title: 'Fork change',
          sourceRefName: 'refs/heads/feature',
          targetRefName: 'refs/heads/main',
          repository: {
            id: 'a4c8e7d2-0000-4000-8000-0000000000aa',
            name: 'widgets',
            project: { id: 'b1f9e0c4-0000-4000-8000-000000000001', name: 'Widgets' },
          },
          forkSource: {},
        },
      },
    })

    const thread = await azureDevOps({ organization: 'acme', fetch }).threads.get(pull)

    expect(thread.branches?.head.repo).toBeUndefined()
    expect(thread.warnings).toContainEqual(expect.objectContaining({
      code: 'record_unreachable',
      subject: '42',
    }))
  })

  describe('checks reported on a pull request', () => {
    const sha = 'a'.repeat(40)
    const api = 'https://dev.azure.com/acme/Widgets/_apis/git/repositories/widgets'
    const iterations = (...shas: string[]) => ({
      [`GET ${api}/pullRequests/42/iterations?api-version=7.1`]: {
        status: 200,
        body: {
          value: shas.map((commitId, index) => ({
            id: index + 1,
            sourceRefCommit: { commitId },
          })),
        },
      },
    })

    it('posts to the pull request, on the latest iteration of the commit, and reads it back', async () => {
      const posted: unknown[] = []
      const { fetch } = fixtureFetch('azure-devops', iterations('b'.repeat(40), sha, sha, 'c'.repeat(40)))
      const instance = azureDevOps({
        auth: { type: 'token', token: 'pat' },
        organization: 'acme',
        fetch: async (url, init) => {
          if (!url.startsWith(`${api}/pullRequests/42/statuses?`)) {
            return fetch(url, init)
          }
          if (init?.method === 'POST') {
            posted.push({
              id: posted.length + 1,
              ...JSON.parse(init.body as string),
            })
            return Response.json(posted.at(-1))
          }
          return Response.json({ value: posted })
        },
      })
      const reported = await instance.checks.report({ ...repo, name: 'fork' }, sha, { name: 'deploy', state: 'success', thread: pull })

      expect(posted).toEqual([
        {
          id: 1,
          iterationId: 3,
          state: 'succeeded',
          context: { name: 'deploy', genre: 'forges' },
        },
      ])
      expect((await instance.threads.checks(pull)).items).toContainEqual(reported)
    })

    it('posts nothing for a commit that is not the head of an iteration', async () => {
      const { instance, calls } = provider(iterations('b'.repeat(40)))

      await expect(instance.checks.report(repo, sha, { name: 'deploy', state: 'success', thread: pull })).rejects.toBeInstanceOf(NotFoundError)
      expect(calls.some(call => call.method === 'POST')).toBe(false)
    })

    it('posts nothing for an issue', async () => {
      const { instance, calls } = provider()

      await expect(instance.checks.report(repo, sha, {
        name: 'deploy',
        state: 'success',
        thread: { ...pull, kind: 'issue' },
      })).rejects.toBeInstanceOf(UnsupportedOperationError)
      expect(calls).toEqual([])
    })

    it('returns only the latest status of each context, from the latest push', async () => {
      const status = (id: number, iterationId: number, state: string, genre = 'forges') => ({
        id,
        iterationId,
        state,
        context: { name: 'deploy', genre },
      })
      const { instance } = provider({
        [`GET ${api}/pullRequests/42/statuses?api-version=7.1`]: {
          status: 200,
          body: {
            value: [
              status(4, 1, 'failed'),
              status(3, 2, 'succeeded'),
              status(1, 2, 'pending'),
              status(2, 1, 'failed', 'other'),
            ],
          },
        },
      })
      const { items } = await instance.threads.checks(pull)

      expect(items.filter(check => check.ref.type === 'status').map(check => [check.name, check.state])).toEqual([
        ['other/deploy', 'failure'],
        ['forges/deploy', 'success'],
      ])
    })
  })

  it('returns only the latest status of each context of a commit', async () => {
    const sha = 'a'.repeat(40)
    const status = (id: number, state: string, genre = 'forges') => ({
      id,
      state,
      context: { name: 'deploy', genre },
    })
    const { instance } = provider({
      [`GET https://dev.azure.com/acme/Widgets/_apis/git/repositories/widgets/commits/${sha}/statuses?api-version=7.1`]: {
        status: 200,
        body: {
          value: [
            status(3, 'succeeded'),
            status(1, 'pending'),
            status(2, 'failed', 'other'),
          ],
        },
      },
    })
    const { items } = await instance.checks.list(repo, sha)

    expect(items.map(check => [check.name, check.state])).toEqual([
      ['forges/deploy', 'success'],
      ['other/deploy', 'failure'],
    ])
  })

  it('closes a work item by moving it to its type\'s completed state', async () => {
    const { instance, calls } = provider({
      'GET https://dev.azure.com/acme/Widgets/_apis/wit/workitems/101?api-version=7.1': {
        status: 200,
        body: {
          id: 101,
          fields: { 'System.WorkItemType': 'Issue', 'System.State': 'To Do' },
        },
      },
      'PATCH https://dev.azure.com/acme/Widgets/_apis/wit/workitems/101?api-version=7.1': {
        status: 200,
        body: { id: 101, fields: {} },
      },
    })
    await instance.threads.close!({ ...pull, kind: 'issue', number: '101' })
    const patch = calls.find(call => call.method === 'PATCH')!

    expect(patch.headers.get('content-type')).toBe('application/json-patch+json')
    expect(JSON.parse(patch.body!)).toEqual([
      { op: 'add', path: '/fields/System.State', value: 'Done' },
    ])
  })

  it('aborts closing a work item while its state is read with the caller\'s reason', async () => {
    const controller = new AbortController()
    const reason = new Error('cancelled')
    const { fetch, started } = hangingFetch()
    const instance = azureDevOps({
      auth: { type: 'token', token: 'pat' },
      organization: 'acme',
      fetch,
    })

    const pending = instance.threads.close({ ...pull, kind: 'issue', number: '101' }, { signal: controller.signal })
    await started
    controller.abort(reason)

    await expect(pending).rejects.toBe(reason)
  })

  it('approves with a vote of 10 and sets auto-complete for whenChecksPass', async () => {
    const { instance, calls } = provider({
      ...me,
      'PUT https://dev.azure.com/acme/Widgets/_apis/git/repositories/widgets/pullRequests/42/reviewers/me-0000?api-version=7.1': { status: 200, body: {} },
    })
    await instance.threads.approve(pull)
    await instance.threads.merge!(pull, { method: 'squash', whenChecksPass: true })
    const writes = calls.filter(call => call.method !== 'GET')

    expect(writes.map(call => [
      call.method,
      JSON.parse(call.body!),
    ])).toEqual([
      [
        'PUT',
        { vote: 10 },
      ],
      [
        'PATCH',
        {
          autoCompleteSetBy: { id: 'me-0000' },
          completionOptions: { mergeStrategy: 'squash' },
        },
      ],
    ])
  })

  it('completes with the current source commit when merging now', async () => {
    const { instance, calls } = provider(me)
    await instance.threads.merge!(pull, { method: 'rebase_merge' })

    expect(JSON.parse(calls.at(-1)!.body!)).toEqual({
      status: 'completed',
      lastMergeSourceCommit: { commitId: '9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d' },
      completionOptions: { mergeStrategy: 'rebaseMerge' },
    })
  })

  it('resolves with the merge commit of the completed pull request in the response', async () => {
    const completed = {
      pullRequestId: 42,
      status: 'completed',
      mergeStatus: 'succeeded',
      lastMergeCommit: { commitId: 'c0ffee0000000000000000000000000000000001' },
    }
    const { instance, calls } = provider({
      ...me,
      'PATCH https://dev.azure.com/acme/Widgets/_apis/git/repositories/widgets/pullRequests/42?api-version=7.1': { status: 200, body: completed },
    })

    await expect(instance.threads.merge!(pull, { method: 'squash', sha: '9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d' })).resolves.toEqual({ status: 'merged', sha: 'c0ffee0000000000000000000000000000000001', raw: completed })
    expect(calls.map(call => call.method)).toEqual(['GET', 'PATCH'])
  })

  it('resolves queued while Azure DevOps completes the merge in the background', async () => {
    const queued = { pullRequestId: 42, status: 'active', mergeStatus: 'queued' }
    const { instance } = provider({
      ...me,
      'PATCH https://dev.azure.com/acme/Widgets/_apis/git/repositories/widgets/pullRequests/42?api-version=7.1': { status: 200, body: queued },
    })

    await expect(instance.threads.merge!(pull, { method: 'squash' })).resolves.toEqual({ status: 'queued', raw: queued })
  })

  it('puts the merge commit title before the message', async () => {
    const { instance, calls } = provider(me)
    await instance.threads.merge!(pull, { method: 'squash', title: 'Release widgets', message: 'Ships the widgets' })

    expect(JSON.parse(calls.at(-1)!.body!).completionOptions).toEqual({ mergeStrategy: 'squash', mergeCommitMessage: 'Release widgets\n\nShips the widgets' })
  })
})

describe('azure devops single-item reads', () => {
  it('does not read a system comment, which the listing leaves out', async () => {
    const instance = azureDevOps({
      auth: { type: 'token', token: 'pat' },
      organization: 'acme',
      fetch: async url => String(url).includes('/pullRequests/42/threads/7')
        ? Response.json({
            id: 7,
            status: 'active',
            comments: [
              { id: 1, content: 'Looks good', commentType: 'text' },
              { id: 2, content: 'Policy updated', commentType: 'system' },
            ],
          })
        : Response.json({ message: 'not found' }, { status: 404 }),
    })
    const ref = (id: string) => ({
      forge: 'azure-devops',
      instance: 'dev.azure.com',
      thread: pull,
      id,
    })

    expect((await instance.threads.getComment(ref('7/1'))).body).toBe('Looks good')
    await expect(instance.threads.getComment(ref('7/2'))).rejects.toThrow(NotFoundError)
  })
})

describe('azure devops thread updates', () => {
  const A = 'https://dev.azure.com/acme/Widgets/_apis'

  it('changes every field of a work item in one patch', async () => {
    const { instance, calls } = provider({
      [`GET ${A}/wit/workitems/7?api-version=7.1`]: {
        status: 200,
        body: {
          id: 7,
          fields: { 'System.WorkItemType': 'Issue' },
        },
      },
      [`PATCH ${A}/wit/workitems/7?api-version=7.1`]: {
        status: 200,
        body: {
          id: 7,
          fields: { 'System.WorkItemType': 'Issue', 'System.State': 'Done' },
        },
      },
    })
    await instance.threads.update({ ...pull, kind: 'issue', number: '7' }, {
      title: 'Retry uploads',
      state: 'closed',
      labels: ['bug', 'ui'],
      assignees: ['jane@acme.dev'],
    })

    expect(calls.filter(call => call.method === 'PATCH').map(call => JSON.parse(call.body!))).toEqual([
      [
        { op: 'add', path: '/fields/System.Title', value: 'Retry uploads' },
        { op: 'add', path: '/fields/System.State', value: 'Done' },
        { op: 'add', path: '/fields/System.Tags', value: 'bug; ui' },
        { op: 'add', path: '/fields/System.AssignedTo', value: 'jane@acme.dev' },
      ],
    ])
  })

  it('retargets a pull request with a full branch ref', async () => {
    const { instance, calls } = provider({
      [`PATCH ${A}/git/repositories/widgets/pullRequests/42?api-version=7.1`]: {
        status: 200,
        body: {
          pullRequestId: 42,
          status: 'active',
          sourceRefName: 'refs/heads/topic',
          targetRefName: 'refs/heads/release/v1',
        },
      },
    })

    await instance.threads.update(pull, { base: 'release/v1' })

    expect(calls.map(call => call.method)).toEqual(['PATCH'])
    expect(JSON.parse(calls[0]!.body!)).toEqual({ targetRefName: 'refs/heads/release/v1' })
  })

  it('moves pull request labels before the edit that abandons it', async () => {
    const { instance, calls } = provider({
      [`GET ${A}/git/repositories/widgets/pullRequests/42/labels?api-version=7.1`]: {
        status: 200,
        body: {
          value: [
            { id: 'l-1', name: 'stale' },
          ],
        },
      },
      [`DELETE ${A}/git/repositories/widgets/pullRequests/42/labels/l-1?api-version=7.1`]: { status: 200, body: {} },
      [`POST ${A}/git/repositories/widgets/pullRequests/42/labels?api-version=7.1`]: {
        status: 200,
        body: { id: 'l-2', name: 'bug' },
      },
    })
    const thread = await instance.threads.update(pull, {
      state: 'closed',
      labels: ['bug'],
    })

    expect(calls.map(call => `${call.method} ${new URL(call.url).pathname.split('/pullRequests/')[1]}`)).toEqual([
      'GET 42/labels',
      'POST 42/labels',
      'DELETE 42/labels/l-1',
      'PATCH 42',
    ])
    expect(JSON.parse(calls.at(-1)!.body!)).toEqual({ status: 'abandoned' })
    expect(thread.state).toBe('closed')
  })

  it('reads a pull request back instead of patching it when only its labels change', async () => {
    const { instance, calls } = provider({
      [`GET ${A}/git/repositories/widgets/pullRequests/42/labels?api-version=7.1`]: {
        status: 200,
        body: { value: [] },
      },
      [`POST ${A}/git/repositories/widgets/pullRequests/42/labels?api-version=7.1`]: {
        status: 200,
        body: { id: 'l-2', name: 'bug' },
      },
    })
    await instance.threads.update(pull, {
      labels: ['bug'],
    })

    expect(calls.map(call => `${call.method} ${new URL(call.url).pathname.split('/pullRequests/')[1]}`)).toEqual(['GET 42/labels', 'POST 42/labels', 'GET 42'])
  })

  it('resolves pull request labels with the kept labels and the ones it added', async () => {
    const { instance, calls } = provider({
      [`GET ${A}/git/repositories/widgets/pullRequests/42/labels?api-version=7.1`]: {
        status: 200,
        body: {
          value: [
            { id: 'l-1', name: 'stale' },
            { id: 'l-3', name: 'ui' },
          ],
        },
      },
      [`DELETE ${A}/git/repositories/widgets/pullRequests/42/labels/l-1?api-version=7.1`]: { status: 200, body: {} },
      [`POST ${A}/git/repositories/widgets/pullRequests/42/labels?api-version=7.1`]: {
        status: 200,
        body: { id: 'l-2', name: 'bug' },
      },
    })

    await expect(instance.threads.setLabels(pull, ['ui', 'bug'])).resolves.toEqual([
      { name: 'ui' },
      { name: 'bug' },
    ])
    expect(calls.map(call => `${call.method} ${new URL(call.url).pathname.split('/pullRequests/')[1]}`)).toEqual(['GET 42/labels', 'POST 42/labels', 'DELETE 42/labels/l-1'])
  })

  it('keeps the old pull request labels when adding a new one is refused', async () => {
    const { instance, calls } = provider({
      [`GET ${A}/git/repositories/widgets/pullRequests/42/labels?api-version=7.1`]: {
        status: 200,
        body: {
          value: [
            { id: 'l-1', name: 'stale' },
          ],
        },
      },
      [`DELETE ${A}/git/repositories/widgets/pullRequests/42/labels/l-1?api-version=7.1`]: { status: 200, body: {} },
      [`POST ${A}/git/repositories/widgets/pullRequests/42/labels?api-version=7.1`]: { status: 403, body: {} },
    })

    await expect(instance.threads.setLabels(pull, ['bug'])).rejects.toMatchObject({ status: 403 })
    expect(calls.map(call => call.method)).toEqual(['GET', 'POST'])
  })

  it('keeps a pull request label that an add resolves to', async () => {
    const { instance, calls } = provider({
      [`GET ${A}/git/repositories/widgets/pullRequests/42/labels?api-version=7.1`]: {
        status: 200,
        body: {
          value: [
            { id: 'l-1', name: 'Bug' },
          ],
        },
      },
      [`POST ${A}/git/repositories/widgets/pullRequests/42/labels?api-version=7.1`]: {
        status: 200,
        body: { id: 'l-1', name: 'Bug' },
      },
    })

    await expect(instance.threads.setLabels(pull, ['bug'])).resolves.toEqual([
      { name: 'Bug' },
    ])
    expect(calls.map(call => call.method)).toEqual(['GET', 'POST'])
  })

  it('resolves a pull request state change with the pull request in the response', async () => {
    const { instance, calls } = provider({
      [`PATCH ${A}/git/repositories/widgets/pullRequests/42?api-version=7.1`]: {
        status: 200,
        body: {
          pullRequestId: 42,
          title: 'Add widgets',
          status: 'abandoned',
          sourceRefName: 'refs/heads/feat',
          targetRefName: 'refs/heads/main',
        },
      },
    })

    await expect(instance.threads.close(pull)).resolves.toMatchObject({
      title: 'Add widgets',
      state: 'closed',
      branches: {
        head: { ref: 'feat' },
        base: { ref: 'main' },
      },
    })
    expect(calls.map(call => call.method)).toEqual(['PATCH'])
  })

  it('resolves a work item state change with the work item in the patch response', async () => {
    const { instance, calls } = provider({
      [`GET ${A}/wit/workitems/7?api-version=7.1`]: {
        status: 200,
        body: {
          id: 7,
          fields: { 'System.WorkItemType': 'Issue', 'System.Title': 'Crash', 'System.State': 'Doing' },
        },
      },
      [`PATCH ${A}/wit/workitems/7?api-version=7.1`]: {
        status: 200,
        body: {
          id: 7,
          fields: { 'System.WorkItemType': 'Issue', 'System.Title': 'Crash', 'System.State': 'Done' },
        },
      },
    })

    await expect(instance.threads.close({ ...pull, kind: 'issue', number: '7' })).resolves.toMatchObject({
      kind: 'issue',
      title: 'Crash',
      state: 'closed',
      stateRaw: 'Done',
    })
    expect(calls.filter(call => call.url.includes('/workitems/7')).map(call => call.method)).toEqual(['GET', 'PATCH'])
    expect(calls.filter(call => call.url.includes('/states'))).toHaveLength(1)
  })

  it('resolves work item labels with the tags in the patch response', async () => {
    const { instance, calls } = provider({
      [`PATCH ${A}/wit/workitems/7?api-version=7.1`]: {
        status: 200,
        body: {
          id: 7,
          fields: { 'System.WorkItemType': 'Issue', 'System.Tags': 'bug; ui' },
        },
      },
    })

    await expect(instance.threads.setLabels({ ...pull, kind: 'issue', number: '7' }, ['bug', 'ui'])).resolves.toEqual([
      { name: 'bug' },
      { name: 'ui' },
    ])
    expect(calls.map(call => call.method)).toEqual(['PATCH'])
  })

  it('resolves setAssignees with the assignee in the patch response', async () => {
    const { instance, calls } = provider({
      [`PATCH ${A}/wit/workitems/7?api-version=7.1`]: {
        status: 200,
        body: {
          id: 7,
          fields: {
            'System.WorkItemType': 'Issue',
            'System.AssignedTo': { id: 'jane-0001', uniqueName: 'jane@acme.dev', displayName: 'Jane' },
          },
        },
      },
    })

    await expect(instance.threads.setAssignees({ ...pull, kind: 'issue', number: '7' }, ['jane@acme.dev'])).resolves.toMatchObject([
      { login: 'jane@acme.dev', id: 'jane-0001' },
    ])
    expect(calls.map(call => call.method)).toEqual(['PATCH'])
  })

  it('refuses pull request assignees before it writes anything', async () => {
    const { instance, calls } = provider()

    await expect(instance.threads.update(pull, {
      state: 'closed',
      assignees: ['jane@acme.dev'],
    })).rejects.toThrow('Azure DevOps pull requests have reviewers, not assignees')
    expect(calls).toEqual([])
  })

  it('refuses more than one work item assignee before it writes anything', async () => {
    const { instance, calls } = provider()

    await expect(instance.threads.update({ ...pull, kind: 'issue', number: '7' }, {
      assignees: ['jane@acme.dev', 'joe@acme.dev'],
    })).rejects.toThrow('single assignee')
    expect(calls).toEqual([])
  })
})

describe('azure devops organisation teams', () => {
  const org = {
    forge: 'azure-devops',
    instance: 'dev.azure.com',
    owner: 'acme/Widgets',
    name: '',
    kind: 'namespace',
  } as const

  it('lists a project\'s teams and their members', async () => {
    const { instance, calls } = provider()

    const teams = await Array.fromAsync(instance.orgs.teams(org))
    const members = await Array.fromAsync(instance.orgs.teamMembers(teams[0]!.ref))

    expect(teams.map(team => [
      team.ref.slug,
      team.ref.id,
      team.name,
      team.description,
    ])).toEqual([
      [
        'stewards',
        '11111111-1111-4111-8111-111111111111',
        'stewards',
        'Release stewards',
      ],
      [
        'core',
        '22222222-2222-4222-8222-222222222222',
        'core',
        undefined,
      ],
    ])
    expect(teams[0]!.ref.org).toMatchObject({ kind: 'namespace', owner: 'acme/Widgets', name: '' })
    expect(members.map(member => [member.login, member.name])).toEqual([
      ['octocat@example.com', 'Mona Lisa'],
      ['hubot@example.com', 'Hubot'],
    ])
    expect(calls.map(call => `${call.method} ${new URL(call.url).pathname}`)).toEqual([
      'GET /acme/_apis/projects/Widgets/teams',
      'GET /acme/_apis/projects/Widgets/teams/11111111-1111-4111-8111-111111111111/members',
    ])
  })

  it('reports organisation teams unsupported without a credential', () => {
    const anonymous = azureDevOps({ organization: 'acme' })

    expect(anonymous.can('orgs.teams')).toBe(false)
    expect(anonymous.can('orgs.teamMembers')).toBe(false)
  })
})

describe('azure devops commits of files', () => {
  it('returns the commit from the push, without a request after it', async () => {
    const parent = 'a'.repeat(40)
    const sha = 'b'.repeat(40)
    const api = 'https://dev.azure.com/acme/Widgets/_apis/git/repositories/widgets'
    const author = { name: 'Mona Lisa', email: 'octocat@example.com', date: '2026-01-02T03:04:05Z' }
    const { instance, calls } = provider({
      [`GET ${api}/items?scopePath=%2F&recursionLevel=oneLevel&versionDescriptor.version=${parent}&versionDescriptor.versionType=commit&api-version=7.1`]: {
        status: 200,
        body: { value: [] },
      },
      [`POST ${api}/pushes?api-version=7.1`]: {
        status: 201,
        body: {
          commits: [
            {
              commitId: sha,
              comment: 'docs: add readme',
              author,
              committer: author,
              parents: [parent],
            },
          ],
          repository: {
            remoteUrl: 'https://acme@dev.azure.com/acme/Widgets/_git/widgets',
            webUrl: 'https://dev.azure.com/acme/Widgets/_git/widgets',
          },
        },
      },
    })

    const commit = await instance.contents.commitFiles(repo, {
      branch: 'main',
      expectedHead: parent,
      message: 'docs: add readme',
      changes: [
        { path: 'README.md', content: '# widgets\n' },
      ],
    })

    const signature = {
      ...author,
      date: new Date(author.date),
    }
    expect(commit).toMatchObject({
      sha,
      message: 'docs: add readme',
      author: signature,
      committer: signature,
      parents: [parent],
      url: `https://dev.azure.com/acme/Widgets/_git/widgets/commit/${sha}`,
    })
    expect(calls.map(call => call.method)).toEqual(['GET', 'POST'])
  })
})

describe('azure devops pull request webhooks', () => {
  function ingest(eventType: string, status: string) {
    const { resource } = JSON.parse(payloadFixture('azure-devops', 'webhooks/pull-request-comment'))
    return azureDevOps({ organization: 'acme', webhookSecret: 'user:pass' }).webhooks.ingest({
      headers: { authorization: `Basic ${btoa('user:pass')}` },
      body: JSON.stringify({
        id: 'e1',
        eventType,
        resource: { ...resource.pullRequest, status },
      }),
    })
  }

  it.each([
    [
      'git.pullrequest.created',
      'active',
      'state_change',
      'opened',
      'open',
    ],
    [
      'git.pullrequest.merged',
      'completed',
      'state_change',
      'merged',
      'merged',
    ],
    [
      'git.pullrequest.updated',
      'abandoned',
      'state_change',
      'closed',
      'closed',
    ],
  ])('reports %s of an %s pull request as %s %s', async (eventType, status, kind, action, state) => {
    expect(await ingest(eventType, status)).toMatchObject([
      {
        kind,
        action,
        detail: { type: 'state_change', state },
      },
    ])
  })

  it.each([
    ['git.pullrequest.merged', 'active', 'other'],
    ['git.pullrequest.merged', 'abandoned', 'other'],
    ['git.pullrequest.updated', 'active', 'edited'],
    ['git.pullrequest.updated', 'completed', 'edited'],
  ])('reports no state change for %s of an %s pull request', async (eventType, status, action) => {
    const [event] = await ingest(eventType, status)
    expect(event).toMatchObject({ kind: 'other', action })
    expect(event!.detail).toBeUndefined()
  })
})

describe('azure devops commit listings', () => {
  function commitServer(total: number) {
    const shas = Array.from({ length: total }, (_, index) => index.toString(16).padStart(40, '0'))
    const requests: URLSearchParams[] = []
    const instance = azureDevOps({
      auth: { type: 'token', token: 'pat' },
      organization: 'acme',
      fetch: async (url) => {
        const { pathname, searchParams } = new URL(url)
        requests.push(searchParams)
        // An endless listing would hang the worker before the test could time out.
        if (requests.length > 10) {
          throw new Error('too many requests')
        }
        const isPull = pathname.includes('/pullRequests/')
        const top = Number(searchParams.get('$top') ?? 100)
        // As on dev.azure.com, pull request commits ignore `$skip` and the token holds more than an offset.
        const start = isPull
          ? Number(searchParams.get('continuationToken')?.split(':')[1] ?? 0)
          : Number(searchParams.get('$skip') ?? 0)
        const more = start + top < total
        return Response.json({
          value: shas.slice(start, start + top).map(commitId => ({ commitId })),
        }, {
          headers: isPull && more
            ? { 'x-ms-continuationtoken': `head:${start + top}` }
            : {},
        })
      },
    })
    return { instance, shas, requests }
  }

  it.each([
    { perPage: undefined, total: 120, pages: 3 },
    { perPage: 0, total: 120, pages: 3 },
    { perPage: 2, total: 5, pages: 3 },
    { perPage: 2, total: 4, pages: 3 },
  ])('pages through every commit of a repository with perPage $perPage and $total commits', async ({ perPage, total, pages }) => {
    const { instance, shas, requests } = commitServer(total)
    const commits = await Array.fromAsync(instance.commits.list(repo, { perPage, path: 'src' }))

    expect(commits.map(commit => commit.sha)).toEqual(shas)
    expect(requests).toHaveLength(pages)
    expect(requests.every(query => query.get('searchCriteria.itemPath') === 'src')).toBe(true)
  })

  it.each([
    { perPage: undefined, total: 120, pages: 3 },
    { perPage: 0, total: 120, pages: 3 },
    { perPage: 2, total: 5, pages: 3 },
    { perPage: 2, total: 4, pages: 2 },
  ])('pages through every commit of a pull request with perPage $perPage and $total commits', async ({ perPage, total, pages }) => {
    const { instance, shas, requests } = commitServer(total)
    const commits = await Array.fromAsync(instance.threads.commits(pull, { perPage }))

    expect(commits.map(commit => commit.sha)).toEqual(shas)
    expect(requests).toHaveLength(pages)
  })
})

describe('azure devops commits and comparisons', () => {
  const sha = 'a'.repeat(40)
  const added = (count: number) => Array.from({ length: count }, (_, index) => ({
    changeType: 'add',
    item: { path: `/${index}.md` },
  }))
  const answering = (body: unknown) => azureDevOps({
    auth: { type: 'token', token: 'pat' },
    organization: 'acme',
    fetch: async () => Response.json(body),
  })

  it('leaves out stats, since Azure counts changed files and not lines', async () => {
    const changeCounts = { Add: 2, Edit: 3, Delete: 1 }
    const listed = await answering({
      value: [
        { commitId: sha, changeCounts },
      ],
    }).commits.list(repo).page()
    const commit = await answering({
      commitId: sha,
      changeCounts,
      changes: added(6),
    }).commits.get({
      forge: 'azure-devops',
      instance: 'dev.azure.com',
      repo,
      sha,
    })

    expect(listed.items[0]).not.toHaveProperty('stats')
    expect(commit).not.toHaveProperty('stats')
  })

  /** Sends as many of `changes` as the request asks for, and the counts of all of them. */
  function changeServer(changes: Array<{ changeType: string, item: { path: string, isFolder?: boolean } }>, afterFirst?: () => void) {
    const limits: number[] = []
    const instance = azureDevOps({
      auth: { type: 'token', token: 'pat' },
      organization: 'acme',
      fetch: async (url) => {
        const { searchParams } = new URL(url)
        const limit = Number(searchParams.get('changeCount') ?? searchParams.get('$top'))
        limits.push(limit)
        const response = Response.json({
          commitId: sha,
          changeCounts: { 'Add': changes.length - 1, 'Edit, Rename': 1 },
          changes: changes.slice(0, limit),
        })
        if (limits.length === 1) {
          afterFirst?.()
        }
        return response
      },
    })
    return { instance, limits }
  }
  const folder = {
    changeType: 'edit',
    item: { path: '/docs', isFolder: true },
  }

  it.each([
    {
      files: 99,
      limits: [100],
    },
    {
      files: 165,
      limits: [100, 166],
    },
  ])('reads all $files files of a commit', async ({ files, limits }) => {
    const server = changeServer([
      folder,
      ...added(files),
    ])
    const commit = await server.instance.commits.get({
      forge: 'azure-devops',
      instance: 'dev.azure.com',
      repo,
      sha,
    })

    expect(commit.files).toHaveLength(files)
    expect(server.limits).toEqual(limits)
  })

  it.each([
    {
      files: 999,
      limits: [1000],
    },
    {
      files: 1333,
      limits: [1000, 1334],
    },
  ])('reads all $files files of a comparison', async ({ files, limits }) => {
    const server = changeServer([
      folder,
      ...added(files),
    ])
    const comparison = await server.instance.contents.compare(repo, 'main', 'next')

    expect(comparison.files).toHaveLength(files)
    expect(server.limits).toEqual(limits)
  })

  it('reads every file of a comparison that grows between requests', async () => {
    const changes = added(1334)
    const server = changeServer(changes, () => changes.push(...added(166)))
    const comparison = await server.instance.contents.compare(repo, 'main', 'next')

    expect(comparison.files).toHaveLength(1500)
    expect(server.limits).toEqual([1000, 1334, 1500])
  })

  it('reads a large comparison once when the caller wants no files', async () => {
    const server = changeServer(added(1334))
    await server.instance.contents.compare(repo, 'main', 'next', { files: false })

    expect(server.limits).toEqual([1000])
  })
})
