/**
 * Non-Node runtimes have no DNS API here. Workers reject private destinations themselves, and browsers apply
 * CORS and Private Network Access. Node resolves this import to `dns.node.ts`.
 */
export async function assertPublicHostname(_hostname: string): Promise<void> {}
