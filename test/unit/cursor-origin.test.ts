import type { ResolvedThreadRef } from '../../src/model.ts'
import type { Fixture } from '../../src/testing/index.ts'
import { Buffer } from 'node:buffer'
import { generateKeyPairSync } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { cursorOrigin } from '../../src/cursor-origin/index.ts'
import { UnsupportedOperationError } from '../../src/errors.ts'
import { abortable } from '../../src/fetch.ts'
import { contracts, WEBHOOK_SECRET } from '../contract/providers.ts'
import { fixtureDirectory, fixtureFetch } from '../utils/fixtures.ts'

const repo = {
  forge: 'cursor-origin',
  instance: 'origin.cursor.com',
  owner: 'acme',
  name: 'widgets',
} as const
const pull: ResolvedThreadRef = {
  forge: 'cursor-origin',
  instance: 'origin.cursor.com',
  repo,
  kind: 'pull_request',
  number: '12',
}

describe('cursor origin without credentials', () => {
  it('verifies and translates webhook deliveries, and supports nothing else', async () => {
    const { webhook } = contracts.find(contract => contract.name === 'cursor-origin')!
    const { fetch, calls } = fixtureFetch('cursor-origin')
    const forge = cursorOrigin({ fetch })
    const delivery = {
      headers: webhook.headers(await webhook.sign(webhook.body, WEBHOOK_SECRET)),
      body: webhook.body,
    }

    expect(await forge.webhooks.ingest(delivery)).toHaveLength(1)
    expect(calls.map(call => call.authorization)).toEqual([undefined])
    expect(forge.can('repos.get')).toBe(false)
    await expect(forge.repos.get(repo)).rejects.toThrow(UnsupportedOperationError)
  })

  it.each([
    [
      'without credentials',
      undefined,
      [
        { remaining: 59 },
      ],
    ],
    [
      'with a token, whose budget the keys request does not report',
      { type: 'token', token: 't' } as const,
      [],
    ],
  ])('reports the budget of the signing keys request %s', async (_, auth, budgets) => {
    const { webhook } = contracts.find(contract => contract.name === 'cursor-origin')!
    const keys = JSON.parse(readFileSync(`${fixtureDirectory('cursor-origin')}keys.json`, 'utf8')) as Fixture
    const { fetch } = fixtureFetch('cursor-origin', {
      'GET https://api.cursor.com/v1/origin/keys': {
        ...keys.response,
        headers: { 'x-ratelimit-limit': '60', 'x-ratelimit-remaining': '59' },
      },
    })
    const forge = cursorOrigin({ auth, fetch })
    await forge.webhooks.ingest({
      headers: webhook.headers(await webhook.sign(webhook.body, WEBHOOK_SECRET)),
      body: webhook.body,
    })

    expect(forge.rateLimits()).toMatchObject(budgets)
  })
})

describe('cursor origin app', () => {
  it('declares only installations without an installation', () => {
    const app = { type: 'app', appId: 'app_1', privateKey: '' } as const
    const forge = cursorOrigin({ auth: app })
    const installation = cursorOrigin({
      auth: { ...app, installationId: 'i_1' },
    })

    expect(forge.can('installations.list')).toBe(true)
    expect(forge.can('repos.get')).toBe(false)
    expect(forge.can('repos.list')).toBe(false)
    expect(installation.can('repos.get')).toBe(true)
    expect(installation.can('repos.list')).toBe(true)
  })

  describe('installation token exchange', () => {
    const { privateKey } = generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    })
    const auth = { type: 'app', appId: 'app_1', privateKey } as const
    const issue = (lifetime = 300_000) => Response.json({
      token: 'installation-token',
      expiresAt: new Date(Date.now() + lifetime).toISOString(),
    })

    it('shares one exchange between concurrent requests', async () => {
      const { fetch: replay, calls } = fixtureFetch('cursor-origin')
      const exchange = vi.fn(() => issue())
      const forge = cursorOrigin({
        auth: { ...auth, installationId: 'i_1' },
        fetch: async (input, init) => String(input).endsWith('/access_tokens')
          ? exchange()
          : replay(input, init),
      })

      await Promise.all(Array.from({ length: 20 }, () => forge.repos.get(repo)))

      expect(exchange).toHaveBeenCalledTimes(1)
      expect(calls.map(call => call.authorization)).toEqual(Array.from({ length: 20 }).fill('Bearer installation-token'))
    })

    it('exchanges a token for each installation', async () => {
      const urls: string[] = []
      const forge = cursorOrigin({
        auth,
        fetch: async (input) => {
          urls.push(new URL(String(input)).pathname)
          return issue()
        },
      })

      await Promise.all([
        forge.installations.token('i_1'),
        forge.installations.token('i_2'),
      ])

      expect(urls.sort()).toEqual([
        '/v1/origin/app/installations/i_1/access_tokens',
        '/v1/origin/app/installations/i_2/access_tokens',
      ])
    })

    it('does not start an exchange for an already-aborted caller', async () => {
      const importKey = vi.spyOn(crypto.subtle, 'importKey')
      const forge = cursorOrigin({
        auth,
        fetch: async () => issue(),
      })
      const reason = new Error('cancelled')

      try {
        await expect(forge.installations.token('i_1', {
          signal: AbortSignal.abort(reason),
        })).rejects.toBe(reason)

        expect(importKey).not.toHaveBeenCalled()
      }
      finally {
        importKey.mockRestore()
      }
    })

    it('aborts one caller without cancelling the shared exchange', async () => {
      const started = Promise.withResolvers<void>()
      const pending = Promise.withResolvers<void>()
      const fetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
        started.resolve()
        await abortable(pending.promise, init?.signal ?? undefined)
        return issue()
      })
      const forge = cursorOrigin({ auth, fetch })
      const controller = new AbortController()
      const reason = new Error('cancelled')
      const first = expect(forge.installations.token('i_1', { signal: controller.signal })).rejects.toBe(reason)
      const second = forge.installations.token('i_1')

      await started.promise
      controller.abort(reason)
      await first
      pending.resolve()

      await expect(second).resolves.toMatchObject({ token: 'installation-token' })
      await expect(forge.installations.token('i_1')).resolves.toMatchObject({ token: 'installation-token' })
      expect(fetch).toHaveBeenCalledTimes(1)
    })

    it.each([undefined, 0, Number.NaN])('keeps the one-minute margin for minLifetime %s', async (minLifetime) => {
      const fetch = vi.fn(async () => issue()).mockResolvedValueOnce(issue(30_000))
      const forge = cursorOrigin({ auth, fetch })

      await forge.installations.token('i_1')
      await forge.installations.token('i_1', { minLifetime })
      await forge.installations.token('i_1', { minLifetime })

      expect(fetch).toHaveBeenCalledTimes(2)
    })

    it('shares an early refresh with a fresh app JWT', async () => {
      const fetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
        const payload = new Headers(init?.headers).get('authorization')!.split('.')[1]!
        const { exp } = JSON.parse(Buffer.from(payload, 'base64url').toString())
        return issue(exp * 1000 - Date.now())
      })
      const forge = cursorOrigin({ auth, fetch })

      vi.useFakeTimers({
        now: 0,
        toFake: ['Date'],
      })
      try {
        await forge.installations.token('i_1')
        vi.setSystemTime(2 * 60_000)
        const options = { minLifetime: 4 * 60_000 }
        const [fresh] = await Promise.all([
          forge.installations.token('i_1', options),
          forge.installations.token('i_1', options),
        ])
        expect(fresh.expiresAt.getTime()).toBe(7 * 60_000)
        await forge.installations.token('i_1', options)
        expect(fetch).toHaveBeenCalledTimes(2)
      }
      finally {
        vi.useRealTimers()
      }
    })

    it('retries a failed shared exchange', async () => {
      const fetch = vi.fn(async () => issue()).mockResolvedValueOnce(Response.json({ message: 'Unavailable' }, { status: 500 }))
      const forge = cursorOrigin({ auth, fetch })

      const results = await Promise.allSettled([
        forge.installations.token('i_1'),
        forge.installations.token('i_1'),
      ])

      expect(results.map(result => result.status)).toEqual(['rejected', 'rejected'])
      expect(fetch).toHaveBeenCalledTimes(1)
      await expect(forge.installations.token('i_1')).resolves.toMatchObject({ token: 'installation-token' })
      expect(fetch).toHaveBeenCalledTimes(2)
    })
  })
})

describe('cursor origin comparison', () => {
  it('reads no files when they are left out', async () => {
    const urls: string[] = []
    const instance = cursorOrigin({
      auth: { type: 'token', token: 't' },
      fetch: async (url) => {
        urls.push(new URL(String(url)).pathname)
        return Response.json(url.includes('/files')
          ? {
              files: [
                { filename: 'a.ts', status: 'modified' },
              ],
            }
          : { aheadBy: 3, behindBy: 0 })
      },
    })

    expect((await instance.contents.compare(repo, 'main', 'feature')).files).toHaveLength(1)
    expect(urls).toHaveLength(2)
    urls.length = 0
    expect(await instance.contents.compare(repo, 'main', 'feature', { files: false })).toMatchObject({ aheadBy: 3, files: [] })
    expect(urls).toEqual(['/v1/origin/repos/acme/widgets/compare/main...feature'])
  })
})

describe('cursor origin comments', () => {
  it('encodes the comment id when reading, editing and deleting a comment', async () => {
    const urls: string[] = []
    const instance = cursorOrigin({
      auth: { type: 'token', token: 't' },
      fetch: async (url, init) => {
        urls.push(`${init?.method ?? 'GET'} ${new URL(String(url)).pathname}`)
        return init?.method === 'DELETE'
          ? new Response(null, { status: 204 })
          : Response.json({ id: 'c/1', body: 'Looks good' })
      },
    })
    const ref = {
      forge: 'cursor-origin',
      instance: 'origin.cursor.com',
      thread: pull,
      id: 'c/1',
    }

    await instance.threads.getComment(ref)
    await instance.threads.updateComment(ref, 'Edited')
    await instance.threads.deleteComment(ref)

    expect(urls.map(url => url.replace(/^(\w+) .*\/pulls\/comments\//, '$1 '))).toEqual(['GET c%2F1', 'PATCH c%2F1', 'DELETE c%2F1'])
  })
})

describe('cursor origin merge', () => {
  it('rejects a merge commit message before sending anything', async () => {
    const { fetch, calls } = fixtureFetch('cursor-origin')
    const instance = cursorOrigin({
      auth: { type: 'token', token: 't' },
      fetch,
    })

    await expect(instance.threads.merge(pull, { method: 'squash', message: 'Ship it' })).rejects.toThrow(UnsupportedOperationError)
    expect(calls).toEqual([])
  })

  it('rejects a merge commit title before sending anything', async () => {
    const { fetch, calls } = fixtureFetch('cursor-origin')
    const instance = cursorOrigin({
      auth: { type: 'token', token: 't' },
      fetch,
    })

    await expect(instance.threads.merge(pull, { method: 'squash', title: 'Release widgets' })).rejects.toThrow('Cursor Origin does not take a merge commit title')
    expect(calls).toEqual([])
  })
})

describe('cursor origin thread updates', () => {
  function serve() {
    const calls: Array<{ method: string, path: string, body?: unknown }> = []
    const instance = cursorOrigin({
      auth: { type: 'token', token: 't' },
      fetch: async (url, init) => {
        calls.push({
          method: init?.method ?? 'GET',
          path: new URL(String(url)).pathname,
          body: init?.body
            ? JSON.parse(String(init.body))
            : undefined,
        })
        return Response.json({ number: 12, state: 'closed', title: 'Retry uploads' })
      },
    })
    return { instance, calls }
  }

  it('puts the labels before the edit that closes the pull request', async () => {
    const { instance, calls } = serve()
    await instance.threads.update(pull, {
      title: 'Retry uploads',
      state: 'closed',
      labels: ['bug'],
    })

    expect(calls.map(call => `${call.method} ${call.path.replace(/^.*\/pulls\//, '')}`)).toEqual(['PUT 12/labels', 'PATCH 12'])
    expect(calls.map(call => call.body)).toEqual([
      {
        labels: ['bug'],
      },
      { title: 'Retry uploads', state: 'closed' },
    ])
  })

  it('resolves a close with the pull request in the response', async () => {
    const { instance, calls } = serve()

    await expect(instance.threads.close!(pull)).resolves.toMatchObject({ title: 'Retry uploads', state: 'closed' })
    expect(calls).toEqual([
      {
        method: 'PATCH',
        path: expect.stringMatching(/\/pulls\/12$/),
        body: { state: 'closed' },
      },
    ])
  })

  it('reads the pull request back instead of patching it when only its labels change', async () => {
    const { instance, calls } = serve()
    await instance.threads.update(pull, {
      labels: ['bug'],
    })

    expect(calls.map(call => `${call.method} ${call.path.replace(/^.*\/pulls\//, '')}`)).toEqual(['PUT 12/labels', 'GET 12'])
  })

  it('refuses a new base before it changes labels', async () => {
    const { instance, calls } = serve()

    await expect(instance.threads.update(pull, { base: 'main', labels: [] })).rejects.toThrow(UnsupportedOperationError)
    expect(calls).toEqual([])
  })

  it('refuses assignees before it writes anything', async () => {
    const { instance, calls } = serve()

    await expect(instance.threads.update(pull, {
      labels: ['bug'],
      assignees: ['jane'],
    })).rejects.toThrow(UnsupportedOperationError)
    expect(calls).toEqual([])
  })
})

describe('cursor origin labels', () => {
  const labelled = [
    {
      id: 'l1',
      name: 'bug',
      color: 'd73a4a',
      description: '',
    },
  ]

  it.each([
    [
      'a list of labels',
      labelled,
      [
        { name: 'bug', colour: 'd73a4a' },
      ],
    ],
    [
      'an object with labels',
      { labels: labelled },
      [
        { name: 'bug', colour: 'd73a4a' },
      ],
    ],
    [
      'no body',
      undefined,
      [
        { name: 'bug' },
      ],
    ],
  ])('resolves setLabels from a response with %s', async (_, body, expected) => {
    const { fetch, calls } = fixtureFetch('cursor-origin', {
      'PUT https://api.cursor.com/v1/origin/repos/acme/widgets/pulls/12/labels': body === undefined
        ? { status: 204 }
        : { status: 200, body },
    })
    const instance = cursorOrigin({
      auth: { type: 'token', token: 't' },
      fetch,
    })

    await expect(instance.threads.setLabels(pull, ['bug'])).resolves.toEqual(expected)
    expect(calls).toHaveLength(1)
  })
})
