import { describe, expect, it } from 'vitest'
import { isIpLiteralHost, publicHttpsUrl } from '../../src/public-url.ts'

describe('public HTTPS URLs', () => {
  it.each([
    'https://example.com/path?query=1',
    'https://example.com:8443/',
  ])('accepts %s', (value) => {
    expect(publicHttpsUrl(value)?.href).toBe(new URL(value).href)
  })

  it.each([
    'http://example.com/',
    'ftp://example.com/',
    'https://user:password@example.com/',
    'https://user@example.com/',
    'https://127.0.0.1/',
    'https://2130706433/',
    'https://0x7f000001/',
    'https://0177.0.0.1/',
    'https://127.1/',
    'https://[::1]/',
    'https://[2001:4860:4860::8888]/',
    'https://[::ffff:127.0.0.1]/',
    '/relative',
    'not a URL',
  ])('rejects %s', (value) => {
    expect(publicHttpsUrl(value)).toBeUndefined()
  })

  it('recognises canonical IPv4 and bracketed IPv6 hosts', () => {
    expect(isIpLiteralHost('127.0.0.1')).toBe(true)
    expect(isIpLiteralHost('[::1]')).toBe(true)
    expect(isIpLiteralHost('[::ffff:127.0.0.1]')).toBe(true)
    expect(isIpLiteralHost('example.com')).toBe(false)
    expect(isIpLiteralHost('127.0.0.1.nip.io')).toBe(false)
  })
})
