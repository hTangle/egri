import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import ipaddr from 'ipaddr.js'

// A site may use the local check when the CLI's remote reputation service is unavailable.
// Validate the whole DNS answer, not just the first address the resolver returns.
export function localPreflight() {
  return process.env.EGRI_WEBFETCH_PREFLIGHT === 'public'
}

export async function publicPage(raw: unknown, resolve = (name: string) => lookup(name, { all: true })) {
  if (typeof raw !== 'string' || raw.length > 8192 || /[\s\\\x00-\x1f]/.test(raw)) return false
  try {
    const url = new URL(raw)
    const host = url.hostname
    if (
      !['https:', 'http:'].includes(url.protocol) ||
      url.port ||
      url.username ||
      url.password ||
      !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*$/.test(host) ||
      isIP(host) ||
      /\.(?:local|internal|localhost|lan|home|arpa|onion)$/.test(host)
    )
      return false
    const addresses = await resolve(host)
    return (
      addresses.length > 0 &&
      addresses.every(({ address }) => {
        const ip = ipaddr.parse(address)
        return ip.range() === 'unicast' && (ip.kind() === 'ipv4' || (ip.toByteArray()[0] & 0xe0) === 0x20)
      })
    )
  } catch {
    return false
  }
}
