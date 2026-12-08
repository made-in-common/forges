import type { ForgeErrorContext } from '../errors.ts'
import { ForgeError } from '../errors.ts'
import { isIpLiteralHost, publicHttpsUrl } from '../public-url.ts'

function invalid(label: string, reason: string, context: ForgeErrorContext): never {
  throw new ForgeError(`Invalid ${label} endpoint: ${reason}`, context)
}

/** A validated HTTPS origin. Unlike `URL.origin`, it rejects credentials, paths, queries and fragments. */
export function endpointOrigin(value: string | undefined, label: string, context: ForgeErrorContext): string {
  if (!value) {
    invalid(label, 'the URL is missing', context)
  }
  if (value.includes('?') || value.includes('#')) {
    invalid(label, 'the URL must not have a query or fragment', context)
  }
  const url = publicHttpsUrl(value)
  if (!url) {
    invalid(label, 'the URL must be an HTTPS URL without credentials or an IP-literal host', context)
  }
  if (url.search || url.hash) {
    invalid(label, 'the URL must not have a query or fragment', context)
  }
  if (url.pathname !== '/') {
    invalid(label, 'the URL must be an origin', context)
  }
  return url.origin
}

function didWebPathSegment(segment: string, context: ForgeErrorContext): string {
  let decoded: string
  try {
    decoded = decodeURIComponent(segment)
  }
  catch {
    throw new ForgeError('Invalid did:web identifier: malformed percent encoding', context)
  }
  const control = [...decoded].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
  if (!decoded || decoded === '.' || decoded === '..' || control || /[/\\?#\s]/.test(decoded)) {
    throw new ForgeError('Invalid did:web identifier: unsafe path segment', context)
  }
  return encodeURIComponent(decoded)
}

/** The HTTPS DID document URL for a did:web, without decoding the caller's identifier as a whole. */
export function didWebDocumentUrl(did: string, context: ForgeErrorContext): URL {
  const prefix = 'did:web:'
  if (!did.startsWith(prefix)) {
    throw new ForgeError('Invalid did:web identifier: wrong method', context)
  }
  const methodSpecific = did.slice(prefix.length)
  if (!/^[\u0021-\u007E]+$/.test(methodSpecific)) {
    throw new ForgeError('Invalid did:web identifier: the identifier must be ASCII', context)
  }
  const segments = methodSpecific.split(':')
  const authority = segments.shift()!
  const port = /^(.*)%3A(\d{1,5})$/i.exec(authority)
  const host = port ? port[1]! : authority
  if (!host || /[%/:?#@\\\s]/.test(host)) {
    throw new ForgeError('Invalid did:web identifier: expected a hostname with an optional %3A port', context)
  }
  if (port && (Number(port[2]) < 1 || Number(port[2]) > 65_535)) {
    throw new ForgeError('Invalid did:web identifier: invalid port', context)
  }
  let origin: URL
  try {
    origin = new URL(`https://${host}${port
      ? `:${port[2]}`
      : ''}/`)
  }
  catch {
    throw new ForgeError('Invalid did:web identifier: invalid hostname', context)
  }
  if (origin.username || origin.password || origin.pathname !== '/' || !origin.hostname) {
    throw new ForgeError('Invalid did:web identifier: expected a hostname with an optional %3A port', context)
  }
  if (isIpLiteralHost(origin.hostname)) {
    throw new ForgeError('Invalid did:web identifier: the host must not be an IP address', context)
  }
  const path = segments.map(segment => didWebPathSegment(segment, context))
  return new URL(path.length
    ? `${path.join('/')}/did.json`
    : '.well-known/did.json', origin)
}

/** A knot from a repository record, as a bare host:port or an absolute HTTPS origin. */
export function knotOrigin(value: string, context: ForgeErrorContext): string {
  if (value.trim() !== value) {
    invalid('Tangled knot', 'the URL must not have surrounding whitespace', context)
  }
  const absolute = /^[a-z][a-z\d+.-]*:\/\//i.test(value)
    ? value
    : `https://${value}`
  return endpointOrigin(absolute, 'Tangled knot', context)
}

export function xrpcUrl(origin: string, nsid: string): string {
  return new URL(`/xrpc/${nsid}`, origin).toString()
}
