import { assertPublicHostname } from 'forges/internal/dns'
import { describe, expect, it } from 'vitest'

describe('node hostname checks', () => {
  it('rejects a hostname that resolves to loopback', async () => {
    await expect(assertPublicHostname('localhost')).rejects.toThrow('Host is not public')
  })
})
