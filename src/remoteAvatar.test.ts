import { connect, createServer } from 'node:net'
import { assert, test } from 'orca/testing'
import {
  AVATAR_MAX_BYTES,
  fetchRemoteAvatarDataUrl,
  parseIpv6,
  pinnedLookup,
  pinnedRequestOptions,
  publicAddressFamily,
  readCappedBody,
  remoteAvatarUrl,
  type AvatarRequest,
  type AvatarResponse,
  type AvatarTransport
} from './remoteAvatar'

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52
])

function bodyOf(...chunks: Uint8Array[]): AsyncIterable<Uint8Array> {
  return (async function* () {
    for (const chunk of chunks) yield chunk
  })()
}

interface Route {
  status: number
  body?: Uint8Array
  headers?: Record<string, string>
}

/** Answers by URL and records which address every request was pinned to. */
function fakeTransport(routes: Record<string, Route>) {
  const calls: AvatarRequest[] = []
  const destroyed: string[] = []
  const transport: AvatarTransport = async (req) => {
    calls.push(req)
    const route = routes[req.url.href] ?? { status: 404 }
    const headers = new Map(Object.entries(route.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]))
    return {
      status: route.status,
      header: (name) => headers.get(name.toLowerCase()) ?? null,
      body: bodyOf(...(route.body ? [route.body] : [])),
      destroy: () => destroyed.push(req.url.href)
    }
  }
  return { calls, destroyed, transport }
}

const DNS: Record<string, string[]> = {
  'images.example.com': ['93.184.216.34'],
  'cdn.example.com': ['2606:2800:220:1:248:1893:25c8:1946'],
  'a.example.com': ['93.184.216.35'],
  'rebind.example.com': ['93.184.216.34', '10.0.0.7'],
  'mapped.example.com': ['::ffff:127.0.0.1'],
  'nat64.example.com': ['64:ff9b::a9fe:a9fe'],
  'inner.example.com': ['169.254.169.254']
}
const lookupHost = async (host: string) => DNS[host] ?? []

test('address filter refuses every non-public IPv4 and IPv6 block', () => {
  for (const address of [
    '0.0.0.0', '10.1.2.3', '100.64.0.1', '100.127.255.255', '127.0.0.1', '169.254.169.254',
    '172.16.0.1', '172.31.255.255', '192.0.0.8', '192.0.2.1', '192.88.99.1', '192.168.1.1',
    '198.18.0.1', '198.19.255.1', '198.51.100.7', '203.0.113.9', '224.0.0.1', '240.0.0.1',
    '255.255.255.255', '168.63.129.16',
    '::', '::1', '::ffff:127.0.0.1', '::ffff:8.8.8.8', '::127.0.0.1', '64:ff9b::a9fe:a9fe',
    '64:ff9b:1::1', '100::1', '2001::1', '2001:0:4136:e378::1', '2001:db8::1', '2002:c0a8:101::1',
    '3fff::1', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'fec0::1', 'ff02::1', 'not-an-ip', '1.2.3', '1.2.3.256'
  ]) {
    assert.equal(publicAddressFamily(address), null, address)
  }
  for (const [address, family] of [
    ['8.8.8.8', 4], ['93.184.216.34', 4], ['168.63.129.17', 4], ['100.128.0.1', 4], ['172.32.0.1', 4], ['223.255.255.255', 4],
    ['2606:4700:4700::1111', 6], ['2001:4860:4860::8888', 6], ['2a00:1450:4001:80b::200e', 6]
  ] as const) {
    assert.equal(publicAddressFamily(address), family, address)
  }
  assert.deepEqual(parseIpv6('::ffff:1.2.3.4'), [0, 0, 0, 0, 0, 0xffff, 0x0102, 0x0304])
  assert.deepEqual(parseIpv6('2001:db8::'), [0x2001, 0x0db8, 0, 0, 0, 0, 0, 0])
  assert.equal(parseIpv6('1::2::3'), null)
  assert.equal(parseIpv6('fe80::1%eth0'), null)
})

test('avatar URLs must be plain https on a public host', () => {
  for (const raw of [
    'http://images.example.com/xi.png',
    'https://user:pw@images.example.com/xi.png',
    'https://images.example.com:8443/xi.png',
    'https://localhost/xi.png',
    'https://printer.local/xi.png',
    'https://127.0.0.1/xi.png',
    'https://0x7f.1/xi.png',
    'https://2130706433/xi.png',
    'https://10.0.0.5/xi.png',
    'https://169.254.169.254/latest',
    'https://168.63.129.16/machine',
    'https://[::1]/xi.png',
    'https://[2606:4700:4700::1111]/xi.png',
    'https://intranet/xi.png',
    'javascript:alert(1)'
  ]) {
    assert.equal(remoteAvatarUrl(raw), null, raw)
  }
  assert.ok(remoteAvatarUrl('https://images.example.com/xi.png'))
  assert.ok(remoteAvatarUrl('https://8.8.8.8/xi.png'))
})

test('every hop connects to the address it validated, redirects included', async () => {
  const { calls, transport } = fakeTransport({
    'https://images.example.com/xi.png': { status: 302, headers: { location: 'https://cdn.example.com/xi.png' } },
    'https://cdn.example.com/xi.png': { status: 200, body: PNG_BYTES }
  })
  const dataUrl = await fetchRemoteAvatarDataUrl('https://images.example.com/xi.png', { transport, lookupHost })
  assert.equal(dataUrl, `data:image/png;base64,${PNG_BYTES.toString('base64')}`)
  assert.deepEqual(
    calls.map((c) => [c.url.href, c.address, c.family]),
    [
      ['https://images.example.com/xi.png', '93.184.216.34', 4],
      ['https://cdn.example.com/xi.png', '2606:2800:220:1:248:1893:25c8:1946', 6]
    ]
  )
})

test('a name with any non-public answer is refused before connecting, on any hop', async () => {
  const { calls, transport } = fakeTransport({
    'https://images.example.com/to-inner': { status: 302, headers: { location: 'https://inner.example.com/x.png' } },
    'https://images.example.com/to-http': { status: 301, headers: { location: 'http://images.example.com/x.png' } },
    'https://images.example.com/to-ip': { status: 307, headers: { location: 'https://127.0.0.1/x.png' } }
  })
  for (const host of ['rebind', 'mapped', 'nat64', 'inner', 'unknown']) {
    assert.equal(await fetchRemoteAvatarDataUrl(`https://${host}.example.com/x.png`, { transport, lookupHost }), null, host)
  }
  assert.equal(calls.length, 0, 'no connection to a tainted name')
  for (const path of ['to-inner', 'to-http', 'to-ip']) {
    assert.equal(await fetchRemoteAvatarDataUrl(`https://images.example.com/${path}`, { transport, lookupHost }), null, path)
  }
  assert.deepEqual(
    calls.map((c) => c.url.hostname),
    ['images.example.com', 'images.example.com', 'images.example.com'],
    'redirect targets were never contacted'
  )
})

test('the real request pins DNS to the validated address and keeps TLS on the host name', () => {
  const req: AvatarRequest = {
    url: new URL('https://images.example.com/a/xi.png?v=2'),
    address: '93.184.216.34',
    family: 4,
    signal: new AbortController().signal
  }
  const options = pinnedRequestOptions(req)
  assert.equal(options.hostname, 'images.example.com')
  assert.equal(options.servername, 'images.example.com')
  assert.equal(options.port, 443)
  assert.equal(options.path, '/a/xi.png?v=2')
  assert.equal(options.agent, false, 'no pooled socket from an earlier, differently pinned request')
  const answers: unknown[] = []
  options.lookup('images.example.com', { all: true }, (_err, address) => answers.push(address))
  options.lookup('images.example.com', { family: 0 } as { all?: boolean }, (_err, address, family) => answers.push([address, family]))
  options.lookup('images.example.com', 4, (_err, address, family) => answers.push([address, family]))
  assert.deepEqual(answers, [
    [{ address: '93.184.216.34', family: 4 }],
    ['93.184.216.34', 4],
    ['93.184.216.34', 4]
  ])
  const literal = pinnedRequestOptions({ ...req, url: new URL('https://8.8.8.8/x.png'), address: '8.8.8.8' })
  assert.equal('servername' in literal, false, 'no SNI for an IP literal')
})

test('Node connects through the pinned lookup, never through real DNS', async () => {
  const server = createServer((socket) => socket.end())
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  try {
    const remote = await new Promise<string>((resolve, reject) => {
      // `.invalid` never resolves in real DNS: connecting at all proves the pin was used.
      const socket = connect({ host: 'pinned.invalid', port, lookup: pinnedLookup('127.0.0.1', 4) })
      socket.on('connect', () => {
        resolve(socket.remoteAddress ?? '')
        socket.destroy()
      })
      socket.on('error', reject)
    })
    assert.equal(remote, '127.0.0.1')
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('the body cap stops reading and destroys the stream as soon as it is crossed', async () => {
  let pulled = 0
  let finished = false
  let destroyed = 0
  const chunk = new Uint8Array(64 * 1024)
  const res: AvatarResponse = {
    status: 200,
    header: () => null,
    body: (async function* () {
      try {
        for (;;) {
          pulled++
          yield chunk
        }
      } finally {
        finished = true
      }
    })(),
    destroy: () => {
      destroyed++
    }
  }
  assert.equal(await readCappedBody(res, AVATAR_MAX_BYTES), null)
  assert.equal(pulled, 3, '3 × 64 KiB crosses 160 KiB on the third chunk; nothing more is read')
  assert.equal(destroyed, 1)
  assert.equal(finished, true, 'the stream was closed, not left hanging')

  const broken: AvatarResponse = {
    status: 200,
    header: () => null,
    body: (async function* () {
      yield PNG_BYTES
      throw new Error('aborted')
    })(),
    destroy: () => {
      destroyed++
    }
  }
  assert.equal(await readCappedBody(broken, AVATAR_MAX_BYTES), null)
  assert.equal(destroyed, 2)

  const exact = await readCappedBody(
    { status: 200, header: () => null, body: bodyOf(PNG_BYTES, PNG_BYTES), destroy() {} },
    PNG_BYTES.byteLength * 2
  )
  assert.equal(exact?.byteLength, PNG_BYTES.byteLength * 2)
})

test('remote avatars: sniffed raster types only, size and status checked, losers destroyed', async () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
  const gif = Buffer.from('GIF89a\u0001\u0000', 'latin1')
  const { calls, destroyed, transport } = fakeTransport({
    'https://a.example.com/j': { status: 200, body: jpeg },
    'https://a.example.com/g': { status: 200, body: gif },
    'https://a.example.com/svg': { status: 200, body: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>') },
    'https://a.example.com/big': { status: 200, body: Buffer.concat([PNG_BYTES, Buffer.alloc(AVATAR_MAX_BYTES)]) },
    'https://a.example.com/declared-big': {
      status: 200,
      body: PNG_BYTES,
      headers: { 'content-length': String(AVATAR_MAX_BYTES + 1) }
    },
    'https://a.example.com/gone': { status: 404 }
  })
  const get = (url: string) => fetchRemoteAvatarDataUrl(url, { transport, lookupHost })
  assert.equal(await get('https://a.example.com/j'), `data:image/jpeg;base64,${jpeg.toString('base64')}`)
  assert.equal(await get('https://a.example.com/g'), `data:image/gif;base64,${gif.toString('base64')}`)
  assert.equal(await get('https://a.example.com/svg'), null)
  assert.equal(await get('https://a.example.com/big'), null)
  assert.equal(await get('https://a.example.com/declared-big'), null)
  assert.equal(await get('https://a.example.com/gone'), null)
  assert.equal(calls.length, 6)
  assert.deepEqual(destroyed, [
    'https://a.example.com/big',
    'https://a.example.com/declared-big',
    'https://a.example.com/gone'
  ])
})
