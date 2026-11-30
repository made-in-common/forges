/** Whether a URL hostname is an IPv4 or bracketed IPv6 literal. WHATWG URL canonicalises alternate IPv4 forms first. */
export function isIpLiteralHost(hostname: string): boolean {
  return hostname.startsWith('[') || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname)
}

/** An absolute HTTPS URL without credentials or an IP-literal host, or undefined when it is not one. */
export function publicHttpsUrl(value: string | URL): URL | undefined {
  let url: URL
  try {
    url = new URL(value)
  }
  catch {
    return undefined
  }
  if (url.protocol !== 'https:' || url.username || url.password || !url.hostname || isIpLiteralHost(url.hostname)) {
    return undefined
  }
  return url
}
