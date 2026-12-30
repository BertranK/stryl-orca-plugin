import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { inflateSync } from 'node:zlib'
import { assert, test } from 'orca/testing'
import {
  AVATAR_DATA_URL_MAX_LENGTH,
  AVATAR_MAX_BYTES,
  BOT_JSON_MAX_BYTES,
  DEFAULT_ORCA_BOT_NAME,
  resolveLocalOrcaBotMeta,
  resolveWorkspaceDefaultAgent,
  sanitizeBotName,
  type BotMetaFsOps,
  type BotMetaHostLike
} from './orcaBotMeta'

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52
])

const WEBP_BYTES = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00,
  0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20
])

function makeHost(
  workspaces: Record<string, unknown>[],
  context: Record<string, unknown> | null = null
): BotMetaHostLike {
  return {
    async call(method: string) {
      if (method === 'workspace.readContext') return context
      if (method === 'workspace.list') return { workspaces, truncated: false }
      return null
    }
  } as BotMetaHostLike
}

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), 'stryl-bot-meta-'))
  try {
    await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('sanitizeBotName strips control chars, trims, truncates to 64 code points and falls back', () => {
  assert.equal(sanitizeBotName(null), DEFAULT_ORCA_BOT_NAME)
  assert.equal(sanitizeBotName('  \n\t\u0007  '), DEFAULT_ORCA_BOT_NAME)
  assert.equal(sanitizeBotName('  Stryl\u0000 매니저 \u001b '), 'Stryl 매니저')
  const seventy = '가'.repeat(70)
  assert.equal(Array.from(sanitizeBotName(seventy)).length, 64)
  const emojis = '🤖'.repeat(65)
  assert.equal(Array.from(sanitizeBotName(emojis)).length, 64)
})

test('resolveLocalOrcaBotMeta prefers preferredWorkspaceId, reads local bot.json and mascot WebP', async () => {
  await withTempDir(async (root) => {
    const botDir = path.join(root, 'bot-a')
    const focusedDir = path.join(root, 'bot-focused')
    const assetsDir = path.join(root, 'app', 'out', 'renderer', 'assets')
    const hostScript = path.join(root, 'app', 'out', 'main', 'plugin-host-entry.js')
    await mkdir(botDir, { recursive: true })
    await mkdir(focusedDir, { recursive: true })
    await mkdir(assetsDir, { recursive: true })
    await mkdir(path.dirname(hostScript), { recursive: true })

    await writeFile(
      path.join(botDir, 'bot.json'),
      JSON.stringify({ name: '  Stryl\u0007 Assistant ', agent: 'antigravity', avatar: 'mascot:L2' }),
      'utf8'
    )
    await writeFile(
      path.join(focusedDir, 'bot.json'),
      JSON.stringify({ name: 'Focused Bot', agent: 'codex', avatar: null }),
      'utf8'
    )
    // -rim- and -cut- variants must be ignored in favor of the base L2 asset.
    await writeFile(path.join(assetsDir, 'L2-rim-1111.webp'), Buffer.from('not-used'))
    await writeFile(path.join(assetsDir, 'L2-cut-2222.webp'), Buffer.from('not-used'))
    await writeFile(path.join(assetsDir, 'L2-abc123.webp'), WEBP_BYTES)

    const host = makeHost(
      [
        { id: 'ws-pref', kind: 'folder', name: 'bot-a', path: botDir, hostId: null },
        { id: 'ws-focus', kind: 'folder', name: 'bot-focused', path: focusedDir, hostId: 'local' }
      ],
      { workspaceId: 'ws-focus', branch: 'main', displayName: 'focused', terminals: [] }
    )

    const preferred = await resolveLocalOrcaBotMeta({
      host,
      preferredWorkspaceId: 'ws-pref',
      pluginHostScriptPath: hostScript
    })
    assert.deepEqual(preferred, {
      name: 'Stryl Assistant',
      agent: 'antigravity',
      avatarDataUrl: `data:image/webp;base64,${WEBP_BYTES.toString('base64')}`,
      source: 'bot.json'
    })

    const focused = await resolveLocalOrcaBotMeta({
      host,
      preferredWorkspaceId: '',
      pluginHostScriptPath: hostScript
    })
    assert.deepEqual(focused, {
      name: 'Focused Bot',
      agent: 'codex',
      avatarDataUrl: null,
      source: 'bot.json'
    })
  })
})

test('resolveLocalOrcaBotMeta validates upload PNG magic bytes and size caps', async () => {
  await withTempDir(async (root) => {
    const botDir = path.join(root, 'bot-upload')
    await mkdir(botDir, { recursive: true })
    await writeFile(
      path.join(botDir, 'bot.json'),
      JSON.stringify({ name: 'Custom PNG', agent: 'unknown-agent', avatar: 'upload:v1' }),
      'utf8'
    )
    await writeFile(path.join(botDir, 'avatar.png'), PNG_BYTES)

    const host = makeHost([{ id: 'ws-1', kind: 'folder', name: 'up', path: botDir, hostId: 'local' }], {
      workspaceId: 'ws-1'
    })

    const good = await resolveLocalOrcaBotMeta({ host })
    assert.equal(good.name, 'Custom PNG')
    assert.equal(good.agent, null)
    assert.equal(good.avatarDataUrl, `data:image/png;base64,${PNG_BYTES.toString('base64')}`)

    // Reject non-PNG masquerading as avatar.png.
    await writeFile(path.join(botDir, 'avatar.png'), Buffer.from('<svg></svg>', 'utf8'))
    const badMagic = await resolveLocalOrcaBotMeta({ host })
    assert.equal(badMagic.avatarDataUrl, null)

    // Reject oversized avatar.png (> 160 KiB).
    const oversized = Buffer.concat([PNG_BYTES, Buffer.from(new Uint8Array(AVATAR_MAX_BYTES))])
    await writeFile(path.join(botDir, 'avatar.png'), oversized)
    const tooBig = await resolveLocalOrcaBotMeta({ host })
    assert.equal(tooBig.avatarDataUrl, null)
  })
})

test('resolveLocalOrcaBotMeta blocks remote hosts, mascot path traversal, oversized bot.json and symlinks', async () => {
  await withTempDir(async (root) => {
    const botDir = path.join(root, 'bot-sec')
    const assetsDir = path.join(root, 'app', 'out', 'renderer', 'assets')
    const hostScript = path.join(root, 'app', 'out', 'main', 'plugin-host-entry.js')
    await mkdir(botDir, { recursive: true })
    await mkdir(assetsDir, { recursive: true })
    await mkdir(path.dirname(hostScript), { recursive: true })
    await writeFile(path.join(assetsDir, 'A1-hash.webp'), WEBP_BYTES)
    await writeFile(path.join(botDir, 'bot.json'), JSON.stringify({ name: 'Remote Secret', agent: 'codex' }), 'utf8')

    // Non-local hostId must never be read from disk.
    const remoteHost = makeHost([{ id: 'ws-ssh', kind: 'folder', name: 'ssh', path: botDir, hostId: 'ssh:box' }], {
      workspaceId: 'ws-ssh'
    })
    assert.deepEqual(await resolveLocalOrcaBotMeta({ host: remoteHost }), {
      name: DEFAULT_ORCA_BOT_NAME,
      agent: null,
      avatarDataUrl: null,
      source: 'fallback'
    })

    // Traversal mascot id must be rejected.
    await writeFile(
      path.join(botDir, 'bot.json'),
      JSON.stringify({ name: 'Traversal Bot', avatar: 'mascot:../A1' }),
      'utf8'
    )
    const localHost = makeHost([{ id: 'ws-local', kind: 'folder', name: 'loc', path: botDir, hostId: null }], {
      workspaceId: 'ws-local'
    })
    const traversal = await resolveLocalOrcaBotMeta({ host: localHost, pluginHostScriptPath: hostScript })
    assert.equal(traversal.name, 'Traversal Bot')
    assert.equal(traversal.avatarDataUrl, null)

    // Oversized bot.json falls back cleanly.
    await writeFile(path.join(botDir, 'bot.json'), ' '.repeat(BOT_JSON_MAX_BYTES + 1), 'utf8')
    const hugeJson = await resolveLocalOrcaBotMeta({ host: localHost })
    assert.equal(hugeJson.source, 'fallback')
    assert.equal(hugeJson.name, DEFAULT_ORCA_BOT_NAME)

    // Symlink bot.json or avatar.png must be rejected via lstat.
    const symlinkFs: BotMetaFsOps = {
      async lstat() {
        return { size: 64, isFile: () => false, isSymbolicLink: () => true }
      },
      async readFile() {
        throw new Error('must not read symlinks')
      },
      async readdir() {
        return []
      }
    }
    const symResult = await resolveLocalOrcaBotMeta({ host: localHost, fsOps: symlinkFs })
    assert.equal(symResult.source, 'fallback')
  })
})

test('resolveWorkspaceDefaultAgent prefers host defaultAgent, then local bot.json agent, then claude fallback', async () => {
  await withTempDir(async (root) => {
    const botDir = path.join(root, 'bot-agent')
    await mkdir(botDir, { recursive: true })
    await writeFile(path.join(botDir, 'bot.json'), JSON.stringify({ name: 'Bot', agent: 'antigravity' }), 'utf8')

    // Host context defaultAgent wins first.
    const fromContext = await resolveWorkspaceDefaultAgent({
      host: makeHost([{ id: 'ws-1', path: botDir, hostId: null, defaultAgent: 'gemini' }]),
      workspaceId: 'ws-1',
      context: { workspaceId: 'ws-1', defaultAgent: 'codex' }
    })
    assert.equal(fromContext, 'codex')

    // Workspace list entry defaultAgent wins over bot.json.
    const fromList = await resolveWorkspaceDefaultAgent({
      host: makeHost([{ id: 'ws-1', path: botDir, hostId: null, defaultAgent: 'gemini' }]),
      workspaceId: 'ws-1'
    })
    assert.equal(fromList, 'gemini')

    // Otherwise reads local bot.json agent.
    const fromBotJson = await resolveWorkspaceDefaultAgent({
      host: makeHost([{ id: 'ws-1', path: botDir, hostId: null }]),
      workspaceId: 'ws-1'
    })
    assert.equal(fromBotJson, 'antigravity')

    // Remote or missing bot.json falls back to claude.
    const fromRemote = await resolveWorkspaceDefaultAgent({
      host: makeHost([{ id: 'ws-1', path: botDir, hostId: 'ssh:dev' }]),
      workspaceId: 'ws-1'
    })
    assert.equal(fromRemote, 'claude')
  })
})

test('resolveLocalOrcaBotMeta imports an external https avatar from bot.json as a data URL', async () => {
  await withTempDir(async (root) => {
    const botDir = path.join(root, 'bot-xi')
    await mkdir(botDir, { recursive: true })
    await writeFile(
      path.join(botDir, 'bot.json'),
      JSON.stringify({ name: 'Xi', avatar: 'https://images.example.com/xi.png' }),
      'utf8'
    )
    const host = makeHost([{ id: 'ws-xi', path: botDir, hostId: 'local' }], { workspaceId: 'ws-xi' })
    const seen: string[] = []
    const meta = await resolveLocalOrcaBotMeta({
      host,
      lookupHost: async () => ['93.184.216.34'],
      avatarTransport: async (req) => {
        seen.push(`${req.url.href}@${req.address}`)
        return {
          status: 200,
          header: () => null,
          body: (async function* () {
            yield PNG_BYTES
          })(),
          destroy() {}
        }
      }
    })
    assert.equal(meta.name, 'Xi')
    assert.equal(meta.avatarDataUrl, `data:image/png;base64,${PNG_BYTES.toString('base64')}`)
    assert.deepEqual(seen, ['https://images.example.com/xi.png@93.184.216.34'])
  })
})

class TestBitWriter {
  private readonly bytes: number[] = []
  private buf = 0
  private bits = 0

  writeBits(value: number, n: number): void {
    let v = value >>> 0
    for (let i = 0; i < n; i++) {
      this.buf |= (v & 1) << this.bits
      this.bits++
      v >>>= 1
      if (this.bits === 8) {
        this.bytes.push(this.buf)
        this.buf = 0
        this.bits = 0
      }
    }
  }

  finish(): Uint8Array {
    if (this.bits > 0) this.bytes.push(this.buf)
    return Uint8Array.from(this.bytes)
  }
}

function writeTestPrefixCode(bw: TestBitWriter, vals: readonly number[]): (v: number) => void {
  const uniq = Array.from(new Set(vals)).sort((a, b) => a - b)
  if (uniq.length === 1) {
    bw.writeBits(1, 1)
    bw.writeBits(0, 1)
    bw.writeBits(1, 1)
    bw.writeBits(uniq[0], 8)
    return () => {}
  }
  assert.equal(uniq.length, 2, 'synthetic test encoder expects 1 or 2 values per channel')
  bw.writeBits(1, 1)
  bw.writeBits(1, 1)
  bw.writeBits(1, 1)
  bw.writeBits(uniq[0], 8)
  bw.writeBits(uniq[1], 8)
  return (v: number) => bw.writeBits(v === uniq[0] ? 0 : 1, 1)
}

function makeSyntheticVp8lWebp(
  width: number,
  height: number,
  pixelFn: (x: number, y: number) => readonly [number, number, number, number],
  minByteLength = 0
): Buffer {
  const count = width * height
  const gs = new Array<number>(count)
  const rs = new Array<number>(count)
  const bs = new Array<number>(count)
  const as = new Array<number>(count)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x
      const [r, g, b, a] = pixelFn(x, y)
      rs[i] = r
      gs[i] = g
      bs[i] = b
      as[i] = a
    }
  }
  const bw = new TestBitWriter()
  bw.writeBits(0x2f, 8)
  bw.writeBits(width - 1, 14)
  bw.writeBits(height - 1, 14)
  bw.writeBits(1, 1)
  bw.writeBits(0, 3)
  bw.writeBits(0, 1) // no transforms
  bw.writeBits(0, 1) // no color cache
  bw.writeBits(0, 1) // no meta prefix codes
  const encG = writeTestPrefixCode(bw, gs)
  const encR = writeTestPrefixCode(bw, rs)
  const encB = writeTestPrefixCode(bw, bs)
  const encA = writeTestPrefixCode(bw, as)
  writeTestPrefixCode(bw, [0])
  for (let i = 0; i < count; i++) {
    encG(gs[i])
    encR(rs[i])
    encB(bs[i])
    encA(as[i])
  }
  const vp8l = bw.finish()
  const vp8lPad = vp8l.byteLength & 1
  const chunk = Buffer.alloc(8 + vp8l.byteLength + vp8lPad)
  chunk.set([0x56, 0x50, 0x38, 0x4c], 0) // 'VP8L'
  chunk[4] = vp8l.byteLength & 0xff
  chunk[5] = (vp8l.byteLength >>> 8) & 0xff
  chunk[6] = (vp8l.byteLength >>> 16) & 0xff
  chunk[7] = (vp8l.byteLength >>> 24) & 0xff
  chunk.set(vp8l, 8)
  const extraPad = Math.max(0, minByteLength - (12 + chunk.byteLength))
  const padChunk =
    extraPad >= 8
      ? (() => {
          const bodyLen = (extraPad - 8) & ~1
          const p = Buffer.alloc(8 + bodyLen)
          p.set([0x4a, 0x55, 0x4e, 0x4b], 0) // 'JUNK'
          p[4] = bodyLen & 0xff
          p[5] = (bodyLen >>> 8) & 0xff
          p[6] = (bodyLen >>> 16) & 0xff
          p[7] = (bodyLen >>> 24) & 0xff
          return p
        })()
      : Buffer.alloc(0)
  const riffBodyLen = 4 + chunk.byteLength + padChunk.byteLength
  const header = Buffer.alloc(12)
  header.set([0x52, 0x49, 0x46, 0x46], 0) // 'RIFF'
  header[4] = riffBodyLen & 0xff
  header[5] = (riffBodyLen >>> 8) & 0xff
  header[6] = (riffBodyLen >>> 16) & 0xff
  header[7] = (riffBodyLen >>> 24) & 0xff
  header.set([0x57, 0x45, 0x42, 0x50], 8) // 'WEBP'
  return Buffer.concat([header, chunk, padChunk])
}

function decodeTestPngRgb(dataUrl: string): { width: number; height: number; rgb: Uint8Array } {
  const prefix = 'data:image/png;base64,'
  assert.ok(dataUrl.startsWith(prefix), 'expected PNG data URL')
  assert.ok(dataUrl.length <= AVATAR_DATA_URL_MAX_LENGTH)
  const buf = Buffer.from(dataUrl.slice(prefix.length), 'base64')
  assert.ok(buf.byteLength <= AVATAR_MAX_BYTES)
  assert.deepEqual(Array.from(buf.subarray(0, 8)), [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

  let pos = 8
  let width = 0
  let height = 0
  const idatParts: Buffer[] = []
  while (pos + 8 <= buf.byteLength) {
    const len =
      ((buf[pos] << 24) | (buf[pos + 1] << 16) | (buf[pos + 2] << 8) | buf[pos + 3]) >>> 0
    const type = Buffer.from(buf.subarray(pos + 4, pos + 8)).toString('ascii')
    const data = buf.subarray(pos + 8, pos + 8 + len)
    if (type === 'IHDR') {
      width = ((data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3]) >>> 0
      height = ((data[4] << 24) | (data[5] << 16) | (data[6] << 8) | data[7]) >>> 0
      assert.equal(data[8], 8)
      assert.equal(data[9], 2)
    } else if (type === 'IDAT') {
      idatParts.push(data)
    } else if (type === 'IEND') {
      break
    }
    pos += 12 + len
  }

  const raw = inflateSync(Buffer.concat(idatParts))
  const rowBytes = width * 3
  const stride = rowBytes + 1
  const rgb = new Uint8Array(rowBytes * height)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * stride]
    const rowOff = y * rowBytes
    const prevOff = (y - 1) * rowBytes
    for (let i = 0; i < rowBytes; i++) {
      const x = raw[y * stride + 1 + i]
      const a = i >= 3 ? rgb[rowOff + i - 3] : 0
      const b = y > 0 ? rgb[prevOff + i] : 0
      const c = y > 0 && i >= 3 ? rgb[prevOff + i - 3] : 0
      let pred = 0
      if (filter === 1) pred = a
      else if (filter === 2) pred = b
      else if (filter === 3) pred = (a + b) >>> 1
      else if (filter === 4) {
        const p = a + b - c
        const pa = Math.abs(p - a)
        const pb = Math.abs(p - b)
        const pc = Math.abs(p - c)
        pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c
      }
      rgb[rowOff + i] = (x + pred) & 0xff
    }
  }
  return { width, height, rgb }
}

function pixelAt(
  img: { width: number; rgb: Uint8Array },
  x: number,
  y: number
): [number, number, number] {
  const off = (y * img.width + x) * 3
  return [img.rgb[off], img.rgb[off + 1], img.rgb[off + 2]]
}

test('resolveLocalOrcaBotMeta composites mascot color, dark-tile rim, and outfit at scaled coordinates', async () => {
  await withTempDir(async (root) => {
    const botDir = path.join(root, 'bot-outfit')
    const assetsDir = path.join(root, 'app', 'out', 'renderer', 'assets')
    const hostScript = path.join(root, 'app', 'out', 'main', 'plugin-host-entry.js')
    await mkdir(botDir, { recursive: true })
    await mkdir(assetsDir, { recursive: true })
    await mkdir(path.dirname(hostScript), { recursive: true })

    await writeFile(
      path.join(botDir, 'bot.json'),
      JSON.stringify({
        name: 'Officer Bot',
        agent: 'codex',
        avatar: 'mascot:O1',
        avatarColor: '#102030',
        avatarOutfit: 'security'
      }),
      'utf8'
    )
    // Base mascot: center square [4..12, 4..12] is green (0, 200, 80).
    await writeFile(
      path.join(assetsDir, 'O1-base123.webp'),
      makeSyntheticVp8lWebp(16, 16, (x, y) =>
        x >= 4 && x < 12 && y >= 4 && y < 12 ? [0, 200, 80, 255] : [0, 0, 0, 0]
      )
    )
    // Rim layer (dark tile): left vertical strip [2..4, 4..12] is white (255, 255, 255).
    await writeFile(
      path.join(assetsDir, 'O1-rim-456.webp'),
      makeSyntheticVp8lWebp(16, 16, (x, y) =>
        x >= 2 && x < 4 && y >= 4 && y < 12 ? [255, 255, 255, 255] : [0, 0, 0, 0]
      )
    )
    // Small outfit manifest with `at` on 128x128 tile grid: top band [32, 0, 64, 32].
    await writeFile(
      path.join(assetsDir, 'security-sm.json'),
      JSON.stringify({ sheet: [8, 8], layers: { O1: { rect: [0, 0, 8, 8], at: [32, 0, 64, 32] } } }),
      'utf8'
    )
    await writeFile(
      path.join(assetsDir, 'security-sm.webp'),
      makeSyntheticVp8lWebp(8, 8, () => [220, 40, 60, 255])
    )

    const host = makeHost([{ id: 'ws-1', path: botDir, hostId: 'local' }], { workspaceId: 'ws-1' })
    const meta = await resolveLocalOrcaBotMeta({ host, pluginHostScriptPath: hostScript })
    assert.ok(meta.avatarDataUrl !== null)
    const img = decodeTestPngRgb(meta.avatarDataUrl!)
    assert.equal(img.width, 512)
    assert.equal(img.height, 512)
    // Corner background equals dark avatarColor #102030.
    assert.deepEqual(pixelAt(img, 16, 16), [0x10, 0x20, 0x30])
    // Rim strip x in [64..128), y in [128..384) renders white.
    assert.deepEqual(pixelAt(img, 96, 256), [255, 255, 255])
    // Base mascot center x=256, y=256 renders green.
    assert.deepEqual(pixelAt(img, 256, 256), [0, 200, 80])
    // Scaled outfit rect: x in [128..384), y in [0..128) renders crimson.
    assert.deepEqual(pixelAt(img, 256, 64), [220, 40, 60])
  })
})

test('resolveLocalOrcaBotMeta replaces base mascot with faceRect when outfit manifest specifies it', async () => {
  await withTempDir(async (root) => {
    const botDir = path.join(root, 'bot-face')
    const assetsDir = path.join(root, 'app', 'out', 'renderer', 'assets')
    const hostScript = path.join(root, 'app', 'out', 'main', 'plugin-host-entry.js')
    await mkdir(botDir, { recursive: true })
    await mkdir(assetsDir, { recursive: true })
    await mkdir(path.dirname(hostScript), { recursive: true })

    await writeFile(
      path.join(botDir, 'bot.json'),
      JSON.stringify({
        name: 'Reviewer',
        agent: 'claude',
        avatar: 'mascot:A1',
        avatarColor: '#ffffff',
        avatarOutfit: 'reviewer'
      }),
      'utf8'
    )
    // Base mascot is pure red, but must be replaced by faceRect (blue).
    await writeFile(
      path.join(assetsDir, 'A1-base.webp'),
      makeSyntheticVp8lWebp(8, 8, () => [255, 0, 0, 255])
    )
    await writeFile(
      path.join(assetsDir, 'reviewer-sm.json'),
      JSON.stringify({
        sheet: [16, 8],
        layers: {
          A1: { rect: [8, 0, 8, 8], faceRect: [0, 0, 8, 8], at: [0, 0, 128, 32] }
        }
      }),
      'utf8'
    )
    // Left half [0..8) = faceRect (blue), right half [8..16) = outfit overlay (yellow).
    await writeFile(
      path.join(assetsDir, 'reviewer-sm.webp'),
      makeSyntheticVp8lWebp(16, 8, (x) => (x < 8 ? [20, 80, 240, 255] : [250, 210, 0, 255]))
    )

    const host = makeHost([{ id: 'ws-f', path: botDir, hostId: 'local' }], { workspaceId: 'ws-f' })
    const meta = await resolveLocalOrcaBotMeta({ host, pluginHostScriptPath: hostScript })
    const img = decodeTestPngRgb(meta.avatarDataUrl!)
    // Top band overwritten by yellow outfit rect.
    assert.deepEqual(pixelAt(img, 256, 64), [250, 210, 0])
    // Center shows blue faceRect, never red base mascot.
    assert.deepEqual(pixelAt(img, 256, 256), [20, 80, 240])
  })
})

test('resolveLocalOrcaBotMeta prefers large outfit sheet (> 160 KiB) and falls back to small sheet', async () => {
  await withTempDir(async (root) => {
    const botDir = path.join(root, 'bot-sheets')
    const assetsDir = path.join(root, 'app', 'out', 'renderer', 'assets')
    const hostScript = path.join(root, 'app', 'out', 'main', 'plugin-host-entry.js')
    await mkdir(botDir, { recursive: true })
    await mkdir(assetsDir, { recursive: true })
    await mkdir(path.dirname(hostScript), { recursive: true })

    await writeFile(
      path.join(botDir, 'bot.json'),
      JSON.stringify({
        name: 'Scientist',
        agent: 'codex',
        avatar: 'mascot:B1',
        avatarColor: '#eeeeee',
        avatarOutfit: 'scientist'
      }),
      'utf8'
    )
    await writeFile(
      path.join(assetsDir, 'B1-base.webp'),
      makeSyntheticVp8lWebp(8, 8, () => [0, 0, 0, 0])
    )
    await writeFile(
      path.join(assetsDir, 'scientist-sm.json'),
      JSON.stringify({ sheet: [8, 8], layers: { B1: { rect: [0, 0, 8, 8], at: [0, 0, 128, 128] } } }),
      'utf8'
    )
    await writeFile(
      path.join(assetsDir, 'scientist-sm.webp'),
      makeSyntheticVp8lWebp(8, 8, () => [10, 160, 40, 255])
    )
    await writeFile(
      path.join(assetsDir, 'scientist-lg.json'),
      JSON.stringify({ sheet: [16, 16], layers: { B1: { rect: [0, 0, 16, 16] } } }),
      'utf8'
    )
    // Large sheet exceeds AVATAR_MAX_BYTES (160 KiB) using a legal RIFF JUNK chunk.
    const lgPath = path.join(assetsDir, 'scientist-lg.webp')
    await writeFile(
      lgPath,
      makeSyntheticVp8lWebp(16, 16, () => [90, 40, 210, 255], AVATAR_MAX_BYTES + 4096)
    )

    const host = makeHost([{ id: 'ws-s', path: botDir, hostId: 'local' }], { workspaceId: 'ws-s' })
    const withLarge = await resolveLocalOrcaBotMeta({ host, pluginHostScriptPath: hostScript })
    const lgImg = decodeTestPngRgb(withLarge.avatarDataUrl!)
    assert.deepEqual(pixelAt(lgImg, 256, 256), [90, 40, 210])

    // Removing the large WebP falls back cleanly to the small sheet.
    await rm(lgPath)
    const withSmall = await resolveLocalOrcaBotMeta({ host, pluginHostScriptPath: hostScript })
    const smImg = decodeTestPngRgb(withSmall.avatarDataUrl!)
    assert.deepEqual(pixelAt(smImg, 256, 256), [10, 160, 40])
  })
})

test('resolveLocalOrcaBotMeta ignores mascot color/outfit for custom upload and https avatars', async () => {
  await withTempDir(async (root) => {
    const uploadDir = path.join(root, 'bot-upload-outfit')
    const httpsDir = path.join(root, 'bot-https-outfit')
    await mkdir(uploadDir, { recursive: true })
    await mkdir(httpsDir, { recursive: true })

    await writeFile(
      path.join(uploadDir, 'bot.json'),
      JSON.stringify({
        name: 'Custom',
        avatar: 'upload:v2',
        avatarColor: '#112233',
        avatarOutfit: 'security'
      }),
      'utf8'
    )
    await writeFile(path.join(uploadDir, 'avatar.png'), PNG_BYTES)

    await writeFile(
      path.join(httpsDir, 'bot.json'),
      JSON.stringify({
        name: 'RemoteImg',
        avatar: 'https://images.example.com/custom.png',
        avatarColor: '#112233',
        avatarOutfit: 'security'
      }),
      'utf8'
    )

    const uploadHost = makeHost([{ id: 'ws-u', path: uploadDir, hostId: 'local' }], { workspaceId: 'ws-u' })
    const uploadMeta = await resolveLocalOrcaBotMeta({ host: uploadHost })
    assert.equal(uploadMeta.avatarDataUrl, `data:image/png;base64,${PNG_BYTES.toString('base64')}`)

    const httpsHost = makeHost([{ id: 'ws-h', path: httpsDir, hostId: 'local' }], { workspaceId: 'ws-h' })
    const httpsMeta = await resolveLocalOrcaBotMeta({
      host: httpsHost,
      lookupHost: async () => ['93.184.216.34'],
      avatarTransport: async () => ({
        status: 200,
        header: () => null,
        body: (async function* () {
          yield PNG_BYTES
        })(),
        destroy() {}
      })
    })
    assert.equal(httpsMeta.avatarDataUrl, `data:image/png;base64,${PNG_BYTES.toString('base64')}`)
  })
})

test('resolveLocalOrcaBotMeta safely ignores unknown, traversal, malformed, and symlinked outfit assets', async () => {
  await withTempDir(async (root) => {
    const botDir = path.join(root, 'bot-fallback')
    const assetsDir = path.join(root, 'app', 'out', 'renderer', 'assets')
    const hostScript = path.join(root, 'app', 'out', 'main', 'plugin-host-entry.js')
    await mkdir(botDir, { recursive: true })
    await mkdir(assetsDir, { recursive: true })
    await mkdir(path.dirname(hostScript), { recursive: true })

    const baseWebp = makeSyntheticVp8lWebp(8, 8, () => [30, 140, 200, 255])
    const expectedRaw = `data:image/webp;base64,${baseWebp.toString('base64')}`
    await writeFile(path.join(assetsDir, 'C2-base.webp'), baseWebp)
    await writeFile(path.join(assetsDir, 'broken-1.json'), '{not-json', 'utf8')
    await writeFile(
      path.join(assetsDir, 'broken-1.webp'),
      makeSyntheticVp8lWebp(8, 8, () => [255, 0, 0, 255])
    )
    const host = makeHost([{ id: 'ws-x', path: botDir, hostId: 'local' }], { workspaceId: 'ws-x' })

    for (const outfit of ['space-helmet', '../evil', 'a/b', 'Upper', 'broken']) {
      await writeFile(
        path.join(botDir, 'bot.json'),
        JSON.stringify({ name: 'Plain Mascot', avatar: 'mascot:C2', avatarOutfit: outfit }),
        'utf8'
      )
      const meta = await resolveLocalOrcaBotMeta({ host, pluginHostScriptPath: hostScript })
      assert.equal(meta.avatarDataUrl, expectedRaw, `expected raw base WebP fallback for outfit=${outfit}`)
    }

    // Symlinked outfit manifest/sheet must be rejected via lstat and fall back cleanly.
    const realJson = path.join(root, 'real-sym.json')
    const realWebp = path.join(root, 'real-sym.webp')
    await writeFile(
      realJson,
      JSON.stringify({ sheet: [8, 8], layers: { C2: { rect: [0, 0, 8, 8], at: [0, 0, 128, 128] } } }),
      'utf8'
    )
    await writeFile(realWebp, makeSyntheticVp8lWebp(8, 8, () => [255, 0, 0, 255]))
    let symlinkCreated = false
    try {
      await symlink(realJson, path.join(assetsDir, 'symfit-1.json'))
      await symlink(realWebp, path.join(assetsDir, 'symfit-1.webp'))
      symlinkCreated = true
    } catch {
      // Fall back to fsOps mock on Windows environments without symlink privileges.
    }
    await writeFile(
      path.join(botDir, 'bot.json'),
      JSON.stringify({ name: 'Sym Mascot', avatar: 'mascot:C2', avatarOutfit: 'symfit' }),
      'utf8'
    )
    if (symlinkCreated) {
      const meta = await resolveLocalOrcaBotMeta({ host, pluginHostScriptPath: hostScript })
      assert.equal(meta.avatarDataUrl, expectedRaw)
    } else {
      const { lstat, readdir, readFile } = await import('node:fs/promises')
      await writeFile(
        path.join(assetsDir, 'symfit-1.json'),
        JSON.stringify({ sheet: [8, 8], layers: { C2: { rect: [0, 0, 8, 8], at: [0, 0, 128, 128] } } }),
        'utf8'
      )
      await writeFile(
        path.join(assetsDir, 'symfit-1.webp'),
        makeSyntheticVp8lWebp(8, 8, () => [255, 0, 0, 255])
      )
      const fsOps: BotMetaFsOps = {
        async lstat(p) {
          if (p.includes('symfit-1.')) {
            return { size: 64, isFile: () => false, isSymbolicLink: () => true }
          }
          return lstat(p)
        },
        readFile: (p) => readFile(p),
        readdir: (p) => readdir(p)
      }
      const meta = await resolveLocalOrcaBotMeta({ host, pluginHostScriptPath: hostScript, fsOps })
      assert.equal(meta.avatarDataUrl, expectedRaw)
    }
  })
})

test('resolveLocalOrcaBotMeta resolves selected Orca bot by id/name across workspace.list and localBotsDir without falling back to focused bot', async () => {
  await withTempDir(async (root) => {
    const focusedDir = path.join(root, 'focused')
    const botsRoot = path.join(root, 'bots')
    const nameMatchDir = path.join(botsRoot, 'bot-name')
    const idMatchDir = path.join(botsRoot, 'bot-id')
    const wsMatchDir = path.join(root, 'ws-bot')
    await mkdir(focusedDir, { recursive: true })
    await mkdir(nameMatchDir, { recursive: true })
    await mkdir(idMatchDir, { recursive: true })
    await mkdir(wsMatchDir, { recursive: true })

    const wsPng = Buffer.concat([PNG_BYTES, Buffer.from([1])])
    const namePng = Buffer.concat([PNG_BYTES, Buffer.from([2])])
    const idPng = Buffer.concat([PNG_BYTES, Buffer.from([3])])

    await writeFile(path.join(focusedDir, 'bot.json'), JSON.stringify({ name: 'Unrelated Focused', avatar: 'upload:1' }), 'utf8')
    await writeFile(path.join(focusedDir, 'avatar.png'), PNG_BYTES)

    await writeFile(path.join(nameMatchDir, 'bot.json'), JSON.stringify({ id: 'other-id', name: '테스트봇', agent: 'claude', avatar: 'upload:1' }), 'utf8')
    await writeFile(path.join(nameMatchDir, 'avatar.png'), namePng)

    await writeFile(path.join(idMatchDir, 'bot.json'), JSON.stringify({ id: 'target-id', name: '테스트봇', agent: 'codex', avatar: 'upload:1' }), 'utf8')
    await writeFile(path.join(idMatchDir, 'avatar.png'), idPng)

    await writeFile(path.join(wsMatchDir, 'bot.json'), JSON.stringify({ id: 'ws-bot-id', name: '샘플봇', agent: 'opencode', avatar: 'upload:1' }), 'utf8')
    await writeFile(path.join(wsMatchDir, 'avatar.png'), wsPng)

    const host = makeHost(
      [
        { id: 'ws-focused', path: focusedDir, hostId: 'local' },
        { id: 'ws-sijin', path: wsMatchDir, hostId: 'local' }
      ],
      { workspaceId: 'ws-focused' }
    )

    // Exact ID wins over earlier name match in localBotsDir.
    const byId = await resolveLocalOrcaBotMeta({
      host,
      preferredOrcaBotName: '테스트봇',
      preferredOrcaBotId: 'target-id',
      localBotsDir: botsRoot
    })
    assert.deepEqual(byId, {
      name: '테스트봇',
      agent: 'codex',
      avatarDataUrl: `data:image/png;base64,${idPng.toString('base64')}`,
      source: 'bot.json'
    })

    // workspace.list match resolves without touching localBotsDir.
    const byWs = await resolveLocalOrcaBotMeta({
      host,
      preferredOrcaBotName: '샘플봇',
      localBotsDir: null
    })
    assert.deepEqual(byWs, {
      name: '샘플봇',
      agent: 'opencode',
      avatarDataUrl: `data:image/png;base64,${wsPng.toString('base64')}`,
      source: 'bot.json'
    })

    // Unknown selected bot returns fallback with selected name and NEVER leaks unrelated focused bot avatar.
    const missing = await resolveLocalOrcaBotMeta({
      host,
      preferredOrcaBotName: 'Missing Bot',
      preferredOrcaBotId: 'no-such-id',
      localBotsDir: botsRoot
    })
    assert.deepEqual(missing, {
      name: 'Missing Bot',
      agent: null,
      avatarDataUrl: null,
      source: 'fallback'
    })

    // Symlinked localBotsDir or child dir is ignored safely.
    const symlinkFs: BotMetaFsOps = {
      async lstat(p) {
        if (p === botsRoot) {
          return { size: 0, isFile: () => false, isDirectory: () => false, isSymbolicLink: () => true }
        }
        return { size: 0, isFile: () => false, isDirectory: () => true, isSymbolicLink: () => false }
      },
      async readFile() {
        throw new Error('must not read under symlinked bots root')
      },
      async readdir() {
        throw new Error('must not enumerate symlinked bots root')
      }
    }
    const sym = await resolveLocalOrcaBotMeta({
      host,
      preferredOrcaBotName: '테스트봇',
      localBotsDir: botsRoot,
      fsOps: symlinkFs
    })
    assert.equal(sym.source, 'fallback')
    assert.equal(sym.name, '테스트봇')
    assert.equal(sym.avatarDataUrl, null)
  })
})
