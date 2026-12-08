import type { FetchLike } from '../../src/fetch.ts'
import type { Fixture } from '../../src/testing/index.ts'
import { describe, expect, it } from 'vitest'
import { azureDevOps } from '../../src/azure-devops/index.ts'
import { bitbucket } from '../../src/bitbucket/index.ts'
import { cloudflareArtifacts } from '../../src/cloudflare-artifacts/index.ts'
import { cursorOrigin } from '../../src/cursor-origin/index.ts'
import { UnsupportedOperationError } from '../../src/errors.ts'
import { forgejo } from '../../src/forgejo/index.ts'
import { gitbucket } from '../../src/gitbucket/index.ts'
import { gitcafe } from '../../src/gitcafe/index.ts'
import { gitea } from '../../src/gitea/index.ts'
import { gitee } from '../../src/gitee/index.ts'
import { github } from '../../src/github/index.ts'
import { gitlab } from '../../src/gitlab/index.ts'
import { namespaceRef } from '../../src/model.ts'
import { pushin } from '../../src/pushin/index.ts'
import { sourcehut } from '../../src/sourcehut/index.ts'
import { fixtureFetch } from '../../src/testing/index.ts'
import { upstream } from '../../src/upstream/index.ts'
import { markResponse } from '../utils/provenance.ts'

const auth = { type: 'token', token: 't' } as const

/** A response shaped after the example in the forge's API reference. */
function documented(method: string, url: string, status: number, body?: unknown): Fixture {
  return {
    handAuthored: true,
    request: { method, url },
    response: { status, body },
  }
}

/** Serves `fixtures` and marks each response as documented, so the capability check counts the calls. */
function serve(...fixtures: Fixture[]) {
  const served = fixtureFetch(fixtures)
  const fetch: FetchLike = async (input, init) => {
    const response = await served.fetch(input, init)
    markResponse(response, 'documented')
    return response
  }
  return { fetch, calls: served.calls }
}

const bodies = (calls: Array<{ method: string, body?: string }>) => calls.filter(call => call.method === 'POST').map(call => JSON.parse(call.body!) as unknown)

function githubRepo(owner: string, name: string, extra: object = {}) {
  return {
    id: 1296269,
    node_id: 'MDEwOlJlcG9zaXRvcnkxMjk2MjY5',
    name,
    full_name: `${owner}/${name}`,
    owner: { login: owner, id: 1 },
    private: false,
    fork: false,
    html_url: `https://github.com/${owner}/${name}`,
    default_branch: 'main',
    ...extra,
  }
}

describe('repos.create and repos.fork', () => {
  describe('github', () => {
    const viewer = documented('GET', 'https://api.github.com/user', 200, { login: 'octocat', id: 1 })

    it('creates a repository for the signed-in account and for an organisation', async () => {
      const { fetch, calls } = serve(
        viewer,
        documented('POST', 'https://api.github.com/user/repos', 201, githubRepo('octocat', 'widgets', { private: true, visibility: 'private' })),
        documented('POST', 'https://api.github.com/orgs/acme/repos', 201, githubRepo('acme', 'widgets')),
      )
      const forge = github({ auth, fetch })

      const mine = await forge.repos.create(namespaceRef(forge, 'OctoCat'), { name: 'widgets', visibility: 'private' })
      const theirs = await forge.repos.create(namespaceRef(forge, 'acme'), { name: 'widgets', description: 'Things' })

      expect(mine).toMatchObject({
        repo: {
          ref: { owner: 'octocat', name: 'widgets' },
          visibility: 'private',
        },
        status: 'ready',
      })
      expect(theirs.repo.ref.owner).toBe('acme')
      expect(bodies(calls)).toEqual([
        { name: 'widgets', visibility: 'private', private: true },
        { name: 'widgets', description: 'Things' },
      ])
    })

    it('reports a fork as pending, because GitHub copies its git data in the background', async () => {
      const { fetch, calls } = serve(
        viewer,
        documented('POST', 'https://api.github.com/repos/acme/widgets/forks', 202, githubRepo('octocat', 'gadgets', {
          fork: true,
          parent: githubRepo('acme', 'widgets'),
        })),
      )
      const forge = github({ auth, fetch })

      const fork = await forge.repos.fork({
        forge: 'github',
        instance: 'github.com',
        owner: 'acme',
        name: 'widgets',
      }, { owner: 'octocat', name: 'gadgets' })

      expect(fork).toMatchObject({
        repo: {
          ref: { owner: 'octocat', name: 'gadgets' },
          isFork: true,
        },
        status: 'pending',
      })
      // The signed-in account is the default target, so no `organization` is sent for it.
      expect(bodies(calls)).toEqual([
        { name: 'gadgets' },
      ])
    })

    it('forks into an organisation', async () => {
      const { fetch, calls } = serve(
        viewer,
        documented('POST', 'https://api.github.com/repos/acme/widgets/forks', 202, githubRepo('tools', 'widgets', { fork: true })),
      )
      await github({ auth, fetch }).repos.fork({
        forge: 'github',
        instance: 'github.com',
        owner: 'acme',
        name: 'widgets',
      }, { owner: 'tools' })

      expect(bodies(calls)).toEqual([
        { organization: 'tools' },
      ])
    })

    it('reads the account for each write, so a token function that changes hands moves the endpoint with it', async () => {
      let login = 'alice'
      const served = fixtureFetch([], {
        'POST https://api.github.com/user/repos': {
          status: 201,
          body: githubRepo('alice', 'widgets'),
        },
        'POST https://api.github.com/orgs/alice/repos': {
          status: 201,
          body: githubRepo('alice', 'widgets'),
        },
      })
      const fetch: FetchLike = async (input, init) => input === 'https://api.github.com/user'
        ? new Response(JSON.stringify({ login, id: 1 }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        : served.fetch(input, init)
      const forge = github({
        auth: {
          type: 'token',
          token: () => `token-of-${login}`,
        },
        fetch,
      })

      await forge.repos.create(namespaceRef(forge, 'alice'), { name: 'widgets' })
      login = 'bob'
      await forge.repos.create(namespaceRef(forge, 'alice'), { name: 'widgets' })

      expect(served.calls.map(call => call.url)).toEqual([
        'https://api.github.com/user/repos',
        'https://api.github.com/orgs/alice/repos',
      ])
    })

    it('lets an installation create and fork in an organisation only', async () => {
      const { fetch, calls } = serve(
        documented('GET', 'https://api.github.com/users/acme', 200, { login: 'acme', type: 'Organization' }),
        documented('GET', 'https://api.github.com/users/octocat', 200, { login: 'octocat', type: 'User' }),
        documented('POST', 'https://api.github.com/orgs/acme/repos', 201, githubRepo('acme', 'widgets')),
      )
      const forge = github({
        auth: { type: 'token', token: 'ghs_installation' },
        fetch,
      })
      const repo = {
        forge: 'github',
        instance: 'github.com',
        owner: 'acme',
        name: 'widgets',
      }

      expect((await forge.repos.create(namespaceRef(forge, 'acme'), { name: 'widgets' })).repo.ref.owner).toBe('acme')
      await expect(forge.repos.create(namespaceRef(forge, 'octocat'), { name: 'widgets' })).rejects.toBeInstanceOf(UnsupportedOperationError)
      await expect(forge.repos.fork(repo)).rejects.toBeInstanceOf(UnsupportedOperationError)
      expect(calls.filter(call => call.method === 'POST').map(call => call.url)).toEqual(['https://api.github.com/orgs/acme/repos'])
    })

    it('refuses both without credentials, before any request', async () => {
      const { fetch, calls } = serve()
      const forge = github({ fetch })

      await expect(forge.repos.create(namespaceRef(forge, 'acme'), { name: 'widgets' })).rejects.toBeInstanceOf(UnsupportedOperationError)
      await expect(forge.repos.fork({
        forge: 'github',
        instance: 'github.com',
        owner: 'acme',
        name: 'widgets',
      })).rejects.toBeInstanceOf(UnsupportedOperationError)
      expect(calls).toEqual([])
    })
  })

  describe('gitbucket', () => {
    const baseUrl = 'https://gitbucket.example.com'
    const api = `${baseUrl}/api/v3`

    it('sends `private`, the only visibility field GitBucket reads', async () => {
      const { fetch, calls } = serve(
        documented('GET', `${api}/user`, 200, { login: 'root' }),
        documented('POST', `${api}/user/repos`, 200, githubRepo('root', 'widgets', { private: true })),
      )
      const forge = gitbucket({ baseUrl, auth, fetch })
      const created = await forge.repos.create(namespaceRef(forge, 'root'), { name: 'widgets', visibility: 'private' })

      expect(created.repo.visibility).toBe('private')
      expect(bodies(calls)).toEqual([
        { name: 'widgets', visibility: 'private', private: true },
      ])
    })

    it('reports a fork as ready, since GitBucket copies it before it answers', async () => {
      const { fetch } = serve(
        documented('GET', `${api}/user`, 200, { login: 'root' }),
        documented('POST', `${api}/repos/acme/widgets/forks`, 202, githubRepo('root', 'widgets', { fork: true })),
      )
      const forge = gitbucket({ baseUrl, auth, fetch })
      const repo = {
        forge: 'gitbucket',
        instance: 'gitbucket.example.com',
        owner: 'acme',
        name: 'widgets',
      }

      expect((await forge.repos.fork(repo)).status).toBe('ready')
      await expect(forge.repos.fork(repo, { name: 'gadgets' })).rejects.toBeInstanceOf(UnsupportedOperationError)
    })
  })

  it('upstream creates and forks through the endpoints it shares with GitHub', async () => {
    const api = 'https://upstream.codes/api/v3'
    const { fetch, calls } = serve(
      documented('GET', `${api}/user`, 200, { login: 'grace' }),
      documented('POST', `${api}/orgs/acme/repos`, 201, githubRepo('acme', 'widgets')),
      documented('POST', `${api}/repos/acme/widgets/forks`, 202, githubRepo('grace', 'widgets', { fork: true })),
    )
    const forge = upstream({ auth, fetch })

    expect((await forge.repos.create(namespaceRef(forge, 'acme'), { name: 'widgets' })).repo.ref.owner).toBe('acme')
    expect((await forge.repos.fork({
      forge: 'upstream',
      instance: 'upstream.codes',
      owner: 'acme',
      name: 'widgets',
    })).repo.ref.owner).toBe('grace')
    expect(calls.map(call => `${call.method} ${call.url}`)).toContain(`POST ${api}/repos/acme/widgets/forks`)
  })

  describe.each([
    [
      'forgejo',
      forgejo,
      'https://codeberg.org/api/v1',
      'codeberg.org',
    ],
    [
      'gitea',
      gitea,
      'https://gitea.com/api/v1',
      'gitea.com',
    ],
  ] as const)('%s', (name, factory, api, instance) => {
    const forgejoRepo = (owner: string, repo: string, extra: object = {}) => ({
      id: 7,
      name: repo,
      full_name: `${owner}/${repo}`,
      owner: { id: 1, login: owner },
      private: false,
      default_branch: 'main',
      ...extra,
    })
    const viewer = documented('GET', `${api}/user`, 200, { id: 1, login: 'grace' })

    it('creates in the signed-in account or an organisation, with `private`', async () => {
      const { fetch, calls } = serve(
        viewer,
        documented('POST', `${api}/user/repos`, 201, forgejoRepo('grace', 'widgets', { private: true })),
        documented('POST', `${api}/orgs/acme/repos`, 201, forgejoRepo('acme', 'widgets')),
      )
      const forge = factory({ auth, fetch })

      expect((await forge.repos.create(namespaceRef(forge, 'grace'), { name: 'widgets', visibility: 'private' })).repo.visibility).toBe('private')
      expect((await forge.repos.create(namespaceRef(forge, 'acme'), { name: 'widgets', visibility: 'public' })).repo.ref.owner).toBe('acme')
      expect(bodies(calls)).toEqual([
        { name: 'widgets', private: true },
        { name: 'widgets', private: false },
      ])
    })

    it('refuses an internal repository, which the create endpoints cannot make', async () => {
      const { fetch, calls } = serve()
      const forge = factory({ auth, fetch })

      await expect(forge.repos.create(namespaceRef(forge, 'acme'), { name: 'widgets', visibility: 'internal' })).rejects.toBeInstanceOf(UnsupportedOperationError)
      expect(calls).toEqual([])
    })

    it('forks into an organisation, ready once the forge answers', async () => {
      const { fetch, calls } = serve(
        viewer,
        documented('POST', `${api}/repos/acme/widgets/forks`, 202, forgejoRepo('tools', 'gadgets', { fork: true })),
      )
      const fork = await factory({ auth, fetch }).repos.fork({
        forge: name,
        instance,
        owner: 'acme',
        name: 'widgets',
      }, { owner: 'tools', name: 'gadgets' })

      expect(fork).toMatchObject({
        repo: {
          ref: { owner: 'tools', name: 'gadgets' },
        },
        status: 'ready',
      })
      expect(bodies(calls)).toEqual([
        { organization: 'tools', name: 'gadgets' },
      ])
    })
  })

  describe('gitlab', () => {
    const api = 'https://gitlab.com/api/v4'
    const project = (path: string, extra: object = {}) => ({
      id: 4,
      name: path.split('/').at(-1),
      path: path.split('/').at(-1),
      path_with_namespace: path,
      visibility: 'private',
      default_branch: 'main',
      ...extra,
    })

    it('names the namespace every time, the signed-in account\'s own too', async () => {
      const { fetch, calls } = serve(
        documented('GET', `${api}/namespaces/grace`, 200, { id: 7, full_path: 'grace', kind: 'user' }),
        documented('GET', `${api}/namespaces/acme%2Fplatform`, 200, { id: 42, full_path: 'acme/platform', kind: 'group' }),
        documented('POST', `${api}/projects`, 201, project('acme/platform/widgets', { import_status: 'none' })),
      )
      const forge = gitlab({ auth, fetch })

      await forge.repos.create(namespaceRef(forge, 'grace'), { name: 'widgets', visibility: 'private' })
      const created = await forge.repos.create(namespaceRef(forge, 'acme/platform'), { name: 'widgets' })

      expect(created).toMatchObject({
        repo: {
          ref: { owner: 'acme/platform', name: 'widgets' },
        },
        status: 'ready',
      })
      expect(bodies(calls)).toEqual([
        { name: 'widgets', namespace_id: 7, visibility: 'private' },
        { name: 'widgets', namespace_id: 42 },
      ])
      expect(calls.map(call => call.url)).not.toContain(`${api}/user`)
    })

    it('reads a fork\'s readiness from `import_status`', async () => {
      const { fetch, calls } = serve(
        documented('POST', `${api}/projects/acme%2Fwidgets/fork`, 201, project('tools/gadgets', {
          import_status: 'scheduled',
          forked_from_project: project('acme/widgets'),
        })),
      )
      const fork = await gitlab({ auth, fetch }).repos.fork({
        forge: 'gitlab',
        instance: 'gitlab.com',
        owner: 'acme',
        name: 'widgets',
      }, { owner: 'tools', name: 'gadgets' })

      expect(fork).toMatchObject({
        repo: {
          ref: { owner: 'tools', name: 'gadgets' },
          isFork: true,
        },
        status: 'pending',
      })
      expect(bodies(calls)).toEqual([
        { namespace_path: 'tools', name: 'gadgets', path: 'gadgets' },
      ])
    })
  })

  describe('cloudflare artifacts', () => {
    const accountId = '023e105f4ecef8ad9ca31a8372d0c353'
    const api = `https://api.cloudflare.com/client/v4/accounts/${accountId}/artifacts/namespaces/default`
    const remote = (name: string) => `https://${accountId}.artifacts.cloudflare.net/git/default/${name}.git`
    const token = 'art_v1_0123456789abcdef0123456789abcdef01234567?expires=1760000000'
    const envelope = (result: unknown) => ({
      result,
      success: true,
      errors: [],
      messages: [],
    })
    const instance = `${accountId}.artifacts.cloudflare.net`

    it('drops the repository token from the result, raw payload included', async () => {
      const { fetch, calls } = serve(
        documented('POST', `${api}/repos`, 200, envelope({
          id: 'repo_123',
          name: 'starter-repo',
          description: 'Automation',
          default_branch: 'main',
          remote: remote('starter-repo'),
          token,
        })),
        documented('POST', `${api}/repos/starter-repo/fork`, 200, envelope({
          id: 'repo_456',
          name: 'starter-repo-copy',
          description: null,
          default_branch: 'main',
          remote: remote('starter-repo-copy'),
          token,
          objects: 128,
        })),
      )
      const forge = cloudflareArtifacts({ accountId, auth, fetch })

      const created = await forge.repos.create(namespaceRef(forge, 'default'), { name: 'starter-repo', description: 'Automation' })
      const fork = await forge.repos.fork({
        forge: 'cloudflare-artifacts',
        instance,
        owner: 'default',
        name: 'starter-repo',
      }, { name: 'starter-repo-copy' })

      expect(created).toMatchObject({
        repo: {
          ref: { owner: 'default', name: 'starter-repo', externalId: 'repo_123' },
          cloneUrls: {
            https: remote('starter-repo'),
          },
        },
        status: 'ready',
      })
      expect(fork.repo).toMatchObject({
        ref: { name: 'starter-repo-copy' },
        isFork: true,
        parent: { owner: 'default', name: 'starter-repo' },
      })
      expect(created.repo.isFork).toBe(false)
      expect(JSON.stringify([created, fork])).not.toContain('art_v1_')
      expect(bodies(calls)).toEqual([
        { name: 'starter-repo', description: 'Automation' },
        { name: 'starter-repo-copy' },
      ])
    })

    it('refuses what Artifacts cannot do, before any request', async () => {
      const { fetch, calls } = serve()
      const forge = cloudflareArtifacts({ accountId, auth, fetch })
      const repo = {
        forge: 'cloudflare-artifacts',
        instance,
        owner: 'default',
        name: 'starter-repo',
      }

      await expect(forge.repos.create(namespaceRef(forge, 'default'), { name: 'x', visibility: 'public' })).rejects.toBeInstanceOf(UnsupportedOperationError)
      await expect(forge.repos.fork(repo)).rejects.toBeInstanceOf(UnsupportedOperationError)
      await expect(forge.repos.fork(repo, { owner: 'other', name: 'copy' })).rejects.toBeInstanceOf(UnsupportedOperationError)
      expect(calls).toEqual([])
    })
  })

  describe('gitee', () => {
    const api = 'https://gitee.com/api/v5'
    const giteeRepo = (owner: string, path: string, extra: object = {}) => ({
      id: 9,
      full_name: `${owner}/${path}`,
      path,
      name: path,
      private: false,
      ...extra,
    })
    const viewer = documented('GET', `${api}/user`, 200, { id: 1, login: 'grace' })

    it('creates in the signed-in account or an organisation', async () => {
      const { fetch, calls } = serve(
        viewer,
        documented('POST', `${api}/user/repos`, 201, giteeRepo('grace', 'widgets', { private: true })),
        documented('POST', `${api}/orgs/acme/repos`, 201, giteeRepo('acme', 'widgets')),
      )
      const forge = gitee({ auth, fetch })

      expect((await forge.repos.create(namespaceRef(forge, 'grace'), { name: 'widgets', visibility: 'private' })).repo.visibility).toBe('private')
      expect((await forge.repos.create(namespaceRef(forge, 'acme'), { name: 'widgets' })).repo.ref.owner).toBe('acme')
      expect(bodies(calls)).toEqual([
        { name: 'widgets', private: true },
        { name: 'widgets' },
      ])
    })

    it('forks into an organisation under a new name', async () => {
      const { fetch, calls } = serve(
        viewer,
        documented('POST', `${api}/repos/acme/widgets/forks`, 201, giteeRepo('tools', 'gadgets', { fork: true })),
      )
      const fork = await gitee({ auth, fetch }).repos.fork({
        forge: 'gitee',
        instance: 'gitee.com',
        owner: 'acme',
        name: 'widgets',
      }, { owner: 'tools', name: 'gadgets' })

      expect(fork.repo.ref).toMatchObject({ owner: 'tools', name: 'gadgets' })
      expect(bodies(calls)).toEqual([
        { organization: 'tools', name: 'gadgets', path: 'gadgets' },
      ])
    })
  })

  it('pushin creates repositories, and has no forks', async () => {
    const api = 'https://pushin.eu/api/v1'
    const { fetch, calls } = serve(
      documented('GET', `${api}/user`, 200, { id: 1, login: 'grace' }),
      documented('POST', `${api}/orgs/acme/repos`, 201, {
        id: 3,
        node_id: 'R_3',
        name: 'widgets',
        full_name: 'acme/widgets',
        visibility: 'private',
        private: true,
      }),
    )
    const forge = pushin({ auth, fetch })

    expect((await forge.repos.create(namespaceRef(forge, 'acme'), { name: 'widgets', visibility: 'private' })).repo).toMatchObject({
      ref: { owner: 'acme' },
      visibility: 'private',
    })
    expect(bodies(calls)).toEqual([
      { name: 'widgets', visibility: 'private' },
    ])
    expect(forge.capabilities.repos.fork).toBe('not_applicable')
  })

  describe('gitcafe', () => {
    const api = 'https://git.cafe/api'
    const admission = (state: string) => ({
      repoId: 'r_1',
      state,
      owner: 'acme',
      name: 'widgets',
      visibility: 'private',
    })

    it('reads a finished repository back, and keys the request so a retry returns the same admission', async () => {
      const { fetch, calls } = serve(
        documented('POST', `${api}/orgs/acme/repos`, 201, admission('complete')),
        documented('GET', `${api}/repos/acme/widgets/`, 200, {
          id: 'r_1',
          owner: 'acme',
          name: 'widgets',
          visibility: 'private',
          defaultBranch: 'main',
          topics: [],
        }),
      )
      const forge = gitcafe({ auth, fetch })
      const created = await forge.repos.create(namespaceRef(forge, 'acme'), { name: 'widgets', visibility: 'private' })

      expect(created).toMatchObject({
        repo: {
          ref: { owner: 'acme', name: 'widgets', externalId: 'r_1' },
          defaultBranch: 'main',
        },
        status: 'ready',
      })
      expect(bodies(calls)).toEqual([
        { name: 'widgets', visibility: 'private', requestKey: 'acme/widgets' },
      ])
    })

    it('reports a fork that is still being admitted as pending', async () => {
      const { fetch, calls } = serve(
        documented('GET', `${api}/user/profile`, 200, { actorId: 'a_1', handle: 'grace' }),
        documented('POST', `${api}/repos/acme/widgets/fork`, 202, {
          ...admission('running'),
          owner: 'grace',
        }),
      )
      const fork = await gitcafe({ auth, fetch }).repos.fork({
        forge: 'gitcafe',
        instance: 'git.cafe',
        owner: 'acme',
        name: 'widgets',
      })

      expect(fork).toMatchObject({
        repo: {
          ref: { owner: 'grace', name: 'widgets' },
          isFork: true,
          parent: { owner: 'acme', name: 'widgets' },
        },
        status: 'pending',
      })
      expect(bodies(calls)).toEqual([
        { owner: 'grace' },
      ])
    })
  })

  describe('bitbucket', () => {
    const api = 'https://api.bitbucket.org/2.0'
    const bitbucketRepo = (workspace: string, slug: string, extra: object = {}) => ({
      uuid: '{b1}',
      full_name: `${workspace}/${slug}`,
      slug,
      name: slug,
      is_private: true,
      workspace: { slug: workspace },
      mainbranch: { name: 'main' },
      ...extra,
    })

    it('creates a repository at its slug', async () => {
      const { fetch, calls } = serve(documented('POST', `${api}/repositories/acme/widgets`, 200, bitbucketRepo('acme', 'widgets')))
      const forge = bitbucket({ auth, fetch })

      expect((await forge.repos.create(namespaceRef(forge, 'acme'), { name: 'widgets', visibility: 'private' })).repo.ref).toMatchObject({ owner: 'acme', name: 'widgets' })
      expect(bodies(calls)).toEqual([
        { scm: 'git', is_private: true },
      ])
    })

    it('forks into the workspace it names, and guesses none', async () => {
      const { fetch, calls } = serve(
        documented('POST', `${api}/repositories/acme/widgets/forks`, 201, bitbucketRepo('grace', 'widgets', {
          parent: bitbucketRepo('acme', 'widgets'),
        })),
      )
      const forge = bitbucket({ auth, fetch })
      const repo = {
        forge: 'bitbucket',
        instance: 'bitbucket.org',
        owner: 'acme',
        name: 'widgets',
      }
      const fork = await forge.repos.fork(repo, { owner: 'grace' })
      // A username need not be a workspace slug.
      await expect(forge.repos.fork(repo)).rejects.toBeInstanceOf(UnsupportedOperationError)

      expect(fork).toMatchObject({
        repo: {
          ref: { owner: 'grace' },
          isFork: true,
        },
        status: 'pending',
      })
      expect(bodies(calls)).toEqual([
        {
          workspace: { slug: 'grace' },
        },
      ])
    })
  })

  describe('azure devops', () => {
    const api = 'https://dev.azure.com/fabrikam'
    const project = { id: '3b046b6a-d070-4cd5-ad59-2eace5d05b90', name: 'MyFirstProject', visibility: 'private' }
    const azureRepo = (id: string, name: string, extra: object = {}) => ({
      id,
      name,
      project,
      remoteUrl: `${api}/MyFirstProject/_git/${name}`,
      ...extra,
    })

    it('creates a repository in a project', async () => {
      const { fetch, calls } = serve(documented('POST', `${api}/MyFirstProject/_apis/git/repositories?api-version=7.1`, 201, azureRepo('a1', 'AnotherRepository')))
      const forge = azureDevOps({ organization: 'fabrikam', auth, fetch })
      const created = await forge.repos.create(namespaceRef(forge, 'fabrikam/MyFirstProject'), { name: 'AnotherRepository' })

      expect(created.repo.ref).toMatchObject({ owner: 'fabrikam/MyFirstProject', name: 'AnotherRepository' })
      expect(bodies(calls)).toEqual([
        { name: 'AnotherRepository' },
      ])
      await expect(forge.repos.create(namespaceRef(forge, 'fabrikam/MyFirstProject'), { name: 'x', visibility: 'private' })).rejects.toBeInstanceOf(UnsupportedOperationError)
    })

    it('forks by naming the parent repository and the project it goes to', async () => {
      const parent = 'a1'
      const { fetch, calls } = serve(
        documented('GET', `${api}/MyFirstProject/_apis/git/repositories/widgets?api-version=7.1`, 200, azureRepo(parent, 'widgets')),
        documented('GET', `${api}/_apis/projects/MyFirstProject?api-version=7.1`, 200, project),
        documented('POST', `${api}/_apis/git/repositories?api-version=7.1`, 201, azureRepo('f1', 'forkRepository', { isFork: true })),
      )
      const fork = await azureDevOps({ organization: 'fabrikam', auth, fetch }).repos.fork({
        forge: 'azure-devops',
        instance: 'dev.azure.com',
        owner: 'fabrikam/MyFirstProject',
        name: 'widgets',
      }, { name: 'forkRepository' })

      expect(fork).toMatchObject({
        repo: {
          ref: { name: 'forkRepository' },
          isFork: true,
        },
        status: 'pending',
      })
      expect(bodies(calls)).toEqual([
        {
          name: 'forkRepository',
          project: { id: project.id },
          parentRepository: {
            id: parent,
            project: { id: project.id },
          },
        },
      ])
    })
  })

  it('cursor origin creates internal or private repositories, and has no forks', async () => {
    const { fetch, calls } = serve(documented('POST', 'https://api.cursor.com/v1/origin/repos/acme', 200, {
      id: 'o1',
      name: 'api',
      fullName: 'acme/api',
      owner: { id: 'w1', slug: 'acme', type: 'team' },
      defaultBranch: 'main',
      visibility: 'private',
    }))
    const forge = cursorOrigin({ auth, fetch })

    expect((await forge.repos.create(namespaceRef(forge, 'acme'), { name: 'api', visibility: 'private' })).repo).toMatchObject({
      ref: { owner: 'acme', name: 'api' },
      visibility: 'private',
    })
    expect(bodies(calls)).toEqual([
      { name: 'api', visibility: 'private' },
    ])
    await expect(forge.repos.create(namespaceRef(forge, 'acme'), { name: 'api', visibility: 'public' })).rejects.toBeInstanceOf(UnsupportedOperationError)
    expect(forge.capabilities.repos.fork).toBe('not_applicable')
  })

  it.each([
    [
      'an empty name',
      {
        owner: 'acme',
        input: { name: '' },
      },
    ],
    [
      'a name of dots',
      {
        owner: 'acme',
        input: { name: '..' },
      },
    ],
    [
      'a name with a slash',
      {
        owner: 'acme',
        input: { name: 'a/b' },
      },
    ],
    [
      'a padded name',
      {
        owner: 'acme',
        input: { name: ' widgets' },
      },
    ],
    [
      'an owner of dots',
      {
        owner: '..',
        input: { name: 'widgets' },
      },
    ],
    [
      'an owner with an empty group',
      {
        owner: 'acme//platform',
        input: { name: 'widgets' },
      },
    ],
  ])('refuses %s before any request', async (_, { owner, input }) => {
    const { fetch, calls } = serve()
    const forge = github({ auth, fetch })
    const repo = {
      forge: 'github',
      instance: 'github.com',
      owner: 'acme',
      name: 'widgets',
    }

    await expect(forge.repos.create(namespaceRef(forge, owner), input)).rejects.toBeInstanceOf(TypeError)
    await expect(forge.repos.fork(repo, { owner, name: input.name })).rejects.toBeInstanceOf(TypeError)
    expect(calls).toEqual([])
  })

  it('sourcehut has no forks, and stays read-only', () => {
    const forge = sourcehut({ auth })
    expect(forge.capabilities.repos.fork).toBe('not_applicable')
    expect(forge.can('repos.create')).toBe(false)
  })
})
