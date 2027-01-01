import type { FetchLike } from '../../src/fetch.ts'
import type { ThreadQuery } from '../../src/model.ts'
import { describe, expect, it } from 'vitest'
import { UnsupportedOperationError } from '../../src/errors.ts'
import { radicle } from '../../src/radicle/index.ts'
import { radicle as radicleWeb } from '../../src/web/index.ts'

const origin = { forge: 'radicle', instance: 'seed.radicle.dev' } as const
const repo = { ...origin, owner: 'rad', name: 'z2UcCU1LgMshWvXj6hXSDDrwB8q8M' }
const api = `https://seed.radicle.dev/api/v1/repos/rad:${repo.name}`
const head = 'c6d10d40f5aadaa1898f65b8d77ca524336cb1f9'
const did = 'did:key:z6MkireRatUThvd3qzfKht1S44wpm4FEWSSa4PRMTSQZ3voM'
const author = { id: did, alias: 'fintohaps' }

const project = {
  rid: `rad:${repo.name}`,
  payloads: {
    'xyz.radicle.project': {
      data: { name: 'radicle-job', description: '', defaultBranch: 'main' },
    },
  },
  defaultBranch: 'refs/heads/main',
  delegates: [author],
  threshold: 1,
  visibility: { type: 'public' },
  seeding: 36,
  refs: {
    refs: { 'refs/heads/main': head },
    tags: {
      'refs/tags/releases/v0.5.0': { commit: '525dc9a9e43217e038aa26a1dcb082ada32f1192' },
    },
  },
}

function comment(id: string, timestamp: number, body = 'hello') {
  return {
    id,
    author,
    body,
    edits: [
      { author, body, timestamp },
    ],
    reactions: [],
    timestamp,
    replyTo: null,
    resolved: false,
  }
}

function patch(id: string, status: 'open' | 'draft') {
  return {
    id,
    author,
    title: `Patch ${id}`,
    state: { status },
    target: 'delegates',
    labels: [],
    merges: [],
    assignees: [],
    revisions: [
      {
        id,
        author,
        description: '',
        base: head,
        oid: head,
        refs: [],
        discussions: [],
        reactions: [],
        timestamp: 1,
        reviews: [],
      },
    ],
  }
}

/** A seed node that answers each path from `routes`, and records the URLs it was sent. */
function node(routes: Record<string, unknown>) {
  const calls: string[] = []
  const fetch: FetchLike = async (url) => {
    calls.push(url)
    const { pathname, search } = new URL(url)
    const body = routes[`${pathname}${search}`] ?? routes[pathname]
    return body === undefined
      ? Response.json({ error: 'Not Found', code: 404 }, { status: 404 })
      : Response.json(body)
  }
  return {
    forge: radicle({ fetch }),
    calls,
  }
}

describe('radicle', () => {
  it('reads without credentials from seed.radicle.dev by default', () => {
    const forge = radicle()

    expect(forge.authKind).toBe('anonymous')
    expect(forge.baseUrl).toBe('https://seed.radicle.dev/api/v1')
    expect(forge.can('threads.create', 'issue')).toBe(false)
  })

  it('pages issues by page number until a page comes back short', async () => {
    const issues = Array.from({ length: 2 }, (_, index) => ({
      id: String(index).padStart(40, '0'),
      author,
      title: `Issue ${index}`,
      state: { status: 'open' },
      assignees: [],
      discussion: [
        comment('a'.repeat(40), 1),
      ],
      labels: [],
    }))
    const { forge, calls } = node({
      [`/api/v1/repos/rad:${repo.name}/issues?status=open&page=0&perPage=2`]: issues,
      [`/api/v1/repos/rad:${repo.name}/issues?status=open&page=1&perPage=2`]: [issues[0]],
    })

    const first = await forge.threads.list(repo, { kind: 'issue', perPage: 2 }).page()
    const second = await forge.threads.list(repo, { kind: 'issue', perPage: 2, cursor: first.cursor }).page()

    expect(first.items).toHaveLength(2)
    expect(second.items).toHaveLength(1)
    expect(second.cursor).toBeUndefined()
    expect(calls.map(url => new URL(url).searchParams.get('page'))).toEqual(['0', '1'])
  })

  it('lists open patches and then drafts, as httpd keeps drafts apart', async () => {
    const { forge } = node({
      [`/api/v1/repos/rad:${repo.name}`]: project,
      [`/api/v1/repos/rad:${repo.name}/patches?status=open&page=0&perPage=30`]: [
        patch('1'.repeat(40), 'open'),
      ],
      [`/api/v1/repos/rad:${repo.name}/patches?status=draft&page=0&perPage=30`]: [
        patch('2'.repeat(40), 'draft'),
      ],
    })

    const listing = forge.threads.list(repo, { kind: 'pull_request' })
    const open = await listing.page()
    const drafts = await forge.threads.list(repo, { kind: 'pull_request', cursor: open.cursor }).page()

    expect(open.items.map(thread => [thread.state, thread.isDraft])).toEqual([
      ['open', false],
    ])
    expect(drafts.items.map(thread => [thread.state, thread.isDraft])).toEqual([
      ['open', true],
    ])
    expect(drafts.items[0]!.branches?.base.ref).toBe('main')
  })

  it('leaves the description out of the comments of an issue, and applies `since` itself', async () => {
    const { forge } = node({
      [`/api/v1/repos/rad:${repo.name}/issues/${'f'.repeat(40)}`]: {
        id: 'f'.repeat(40),
        author,
        title: 'An issue',
        state: { status: 'closed', reason: 'solved' },
        assignees: [],
        discussion: [
          comment('f'.repeat(40), 100, 'The description'),
          comment('1'.repeat(40), 200),
          comment('2'.repeat(40), 300),
        ],
        labels: ['type=bug'],
      },
    })
    const ref = {
      ...origin,
      repo,
      kind: 'issue',
      number: 'f'.repeat(40),
    } as const

    const thread = await forge.threads.get(ref)
    const all = await forge.threads.comments(ref).page()
    const recent = await forge.threads.comments(ref, {
      since: new Date(250_000),
    }).page()

    expect([
      thread.state,
      thread.stateReason,
      thread.body,
      thread.labels,
    ]).toEqual([
      'closed',
      'completed',
      'The description',
      [
        { name: 'type=bug' },
      ],
    ])
    expect(all.items.map(item => item.ref.id)).toEqual([
      '1'.repeat(40),
      '2'.repeat(40),
    ])
    expect(recent.items.map(item => item.ref.id)).toEqual([
      '2'.repeat(40),
    ])
  })

  it('resolves branch and tag names through the canonical refs, as httpd takes only shas', async () => {
    const { forge } = node({ [`/api/v1/repos/rad:${repo.name}`]: project })

    expect(await forge.contents.resolveRef(repo, 'HEAD')).toBe(head)
    expect(await forge.contents.resolveRef(repo, 'refs/heads/main')).toBe(head)
    expect(await forge.contents.resolveRef(repo, 'releases/v0.5.0')).toBe('525dc9a9e43217e038aa26a1dcb082ada32f1192')
    await expect(forge.contents.resolveRef(repo, 'nope')).rejects.toThrow('No canonical ref nope')
  })

  it.each([
    [
      'UTF-8 text',
      false,
      'caf\u00E9\n',
      [0x63, 0x61, 0x66, 0xC3, 0xA9, 0x0A],
      false,
    ],
    [
      'text that could be base64',
      false,
      'abcd',
      [0x61, 0x62, 0x63, 0x64],
      true,
    ],
    [
      'Latin-1 text, sent as base64',
      false,
      'Y2Fm6Qo=',
      [0x63, 0x61, 0x66, 0xE9, 0x0A],
      true,
    ],
    [
      'UTF-8 with a NUL, sent as it is',
      true,
      'a\0',
      [0x61, 0x00],
      true,
    ],
    [
      'an image, sent as base64',
      true,
      'iVBORw==',
      [0x89, 0x50, 0x4E, 0x47],
      true,
    ],
  ])('reads the bytes of %s', async (_kind, binary, content, bytes, reread) => {
    const calls: string[] = []
    const forge = radicle({
      fetch: async (url) => {
        const { pathname } = new URL(url)
        calls.push(pathname)
        return pathname.startsWith('/raw/')
          ? new Response(new Uint8Array(bytes))
          : Response.json({
              binary,
              content,
              name: 'a b',
              path: 'a b',
              lastCommit: {},
            })
      },
    })

    const file = await forge.contents.getFile(repo, 'a b', { ref: head })

    expect([...file.content as Uint8Array]).toEqual(bytes)
    expect(calls.slice(1)).toEqual(reread
      ? [`/raw/rad:${repo.name}/${head}/a%20b`]
      : [])
  })

  it('reads a file that `/blob` refuses as too large from `/raw`', async () => {
    const forge = radicle({
      fetch: async url => new URL(url).pathname.startsWith('/raw/')
        ? new Response('big')
        : Response.json([], { status: 413 }),
    })

    const file = await forge.contents.getFile(repo, '/src/a b', { ref: head, as: 'text' })

    expect(file).toMatchObject({ path: 'src/a b', size: 3, content: 'big' })
  })

  it.each([
    [
      'left out',
      3001,
      ['files_truncated'],
    ],
    ['only listed without a diff', 1, undefined],
  ])('warns about patch files only when they are %s', async (_kind, filesChanged, warnings) => {
    const id = 'a'.repeat(40)
    const { forge } = node({
      [`/api/v1/repos/rad:${repo.name}/patches/${id}`]: patch(id, 'open'),
      [`/api/v1/repos/rad:${repo.name}/diff/${head}/${head}`]: {
        diff: {
          files: [
            {
              status: 'added',
              path: 'big',
              new: { oid: head, mode: 'blob' },
              diff: { type: 'binary', tooLarge: true },
            },
          ],
          stats: { filesChanged, insertions: 1, deletions: 0 },
          truncated: true,
        },
        commits: [],
      },
    })

    const files = await forge.threads.files({
      ...origin,
      repo,
      kind: 'pull_request',
      number: id,
    }).page()

    expect(files.items[0]).not.toHaveProperty('isBinary')
    expect(files.warnings?.map(warning => warning.code)).toEqual(warnings)
  })

  it('lists the repositories of a delegate by its DID only', async () => {
    const { forge, calls } = node({
      [`/api/v1/delegates/${did}/repos`]: [project],
    })
    const namespace = {
      ...origin,
      owner: did,
      name: '',
      kind: 'namespace',
    } as const

    const page = await forge.repos.byOwner(namespace).page()

    expect(page.items.map(item => item.displayName)).toEqual(['radicle-job'])
    expect(new URL(calls[0]!).searchParams.get('show')).toBe('all')
    await expect(forge.repos.byOwner({ ...namespace, owner: 'fintohaps' }).page()).rejects.toThrow(UnsupportedOperationError)
  })

  it('reads and writes links to the Radicle explorer for the node', () => {
    const web = radicleWeb({ baseUrl: 'https://iris.radicle.xyz' })
    const patchUrl = `https://radicle.network/nodes/iris.radicle.xyz/rad:${repo.name}/patches/${'a'.repeat(40)}`

    expect(web.instance).toBe('iris.radicle.xyz')
    expect(web.urlFor({
      repo: { ...repo, instance: 'iris.radicle.xyz' },
    })).toBe(`https://radicle.network/nodes/iris.radicle.xyz/rad:${repo.name}`)
    expect(web.parseUrl(patchUrl)?.thread).toMatchObject({
      kind: 'pull_request',
      number: 'a'.repeat(40),
    })
    expect(web.parseUrl(`https://radicle.network/nodes/seed.radicle.dev/rad:${repo.name}`)).toBeUndefined()
  })

  it('takes a repository id with or without its `rad:` prefix', async () => {
    const { forge, calls } = node({ [`/api/v1/repos/rad:${repo.name}`]: project })

    await forge.repos.get(repo)
    await forge.repos.get({ ...repo, name: `rad:${repo.name}` })

    expect(calls).toEqual([api, api])
  })

  it('refuses an id that isn\'t one before any request', async () => {
    const { forge, calls } = node({})

    await expect(forge.repos.get({ ...repo, name: '..' })).rejects.toThrow('is not a Radicle repository id')
    await expect(forge.threads.get({
      ...origin,
      repo,
      kind: 'issue',
      number: '..',
    })).rejects.toThrow('is not a Radicle issue id')
    await expect(forge.threads.get({
      ...origin,
      repo,
      kind: 'pull_request',
      number: '%2e%2e',
    })).rejects.toThrow('is not a Radicle patch id')
    expect(calls).toEqual([])
  })

  it('lists archived and then merged patches for `closed`', async () => {
    const merged = {
      ...patch('3'.repeat(40), 'open'),
      state: {
        status: 'merged',
        revision: '3'.repeat(40),
        commit: head,
      },
    }
    const { forge } = node({
      [`/api/v1/repos/rad:${repo.name}`]: project,
      [`/api/v1/repos/rad:${repo.name}/patches?status=archived&page=0&perPage=30`]: [
        {
          ...patch('4'.repeat(40), 'open'),
          state: { status: 'archived' },
        },
      ],
      [`/api/v1/repos/rad:${repo.name}/patches?status=merged&page=0&perPage=30`]: [merged],
    })

    const archived = await forge.threads.list(repo, { kind: 'pull_request', state: 'closed' }).page()
    const rest = await forge.threads.list(repo, { kind: 'pull_request', state: 'closed', cursor: archived.cursor }).page()

    expect([
      ...archived.items,
      ...rest.items,
    ].map(thread => thread.state)).toEqual(['closed', 'merged'])
  })

  it('keeps a comment edited after `since`, and links a ref without `externalId`', async () => {
    const edited = {
      ...comment('1'.repeat(40), 100),
      edits: [
        { author, body: 'old', timestamp: 100 },
        { author, body: 'new', timestamp: 300 },
      ],
    }
    const { forge } = node({
      [`/api/v1/repos/rad:${repo.name}/issues/${'f'.repeat(40)}`]: {
        id: 'f'.repeat(40),
        author,
        title: 'An issue',
        state: { status: 'open' },
        assignees: [],
        discussion: [
          comment('f'.repeat(40), 50),
          edited,
        ],
        labels: [],
      },
    })
    const ref = {
      ...origin,
      repo,
      kind: 'issue',
      number: 'f'.repeat(40),
    } as const

    const recent = await forge.threads.comments(ref, {
      since: new Date(250_000),
    }).page()
    const thread = await forge.threads.get(ref)

    expect(recent.items.map(item => item.body)).toEqual(['new'])
    expect(thread.url).toBe(`https://radicle.network/nodes/seed.radicle.dev/rad:${repo.name}/issues/${'f'.repeat(40)}`)
  })

  it('diffs the merged revision, pages the files, and counts the merge as activity', async () => {
    const [first, second] = [
      '5'.repeat(40),
      '6'.repeat(40),
    ]
    const revision = (id: string, base: string, oid: string) => ({
      ...patch(id, 'open').revisions[0],
      id,
      base,
      oid,
      timestamp: 10,
    })
    const raw = {
      ...patch(first, 'open'),
      state: { status: 'merged', revision: first, commit: head },
      merges: [
        {
          author,
          commit: head,
          timestamp: 500,
          revision: first,
        },
      ],
      revisions: [
        revision(first, 'a'.repeat(40), 'b'.repeat(40)),
        revision(second, 'c'.repeat(40), 'd'.repeat(40)),
      ],
    }
    const files = ['a', 'b', 'c'].map(path => ({
      status: 'added',
      path,
      new: { oid: head, mode: 'blob' },
      diff: { type: 'empty' },
    }))
    const { forge, calls } = node({
      [`/api/v1/repos/rad:${repo.name}`]: project,
      [`/api/v1/repos/rad:${repo.name}/patches/${first}`]: raw,
      [`/api/v1/repos/rad:${repo.name}/diff/${'a'.repeat(40)}/${'b'.repeat(40)}`]: {
        diff: { files, stats: {} },
        commits: [],
      },
    })
    const ref = {
      ...origin,
      repo,
      kind: 'pull_request',
      number: first,
    } as const

    const page = await forge.threads.files(ref, { perPage: 2 }).page()
    const next = await forge.threads.files(ref, { perPage: 2, cursor: page.cursor }).page()
    const thread = await forge.threads.get(ref)

    expect([
      page.items.map(file => file.path),
      next.items.map(file => file.path),
      next.cursor,
    ]).toEqual([
      ['a', 'b'],
      ['c'],
      undefined,
    ])
    expect(calls.some(url => url.includes(`/diff/${'c'.repeat(40)}`))).toBe(false)
    expect(thread.lastActivityAt).toEqual(new Date(500_000))
  })

  it.each([
    [
      '0.28, which stops at the base',
      (walk: string[], base: string) => walk.slice(0, walk.includes(base)
        ? walk.indexOf(base)
        : undefined),
    ],
    [
      '0.29, which hides what the base has',
      (walk: string[], _base: string, baseWalk: string[]) => walk.filter(sha => !baseWalk.includes(sha)),
    ],
  ])('compares from the merge base on httpd %s', async (_version, listed) => {
    const [root, old, side, merge, other] = ['1', '2', '3', '4', '5'].map(digit => digit.repeat(40)) as [string, string, string, string, string]
    const commit = (id: string, parents: string[]) => ({
      id,
      author: { name: 'a', email: 'a@example.invalid' },
      summary: id,
      description: '',
      parents,
      committer: { name: 'a', email: 'a@example.invalid', time: 1 },
    })
    // root ← old ← head (main), old ← side, merge joins side and main, and other is unrelated.
    const graph: Record<string, string[]> = {
      [merge]: [side, head],
      [head]: [old],
      [side]: [old],
      [old]: [root],
      [root]: [],
      [other]: [],
    }
    const walk = (sha: string): string[] => {
      const seen = new Set([sha])
      seen.forEach(id => graph[id]!.forEach(parent => seen.add(parent)))
      return Object.keys(graph).filter(id => seen.has(id))
    }
    const forge = radicle({
      fetch: async (url) => {
        const { pathname, searchParams } = new URL(url)
        const [, base, to] = /\/diff\/(\w+)\/(\w+)$/.exec(pathname) ?? []
        return Response.json(pathname.endsWith('/commits')
          ? walk(searchParams.get('parent')!).map(sha => commit(sha, graph[sha]!))
          : base && to
            ? {
                diff: {
                  files: [
                    {
                      status: 'added',
                      path: `${base[0]}..${to[0]}`,
                      new: { oid: to, mode: 'blob' },
                      diff: { type: 'empty' },
                    },
                  ],
                  stats: {},
                },
                commits: listed(walk(to), base, walk(base)).map(sha => commit(sha, graph[sha]!)),
              }
            : project)
      },
    })
    const summary = async (base: string, to: string) => {
      const { aheadBy, behindBy, mergeBaseSha, commits, files } = await forge.contents.compare(repo, base, to)
      return [
        aheadBy,
        behindBy,
        mergeBaseSha,
        commits.map(({ sha }) => sha[0]).join(''),
        files.map(file => file.path).join(''),
      ]
    }

    expect(await summary(old, 'main')).toEqual([1, 0, old, 'c', '2..c'])
    expect(await summary('main', old)).toEqual([0, 1, old, '', ''])
    expect(await summary('main', side)).toEqual([1, 1, old, '3', '2..3'])
    expect(await summary('main', merge)).toEqual([2, 0, head, '43', 'c..4'])
    expect(await summary(merge, side)).toEqual([0, 2, side, '', ''])
    expect(await summary('main', other)).toEqual([1, 3, undefined, '5', 'c..5'])
  })

  it('pages both histories until they meet, and stops when a node repeats itself', async () => {
    const sha = (index: number) => index.toString(16).padStart(40, '0')
    // A line of 251 commits, newest first, each on the one after it.
    const line = Array.from({ length: 251 }, (_, index) => ({
      id: sha(index),
      author: { name: 'a', email: 'a@example.invalid' },
      summary: 's',
      description: '',
      parents: index < 250
        ? [
            sha(index + 1),
          ]
        : [],
      committer: { name: 'a', email: 'a@example.invalid', time: 1 },
    }))
    let requests = 0
    const serve = (stuck: boolean) => radicle({
      fetch: async (url) => {
        requests++
        const { searchParams } = new URL(url)
        const start = Number.parseInt(searchParams.get('parent')!, 16) + (stuck
          ? 0
          : Number(searchParams.get('page')) * 100)
        return Response.json(line.slice(start, start + 100))
      },
    })

    expect(await serve(false).contents.compare(repo, sha(0), sha(150), { files: false })).toMatchObject({
      aheadBy: 0,
      behindBy: 150,
      mergeBaseSha: sha(150),
    })
    expect(requests).toBeLessThan(6)
    await serve(true).contents.compare(repo, sha(0), sha(150), { files: false })
    expect(requests).toBeLessThan(12)
  })

  it('counts an inline review comment edited late as activity', async () => {
    const id = '7'.repeat(40)
    const inline = {
      ...comment('8'.repeat(40), 20),
      edits: [
        { author, body: 'x', timestamp: 20 },
        { author, body: 'y', timestamp: 900 },
      ],
    }
    const base = patch(id, 'open')
    const raw = {
      ...base,
      revisions: [
        {
          ...base.revisions[0],
          reviews: [
            {
              id: '9'.repeat(40),
              author,
              verdict: null,
              summary: null,
              comments: [inline],
              timestamp: 30,
            },
          ],
        },
      ],
    }
    const { forge } = node({
      [`/api/v1/repos/rad:${repo.name}`]: project,
      [`/api/v1/repos/rad:${repo.name}/patches/${id}`]: raw,
    })

    const thread = await forge.threads.get({
      ...origin,
      repo,
      kind: 'pull_request',
      number: id,
    })

    expect(thread.lastActivityAt).toEqual(new Date(900_000))
  })

  it('warns once about the filters and orders httpd has no parameter for', async () => {
    const issue = {
      id: 'f'.repeat(40),
      author,
      title: 'An issue',
      state: { status: 'open' },
      assignees: [],
      discussion: [],
      labels: [],
    }
    const { forge } = node({
      [`/api/v1/repos/rad:${repo.name}`]: project,
      [`/api/v1/repos/rad:${repo.name}/issues`]: [issue],
      [`/api/v1/repos/rad:${repo.name}/commits`]: [],
      [`/api/v1/delegates/${did}/repos`]: [],
      '/api/v1/repos/search': [],
    })
    const codes = ({ warnings }: { warnings?: Array<{ code: string }> }) => warnings?.map(({ code }) => code)
    const threads: ThreadQuery = {
      kind: 'issue',
      perPage: 1,
      labels: ['bug'],
      since: new Date(0),
      sort: 'updated',
    }
    const first = await forge.threads.list(repo, threads).page()

    expect(codes(first)).toEqual(['filter_unsupported', 'filter_unsupported', 'sort_unsupported'])
    expect(codes(await forge.threads.list(repo, { ...threads, cursor: first.cursor }).page())).toBeUndefined()
    expect(codes(await forge.threads.list(repo, { kind: 'issue', sort: 'created', direction: 'desc' }).page())).toBeUndefined()
    expect(codes(await forge.commits.list(repo, { path: 'src', author: did }).page())).toEqual(['filter_unsupported', 'filter_unsupported'])
    expect(codes(await forge.search.repos({ text: 'x', owner: did, language: 'Rust' }).page())).toEqual(['filter_unsupported', 'filter_unsupported'])
    expect(codes(await forge.repos.byOwner({
      ...origin,
      owner: did,
      name: '',
      kind: 'namespace',
    }, { sort: 'name' }).page())).toEqual(['sort_unsupported'])
  })

  it('leaves a repository it can\'t read out of a search, with a warning', async () => {
    const { forge, calls } = node({
      '/api/v1/repos/search': [
        { rid: project.rid },
        { rid: 'rad:z3gqcJUoA1n9HaHKufZs5FCSGazv5' },
      ],
      [`/api/v1/repos/rad:${repo.name}`]: project,
    })

    const page = await forge.search.repos({ text: 'job', perPage: 2 }).page()

    expect(new URL(calls[0]!).searchParams.get('q')).toBe('job')
    expect(page.items.map(item => item.displayName)).toEqual(['radicle-job'])
    expect(page.cursor).toBeDefined()
    expect(page.warnings).toMatchObject([
      { code: 'record_unreachable', subject: 'rad:z3gqcJUoA1n9HaHKufZs5FCSGazv5' },
    ])
  })

  it('includes commits made at `since` and `until`', async () => {
    const { forge, calls } = node({ [`/api/v1/repos/rad:${repo.name}/commits`]: [] })

    await forge.commits.list(repo, {
      ref: head,
      since: new Date(10_000),
      until: new Date(20_000),
    }).page()
    await forge.commits.list(repo, {
      ref: head,
      since: new Date(10_500),
      until: new Date(20_500),
    }).page()

    expect(calls.map((url) => {
      const { searchParams } = new URL(url)
      return [
        searchParams.get('since'),
        searchParams.get('until'),
      ]
    })).toEqual([
      ['10', '21'],
      ['11', '21'],
    ])
  })

  it('reads the branches of a patch from its author\'s latest revision and its target', async () => {
    const id = '7'.repeat(40)
    const [revision] = patch(id, 'open').revisions
    const { forge } = node({
      [`/api/v1/repos/rad:${repo.name}`]: project,
      [`/api/v1/repos/rad:${repo.name}/patches/${id}`]: {
        ...patch(id, 'open'),
        target: { branch: 'refs/heads/releases/1.9' },
        revisions: [
          revision,
          {
            ...revision,
            id: '8'.repeat(40),
            oid: 'a'.repeat(40),
            refs: ['refs/heads/main'],
          },
          {
            ...revision,
            id: '9'.repeat(40),
            oid: 'b'.repeat(40),
            author: { id: 'did:key:z6MkOther' },
          },
        ],
      },
    })

    const thread = await forge.threads.get({
      ...origin,
      repo,
      kind: 'pull_request',
      number: id,
    })

    expect(thread.branches).toMatchObject({
      head: {
        ref: `patches/${id}`,
        sha: 'a'.repeat(40),
      },
      base: { ref: 'releases/1.9' },
    })
  })

  it('reads the line, side, latest verdict and participants of reviews', async () => {
    const id = '7'.repeat(40)
    const [reviewer, bystander] = [
      { id: 'did:key:z6MkReviewer' },
      { id: 'did:key:z6MkBystander' },
    ]
    const [revision] = patch(id, 'open').revisions
    const inline = (digit: string, location: object) => ({
      ...comment(digit.repeat(40), 20),
      author: bystander,
      location: { commit: head, path: 'a.rs', ...location },
    })
    const review = (digit: string, verdict: string, timestamp: number, comments: unknown[] = []) => ({
      id: digit.repeat(40),
      author: reviewer,
      verdict,
      summary: null,
      comments,
      timestamp,
    })
    const { forge } = node({
      [`/api/v1/repos/rad:${repo.name}`]: project,
      [`/api/v1/repos/rad:${repo.name}/patches/${id}`]: {
        ...patch(id, 'open'),
        revisions: [
          {
            ...revision,
            reviews: [
              review('1', 'accept', 90, [
                inline('3', {
                  new: {
                    type: 'lines',
                    range: { start: 79, end: 80 },
                  },
                }),
                inline('4', {
                  old: {
                    type: 'chars',
                    line: 5,
                    range: { start: 0, end: 9 },
                  },
                }),
              ]),
            ],
          },
          {
            ...revision,
            id: '8'.repeat(40),
            reviews: [
              review('2', 'reject', 30),
            ],
          },
        ],
      },
    })
    const ref = {
      ...origin,
      repo,
      kind: 'pull_request',
      number: id,
    } as const

    const thread = await forge.threads.get(ref)
    const reviews = await forge.threads.reviews(ref).page()

    expect(thread.reviewers.map(({ state }) => state)).toEqual(['approved'])
    expect(thread.participants?.map(({ login }) => login)).toEqual([did, reviewer!.id, bystander!.id])
    expect(reviews.items.map(({ state }) => state)).toEqual(['approved', 'changes_requested'])
    expect(reviews.items[0]).toMatchObject({
      comments: [
        { line: 79, side: 'right' },
        { line: 5, side: 'left' },
      ],
    })
  })

  it('links files the way the explorer addresses them, and reads back only what is unambiguous', () => {
    const web = radicleWeb()
    const base = 'https://radicle.network/nodes/seed.radicle.dev'
    const file = (at?: string) => web.urlFor({
      file: { repo, path: 'src/a b.rs', at },
    })?.replace(`${base}/rad:${repo.name}/tree/`, '')
    const parsed = (path: string) => web.parseUrl(`${base}/${path}`)

    expect([
      undefined,
      'refs/heads/feat/x',
      'refs/tags/v1',
      head,
    ].map(file)).toEqual([
      'src/a%20b.rs',
      'feat%2Fx/src/a%20b.rs',
      'v1/src/a%20b.rs',
      `${head}/src/a%20b.rs`,
    ])
    expect(parsed(`rad:${repo.name}/tree/${head}/src/a%20b.rs`)?.file).toEqual({ at: head, path: 'src/a b.rs' })
    expect(parsed(`rad:${repo.name}/tree/src/lib/router.ts`)).toEqual({
      repo: expect.objectContaining({ name: repo.name }),
    })
    expect(parsed(`rad:${repo.name}/commits/${head}`)?.commit?.sha).toBe(head)
    expect(parsed('rad:nope!')).toBeUndefined()
    expect(web.urlFor({
      repo: {
        ...origin,
        owner: did,
        name: '',
        kind: 'namespace',
      },
    })).toBe(`${base}/users/${did}`)
  })

  it('doesn\'t mistake names every object has for refs, reactions or sections', async () => {
    const { forge, calls } = node({
      [`/api/v1/repos/rad:${repo.name}`]: project,
      [`/api/v1/repos/rad:${repo.name}/issues/${'f'.repeat(40)}`]: {
        id: 'f'.repeat(40),
        author,
        title: 'An issue',
        state: { status: 'open' },
        assignees: [],
        discussion: [
          {
            ...comment('f'.repeat(40), 1),
            reactions: ['👍', '👎', 'constructor'].map(emoji => ({
              emoji,
              authors: [author],
            })),
          },
        ],
        labels: [],
      },
    })

    await expect(forge.contents.resolveRef(repo, 'constructor')).rejects.toThrow('No canonical ref constructor')
    expect((await forge.threads.get({
      ...origin,
      repo,
      kind: 'issue',
      number: 'f'.repeat(40),
    })).reactions).toEqual({
      total: 3,
      counts: { '+1': 1, '-1': 1 },
    })
    expect(radicleWeb().parseUrl(`https://radicle.network/nodes/seed.radicle.dev/rad:${repo.name}/constructor/1`)?.thread).toBeUndefined()

    calls.length = 0
    await expect(forge.repos.byOwner({
      ...origin,
      owner: 'did:key:z6Mk?q=1',
      name: '',
      kind: 'namespace',
    }).page()).rejects.toThrow(UnsupportedOperationError)
    expect(calls).toEqual([])
  })

  it('reads the status, counts and diff of each changed file of a commit', async () => {
    const file = { oid: head, mode: 'blob' }
    const plain = (...lines: Array<[type: string, line: string | null]>) => ({
      type: 'plain',
      stats: { additions: 1, deletions: 1 },
      hunks: [
        {
          header: '@@ -1,2 +1,2 @@\n',
          lines: lines.map(([type, line]) => ({ type, line })),
        },
      ],
    })
    const { forge } = node({
      [`/api/v1/repos/rad:${repo.name}/commits/${head}`]: {
        commit: {
          id: head,
          author: { name: 'a', email: 'a@example.invalid' },
          summary: 's',
          description: '',
          parents: [],
          committer: { name: 'a', email: 'a@example.invalid', time: 1 },
        },
        diff: {
          files: [
            {
              status: 'modified',
              path: 'm',
              old: { ...file, oid: did },
              new: file,
              diff: plain(['context', 'a\n'], ['deletion', 'b'], ['addition', 'c\n']),
            },
            {
              status: 'modified',
              path: 'latin-1',
              old: { ...file, oid: did },
              new: file,
              diff: plain(['addition', null]),
            },
            {
              status: 'modified',
              path: 'mode',
              old: file,
              new: { ...file, mode: 'blobExecutable' },
              diff: { type: 'empty' },
            },
            {
              status: 'deleted',
              path: 'd',
              old: file,
              diff: { type: 'binary' },
            },
            {
              status: 'moved',
              oldPath: 'x',
              newPath: 'y',
              current: file,
            },
            {
              status: 'copied',
              oldPath: 'x',
              newPath: 'z',
              old: file,
              new: file,
              diff: { type: 'binary' },
            },
          ],
          stats: { filesChanged: 6, insertions: 5, deletions: 2 },
        },
        branches: [],
      },
    })

    const commit = await forge.commits.get({ ...origin, repo, sha: head })

    expect(commit.stats).toEqual({ additions: 5, deletions: 2, total: 7 })
    expect(commit.files?.map(({ path, status, isBinary, patch }) => [path, status, isBinary, patch])).toEqual([
      [
        'm',
        'modified',
        false,
        '@@ -1,2 +1,2 @@\n a\n-b\n\\ No newline at end of file\n+c',
      ],
      [
        'latin-1',
        'modified',
        false,
        undefined,
      ],
      ['mode', 'changed', false, undefined],
      ['d', 'removed', true, undefined],
      ['y', 'renamed', undefined, undefined],
      ['z', 'copied', true, undefined],
    ])
  })

  it('keeps a commit message as it was written', async () => {
    const messages = [
      ['one two', 'one\ntwo\n\nbody', 'one\ntwo\n\nbody'],
      ['fix', 'fix the thing', 'fix\n\nfix the thing'],
      ['fix', '', 'fix'],
    ]
    const { forge } = node({
      [`/api/v1/repos/rad:${repo.name}/commits`]: messages.map(([summary, description]) => ({
        id: head,
        author: { name: 'a', email: 'a@example.invalid' },
        summary,
        description,
        parents: [],
        committer: { name: 'a', email: 'a@example.invalid', time: 1 },
      })),
    })

    const { items } = await forge.commits.list(repo, { ref: head }).page()

    expect(items.map(({ message }) => message)).toEqual(messages.map(([, , message]) => message))
  })

  it('clones over the protocol the node is on', async () => {
    const forge = radicle({
      baseUrl: 'http://localhost:8080',
      fetch: async () => Response.json(project),
    })

    expect((await forge.repos.get({ ...repo, instance: forge.instance })).cloneUrls?.https).toBe(`http://localhost:8080/${repo.name}.git`)
  })
})
