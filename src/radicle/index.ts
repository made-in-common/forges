import type { ProviderContext, ProviderDefinition, ProviderFactoryFunction, ProviderSpec } from '../define.ts'
import type { BaseOptions, Branch, Comment, Commit, CommitQuery, CompareOptions, Comparison, FileContent, FileOptions, ForgeWarning, ListOptions, OwnerRepoQuery, Page, PageOptions, Repo, RepoRef, RepoSearchQuery, ResolvedThreadRef, Review, Tag, Thread, ThreadQuery, ThreadRef, TreeEntry, TreeOptions } from '../model.ts'
import type { AnonymousAuth, ForgeOptionsBase, VerbScopes } from '../provider.ts'
import type { ForgeVerb } from '../supports.ts'
import type { WebLinks } from '../web.ts'
import type { RadicleBlob, RadicleCommit, RadicleCommitDetail, RadicleComparison, RadicleIssue, RadiclePatch, RadicleRepository, RadicleTree } from './types.ts'
import { isSha, toFileContent } from '../contents.ts'
import { defineForgeProvider, perKind, verb } from '../define.ts'
import { ForgeApiError, NotFoundError, UnsupportedOperationError } from '../errors.ts'
import { degradesToWarning, getManyConcurrently, isFirstPage, mapConcurrent, phased, requireIssueOrPull, toWarning } from '../utils.ts'
import { currentRevision, FORGE, toChangedFile, toComment, toCommit, toIssue, toPatch, toRepo, toReviews, toTreeEntry } from './normalise.ts'
import { RADICLE_EXPLORER, RADICLE_WEB, radicleRepoRef, ridOf } from './web.ts'

/** A seed node serves its API to anyone, so there's nothing to sign in with. */
export type RadicleAuth = AnonymousAuth

/** Options for `radicle()`. */
export interface RadicleOptions extends ForgeOptionsBase {
  /**
   * Only public reads, as a node takes no credentials.
   * @default { type: 'anonymous' }
   */
  auth?: RadicleAuth
  /**
   * The root of a node that runs `radicle-httpd`. `/api/v1` is appended.
   * @default 'https://seed.radicle.dev'
   */
  baseUrl?: string
}

/** A delegate's DID, checked before it goes in a path. */
const DID = /^did:key:z[1-9A-HJ-NP-Za-km-z]+$/

/** The most items httpd returns in a page. */
const MAX_PAGE = 100
const DEFAULT_PAGE = 30

/** The page size asked for, or the default, capped at what httpd returns. */
function pageSize(perPage: number | undefined): number {
  return perPage !== undefined && Number.isInteger(perPage) && perPage > 0
    ? Math.min(perPage, MAX_PAGE)
    : DEFAULT_PAGE
}

function pageIndex(cursor: { token?: string } | undefined): number {
  const index = Number(cursor?.token ?? 0)
  return Number.isInteger(index) && index > 0
    ? index
    : 0
}

/** A page that ends the listing when it comes back short, as httpd reports no total. */
function numbered<T>(items: T[], index: number, size: number): Page<T> {
  return items.length < size
    ? { items }
    : {
        items,
        cursor: {
          token: String(index + 1),
        },
      }
}

/** One page of a list that httpd returns whole. */
function sliced<T>(all: T[], options: PageOptions): Page<T> {
  const index = pageIndex(options.cursor)
  const size = pageSize(options.perPage)
  const items = all.slice(index * size, (index + 1) * size)
  return (index + 1) * size < all.length
    ? {
        items,
        cursor: {
          token: String(index + 1),
        },
        total: all.length,
      }
    : { items, total: all.length }
}

/** `sha` and its ancestors, as far as `commits` holds them. */
function reachable(sha: string, commits: Map<string, RadicleCommit>): Set<string> {
  const found = new Set([sha])
  // A set yields what is added to it while it is read.
  for (const id of found) {
    commits.get(id)?.parents.forEach(parent => found.add(parent))
  }
  return found
}

/** `page`, with a warning on the first one for each of `filters` and any order but `native` that `query` asks for. */
function withIgnored<T>(page: Page<T>, query: PageOptions & { sort?: string, direction?: string }, filters: string[], native?: string): Page<T> {
  const ignored = filters.filter(filter => (query as Record<string, unknown>)[filter] !== undefined)
  const sorted = (query.sort ?? native) !== native || (query.direction ?? 'desc') !== 'desc'
  if (!isFirstPage(query.cursor) || (!ignored.length && !sorted)) {
    return page
  }
  return {
    ...page,
    warnings: [
      ...ignored.map(filter => ({ code: 'filter_unsupported' as const, message: `Radicle has no ${filter} filter here; it was ignored` })),
      ...sorted
        ? [
            { code: 'sort_unsupported' as const, message: 'Radicle lists these in its own order' },
          ]
        : [],
      ...page.warnings ?? [],
    ],
  }
}

const ISSUE_STATUS = { open: 'open', closed: 'closed', all: 'all' } as const
const PATCH_STATUS = {
  open: 'open',
  closed: 'archived',
  merged: 'merged',
  all: 'all',
} as const

function setupRadicle({ origin, fetcher, baseUrl }: ProviderContext<RadicleOptions, undefined>): ProviderSpec & { web: WebLinks } {
  const webUrl = `${RADICLE_EXPLORER}/nodes/${new URL(baseUrl).host}`
  const nodeUrl = baseUrl.replace(/\/api\/v1$/, '')
  const web = RADICLE_WEB.links({ baseUrl, instance: origin.instance })
  const repoPath = (repo: RepoRef) => `/repos/${ridOf(repo)}`

  async function json<T>(path: string, query?: Record<string, string | number | undefined>, signal?: AbortSignal): Promise<T> {
    return (await fetcher.json<T>(path, { query, signal })).data
  }

  async function repo(ref: RepoRef, signal?: AbortSignal): Promise<RadicleRepository> {
    return json<RadicleRepository>(repoPath(ref), undefined, signal)
  }

  /** The sha of a branch, tag or `HEAD`, from the canonical refs, as httpd takes only shas. */
  async function shaOf(ref: RepoRef, name: string | undefined, signal?: AbortSignal): Promise<string> {
    if (name && isSha(name)) {
      return name
    }
    const raw = await repo(ref, signal)
    const refs = new Map(Object.entries(raw.refs?.refs ?? {}))
    const tags = new Map(Object.entries(raw.refs?.tags ?? {}))
    const target = !name || name === 'HEAD'
      ? raw.defaultBranch ?? `refs/heads/${raw.payloads['xyz.radicle.project']?.data.defaultBranch ?? 'main'}`
      : name
    const sha = refs.get(target) ?? refs.get(`refs/heads/${target}`) ?? (tags.get(target) ?? tags.get(`refs/tags/${target}`))?.commit
      ?? (!name || name === 'HEAD'
        ? raw.payloads['xyz.radicle.project']?.meta?.head
        : undefined)
    if (!sha) {
      throw new NotFoundError(`No canonical ref ${name ?? 'for the default branch'} in ${ridOf(ref)}`, 404, '', origin)
    }
    return sha
  }

  /** The branches and tags the delegates agreed on. */
  async function canonical(ref: RepoRef, signal?: AbortSignal): Promise<{ branches: Branch[], tags: Tag[] }> {
    const raw = await repo(ref, signal)
    const head = raw.defaultBranch ?? `refs/heads/${raw.payloads['xyz.radicle.project']?.data.defaultBranch}`
    return {
      branches: Object.entries(raw.refs?.refs ?? {}).filter(([name]) => name.startsWith('refs/heads/')).map(([name, sha]) => ({
        name: name.slice('refs/heads/'.length),
        sha,
        isDefault: name === head,
        raw: { name, sha },
      })),
      tags: Object.entries(raw.refs?.tags ?? {}).map(([name, tag]) => ({
        name: name.replace(/^refs\/tags\//, ''),
        sha: tag.commit,
        raw: tag,
      })),
    }
  }

  async function byOwnerPage(owner: RepoRef, query: OwnerRepoQuery = {}): Promise<Page<Repo>> {
    if (query.visibility === 'private' || query.visibility === 'internal') {
      return { items: [] }
    }
    if (!DID.test(owner.owner)) {
      throw new UnsupportedOperationError('Radicle lists the repositories of a delegate by its DID, such as did:key:z6Mk…', origin)
    }
    const index = pageIndex(query.cursor)
    const size = pageSize(query.perPage)
    const items = await json<RadicleRepository[]>(`/delegates/${owner.owner}/repos`, { show: 'all', page: index, perPage: size }, query.signal)
    return withIgnored(numbered(items.map(raw => toRepo(origin, raw, webUrl, nodeUrl)), index, size), query, [])
  }

  async function searchReposPage(query: RepoSearchQuery = {}): Promise<Page<Repo>> {
    const index = pageIndex(query.cursor)
    const size = pageSize(query.perPage)
    const found = await json<Array<{ rid: string }>>('/repos/search', { q: query.text ?? '', page: index, perPage: size }, query.signal)
    const warnings: ForgeWarning[] = []
    const items = await mapConcurrent(found, 4, async ({ rid }) => {
      try {
        return [
          toRepo(origin, await repo(radicleRepoRef(origin, rid), query.signal), webUrl, nodeUrl),
        ]
      }
      catch (error) {
        if (query.signal?.aborted || !degradesToWarning(error)) {
          throw error
        }
        warnings.push(toWarning('record_unreachable', error, rid))
        return []
      }
    })
    const page = {
      ...numbered(found, index, size),
      items: items.flat(),
    }
    return withIgnored(warnings.length
      ? { ...page, warnings }
      : page, query, ['owner', 'language'])
  }

  /** The id of an issue or patch, a full sha, checked before it goes in a path. */
  function objectId(ref: ResolvedThreadRef): string {
    if (!isSha(ref.number)) {
      throw new TypeError(`${JSON.stringify(ref.number)} is not a Radicle ${ref.kind === 'issue'
        ? 'issue'
        : 'patch'} id, which is 40 hex characters`)
    }
    return ref.number
  }

  async function issue(ref: ResolvedThreadRef, signal?: AbortSignal): Promise<RadicleIssue> {
    return json<RadicleIssue>(`${repoPath(ref.repo)}/issues/${objectId(ref)}`, undefined, signal)
  }

  async function patch(ref: ResolvedThreadRef, signal?: AbortSignal): Promise<RadiclePatch> {
    return json<RadiclePatch>(`${repoPath(ref.repo)}/patches/${objectId(ref)}`, undefined, signal)
  }

  function requirePatch(thread: ThreadRef, action: string): ResolvedThreadRef {
    const ref = requireIssueOrPull(thread, origin, action)
    if (ref.kind !== 'pull_request') {
      throw new UnsupportedOperationError(`Only patches can be ${action}`, origin)
    }
    return ref
  }

  /** The branch a patch that targets the delegates merges into. */
  async function defaultBranch(ref: RepoRef, signal?: AbortSignal): Promise<string | undefined> {
    const raw = await repo(ref, signal)
    return raw.defaultBranch?.replace(/^refs\/heads\//, '') ?? raw.payloads['xyz.radicle.project']?.data.defaultBranch
  }

  async function get(thread: ThreadRef, options?: BaseOptions): Promise<Thread> {
    const ref = requireIssueOrPull(thread, origin, 'read')
    if (ref.kind === 'issue') {
      return toIssue(origin, ref.repo, await issue(ref, options?.signal), webUrl)
    }
    objectId(ref)
    const [raw, branch] = await Promise.all([
      patch(ref, options?.signal),
      defaultBranch(ref.repo, options?.signal),
    ])
    return toPatch(origin, ref.repo, raw, webUrl, branch)
  }

  async function issuesPage(repoRef: RepoRef, query: ThreadQuery, cursor?: { token?: string }): Promise<Page<Thread>> {
    const index = pageIndex(cursor)
    const size = pageSize(query.perPage)
    const status = ISSUE_STATUS[query.state === 'merged'
      ? 'closed'
      : query.state ?? 'open']
    const items = await json<RadicleIssue[]>(`${repoPath(repoRef)}/issues`, { status, page: index, perPage: size }, query.signal)
    return numbered(items.map(raw => toIssue(origin, repoRef, raw, webUrl)), index, size)
  }

  async function patchesPage(repoRef: RepoRef, query: ThreadQuery, status: string, cursor?: { token?: string }): Promise<Page<Thread>> {
    const index = pageIndex(cursor)
    const size = pageSize(query.perPage)
    const [items, branch] = await Promise.all([
      json<RadiclePatch[]>(`${repoPath(repoRef)}/patches`, { status, page: index, perPage: size }, query.signal),
      defaultBranch(repoRef, query.signal),
    ])
    return numbered(items.map(raw => toPatch(origin, repoRef, raw, webUrl, branch)), index, size)
  }

  /** Issues, then patches, with drafts after the open ones, as httpd lists them apart. */
  async function listPage(repoRef: RepoRef, query: ThreadQuery = {}): Promise<Page<Thread>> {
    if (query.kind === 'discussion') {
      return {
        items: [],
        warnings: [
          { code: 'kind_unsupported', message: 'Radicle has no discussions' },
        ],
      }
    }
    const state = query.state ?? 'open'
    const phases: Array<(cursor?: { token?: string }) => Promise<Page<Thread>>> = []
    if (query.kind !== 'pull_request' && state !== 'merged') {
      phases.push(cursor => issuesPage(repoRef, query, cursor))
    }
    if (query.kind !== 'issue') {
      const statuses = state === 'open'
        ? ['open', 'draft']
        : state === 'closed'
          ? ['archived', 'merged']
          : [PATCH_STATUS[state]]
      phases.push(...statuses.map(status => (cursor?: { token?: string }) => patchesPage(repoRef, query, status, cursor)))
    }
    return withIgnored(await phased(phases, query.cursor), query, [
      'labels',
      'author',
      'assignee',
      'since',
      'createdAfter',
    ], 'created')
  }

  /** The comments after the description, which is an issue's first comment. */
  async function commentsPage(thread: ThreadRef, listOptions: ListOptions = {}): Promise<Page<Comment>> {
    const ref = requireIssueOrPull(thread, origin, 'read comments on')
    const comments = ref.kind === 'issue'
      ? (await issue(ref, listOptions.signal)).discussion.slice(1)
      : (await patch(ref, listOptions.signal)).revisions.flatMap(revision => revision.discussions)
    const since = listOptions.since && listOptions.since.getTime() / 1000
    const kept = since === undefined
      ? comments
      : comments.filter(comment => Math.max(comment.timestamp, ...comment.edits.map(edit => edit.timestamp)) >= since)
    return sliced(kept.map(raw => toComment(origin, ref, raw, webUrl)), listOptions)
  }

  async function reviewsPage(thread: ThreadRef, listOptions: PageOptions = {}): Promise<Page<Review>> {
    const ref = requirePatch(thread, 'reviewed')
    return sliced(toReviews(origin, ref, await patch(ref, listOptions.signal)), listOptions)
  }

  function diff(repoRef: RepoRef, base: string, head: string, signal?: AbortSignal): Promise<RadicleComparison> {
    return json<RadicleComparison>(`${repoPath(repoRef)}/diff/${base}/${head}`, undefined, signal)
  }

  /** The revision a patch is judged by. */
  async function revisionOf(thread: ThreadRef, signal?: AbortSignal): Promise<{ repo: RepoRef, base: string, oid: string }> {
    const ref = requirePatch(thread, 'compared')
    const revision = currentRevision(await patch(ref, signal))
    if (!revision) {
      throw new NotFoundError(`Patch ${ref.number} has no revision`, 404, '', origin)
    }
    return { repo: ref.repo, base: revision.base, oid: revision.oid }
  }

  async function blob(repoRef: RepoRef, path: string, fileOptions: FileOptions = {}): Promise<FileContent> {
    const sha = await shaOf(repoRef, fileOptions.ref, fileOptions.signal)
    const name = path.replace(/^\//, '')
    const file = `${sha}/${name.split('/').map(encodeURIComponent).join('/')}`
    // `/blob` refuses a file over 4 MiB, which `/raw` serves up to 10 MiB.
    const raw = await json<RadicleBlob>(`${repoPath(repoRef)}/blob/${file}`, undefined, fileOptions.signal).catch((error: unknown) => {
      if (error instanceof ForgeApiError && error.status === 413) {
        return undefined
      }
      throw error
    })
    // Bytes that aren't UTF-8 come as base64, and `binary` doesn't say so. Only `/raw` is unambiguous, but it has no 404s.
    const bytes = !raw || raw.binary || /^[\w+/]+={0,2}$/.test(raw.content)
      ? new Uint8Array(await (await fetcher.raw(`${nodeUrl}/raw/${ridOf(repoRef)}/${file}`, { signal: fileOptions.signal })).arrayBuffer())
      : new TextEncoder().encode(raw.content)
    const filePath = raw?.path ?? name
    return toFileContent(bytes, { path: filePath, size: bytes.length, url: `${webUrl}${web.file!(repoRef, filePath, sha)}` }, fileOptions, origin)
  }

  async function treePage(repoRef: RepoRef, treeOptions: TreeOptions = {}): Promise<Page<TreeEntry>> {
    const sha = await shaOf(repoRef, treeOptions.ref, treeOptions.signal)
    const path = treeOptions.path?.replace(/^\/|\/$/g, '') ?? ''
    const raw = await json<RadicleTree>(`${repoPath(repoRef)}/tree/${sha}/${path.split('/').map(encodeURIComponent).join('/')}`, undefined, treeOptions.signal)
    const items = raw.entries.map(toTreeEntry)
    return treeOptions.recursive
      ? {
          items,
          warnings: [
            { code: 'recursive_unsupported', message: 'Radicle lists one level of a tree; read subdirectories separately' },
          ],
        }
      : { items }
  }

  async function commitsPage(repoRef: RepoRef, query: CommitQuery = {}): Promise<Page<Commit>> {
    const parent = await shaOf(repoRef, query.ref, query.signal)
    const index = pageIndex(query.cursor)
    const size = pageSize(query.perPage)
    const items = await json<RadicleCommit[]>(`${repoPath(repoRef)}/commits`, {
      parent,
      since: query.since && Math.ceil(query.since.getTime() / 1000),
      // httpd's `until` is exclusive.
      until: query.until && Math.floor(query.until.getTime() / 1000) + 1,
      page: index,
      perPage: size,
    }, query.signal)
    return withIgnored(numbered(items.map(raw => toCommit(origin, repoRef, raw, webUrl)), index, size), query, ['path', 'author'])
  }

  /**
   * The commits that only one of two revisions has, newest first, and their merge base. `/diff` can't tell: before
   * httpd 0.29 it misses commits when `head` has merges, and since then it leaves out the ones both sides share.
   */
  async function diverge(repoRef: RepoRef, base: string, head: string, signal?: AbortSignal): Promise<{ ahead: RadicleCommit[], behind: RadicleCommit[], mergeBaseSha?: string }> {
    const side = (sha: string) => ({
      sha,
      history: new Map<string, RadicleCommit>(),
      pages: 0,
      done: false,
    })
    const sides = [
      side(base),
      side(head),
    ] as const
    for (;;) {
      await Promise.all(sides.filter(({ done }) => !done).map(async (from) => {
        const items = await json<RadicleCommit[]>(`${repoPath(repoRef)}/commits`, { parent: from.sha, page: from.pages++, perPage: MAX_PAGE }, signal)
        const known = from.history.size
        for (const commit of items) {
          from.history.set(commit.id, commit)
        }
        from.done = items.length < MAX_PAGE || from.history.size === known
      }))
      const [{ history: baseHistory }, { history: headHistory }] = sides
      const read = new Map([
        ...baseHistory,
        ...headHistory,
      ])
      const inBase = reachable(base, read)
      const inHead = reachable(head, read)
      const shared = [
        ...headHistory.values(),
      ].filter(commit => inBase.has(commit.id))
      // Commits come by time, so clock skew can list a parent before its child.
      const older = new Set(shared.flatMap(commit => commit.parents))
      const mergeBaseSha = shared.find(commit => !older.has(commit.id))?.id
      // What's left to read no longer matters once both sides have it.
      const settled = mergeBaseSha && [
        ...inBase,
        ...inHead,
      ].every(sha => read.has(sha) || (inBase.has(sha) && inHead.has(sha)))
      if (settled || sides.every(({ done }) => done)) {
        return {
          ahead: [
            ...headHistory.values(),
          ].filter(commit => !inBase.has(commit.id)),
          behind: [
            ...baseHistory.values(),
          ].filter(commit => !inHead.has(commit.id)),
          mergeBaseSha,
        }
      }
    }
  }

  async function compare(repoRef: RepoRef, base: string, head: string, options: CompareOptions = {}): Promise<Comparison> {
    const [baseSha, headSha] = (await Promise.all([
      shaOf(repoRef, base, options.signal),
      shaOf(repoRef, head, options.signal),
    ])).map(sha => sha.toLowerCase()) as [string, string]
    const { ahead, behind, mergeBaseSha } = await diverge(repoRef, baseSha, headSha, options.signal)
    const raw = options.files === false || mergeBaseSha === headSha
      ? undefined
      : await diff(repoRef, mergeBaseSha ?? baseSha, headSha, options.signal)
    return {
      base: baseSha,
      head: headSha,
      aheadBy: ahead.length,
      behindBy: behind.length,
      commits: ahead.slice(0, options.commitLimit).map(commit => toCommit(origin, repoRef, commit, webUrl)),
      files: raw?.diff.files.map(toChangedFile) ?? [],
      ...mergeBaseSha
        ? { mergeBaseSha }
        : {},
      raw,
    }
  }

  return {
    traits: {
      eventKinds: 'native',
      authKinds: ['anonymous'],
    },
    notApplicable: [
      'users.sponsorable',
      'users.sponsorableMany',
      'repos.milestones',
      'threads.setMilestone',
      'repos.issueTypes',
      'threads.setIssueType',
      'repos.templates',
      'webhooks.ingest',
    ],
    repos: {
      get: verb(true, async (ref, options) => toRepo(origin, await repo(ref, options?.signal), webUrl, nodeUrl)),
      listPage: verb(false, async () => ({ items: [] })),
      byOwnerPage: verb(true, byOwnerPage),
    },
    threads: {
      get: perKind({ issue: true, pull_request: true }, get),
      listPage: perKind({ issue: true, pull_request: true }, listPage),
      getMany: verb(true, (refs, options) => getManyConcurrently(refs, get, options)),
      eventsPage: verb(false, async () => ({ items: [] })),
      commentsPage: perKind({ issue: true, pull_request: true }, commentsPage),
      reviewsPage: verb(true, reviewsPage),
      filesPage: verb(true, async (thread, listOptions: PageOptions = {}) => {
        const revision = await revisionOf(thread, listOptions.signal)
        const { diff: { files, stats, truncated } } = await diff(revision.repo, revision.base, revision.oid, listOptions.signal)
        const page = sliced(files.map(toChangedFile), listOptions)
        // `truncated` alone also covers files that are listed without a diff.
        return truncated && stats.filesChanged > files.length
          ? {
              ...page,
              warnings: [
                { code: 'files_truncated', message: `Radicle lists ${files.length} of the ${stats.filesChanged} changed files` },
              ],
            }
          : page
      }),
      commitsPage: verb(true, async (thread, listOptions: PageOptions = {}) => {
        const revision = await revisionOf(thread, listOptions.signal)
        const { ahead } = await diverge(revision.repo, revision.base, revision.oid, listOptions.signal)
        return sliced(ahead.map(commit => toCommit(origin, revision.repo, commit, webUrl)), listOptions)
      }),
    },
    contents: {
      getFile: verb(true, blob),
      treePage: verb(true, treePage),
      resolveRef: verb(true, (repoRef, ref, options) => shaOf(repoRef, ref, options?.signal)),
      compare: verb(true, compare),
      branchesPage: verb(true, async (repoRef, options) => ({ items: (await canonical(repoRef, options?.signal)).branches })),
      tagsPage: verb(true, async (repoRef, options) => ({ items: (await canonical(repoRef, options?.signal)).tags })),
    },
    commits: {
      listPage: verb(true, commitsPage),
      get: verb(true, async ({ repo: repoRef, sha }, options) => {
        const raw = await json<RadicleCommitDetail>(`${repoPath(repoRef)}/commits/${await shaOf(repoRef, sha, options?.signal)}`, undefined, options?.signal)
        return toCommit(origin, repoRef, raw.commit, webUrl, raw.diff)
      }),
    },
    search: {
      reposPage: verb(true, searchReposPage),
    },
    web,
    webhooks: {},
    scopes: radicleScopesFor,
  }
}

const RADICLE: ProviderDefinition<RadicleOptions, undefined, true> = {
  forge: FORGE,
  hasWeb: true,
  experimental: true,
  anonymous: true,
  baseUrl: 'https://seed.radicle.dev',
  apiPath: '/api/v1',
  setup: setupRadicle,
}

/**
 * Creates a Radicle provider that reads one seed node. A repository's id goes in `name`.
 * @example
 * ```ts
 * const forge = radicle()
 * const repo = await forge.repos.get({
 *   forge: 'radicle',
 *   instance: forge.instance,
 *   owner: 'rad',
 *   name: 'z3gqcJUoA1n9HaHKufZs5FCSGazv5',
 * })
 * ```
 */
export const radicle: ProviderFactoryFunction<RadicleOptions, true, 'radicle'> = /* @__PURE__ */ defineForgeProvider(RADICLE)

/** Scope requirements for a Radicle operation. */
function radicleScopesFor(_verb: ForgeVerb): VerbScopes {
  return { note: 'A seed node serves public repositories without credentials' }
}
