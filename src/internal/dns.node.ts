import type { LookupAddress } from 'node:dns'
import { lookup } from 'node:dns/promises'
import { BlockList } from 'node:net'

const blockList = new BlockList()

const IPV4_RANGES: Array<[string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.31.196.0', 24],
  ['192.52.193.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['192.175.48.0', 24],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
]

const IPV6_RANGES: Array<[string, number]> = [
  ['::', 96],
  ['::1', 128],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 32],
  ['2001:2::', 48],
  ['2001:3::', 32],
  ['2001:4:112::', 48],
  ['2001:10::', 28],
  ['2001:20::', 28],
  ['2001:30::', 28],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['2620:4f:8000::', 48],
  ['3fff::', 20],
  ['5f00::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
]

for (const [network, prefix] of IPV4_RANGES) {
  blockList.addSubnet(network, prefix, 'ipv4')
}
for (const [network, prefix] of IPV6_RANGES) {
  blockList.addSubnet(network, prefix, 'ipv6')
}

/** Rejects a hostname when any address it resolves to is not publicly routable. */
export async function assertPublicHostname(hostname: string): Promise<void> {
  let addresses: LookupAddress[]
  try {
    addresses = await lookup(hostname, { all: true, verbatim: true })
  }
  catch {
    throw new Error('Host could not be resolved')
  }
  if (!addresses.length || addresses.some(({ address, family }) => blockList.check(address, family === 6
    ? 'ipv6'
    : 'ipv4'))) {
    throw new Error('Host is not public')
  }
}
