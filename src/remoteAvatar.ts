// Imports an external `https://` avatar named in a local `bot.json` and turns it into the
// base64 data URL Stryl accepts. The server never fetches URLs a device-auth start supplies
// (and the consent page never loads one), so a remote avatar has to be imported here.
//
// Every hop resolves its host once, refuses it unless every address is public, and then
// connects to exactly that validated address (the connection's DNS lookup is pinned to it),
// so a rebinding name cannot swap in a private address between the check and the connect.
import { lookup } from 'node:dns/promises'
import { request } from 'node:https'

export const AVATAR_MAX_BYTES = 160 * 1024
export const AVATAR_DATA_URL_MAX_LENGTH = 220_000
export const REMOTE_AVATAR_TIMEOUT_MS = 5_000
export const REMOTE_AVATAR_MAX_REDIRECTS = 3

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const

export function isPngBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength < PNG_MAGIC.length) return false
  for (let i = 0; i < PNG_MAGIC.length; i++) {
    if (bytes[i] !== PNG_MAGIC[i]) return false
  }
  return true
}

export function isWebpBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 12) return false
  return (
    bytes[0] === 0x52 && // R
    bytes[1] === 0x49 && // I
    bytes[2] === 0x46 && // F
    bytes[3] === 0x46 && // F
    bytes[8] === 0x57 && // W
    bytes[9] === 0x45 && // E
    bytes[10] === 0x42 && // B
    bytes[11] === 0x50 // P
  )
}

export function isJpegBytes(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
}

export function isGifBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 6) return false
  const head = String.fromCharCode(...bytes.subarray(0, 6))
  return head === 'GIF87a' || head === 'GIF89a'
}

/** The raster type the bytes really are (the server accepts exactly these), else null. */
export function sniffAvatarMime(bytes: Uint8Array): string | null {
  if (isPngBytes(bytes)) return 'image/png'
  if (isWebpBytes(bytes)) return 'image/webp'
  if (isJpegBytes(bytes)) return 'image/jpeg'
  if (isGifBytes(bytes)) return 'image/gif'
  return null
}

// --- Addresses ---------------------------------------------------------------------------

export function parseIpv4(text: string): number[] | null {
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(text)) return null
  const parts = text.split('.').map(Number)
  return parts.every((n) => n <= 255) ? parts : null
}

/** Eight 16-bit groups, or null. Accepts `::` compression and a dotted IPv4 tail. */
export function parseIpv6(text: string): number[] | null {
  if (!text.includes(':') || text.includes('%')) return null
  let body = text
  const lastColon = text.lastIndexOf(':')
  if (text.slice(lastColon + 1).includes('.')) {
    // `::ffff:1.2.3.4` → `::ffff:102:304`
    const v4 = parseIpv4(text.slice(lastColon + 1))
    if (!v4) return null
    const hex = (hi: number, lo: number) => ((hi << 8) | lo).toString(16)
    body = `${text.slice(0, lastColon + 1)}${hex(v4[0], v4[1])}:${hex(v4[2], v4[3])}`
  }
  const halves = body.split('::')
  if (halves.length > 2) return null
  const group = (part: string): number[] | null => {
    if (part === '') return []
    const out: number[] = []
    for (const g of part.split(':')) {
      if (!/^[0-9a-f]{1,4}$/i.test(g)) return null
      out.push(parseInt(g, 16))
    }
    return out
  }
  const head = group(halves[0])
  const rest = halves.length === 2 ? group(halves[1]) : []
  if (!head || !rest) return null
  const known = head.length + rest.length
  if (halves.length === 2) {
    if (known > 7) return null
    return [...head, ...new Array<number>(8 - known).fill(0), ...rest]
  }
  return known === 8 ? head : null
}

/** False for every special-purpose IPv4 block (RFC 6890 and friends). */
export function isPublicIpv4(ip: readonly number[]): boolean {
  const [a, b, c] = ip
  return !(
    a === 0 || // this network
    a === 10 || // private
    (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT
    a === 127 || // loopback
    (a === 169 && b === 254) || // link-local, cloud metadata
    (a === 172 && b >= 16 && b <= 31) || // private
    (a === 192 && b === 0 && (c === 0 || c === 2)) || // IETF assignments, TEST-NET-1
    (a === 192 && b === 88 && c === 99) || // 6to4 relay anycast
    (a === 192 && b === 168) || // private
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    (a === 198 && b === 51 && c === 100) || // TEST-NET-2
    (a === 203 && b === 0 && c === 113) || // TEST-NET-3
    a >= 224 || // multicast, reserved, broadcast
    (a === 168 && b === 63 && c === 129 && ip[3] === 16) // Azure WireServer (host metadata)
  )
}

/**
 * Only global unicast (2000::/3) outside the blocks that are not really global: IETF
 * protocol assignments incl. Teredo (2001::/23), documentation (2001:db8::/32, 3fff::/20)
 * and 6to4 (2002::/16, which tunnels to an arbitrary IPv4). Loopback, unspecified,
 * IPv4-mapped/compatible, NAT64, ULA, link-local and multicast all fall outside 2000::/3.
 */
export function isPublicIpv6(groups: readonly number[]): boolean {
  const [g0, g1] = groups
  if ((g0 & 0xe000) !== 0x2000) return false
  if (g0 === 0x2001 && g1 < 0x0200) return false
  if (g0 === 0x2001 && g1 === 0x0db8) return false
  if (g0 === 0x2002) return false
  if (g0 === 0x3fff && g1 < 0x1000) return false
  return true
}

/** The address family when `address` is a public IP literal, else null. */
export function publicAddressFamily(address: string): 4 | 6 | null {
  const v4 = parseIpv4(address)
  if (v4) return isPublicIpv4(v4) ? 4 : null
  const v6 = parseIpv6(address)
  if (v6) return isPublicIpv6(v6) ? 6 : null
  return null
}

/**
 * Only plain `https://` URLs on the default port, without credentials, naming a public host.
 * Local names and non-public IP literals are refused before any lookup; IPv6 literals are
 * refused outright (an avatar host has a name).
 */
export function remoteAvatarUrl(raw: string): URL | null {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null
  const host = url.hostname.toLowerCase()
  if (!host || host.startsWith('[') || host.endsWith('.')) return null
  if (host === 'localhost' || /\.(?:localhost|local|internal|lan|home|arpa)$/.test(host)) return null
  if (parseIpv4(host)) return publicAddressFamily(host) ? url : null
  if (!host.includes('.')) return null
  return url
}

// --- Transport ---------------------------------------------------------------------------

/** Resolves a host name to its addresses (tests swap DNS). */
export type AvatarHostLookup = (host: string) => Promise<string[]>

export const defaultHostLookup: AvatarHostLookup = async (host) =>
  (await lookup(host, { all: true, verbatim: true })).map((entry) => entry.address)

export interface AvatarRequest {
  url: URL
  /** The validated public address the connection must use. */
  address: string
  family: 4 | 6
  signal: AbortSignal
}

export interface AvatarResponse {
  status: number
  header(name: string): string | null
  body: AsyncIterable<Uint8Array>
  /** Stops the download and frees the connection. */
  destroy(): void
}

export type AvatarTransport = (req: AvatarRequest) => Promise<AvatarResponse>

type LookupCallback = (
  err: Error | null,
  address: string | { address: string; family: number }[],
  family?: number
) => void

/** A `lookup` for `https.request` that answers every query with the pinned address. */
export function pinnedLookup(address: string, family: 4 | 6) {
  return (_host: string, options: { all?: boolean } | number | undefined, callback: LookupCallback): void => {
    if (typeof options === 'object' && options?.all) callback(null, [{ address, family }])
    else callback(null, address, family)
  }
}

/** Options for the pinned request; TLS still verifies the certificate for the URL's host. */
export function pinnedRequestOptions(req: AvatarRequest) {
  const literal = parseIpv4(req.url.hostname) !== null
  return {
    hostname: req.url.hostname,
    port: 443,
    path: `${req.url.pathname}${req.url.search}`,
    method: 'GET',
    agent: false as const,
    // SNI and certificate checks use the name; an IP literal host sends no SNI.
    ...(literal ? {} : { servername: req.url.hostname }),
    lookup: pinnedLookup(req.address, req.family),
    signal: req.signal,
    headers: {
      accept: 'image/png,image/webp,image/jpeg,image/gif',
      'accept-encoding': 'identity',
      'user-agent': 'stryl-bot-orca'
    }
  }
}

export const httpsAvatarTransport: AvatarTransport = (req) =>
  new Promise((resolve, reject) => {
    const client = request(pinnedRequestOptions(req), (res) => {
      resolve({
        status: res.statusCode ?? 0,
        header(name) {
          const value = res.headers[name.toLowerCase()]
          return Array.isArray(value) ? (value[0] ?? null) : (value ?? null)
        },
        body: res,
        destroy: () => res.destroy()
      })
    })
    client.on('error', reject)
    client.end()
  })

/**
 * Reads at most `max` bytes. The moment the body grows past it the response is destroyed
 * and nothing more is read; a stream error or abort also ends in null.
 */
export async function readCappedBody(res: AvatarResponse, max: number): Promise<Uint8Array | null> {
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for await (const chunk of res.body) {
      total += chunk.byteLength
      if (total > max) {
        res.destroy()
        return null
      }
      chunks.push(chunk)
    }
  } catch {
    res.destroy()
    return null
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

export interface RemoteAvatarDeps {
  transport?: AvatarTransport
  lookupHost?: AvatarHostLookup
}

async function pinnedAddress(url: URL, lookupHost: AvatarHostLookup): Promise<{ address: string; family: 4 | 6 } | null> {
  const literal = publicAddressFamily(url.hostname)
  if (literal) return { address: url.hostname, family: literal }
  if (parseIpv4(url.hostname)) return null
  const addresses = await lookupHost(url.hostname)
  if (addresses.length === 0) return null
  // One non-public answer taints the name: refuse rather than pick a public one.
  const families = addresses.map(publicAddressFamily)
  if (families.some((family) => family === null)) return null
  return { address: addresses[0], family: families[0] as 4 | 6 }
}

export async function fetchRemoteAvatarDataUrl(
  raw: string,
  deps: RemoteAvatarDeps = {}
): Promise<string | null> {
  const transport = deps.transport ?? httpsAvatarTransport
  const lookupHost = deps.lookupHost ?? defaultHostLookup
  const signal = AbortSignal.timeout(REMOTE_AVATAR_TIMEOUT_MS)
  let url = remoteAvatarUrl(raw)
  try {
    for (let hop = 0; url && hop <= REMOTE_AVATAR_MAX_REDIRECTS; hop++) {
      const pinned = await pinnedAddress(url, lookupHost)
      if (!pinned || signal.aborted) return null
      const res = await transport({ url, ...pinned, signal })
      if (res.status >= 300 && res.status < 400) {
        const location = res.header('location')
        res.destroy()
        url = location ? remoteAvatarUrl(new URL(location, url).href) : null
        continue
      }
      if (res.status !== 200) {
        res.destroy()
        return null
      }
      const declared = Number(res.header('content-length') ?? '0')
      if (!Number.isFinite(declared) || declared > AVATAR_MAX_BYTES) {
        res.destroy()
        return null
      }
      const bytes = await readCappedBody(res, AVATAR_MAX_BYTES)
      if (!bytes || bytes.byteLength === 0) return null
      const mime = sniffAvatarMime(bytes)
      if (!mime) return null
      const dataUrl = `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`
      return dataUrl.length <= AVATAR_DATA_URL_MAX_LENGTH ? dataUrl : null
    }
  } catch {
    return null
  }
  return null
}
