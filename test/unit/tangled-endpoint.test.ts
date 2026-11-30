import { describe, expect, it, vi } from 'vitest'
import { didWebDocumentUrl, endpointOrigin, knotOrigin, xrpcUrl } from '../../src/tangled/endpoint.ts'
import { tangled } from '../../src/tangled/index.ts'

const context = { forge: 'tangled', instance: 'tangled.org' } as const

describe('did:web document URLs', () => {
  it.each([
    ['did:web:example.com', 'https://example.com/.well-known/did.json'],
    ['did:web:example.com%3A8443', 'https://example.com:8443/.well-known/did.json'],
    ['did:web:example.com:user:alice', 'https://example.com/user/alice/did.json'],
    ['did:web:example.com:user%3Aalice', 'https://example.com/user%3Aalice/did.json'],
  ])('turns %s into %s', (did, expected) => {
    expect(didWebDocumentUrl(did, context).toString()).toBe(expected)
  })

  it.each([
    'did:web:host%3A8443%2Fx%3Fq%23',
    'did:web:example.com%2Fpath',
    'did:web:example.com%3Abad',
    'did:web:example.com%3A0',
    'did:web:example.com%3A65536',
    'did:web:example.com:..',
    'did:web:example.com:user%2Falice',
    'did:web:example.com:user%3Fquery',
    'did:web:127.0.0.1',
  ])('rejects %s before decoding it as a URL', (did) => {
    expect(() => didWebDocumentUrl(did, context)).toThrow('Invalid did:web identifier')
  })
})

describe('service endpoints', () => {
  it.each([
    'https://pds.example.com',
    'https://pds.example.com/',
    'https://pds.example.com:8443/',
  ])('accepts the origin %s', (endpoint) => {
    expect(endpointOrigin(endpoint, 'PDS', context)).toBe(new URL(endpoint).origin)
  })

  it.each([
    'http://169.254.169.254/?',
    'https://pds.example.com/path',
    'https://pds.example.com/?',
    'https://pds.example.com/#',
    'https://pds.example.com?next=https://evil.example',
    'https://user:password@pds.example.com',
    'https://169.254.169.254',
    'https://2130706433',
    'https://0x7f000001',
    'https://0177.0.0.1',
    'https://[::1]',
    'https://[::ffff:127.0.0.1]',
  ])('rejects %s', (endpoint) => {
    expect(() => endpointOrigin(endpoint, 'PDS', context)).toThrow('Invalid PDS endpoint')
  })

  it.each([
    ['knot1.tangled.sh', 'https://knot1.tangled.sh'],
    ['https://knot1.tangled.sh:8443', 'https://knot1.tangled.sh:8443'],
  ])('accepts the knot %s', (knot, expected) => {
    expect(knotOrigin(knot, context)).toBe(expected)
  })

  it.each([
    'http://127.0.0.1:8443',
    '127.0.0.1:8443',
    'https://[::1]:8443',
    'https://knot.example.com/path',
    'https://knot.example.com/?',
  ])('rejects the knot %s', (knot) => {
    expect(() => knotOrigin(knot, context)).toThrow('Invalid Tangled knot endpoint')
  })

  it('builds XRPC URLs from the validated origin', () => {
    expect(xrpcUrl('https://pds.example.com', 'com.atproto.repo.getRecord')).toBe('https://pds.example.com/xrpc/com.atproto.repo.getRecord')
  })
})

describe('caller-selected hosts in Tangled', () => {
  it.each([
    ['did:web:example.com', 'https://example.com/.well-known/did.json'],
    ['did:web:example.com%3A8443', 'https://example.com:8443/.well-known/did.json'],
    ['did:web:example.com:user:alice', 'https://example.com/user/alice/did.json'],
  ])('fetches the document for the valid did:web %s', async (did, expected) => {
    const calls: string[] = []
    const instance = tangled({
      fetch: async (url) => {
        calls.push(url)
        return url === expected
          ? Response.json({
              id: did,
              service: [
                { id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://pds.example.com' },
              ],
            })
          : new Response('{}', { status: 404 })
      },
    })

    await instance.users.get(did)
    expect(calls[0]).toBe(expected)
  })

  it.each([
    'did:web:host%3A8443%2Fx%3Fq%23',
    'did:plc:x/../did:plc:victim',
    'did:plc:x?query',
  ])('rejects the crafted DID %s before fetching', async (owner) => {
    const fetch = vi.fn(async () => new Response('{}'))
    const instance = tangled({ fetch })

    await instance.users.get(owner)
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each([
    'http://169.254.169.254/?',
    'https://pds.example.com/path',
    'https://pds.example.com?',
    'https://[::1]/',
    'https://127.0.0.1/',
  ])('rejects the PDS endpoint %s before fetching it', async (endpoint) => {
    const calls: string[] = []
    const did = 'did:web:example.com'
    const instance = tangled({
      fetch: async (url) => {
        calls.push(url)
        return Response.json({
          id: did,
          service: [
            { id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: endpoint },
          ],
        })
      },
    })

    await instance.users.get(did)
    expect(calls).toEqual(['https://example.com/.well-known/did.json'])
  })

  it('rejects a repository knot at a loopback URL before fetching it', async () => {
    const calls: string[] = []
    const repoDid = 'did:plc:widgetsrepo2222222222222'
    const repo = {
      forge: 'tangled',
      instance: 'tangled.org',
      owner: 'did:plc:acmeowner222222222222222',
      name: 'widgets',
      externalId: repoDid,
    } as const
    const instance = tangled({
      fetch: async (url) => {
        calls.push(url)
        return Response.json({
          uri: `at://${repoDid}/org.tangled.repo.manifest/self`,
          knot: 'http://127.0.0.1:8443',
          value: {
            declaration: { owner: repo.owner, name: repo.name },
            createdAt: '2025-09-01T00:00:00Z',
          },
        })
      },
    })

    await expect(instance.contents.branches(repo).page()).rejects.toThrow('Invalid Tangled knot endpoint')
    expect(calls.some(url => url.includes('127.0.0.1'))).toBe(false)
  })
})
