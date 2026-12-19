import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { assert, test } from 'orca/testing'
import {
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
