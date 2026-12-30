// Multi-bot connection management, migration, isolation, upsert, cleanup, and overlap tests.
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import {
  BOT_PROFILES_STORAGE_KEY,
  botTokenSecretKey,
  webhookUrlSecretKey,
  type PersistedBotProfilesStore
} from './botProfiles'
import {
  buildAvatarInitials,
  sanitizeAvatarUrl,
  toAutoForwardMode
} from './config'
import * as main from './main'
import type { Dependencies, SocketLike } from './main'
import {
  FEED_STORAGE_KEY,
  LAST_CONNECTED_IDENTITY_STORAGE_KEY,
  ORCA_BOT_STATE_STORAGE_KEY,
  TOKEN_SECRET_KEY,
  WEBHOOK_PROVISION_STORAGE_KEY,
  WEBHOOK_SECRET_KEY
} from './protocol'
import {
  buildWebhookProvisionMarker,
  computeTokenFingerprint,
  hashWebhookPrompt
} from './webhookProvisioner'

const CAPS = [
  'storage:own',
  'secrets:own',
  'settings:own',
  'notifications:show',
  'workspace:read',
  'agent:launch',
  'terminal:read',
  'agent:read'
]

const TOKEN_A = 'bot_alpha_token_0123456789'
const TOKEN_B = 'bot_beta_token_9876543210'
const TOKEN_C = 'bot_gamma_token_1112223334'
const SERVER_A = 'https://alpha.stryl.example.com'
const SERVER_B = 'https://beta.stryl.example.com'
const WEBHOOK_A = 'https://cloud.orca.example/hooks/wh_alpha_111111/secretalpha'
const WEBHOOK_B = 'https://cloud.orca.example/hooks/wh_beta_222222/secretbeta'

class FakeSocket implements SocketLike {
  readyState = 0
  sent: string[] = []
  closed: { code?: number; reason?: string } | null = null
  onopen: ((event: unknown) => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onerror: ((event: unknown) => void) | null = null
  onclose: ((event: { code: number; reason: string }) => void) | null = null
  constructor(readonly url: string, readonly headers: Record<string, string>) {}
  send(data: string): void {
    this.sent.push(data)
  }
  close(code?: number, reason?: string): void {
    this.closed = { code, reason }
  }
  open(): void {
    this.readyState = 1
    this.onopen?.({})
  }
  receive(msg: unknown): void {
    this.onmessage?.({ data: JSON.stringify(msg) })
  }
  serverClose(code: number, reason = ''): void {
    this.readyState = 3
    this.onclose?.({ code, reason })
  }
}

interface Harness {
  sockets: FakeSocket[]
  fetches: { url: string; init: Parameters<Dependencies['fetch']>[1] }[]
  timeouts: { fn: () => void; ms: number; cleared: boolean }[]
  intervals: { fn: () => void; ms: number; cleared: boolean }[]
  clock: { now: number }
  fetchHandler: (
    url: string,
    init: Parameters<Dependencies['fetch']>[1]
  ) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>
}

function install(extra: Partial<Dependencies> = {}): Harness {
  const h: Harness = {
    sockets: [],
    fetches: [],
    timeouts: [],
    intervals: [],
    clock: { now: 1_700_000_000_000 },
    fetchHandler: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, ts: '1700000000.000100' }) })
  }
  main.setDependencies({
    createSocket(url, headers) {
      const socket = new FakeSocket(url, headers)
      h.sockets.push(socket)
      return socket
    },
    async fetch(url, init) {
      h.fetches.push({ url, init })
      return h.fetchHandler(url, init)
    },
    setTimeout(fn, ms) {
      const t = { fn, ms, cleared: false }
      h.timeouts.push(t)
      return t
    },
    clearTimeout(handle) {
      if (handle) (handle as { cleared: boolean }).cleared = true
    },
    setInterval(fn, ms) {
      const t = { fn, ms, cleared: false }
      h.intervals.push(t)
      return t
    },
    clearInterval(handle) {
      if (handle) (handle as { cleared: boolean }).cleared = true
    },
    now: () => h.clock.now,
    random: () => 0.5,
    orcaBotCoalesceDebounceMs: 0,
    orcaBotPollSliceMs: 5,
    orcaBotRetryDelayMs: 5,
    localBotsDir: null,
    ...extra
  })
  return h
}

async function flush(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => globalThis.setTimeout(resolve, 0))
  }
}

function latestSocketFor(h: Harness, token: string): FakeSocket {
  const matches = h.sockets.filter((s) => s.headers.Authorization === `Bearer ${token}`)
  assert.ok(matches.length > 0, `expected socket for token ${token.slice(0, 12)}`)
  return matches[matches.length - 1]
}

function readyFrame(botUserId: string, workspaceId: string, displayName: string, workspaceName: string) {
  return {
    type: 'bot.ready',
    bot_user_id: botUserId,
    bot_display_name: displayName,
    workspace_id: workspaceId,
    workspace_name: workspaceName,
    heartbeat_interval_ms: 25_000
  }
}

function mentionEvent(overrides: Record<string, unknown> = {}) {
  return {
    type: 'bot.event',
    event_id: 'ev-1',
    event: 'mention',
    workspace_id: 'W1',
    channel_id: 'C1',
    message_id: 'M0123456789',
    ts: '1700000000.000100',
    thread_ts: null,
    sender_id: 'U_USER',
    sender_name: 'Ada',
    text: '@bot ping',
    created_at: '2026-12-29T00:00:00Z',
    ...overrides
  }
}

function extractBatchId(prompt: string): string {
  const match = /batch_id="([^"]+)"/.exec(prompt)
  return match?.[1] ?? ''
}

afterEach(async () => {
  await main.deactivate()
  main.setDependencies(null)
})

test('config multi-bot helpers normalize orca-agent alias, sanitize avatar URLs, and build initials', () => {
  assert.equal(toAutoForwardMode('orca-agent'), 'agent')
  assert.equal(toAutoForwardMode('orca-bot'), 'orca-bot')
  assert.equal(toAutoForwardMode('unknown'), 'orca-bot')

  assert.equal(sanitizeAvatarUrl('https://cdn.example.com/a.png'), 'https://cdn.example.com/a.png')
  assert.equal(sanitizeAvatarUrl('http://127.0.0.1:8080/a.png'), 'http://127.0.0.1:8080/a.png')
  assert.equal(sanitizeAvatarUrl('http://remote.example.com/a.png'), null)
  assert.equal(sanitizeAvatarUrl('https://user:pass@cdn.example.com/a.png'), null)
  assert.equal(sanitizeAvatarUrl('javascript:alert(1)'), null)
  assert.equal(sanitizeAvatarUrl('https://cdn.example.com/a.png#frag'), null)

  assert.equal(buildAvatarInitials('Studio Manager'), 'SM')
  assert.equal(buildAvatarInitials('Helper'), 'HE')
  assert.equal(buildAvatarInitials('알파봇'), '알파')
  assert.equal(buildAvatarInitials('   '), 'SB')
})

test('1) single-to-multi lossless auto-migration is idempotent and preserves token on write failure', async () => {
  const h = install()
  const host = mockHost({
    capabilities: CAPS,
    settings: {
      serverUrl: SERVER_A,
      autoConnect: true,
      notifyMentions: false,
      autoForwardMode: 'orca-bot',
      orcaBotName: 'Studio Manager',
      agentWorkspaceId: 'ws-main',
      agentKind: 'codex',
      autoForwardChannels: 'C1, C2'
    } as never,
    secrets: {
      [TOKEN_SECRET_KEY]: TOKEN_A,
      [WEBHOOK_SECRET_KEY]: WEBHOOK_A
    },
    storage: {
      [LAST_CONNECTED_IDENTITY_STORAGE_KEY]: {
        serverOrigin: SERVER_A,
        workspaceId: 'W1',
        botUserId: 'U_A',
        tokenFingerprint: computeTokenFingerprint(TOKEN_A)
      },
      [ORCA_BOT_STATE_STORAGE_KEY]: {
        version: 2,
        threadChats: {
          'studio manager\0W1:U_A:C1:channel': {
            botName: 'Studio Manager',
            workspaceId: 'W1',
            botUserId: 'U_A',
            threadKey: 'W1:U_A:C1:channel',
            chatId: 'chat-legacy-a',
            subject: 'Stryl [C1:channel]',
            updatedAt: 1_700_000_000_000
          }
        }
      },
      [FEED_STORAGE_KEY]: [
        {
          eventId: 'ev-legacy',
          event: 'mention',
          workspaceId: 'W1',
          channelId: 'C1',
          messageId: 'M1',
          threadTs: null,
          senderId: 'U1',
          senderName: 'Ada',
          text: 'legacy event',
          createdAt: '2026-12-28T00:00:00Z',
          receivedAt: 100
        }
      ]
    }
  })

  const worker = await mountWorker(main, { host })
  await flush()

  const store1 = host.data().storage[BOT_PROFILES_STORAGE_KEY] as PersistedBotProfilesStore
  assert.equal(store1.version, 1)
  assert.equal(store1.bots.length, 1)
  const botId = store1.bots[0].id
  assert.equal(store1.activeBotId, botId)
  assert.equal(store1.bots[0].serverUrl, SERVER_A)
  assert.equal(store1.bots[0].orcaBotName, 'Studio Manager')
  assert.equal(store1.bots[0].autoForwardMode, 'orca-bot')
  assert.equal(store1.bots[0].agentWorkspaceId, 'ws-main')
  assert.equal(store1.bots[0].agentKind, 'codex')
  assert.equal(store1.bots[0].autoForwardChannels, 'C1, C2')
  assert.equal(store1.bots[0].reuseThreadSession, true)
  assert.equal(store1.bots[0].legacyMirror, true)
  assert.equal(host.data().secrets[botTokenSecretKey(botId)], TOKEN_A)
  assert.equal(host.data().secrets[webhookUrlSecretKey(botId)], WEBHOOK_A)
  assert.equal(host.data().secrets[TOKEN_SECRET_KEY], TOKEN_A)

  const bridgeState = host.data().storage[ORCA_BOT_STATE_STORAGE_KEY] as {
    threadChats: Record<string, { botProfileId?: string; chatId: string }>
  }
  assert.equal(bridgeState.threadChats[`${botId}\0studio manager\0W1:U_A:C1:channel`]?.chatId, 'chat-legacy-a')
  assert.equal(bridgeState.threadChats[`${botId}\0studio manager\0W1:U_A:C1:channel`]?.botProfileId, botId)
  const feed1 = (await worker.request('getState')).feed
  assert.equal(feed1[0]?.botProfileId, botId)

  // Re-activating the worker is completely idempotent.
  await main.deactivate()
  const worker2 = await mountWorker(main, { host })
  await flush()
  const store2 = host.data().storage[BOT_PROFILES_STORAGE_KEY] as PersistedBotProfilesStore
  assert.equal(store2.bots.length, 1)
  assert.equal(store2.bots[0].id, botId)
  assert.equal((await worker2.request('getState')).bots?.length, 1)
  assert.ok(h.sockets.length >= 2)

  // Mid-migration secret copy failure keeps legacy token fallback working without data loss.
  await main.deactivate()
  const failingHost = mockHost({
    capabilities: CAPS,
    settings: { serverUrl: SERVER_A, autoConnect: true, notifyMentions: false } as never,
    secrets: { [TOKEN_SECRET_KEY]: TOKEN_A }
  })
  failingHost.respond('secrets.set', () => {
    throw new Error('simulated keyring write failure')
  })
  const hFail = install()
  await mountWorker(main, { host: failingHost })
  await flush()
  assert.equal(failingHost.data().secrets[TOKEN_SECRET_KEY], TOKEN_A)
  assert.equal(hFail.sockets.length, 1)
  assert.equal(hFail.sockets[0].headers.Authorization, `Bearer ${TOKEN_A}`)
})

test('2) multi-bot concurrent connections isolate drops, auth failures, and auto-forward errors', async () => {
  const h = install()
  h.fetchHandler = async (url) => {
    if (url === WEBHOOK_A) {
      return { ok: false, status: 500, json: async () => ({}) }
    }
    return { ok: true, status: 204, json: async () => ({ ok: true }) }
  }
  const host = mockHost({
    capabilities: CAPS,
    settings: { autoConnect: true, notifyMentions: false } as never
  })
  const worker = await mountWorker(main, { host })
  await flush()

  const addA = await worker.request('addBot', {
    serverUrl: SERVER_A,
    token: TOKEN_A,
    label: 'Alpha',
    autoForwardMode: 'webhook'
  })
  const addB = await worker.request('addBot', {
    serverUrl: SERVER_B,
    token: TOKEN_B,
    label: 'Beta',
    autoForwardMode: 'webhook'
  })
  assert.equal(addA.ok, true)
  assert.equal(addB.ok, true)
  await worker.request('saveWebhookUrl', { botId: addA.botId, url: WEBHOOK_A })
  await worker.request('saveWebhookUrl', { botId: addB.botId, url: WEBHOOK_B })
  await flush()

  const sockA = latestSocketFor(h, TOKEN_A)
  const sockB = latestSocketFor(h, TOKEN_B)
  sockA.open()
  sockB.open()
  sockA.receive(readyFrame('U_A', 'W1', 'Alpha Bot', 'WS A'))
  sockB.receive(readyFrame('U_B', 'W2', 'Beta Bot', 'WS B'))
  await flush()

  // Same event_id arriving on both bots is processed independently (not suppressed across bots).
  sockA.receive(mentionEvent({ event_id: 'shared-ev', workspace_id: 'W1', channel_id: 'C1' }))
  sockB.receive(mentionEvent({ event_id: 'shared-ev', workspace_id: 'W2', channel_id: 'C2' }))
  await flush()

  // Bot A encounters 4001 auth failure while Bot B stays online and keeps answering.
  sockA.serverClose(4001, 'token_revoked')
  await flush()

  const state = await worker.request('getState')
  const botA = state.bots?.find((b) => b.id === addA.botId)
  const botB = state.bots?.find((b) => b.id === addB.botId)
  assert.equal(botA?.status, 'auth_failed')
  assert.equal(botA?.autoForward.last?.ok, false)
  assert.equal(botB?.status, 'connected')
  assert.equal(botB?.autoForward.last?.ok, true)
  assert.equal(state.feed.filter((item) => item.eventId === 'shared-ev').length, 2)
  assert.ok(host.callsOf('statusBar.update').some((call) => (call as { text: string }).text === 'Stryl: 1/2'))
})

test('3) device auth adds new bot without overwriting existing bot, upserts matching identity, and bot.ready deduplicates manual add', async () => {
  const h = install()
  const deviceCode1 = 'd'.repeat(43)
  const deviceCode2 = 'e'.repeat(43)
  let stage = 0
  h.fetchHandler = async (url) => {
    if (url.endsWith('/v1/bots/device-auth/start')) {
      stage += 1
      const code = stage === 1 ? deviceCode1 : deviceCode2
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          device_code: code,
          user_code: stage === 1 ? 'ABCD-EFGH' : 'JKMN-PQRS',
          interval: 3,
          expires_in: 3600,
          verification_uri: `${SERVER_A}/bot-connect`,
          verification_uri_complete: `${SERVER_A}/bot-connect?code=${stage === 1 ? 'ABCD-EFGH' : 'JKMN-PQRS'}`
        })
      }
    }
    if (url.endsWith('/v1/bots/device-auth/poll')) {
      return {
        ok: true,
        status: 200,
        json: async () =>
          stage === 1
            ? {
                ok: true,
                status: 'approved',
                bot_token: TOKEN_B,
                server_url: SERVER_A,
                bot: { id: 'U_B', username: 'beta', display_name: 'Beta Bot' },
                workspace: { id: 'W1', name: 'Workspace 1' }
              }
            : {
                ok: true,
                status: 'approved',
                bot_token: TOKEN_C,
                server_url: SERVER_A,
                bot: { id: 'U_A', username: 'alpha', display_name: 'Alpha Renamed' },
                workspace: { id: 'W1', name: 'Workspace 1' }
              }
      }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }

  const host = mockHost({
    capabilities: CAPS,
    settings: { serverUrl: SERVER_A, autoConnect: true, notifyMentions: false } as never,
    secrets: { [TOKEN_SECRET_KEY]: TOKEN_A }
  })
  host.respond('secrets.protection', { status: 'os-keyring' })
  const worker = await mountWorker(main, { host })
  await flush()

  const sockA = latestSocketFor(h, TOKEN_A)
  sockA.open()
  sockA.receive(readyFrame('U_A', 'W1', 'Alpha Original', 'Workspace 1'))
  await flush()

  // Device auth for Bot B adds a 2nd profile without overwriting Bot A.
  const startB = await worker.request('startDeviceAuth', { serverUrl: SERVER_A, mode: 'add' })
  assert.equal(startB.ok, true)
  const pollB = h.timeouts.filter((t) => !t.cleared && t.ms === 3000).pop()
  assert.ok(pollB)
  pollB?.fn()
  await flush(12)

  let state = await worker.request('getState')
  assert.equal(state.bots?.length, 2)
  const profileA = state.bots?.find((b) => b.botDisplayName === 'Alpha Original')
  const profileB = state.bots?.find((b) => b.botDisplayName === 'Beta Bot')
  assert.ok(profileA && profileB)

  // Device auth for same (SERVER_A, W1, U_A) upserts Bot A in place without creating a 3rd profile.
  const startUpsert = await worker.request('startDeviceAuth', { serverUrl: SERVER_A, mode: 'add' })
  assert.equal(startUpsert.ok, true)
  const pollUpsert = h.timeouts.filter((t) => !t.cleared && t.ms === 3000).pop()
  pollUpsert?.fn()
  await flush(12)

  state = await worker.request('getState')
  assert.equal(state.bots?.length, 2)
  const updatedA = state.bots?.find((b) => b.id === profileA?.id)
  assert.equal(updatedA?.botDisplayName, 'Alpha Renamed')
  assert.equal(host.data().secrets[botTokenSecretKey(profileA!.id)], TOKEN_C)
  assert.equal(host.data().secrets[botTokenSecretKey(profileB!.id)], TOKEN_B)

  // Manual addBot with a rotated token for (SERVER_A, W1, U_B) deduplicates on bot.ready.
  const rotatedB = 'bot_beta_rotated_555666777'
  const dupAdd = await worker.request('addBot', { serverUrl: SERVER_A, token: rotatedB, label: 'Temp Dup' })
  assert.equal(dupAdd.ok, true)
  const sockDup = latestSocketFor(h, rotatedB)
  sockDup.open()
  sockDup.receive(readyFrame('U_B', 'W1', 'Beta Bot v2', 'Workspace 1'))
  await flush(12)

  state = await worker.request('getState')
  assert.equal(state.bots?.length, 2)
  assert.equal(host.data().secrets[botTokenSecretKey(dupAdd.botId!)], undefined)
  assert.equal(host.data().secrets[botTokenSecretKey(profileB!.id)], rotatedB)
  assert.equal(state.bots?.find((b) => b.id === profileB?.id)?.botDisplayName, 'Beta Bot v2')
})

test('4) orca-bot isolates thread_key namespaces per bot, respects reuseThreadSession=false, Item 1917 reply targets, batchId, and 20k stdin fallback', async () => {
  let chatSeq = 0
  const calls: { args: string[]; stdin?: string }[] = []
  const openChats = new Set<string>()
  const lastBatchByChat = new Map<string, string>()
  const replies: { url: string; auth: string; body: Record<string, unknown> }[] = []

  const h = install({
    orcaBotExec: async (_bin, args, opts) => {
      calls.push({ args: [...args], stdin: opts.stdin })
      if (args[0] === 'bot' && args[1] === 'chats') {
        return {
          code: 0,
          stdout: JSON.stringify({
            id: 'local',
            ok: true,
            result: { chats: [...openChats].map((id) => ({ id, closed: false })) }
          }),
          stderr: ''
        }
      }
      if (args[0] === 'orchestration' && args[1] === 'send') {
        assert.equal(args.includes('--retry-request'), false)
        const chatArg = args[args.indexOf('--chat') + 1]
        const chatId = chatArg === 'new' ? `chat_${++chatSeq}` : chatArg
        openChats.add(chatId)
        lastBatchByChat.set(chatId, extractBatchId(opts.stdin ?? ''))
        return {
          code: 0,
          stdout: JSON.stringify({
            id: 'local',
            ok: true,
            result: { message: { id: `msg_${chatSeq}`, to_handle: chatId } }
          }),
          stderr: ''
        }
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        assert.equal(args.includes('--retry-request'), false)
        const chatId = args[args.indexOf('--id') + 1].replace('orca_session_id:', '')
        const text = args[args.indexOf('--text') + 1]
        lastBatchByChat.set(chatId, extractBatchId(text))
        return {
          code: 0,
          stdout: JSON.stringify({
            id: 'local',
            ok: true,
            result: { status: 'accepted', receipt: { requestId: `req_${chatId}` } }
          }),
          stderr: ''
        }
      }
      if (args[0] === 'agent' && args[1] === 'wait') {
        return { code: 0, stdout: JSON.stringify({ id: 'local', ok: true, result: { status: 'done', outcome: 'success' } }), stderr: '' }
      }
      if (args[0] === 'agent' && args[1] === 'read') {
        const chatId = args[args.indexOf('--environment') + 2].replace('orca_session_id:', '')
        const batchId = lastBatchByChat.get(chatId) ?? ''
        return {
          code: 0,
          stdout: JSON.stringify({
            id: 'local',
            ok: true,
            result: {
              state: 'done',
              limited: false,
              entries: [
                { kind: 'message', role: 'user', text: `batch_id="${batchId}"` },
                { kind: 'message', role: 'assistant', text: `reply-from-${chatId}` }
              ]
            }
          }),
          stderr: ''
        }
      }
      return { code: 1, stdout: '', stderr: 'unexpected' }
    }
  })

  h.fetchHandler = async (url, init) => {
    replies.push({ url, auth: init.headers.Authorization ?? '', body: JSON.parse(init.body ?? '{}') })
    return { ok: true, status: 200, json: async () => ({ ok: true, ts: '1700000000.009999' }) }
  }

  const host = mockHost({
    capabilities: CAPS,
    settings: { autoConnect: true, notifyMentions: false } as never
  })
  const worker = await mountWorker(main, { host })
  await flush()

  const addA = await worker.request('addBot', {
    serverUrl: SERVER_A,
    token: TOKEN_A,
    label: 'Alpha',
    autoForwardMode: 'orca-bot',
    orcaBotName: 'Studio Manager',
    reuseThreadSession: true
  })
  const addB = await worker.request('addBot', {
    serverUrl: SERVER_A,
    token: TOKEN_B,
    label: 'Beta',
    autoForwardMode: 'orca-bot',
    orcaBotName: 'Studio Manager',
    reuseThreadSession: true
  })
  const sockA = latestSocketFor(h, TOKEN_A)
  const sockB = latestSocketFor(h, TOKEN_B)
  sockA.open()
  sockB.open()
  sockA.receive(readyFrame('U_A', 'W1', 'Alpha', 'WS'))
  sockB.receive(readyFrame('U_B', 'W1', 'Beta', 'WS'))
  await flush()

  // Same channel/thread -> two separate Orca chats isolated by botProfileId.
  sockA.receive(mentionEvent({ event_id: 'a-1', thread_ts: '1700000000.000010' }))
  sockB.receive(mentionEvent({ event_id: 'b-1', thread_ts: '1700000000.000010' }))
  await flush(25)

  const bridgeStored = host.data().storage[ORCA_BOT_STATE_STORAGE_KEY] as {
    threadChats: Record<string, { chatId: string; botProfileId?: string }>
  }
  const keyA = `${addA.botId}\0studio manager\0W1:U_A:C1:t:1700000000.000010`
  const keyB = `${addB.botId}\0studio manager\0W1:U_B:C1:t:1700000000.000010`
  assert.ok(bridgeStored.threadChats[keyA], 'bot A session entry must exist')
  assert.ok(bridgeStored.threadChats[keyB], 'bot B session entry must exist')
  assert.notEqual(bridgeStored.threadChats[keyA].chatId, bridgeStored.threadChats[keyB].chatId)

  // Channel root mention omits thread_ts (Item 1917 / v0.5.3).
  sockA.receive(mentionEvent({ event_id: 'a-root', channel_id: 'C_ROOT', thread_ts: null }))
  await flush(25)
  const rootReply = replies.find((r) => r.body.channel === 'C_ROOT')
  assert.ok(rootReply)
  assert.equal('thread_ts' in rootReply!.body, false)

  // Turn 2 on Bot A with reuseThreadSession=true reuses chatA via agent send; Bot B with reuseThreadSession=false creates a fresh chat.
  const chatA = bridgeStored.threadChats[keyA].chatId
  await worker.request('updateBot', { botId: addB.botId!, reuseThreadSession: false })
  const sendsBefore = calls.filter((c) => c.args[0] === 'orchestration' && c.args[1] === 'send').length
  sockA.receive(mentionEvent({ event_id: 'a-2', thread_ts: '1700000000.000010' }))
  sockB.receive(mentionEvent({ event_id: 'b-2', thread_ts: '1700000000.000010' }))
  await flush(25)

  assert.ok(
    calls.some((c) => c.args[0] === 'agent' && c.args[1] === 'send' && c.args.includes(`orca_session_id:${chatA}`)),
    'Bot A should reuse its existing chat'
  )
  const sendsAfter = calls.filter((c) => c.args[0] === 'orchestration' && c.args[1] === 'send').length
  assert.equal(sendsAfter, sendsBefore + 1, 'Bot B with reuseThreadSession=false must open a fresh chat')
  assert.equal(bridgeStored.threadChats[keyB].chatId, 'chat_2', 'reuseThreadSession=false must not overwrite saved mapping')
})

test('5) enable/pause toggle and deleteBot clean up only the target bot secrets, sessions, and feed', async () => {
  let chatSeq = 0
  const lastBatchByChat = new Map<string, string>()
  const h = install({
    orcaBotExec: async (_bin, args, opts) => {
      if (args[0] === 'orchestration' && args[1] === 'send') {
        const chatId = `chat-t5-${++chatSeq}`
        lastBatchByChat.set(chatId, extractBatchId(opts.stdin ?? ''))
        return { code: 0, stdout: JSON.stringify({ id: 'local', ok: true, result: { message: { id: `m_${chatSeq}`, to_handle: chatId } } }), stderr: '' }
      }
      if (args[0] === 'agent' && args[1] === 'read') {
        const chatId = args[args.indexOf('--environment') + 2].replace('orca_session_id:', '')
        const batchId = lastBatchByChat.get(chatId) ?? ''
        return {
          code: 0,
          stdout: JSON.stringify({
            id: 'local',
            ok: true,
            result: { state: 'done', limited: false, entries: [{ kind: 'message', role: 'user', text: `batch_id="${batchId}"` }, { kind: 'message', role: 'assistant', text: 'ok' }] }
          }),
          stderr: ''
        }
      }
      return { code: 1, stdout: '', stderr: 'unexpected' }
    }
  })
  const host = mockHost({
    capabilities: CAPS,
    settings: { serverUrl: SERVER_A, autoConnect: true, notifyMentions: false, autoForwardMode: 'orca-bot', orcaBotName: 'Studio Manager' } as never,
    secrets: { [TOKEN_SECRET_KEY]: TOKEN_A, [WEBHOOK_SECRET_KEY]: WEBHOOK_A }
  })
  const worker = await mountWorker(main, { host })
  await flush()

  const initialState = await worker.request('getState')
  const botAId = initialState.bots![0].id
  const addB = await worker.request('addBot', {
    serverUrl: SERVER_B,
    token: TOKEN_B,
    label: 'Beta',
    autoForwardMode: 'orca-bot',
    orcaBotName: 'Studio Manager'
  })
  const botBId = addB.botId!
  await worker.request('saveWebhookUrl', { botId: botBId, url: WEBHOOK_B })

  const sockA = latestSocketFor(h, TOKEN_A)
  const sockB = latestSocketFor(h, TOKEN_B)
  sockA.open()
  sockB.open()
  sockA.receive(readyFrame('U_A', 'W1', 'Alpha', 'WS A'))
  sockB.receive(readyFrame('U_B', 'W2', 'Beta', 'WS B'))
  await flush()

  sockA.receive(mentionEvent({ event_id: 'ev-a', workspace_id: 'W1', channel_id: 'C1' }))
  sockB.receive(mentionEvent({ event_id: 'ev-b', workspace_id: 'W2', channel_id: 'C2' }))
  await flush(25)

  const preChats = host.data().storage[ORCA_BOT_STATE_STORAGE_KEY] as { threadChats: Record<string, { chatId: string }> }
  const keyA = `${botAId}\0studio manager\0W1:U_A:C1:channel`
  const keyB = `${botBId}\0studio manager\0W2:U_B:C2:channel`
  assert.ok(preChats.threadChats[keyA], 'expected bot A persisted session')
  assert.ok(preChats.threadChats[keyB], 'expected bot B persisted session')
  const chatBId = preChats.threadChats[keyB].chatId

  // Pause Bot A: closes socket A and marks paused, while Bot B stays connected.
  assert.equal((await worker.request('toggleBotEnabled', { botId: botAId, enabled: false })).ok, true)
  await flush()
  assert.ok(sockA.closed)
  assert.equal((await worker.request('getState')).bots?.find((b) => b.id === botAId)?.status, 'paused')
  assert.equal((await worker.request('getState')).bots?.find((b) => b.id === botBId)?.status, 'connected')
  assert.equal((await worker.request('reconnectBot', { botId: botAId })).ok, false)

  // Re-enable Bot A -> reconnects cleanly.
  assert.equal((await worker.request('toggleBotEnabled', { botId: botAId, enabled: true })).ok, true)
  await flush()
  assert.equal(h.sockets.filter((s) => s.headers.Authorization === `Bearer ${TOKEN_A}`).length, 2)

  // Delete Bot A (the legacyMirror profile): removes both namespaced and legacy secrets, sessions, and feed.
  assert.equal((await worker.request('deleteBot', { botId: botAId })).ok, true)
  await flush()
  assert.equal(host.data().secrets[botTokenSecretKey(botAId)], undefined)
  assert.equal(host.data().secrets[webhookUrlSecretKey(botAId)], undefined)
  assert.equal(host.data().secrets[TOKEN_SECRET_KEY], undefined)
  assert.equal(host.data().secrets[WEBHOOK_SECRET_KEY], undefined)
  assert.equal(host.data().secrets[botTokenSecretKey(botBId)], TOKEN_B)
  assert.equal(host.data().secrets[webhookUrlSecretKey(botBId)], WEBHOOK_B)

  const stateAfter = await worker.request('getState')
  assert.equal(stateAfter.bots?.length, 1)
  assert.equal(stateAfter.bots?.[0].id, botBId)
  assert.equal(stateAfter.feed.length, 1)
  assert.equal(stateAfter.feed[0].botProfileId, botBId)
  const storedChats = host.data().storage[ORCA_BOT_STATE_STORAGE_KEY] as {
    threadChats: Record<string, { chatId: string }>
  }
  assert.equal(storedChats.threadChats[keyA], undefined)
  assert.equal(storedChats.threadChats[keyB]?.chatId, chatBId)
})

test('6) bot_deleted on Bot A cleans only Bot A automation, webhookUrl, and sessions; Bot B is untouched', async () => {
  const markerA = buildWebhookProvisionMarker({ workspaceId: 'W1', botUserId: 'U_A' })
  const markerB = buildWebhookProvisionMarker({ workspaceId: 'W1', botUserId: 'U_B' })
  const automations = [
    {
      id: 'auto_a',
      name: 'Stryl A',
      prompt: `Handle webhook.call ${markerA}`,
      enabled: true,
      bot: { botId: 'orca-1' },
      on: [{ id: 'wh-wh_alpha_111111', source: 'webhook', event: 'call', subjectFrom: 'body.thread_key' }]
    },
    {
      id: 'auto_b',
      name: 'Stryl B',
      prompt: `Handle webhook.call ${markerB}`,
      enabled: true,
      bot: { botId: 'orca-2' },
      on: [{ id: 'wh-wh_beta_222222', source: 'webhook', event: 'call', subjectFrom: 'body.thread_key' }]
    }
  ]
  let chatSeq = 0
  const lastBatchByChat = new Map<string, string>()
  const removedIds: string[] = []
  const h = install({
    orcaBotExec: async (_bin, args, opts) => {
      if (args[0] === 'orchestration' && args[1] === 'send') {
        const chatId = `chat-t6-${++chatSeq}`
        lastBatchByChat.set(chatId, extractBatchId(opts.stdin ?? ''))
        return { code: 0, stdout: JSON.stringify({ id: 'local', ok: true, result: { message: { id: `m_${chatSeq}`, to_handle: chatId } } }), stderr: '' }
      }
      if (args[0] === 'agent' && args[1] === 'read') {
        const chatId = args[args.indexOf('--environment') + 2].replace('orca_session_id:', '')
        const batchId = lastBatchByChat.get(chatId) ?? ''
        return {
          code: 0,
          stdout: JSON.stringify({
            id: 'local',
            ok: true,
            result: { state: 'done', limited: false, entries: [{ kind: 'message', role: 'user', text: `batch_id="${batchId}"` }, { kind: 'message', role: 'assistant', text: 'ok' }] }
          }),
          stderr: ''
        }
      }
      return { code: 1, stdout: '', stderr: 'unexpected' }
    },
    webhookProvisionExec: async (_bin, args) => {
      if (args[0] === 'automations' && args[1] === 'show') {
        const found = automations.find((a) => a.id === args[2])
        return found
          ? { code: 0, stdout: JSON.stringify({ id: 'local', ok: true, result: { automation: found } }), stderr: '' }
          : { code: 1, stdout: '', stderr: 'not found' }
      }
      if (args[0] === 'automations' && args[1] === 'list') {
        return { code: 0, stdout: JSON.stringify({ id: 'local', ok: true, result: { automations } }), stderr: '' }
      }
      if (args[0] === 'automations' && args[1] === 'remove') {
        removedIds.push(args[2])
        const idx = automations.findIndex((a) => a.id === args[2])
        if (idx >= 0) automations.splice(idx, 1)
        return { code: 0, stdout: JSON.stringify({ id: 'local', ok: true, result: { removed: true, id: args[2] } }), stderr: '' }
      }
      return { code: 1, stdout: '', stderr: 'unexpected' }
    }
  })

  const host = mockHost({
    capabilities: CAPS,
    settings: { autoConnect: true, notifyMentions: false } as never,
    storage: {
      [WEBHOOK_PROVISION_STORAGE_KEY]: {
        version: 1,
        records: {
          'manager a\0W1\0U_A': {
            botName: 'Manager A',
            workspaceId: 'W1',
            botUserId: 'U_A',
            automationId: 'auto_a',
            hookId: 'wh_alpha_111111',
            name: 'Stryl A',
            promptHash: hashWebhookPrompt('a'),
            updatedAt: 100
          },
          'manager b\0W1\0U_B': {
            botName: 'Manager B',
            workspaceId: 'W1',
            botUserId: 'U_B',
            automationId: 'auto_b',
            hookId: 'wh_beta_222222',
            name: 'Stryl B',
            promptHash: hashWebhookPrompt('b'),
            updatedAt: 100
          }
        }
      }
    }
  })
  const worker = await mountWorker(main, { host })
  await flush()

  const addA = await worker.request('addBot', { serverUrl: SERVER_A, token: TOKEN_A, label: 'A', autoForwardMode: 'orca-bot', orcaBotName: 'Manager A' })
  const addB = await worker.request('addBot', { serverUrl: SERVER_A, token: TOKEN_B, label: 'B', autoForwardMode: 'orca-bot', orcaBotName: 'Manager B' })
  await worker.request('saveWebhookUrl', { botId: addA.botId, url: WEBHOOK_A })
  await worker.request('saveWebhookUrl', { botId: addB.botId, url: WEBHOOK_B })

  const sockA = latestSocketFor(h, TOKEN_A)
  const sockB = latestSocketFor(h, TOKEN_B)
  sockA.open()
  sockB.open()
  sockA.receive(readyFrame('U_A', 'W1', 'Alpha', 'WS'))
  sockB.receive(readyFrame('U_B', 'W1', 'Beta', 'WS'))
  await flush()

  sockA.receive(mentionEvent({ event_id: 'del-a', workspace_id: 'W1', channel_id: 'C1' }))
  sockB.receive(mentionEvent({ event_id: 'keep-b', workspace_id: 'W1', channel_id: 'C1' }))
  await flush(25)

  const preChats = host.data().storage[ORCA_BOT_STATE_STORAGE_KEY] as { threadChats: Record<string, { chatId: string }> }
  const keyA = `${addA.botId}\0manager a\0W1:U_A:C1:channel`
  const keyB = `${addB.botId}\0manager b\0W1:U_B:C1:channel`
  assert.ok(preChats.threadChats[keyA])
  assert.ok(preChats.threadChats[keyB])
  const chatBId = preChats.threadChats[keyB].chatId

  sockA.serverClose(4003, 'bot_deleted')
  await flush(12)

  assert.deepEqual(removedIds, ['auto_a'])
  assert.equal(host.data().secrets[webhookUrlSecretKey(addA.botId!)], undefined)
  assert.equal(host.data().secrets[webhookUrlSecretKey(addB.botId!)], WEBHOOK_B)
  const state = await worker.request('getState')
  assert.equal(state.bots?.find((b) => b.id === addA.botId)?.status, 'auth_failed')
  assert.equal(state.bots?.find((b) => b.id === addB.botId)?.status, 'connected')
  const storedChats = host.data().storage[ORCA_BOT_STATE_STORAGE_KEY] as { threadChats: Record<string, { chatId: string }> }
  assert.equal(storedChats.threadChats[keyA], undefined)
  assert.equal(storedChats.threadChats[keyB]?.chatId, chatBId)
})

test('7) overlapping webhook.call detection is scoped per bot profile', async () => {
  install({
    orcaBotExec: async (_bin, args) => {
      if (args[0] === 'webhooks' && args[1] === 'list') {
        const target = args[args.indexOf('--bot') + 1]
        if (target === 'Bot X') {
          return {
            code: 0,
            stdout: JSON.stringify({
              ok: true,
              result: {
                hooks: [
                  {
                    hookId: 'wh_x',
                    automationId: 'auto_x',
                    automationName: 'Overlap X',
                    state: 'live',
                    filters: { where: [{ path: 'headers.x-stryl-event', op: '=', value: 'webhook.call' }] }
                  }
                ]
              }
            }),
            stderr: ''
          }
        }
        return { code: 0, stdout: JSON.stringify({ ok: true, result: { hooks: [] } }), stderr: '' }
      }
      return { code: 1, stdout: '', stderr: 'unexpected' }
    }
  })

  const host = mockHost({
    capabilities: CAPS,
    settings: { autoConnect: false, notifyMentions: false } as never
  })
  const worker = await mountWorker(main, { host })
  await flush()

  const addA = await worker.request('addBot', { serverUrl: SERVER_A, token: TOKEN_A, autoForwardMode: 'orca-bot', orcaBotName: 'Bot X' })
  const addB = await worker.request('addBot', { serverUrl: SERVER_B, token: TOKEN_B, autoForwardMode: 'orca-bot', orcaBotName: 'Bot Y' })
  const state = await worker.request('getState')
  const botA = state.bots?.find((b) => b.id === addA.botId)
  const botB = state.bots?.find((b) => b.id === addB.botId)
  assert.equal(botA?.autoForward.overlappingWebhooks?.length, 1)
  assert.equal(botA?.autoForward.overlappingWebhooks?.[0].automationName, 'Overlap X')
  assert.deepEqual(botB?.autoForward.overlappingWebhooks, [])
})

test('8) dedup aborts retiring instance and deleting its token when secret read-back verification fails', async () => {
  const h = install()
  const host = mockHost({
    capabilities: CAPS,
    settings: { autoConnect: true, notifyMentions: false } as never
  })
  const worker = await mountWorker(main, { host })
  await flush()

  const addA = await worker.request('addBot', { serverUrl: SERVER_A, token: TOKEN_A, label: 'Alpha' })
  const addB = await worker.request('addBot', { serverUrl: SERVER_A, token: TOKEN_B, label: 'Provisional B' })
  assert.equal(addA.ok, true)
  assert.equal(addB.ok, true)

  const sockA = latestSocketFor(h, TOKEN_A)
  const sockB = latestSocketFor(h, TOKEN_B)
  sockA.open()
  sockA.receive(readyFrame('U_A', 'W1', 'Alpha', 'WS'))
  await flush()

  // Silent write drop: secrets.set resolves ok, but read-back still returns TOKEN_A (!== TOKEN_B).
  host.respond('secrets.set', () => ({ ok: true }))
  sockB.open()
  sockB.receive(readyFrame('U_A', 'W1', 'Alpha Duplicate', 'WS'))
  await flush(16)

  const state = await worker.request('getState')
  assert.equal(state.bots?.length, 2)
  assert.equal(host.data().secrets[botTokenSecretKey(addA.botId!)], TOKEN_A)
  assert.equal(host.data().secrets[botTokenSecretKey(addB.botId!)], TOKEN_B)
  assert.equal(sockB.closed, null)
})

test('9) retiring legacyMirror profile transfers legacyMirror, secrets, meta, settings, and sessions safely and deleteBot cleans both', async () => {
  const legacyId = 'bot_legacy_1'
  const modernId = 'bot_modern_2'
  const h = install()
  const host = mockHost({
    capabilities: CAPS,
    settings: {
      serverUrl: SERVER_A,
      autoConnect: true,
      notifyMentions: false,
      autoForwardMode: 'off',
      orcaBotName: 'Old Legacy Bot'
    } as never,
    secrets: {
      [botTokenSecretKey(legacyId)]: TOKEN_A,
      [TOKEN_SECRET_KEY]: TOKEN_A,
      [webhookUrlSecretKey(legacyId)]: WEBHOOK_A,
      [WEBHOOK_SECRET_KEY]: WEBHOOK_A,
      [botTokenSecretKey(modernId)]: TOKEN_B
    },
    storage: {
      [BOT_PROFILES_STORAGE_KEY]: {
        version: 1,
        migratedFromLegacy: true,
        activeBotId: legacyId,
        bots: [
          {
            id: legacyId,
            label: 'Legacy',
            enabled: true,
            serverUrl: SERVER_A,
            autoForwardMode: 'orca-bot',
            orcaBotName: 'Shared Bot',
            orcaBotId: null,
            reuseThreadSession: true,
            agentWorkspaceId: '',
            agentKind: 'auto',
            autoForwardChannels: '',
            lastConnectedIdentity: null,
            legacyMirror: true,
            createdAt: 100,
            updatedAt: 100
          },
          {
            id: modernId,
            label: 'Modern',
            enabled: true,
            serverUrl: SERVER_A,
            autoForwardMode: 'orca-bot',
            orcaBotName: 'Shared Bot',
            orcaBotId: null,
            reuseThreadSession: true,
            agentWorkspaceId: 'ws-modern',
            agentKind: 'codex',
            autoForwardChannels: 'C1',
            lastConnectedIdentity: {
              serverOrigin: SERVER_A,
              workspaceId: 'W_SHARED',
              botUserId: 'U_SHARED',
              tokenFingerprint: computeTokenFingerprint(TOKEN_B),
              displayName: 'Modern Bot',
              username: 'shared',
              workspaceName: 'WS Shared',
              avatarUrl: null
            },
            legacyMirror: false,
            createdAt: 200,
            updatedAt: 200
          }
        ]
      } satisfies PersistedBotProfilesStore,
      [ORCA_BOT_STATE_STORAGE_KEY]: {
        version: 2,
        threadChats: {
          [`${legacyId}\0shared bot\0W_SHARED:U_SHARED:C_MOVE:channel`]: {
            botProfileId: legacyId,
            botName: 'Shared Bot',
            workspaceId: 'W_SHARED',
            botUserId: 'U_SHARED',
            threadKey: 'W_SHARED:U_SHARED:C_MOVE:channel',
            chatId: 'chat-from-legacy',
            subject: 'move',
            updatedAt: h.clock.now - 5_000
          },
          [`${legacyId}\0shared bot\0W_SHARED:U_SHARED:C_CONFLICT:channel`]: {
            botProfileId: legacyId,
            botName: 'Shared Bot',
            workspaceId: 'W_SHARED',
            botUserId: 'U_SHARED',
            threadKey: 'W_SHARED:U_SHARED:C_CONFLICT:channel',
            chatId: 'chat-legacy-older',
            subject: 'conflict',
            updatedAt: h.clock.now - 5_000
          },
          [`${modernId}\0shared bot\0W_SHARED:U_SHARED:C_CONFLICT:channel`]: {
            botProfileId: modernId,
            botName: 'Shared Bot',
            workspaceId: 'W_SHARED',
            botUserId: 'U_SHARED',
            threadKey: 'W_SHARED:U_SHARED:C_CONFLICT:channel',
            chatId: 'chat-modern-newer',
            subject: 'conflict',
            updatedAt: h.clock.now - 2_000
          },
          [`${legacyId}\0shared bot\0W_SHARED:U_SHARED:C_NEWER:channel`]: {
            botProfileId: legacyId,
            botName: 'Shared Bot',
            workspaceId: 'W_SHARED',
            botUserId: 'U_SHARED',
            threadKey: 'W_SHARED:U_SHARED:C_NEWER:channel',
            chatId: 'chat-legacy-newer',
            subject: 'newer',
            updatedAt: h.clock.now - 1_000
          },
          [`${modernId}\0shared bot\0W_SHARED:U_SHARED:C_NEWER:channel`]: {
            botProfileId: modernId,
            botName: 'Shared Bot',
            workspaceId: 'W_SHARED',
            botUserId: 'U_SHARED',
            threadKey: 'W_SHARED:U_SHARED:C_NEWER:channel',
            chatId: 'chat-modern-older',
            subject: 'newer',
            updatedAt: h.clock.now - 4_000
          }
        }
      }
    }
  })

  const worker = await mountWorker(main, { host })
  await flush()

  const sockLegacy = latestSocketFor(h, TOKEN_A)
  sockLegacy.open()
  sockLegacy.receive(readyFrame('U_SHARED', 'W_SHARED', 'Merged Name', 'WS Shared'))
  await flush(20)

  const store = host.data().storage[BOT_PROFILES_STORAGE_KEY] as PersistedBotProfilesStore
  assert.equal(store.bots.length, 1)
  assert.equal(store.bots[0].id, modernId)
  assert.equal(store.bots[0].legacyMirror, true)
  assert.equal(store.activeBotId, modernId)

  assert.equal(host.data().secrets[botTokenSecretKey(modernId)], TOKEN_A)
  assert.equal(host.data().secrets[TOKEN_SECRET_KEY], TOKEN_A)
  assert.equal(host.data().secrets[webhookUrlSecretKey(modernId)], WEBHOOK_A)
  assert.equal(host.data().secrets[WEBHOOK_SECRET_KEY], WEBHOOK_A)
  assert.equal(host.data().secrets[botTokenSecretKey(legacyId)], undefined)
  assert.equal(host.data().secrets[webhookUrlSecretKey(legacyId)], undefined)

  const mirroredIdentity = host.data().storage[LAST_CONNECTED_IDENTITY_STORAGE_KEY] as {
    serverOrigin: string
    workspaceId: string
    botUserId: string
    tokenFingerprint: string
  }
  assert.equal(mirroredIdentity.serverOrigin, SERVER_A)
  assert.equal(mirroredIdentity.workspaceId, 'W_SHARED')
  assert.equal(mirroredIdentity.botUserId, 'U_SHARED')
  assert.equal(mirroredIdentity.tokenFingerprint, computeTokenFingerprint(TOKEN_A))

  assert.equal(host.data().settings.autoForwardMode, 'orca-bot')
  assert.equal(host.data().settings.orcaBotName, 'Shared Bot')
  assert.equal(host.data().settings.agentWorkspaceId, 'ws-modern')
  assert.equal(host.data().settings.agentKind, 'codex')
  assert.equal(host.data().settings.autoForwardChannels, 'C1')

  const migratedChats = (host.data().storage[ORCA_BOT_STATE_STORAGE_KEY] as {
    threadChats: Record<string, { chatId: string; botProfileId?: string }>
  }).threadChats
  assert.equal(migratedChats[`${modernId}\0shared bot\0W_SHARED:U_SHARED:C_MOVE:channel`]?.chatId, 'chat-from-legacy')
  assert.equal(migratedChats[`${modernId}\0shared bot\0W_SHARED:U_SHARED:C_CONFLICT:channel`]?.chatId, 'chat-modern-newer')
  assert.equal(migratedChats[`${modernId}\0shared bot\0W_SHARED:U_SHARED:C_NEWER:channel`]?.chatId, 'chat-legacy-newer')
  assert.equal(Object.keys(migratedChats).some((k) => k.startsWith(`${legacyId}\0`)), false)

  // Deleting the surviving inherited legacyMirror bot cleans both namespaced and legacy keys + sessions.
  assert.equal((await worker.request('deleteBot', { botId: modernId })).ok, true)
  await flush()
  assert.equal(host.data().secrets[botTokenSecretKey(modernId)], undefined)
  assert.equal(host.data().secrets[webhookUrlSecretKey(modernId)], undefined)
  assert.equal(host.data().secrets[TOKEN_SECRET_KEY], undefined)
  assert.equal(host.data().secrets[WEBHOOK_SECRET_KEY], undefined)
  assert.equal(host.data().storage[LAST_CONNECTED_IDENTITY_STORAGE_KEY], undefined)
  const afterDeleteChats = (host.data().storage[ORCA_BOT_STATE_STORAGE_KEY] as {
    threadChats: Record<string, unknown>
  }).threadChats
  assert.equal(Object.keys(afterDeleteChats).length, 0)
})

test('10) concurrent bot.ready race serializes per upsert key into one surviving profile without mutual deletion', async () => {
  const idA = 'bot_race_1'
  const idB = 'bot_race_2'
  const secretStore = new Map<string, string>([
    [botTokenSecretKey(idA), TOKEN_A],
    [botTokenSecretKey(idB), TOKEN_B]
  ])
  const deletedKeys: string[] = []
  const h = install()
  const host = mockHost({
    capabilities: CAPS,
    settings: { serverUrl: SERVER_A, autoConnect: true, notifyMentions: false } as never,
    storage: {
      [BOT_PROFILES_STORAGE_KEY]: {
        version: 1,
        migratedFromLegacy: true,
        activeBotId: idA,
        bots: [
          {
            id: idA,
            label: 'Race 1',
            enabled: true,
            serverUrl: SERVER_A,
            autoForwardMode: 'off',
            orcaBotName: '',
            orcaBotId: null,
            reuseThreadSession: true,
            agentWorkspaceId: '',
            agentKind: 'auto',
            autoForwardChannels: '',
            lastConnectedIdentity: null,
            legacyMirror: false,
            createdAt: 100,
            updatedAt: 100
          },
          {
            id: idB,
            label: 'Race 2',
            enabled: true,
            serverUrl: SERVER_A,
            autoForwardMode: 'off',
            orcaBotName: '',
            orcaBotId: null,
            reuseThreadSession: true,
            agentWorkspaceId: '',
            agentKind: 'auto',
            autoForwardChannels: '',
            lastConnectedIdentity: null,
            legacyMirror: false,
            createdAt: 200,
            updatedAt: 200
          }
        ]
      } satisfies PersistedBotProfilesStore
    }
  })

  host.respond('secrets.get', (params: { key: string }) => ({
    value: secretStore.get(params.key) ?? null
  }))
  host.respond('secrets.set', async (params: { key: string; value: string }) => {
    await new Promise((resolve) => globalThis.setTimeout(resolve, 15))
    secretStore.set(params.key, params.value)
    return { ok: true }
  })
  host.respond('secrets.delete', (params: { key: string }) => {
    deletedKeys.push(params.key)
    secretStore.delete(params.key)
    return { ok: true }
  })

  const worker = await mountWorker(main, { host })
  await flush()

  const sockA = latestSocketFor(h, TOKEN_A)
  const sockB = latestSocketFor(h, TOKEN_B)
  sockA.open()
  sockB.open()
  sockA.receive(readyFrame('U_RACE', 'W_RACE', 'Race Bot', 'WS Race'))
  sockB.receive(readyFrame('U_RACE', 'W_RACE', 'Race Bot', 'WS Race'))

  await new Promise((resolve) => globalThis.setTimeout(resolve, 100))
  await flush(20)

  const state = await worker.request('getState')
  assert.equal(state.bots?.length, 1)
  const survivorId = state.bots![0].id
  const retiredId = survivorId === idA ? idB : idA
  const survivorToken = secretStore.get(botTokenSecretKey(survivorId))
  assert.ok(survivorToken === TOKEN_A || survivorToken === TOKEN_B, 'surviving bot token must remain intact')
  assert.equal(secretStore.get(botTokenSecretKey(retiredId)), undefined)
  assert.equal(deletedKeys.includes(botTokenSecretKey(survivorId)), false)
  assert.equal(deletedKeys.includes(botTokenSecretKey(retiredId)), true)
})

test('11) runDeletedBotCleanup immediately invalidates overlap cache so duplicate webhook badge clears without waiting 30s', async () => {
  const markerA = buildWebhookProvisionMarker({ workspaceId: 'W1', botUserId: 'U_A' })
  const automations = [
    {
      id: 'auto_a',
      name: 'Overlap A',
      prompt: `Handle webhook.call ${markerA}`,
      enabled: true,
      bot: { botId: 'orca-1' },
      on: [{ id: 'wh-wh_alpha_111111', source: 'webhook', event: 'call', subjectFrom: 'body.thread_key' }]
    }
  ]
  let webhooksListCalls = 0
  const h = install({
    orcaBotExec: async (_bin, args) => {
      if (args[0] === 'webhooks' && args[1] === 'list') {
        webhooksListCalls += 1
        const hooks = automations.map((a) => ({
          hookId: 'wh_alpha_111111',
          automationId: a.id,
          automationName: a.name,
          state: 'live',
          filters: { where: [{ path: 'headers.x-stryl-event', op: '=', value: 'webhook.call' }] }
        }))
        return { code: 0, stdout: JSON.stringify({ ok: true, result: { hooks } }), stderr: '' }
      }
      return { code: 1, stdout: '', stderr: 'unexpected' }
    },
    webhookProvisionExec: async (_bin, args) => {
      if (args[0] === 'automations' && args[1] === 'show') {
        const found = automations.find((a) => a.id === args[2])
        return found
          ? { code: 0, stdout: JSON.stringify({ id: 'local', ok: true, result: { automation: found } }), stderr: '' }
          : { code: 1, stdout: '', stderr: 'not found' }
      }
      if (args[0] === 'automations' && args[1] === 'list') {
        return { code: 0, stdout: JSON.stringify({ id: 'local', ok: true, result: { automations } }), stderr: '' }
      }
      if (args[0] === 'automations' && args[1] === 'remove') {
        const idx = automations.findIndex((a) => a.id === args[2])
        if (idx >= 0) automations.splice(idx, 1)
        return { code: 0, stdout: JSON.stringify({ id: 'local', ok: true, result: { removed: true, id: args[2] } }), stderr: '' }
      }
      return { code: 1, stdout: '', stderr: 'unexpected' }
    }
  })

  const host = mockHost({
    capabilities: CAPS,
    settings: { autoConnect: true, notifyMentions: false } as never,
    storage: {
      [WEBHOOK_PROVISION_STORAGE_KEY]: {
        version: 1,
        records: {
          'manager a\0W1\0U_A': {
            botName: 'Manager A',
            workspaceId: 'W1',
            botUserId: 'U_A',
            automationId: 'auto_a',
            hookId: 'wh_alpha_111111',
            name: 'Overlap A',
            promptHash: hashWebhookPrompt('a'),
            updatedAt: 100
          }
        }
      }
    }
  })
  const worker = await mountWorker(main, { host })
  await flush()

  const addA = await worker.request('addBot', {
    serverUrl: SERVER_A,
    token: TOKEN_A,
    label: 'A',
    autoForwardMode: 'orca-bot',
    orcaBotName: 'Manager A'
  })
  await worker.request('saveWebhookUrl', { botId: addA.botId, url: WEBHOOK_A })

  const sockA = latestSocketFor(h, TOKEN_A)
  sockA.open()
  sockA.receive(readyFrame('U_A', 'W1', 'Alpha', 'WS'))
  await flush()

  // Populate the 30s overlap cache.
  const before = await worker.request('getState')
  assert.equal(before.bots?.find((b) => b.id === addA.botId)?.autoForward.overlappingWebhooks?.length, 1)
  const listCallsBefore = webhooksListCalls

  // Close with 4003 bot_deleted WITHOUT advancing h.clock.now.
  sockA.serverClose(4003, 'bot_deleted')
  await flush(16)

  const after = await worker.request('getState')
  assert.deepEqual(after.bots?.find((b) => b.id === addA.botId)?.autoForward.overlappingWebhooks, [])
  assert.ok(webhooksListCalls > listCallsBefore, 'overlap cache must be invalidated immediately')
})

test('12) getState returns immediately with 5 bots while webhooks list CLI is blocked, then publishes overlaps asynchronously', async () => {
  let webhooksListCalls = 0
  let releaseCli!: () => void
  const cliGate = new Promise<void>((resolve) => {
    releaseCli = resolve
  })

  install({
    orcaBotExec: async (_bin, args) => {
      if (args[0] === 'webhooks' && args[1] === 'list') {
        webhooksListCalls += 1
        await cliGate
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            result: {
              hooks: [
                {
                  hookId: 'wh_shared',
                  automationId: 'auto_shared',
                  automationName: 'Shared Overlap',
                  state: 'live',
                  filters: { where: [{ path: 'headers.x-stryl-event', op: '=', value: 'webhook.call' }] }
                }
              ]
            }
          }),
          stderr: ''
        }
      }
      return { code: 1, stdout: '', stderr: 'unexpected' }
    }
  })

  const host = mockHost({
    capabilities: CAPS,
    settings: { autoConnect: false, notifyMentions: false } as never
  })
  const worker = await mountWorker(main, { host })
  await flush()

  for (let i = 1; i <= 5; i += 1) {
    const added = await worker.request('addBot', {
      serverUrl: SERVER_A,
      token: `bot_multi_${i}_0123456789`,
      label: `Bot ${i}`,
      autoForwardMode: 'orca-bot',
      orcaBotName: 'Shared Manager'
    })
    assert.equal(added.ok, true)
  }

  // getState MUST return immediately without awaiting the hung CLI.
  const startedAt = Date.now()
  const fastState = await worker.request('getState')
  const elapsedMs = Date.now() - startedAt
  assert.ok(elapsedMs < 250, `expected non-blocking getState, got ${elapsedMs}ms`)
  assert.equal(fastState.bots?.length, 5)
  assert.ok(fastState.bots?.every((b) => (b.autoForward.overlappingWebhooks?.length ?? 0) === 0))
  // All 5 bots share one in-flight CLI request for 'Shared Manager'.
  assert.equal(webhooksListCalls, 1)

  // Once CLI resolves, background publish updates all 5 bots and cache prevents extra spawns.
  const postsBefore = worker.posts.length
  releaseCli()
  await flush(16)
  assert.ok(worker.posts.length > postsBefore)

  const cachedState = await worker.request('getState')
  assert.equal(webhooksListCalls, 1)
  assert.ok(cachedState.bots?.every((b) => b.autoForward.overlappingWebhooks?.[0]?.automationName === 'Shared Overlap'))

  // Quiet listOrcaBots() does NOT invalidate overlap cache; force=true does.
  await worker.request('listOrcaBots')
  await worker.request('getState')
  assert.equal(webhooksListCalls, 1)
  await worker.request('listOrcaBots', { force: true })
  await flush(12)
  assert.equal(webhooksListCalls, 2)
})

test('13) unchanged device-auth polls emit zero extra publishes and publish bursts coalesce', async () => {
  const h = install()
  const deviceCode = 'p'.repeat(43)
  let pollCount = 0
  h.fetchHandler = async (url) => {
    if (url.endsWith('/v1/bots/device-auth/start')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          device_code: deviceCode,
          user_code: 'ABCD-EFGH',
          interval: 3,
          expires_in: 3600,
          verification_uri: `${SERVER_A}/bot-connect`,
          verification_uri_complete: `${SERVER_A}/bot-connect?code=ABCD-EFGH`
        })
      }
    }
    if (url.endsWith('/v1/bots/device-auth/poll')) {
      pollCount += 1
      return {
        ok: true,
        status: 202,
        json: async () => ({ status: 'pending', interval: 3 })
      }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }

  const host = mockHost({
    capabilities: CAPS,
    settings: { serverUrl: SERVER_A, autoConnect: false, notifyMentions: false } as never
  })
  host.respond('secrets.protection', { status: 'os-keyring' })
  const worker = await mountWorker(main, { host })
  await flush()

  assert.equal((await worker.request('startDeviceAuth', { serverUrl: SERVER_A, mode: 'add' })).ok, true)
  await flush(8)
  const postsAfterStart = worker.posts.length

  // Three consecutive unchanged 202 pending polls produce zero additional stateChanged posts.
  for (let i = 0; i < 3; i += 1) {
    const timer = h.timeouts.filter((t) => !t.cleared && t.ms === 3000).pop()
    assert.ok(timer)
    timer!.cleared = true
    timer!.fn()
    await flush(8)
  }
  assert.equal(pollCount, 3)
  assert.equal(worker.posts.length, postsAfterStart)

  // Rapid burst of updates coalesces cleanly without out-of-order stale posts.
  const b1 = await worker.request('addBot', { serverUrl: SERVER_A, token: TOKEN_A, label: 'One', autoForwardMode: 'off' })
  const b2 = await worker.request('addBot', { serverUrl: SERVER_A, token: TOKEN_B, label: 'Two', autoForwardMode: 'off' })
  assert.equal(b1.ok && b2.ok, true)
  const beforeBurst = worker.posts.length
  await Promise.all([
    worker.request('updateBot', { botId: b1.botId!, label: 'One-A' }),
    worker.request('updateBot', { botId: b2.botId!, label: 'Two-A' }),
    worker.request('selectBot', { botId: b1.botId! })
  ])
  await flush(12)
  const latestPost = worker.posts[worker.posts.length - 1]?.payload as {
    activeBotId?: string
    bots?: { id: string; label: string }[]
  }
  assert.ok(worker.posts.length > beforeBurst)
  assert.equal(latestPost.activeBotId, b1.botId)
  assert.equal(latestPost.bots?.find((b) => b.id === b1.botId)?.label, 'One-A')
  assert.equal(latestPost.bots?.find((b) => b.id === b2.botId)?.label, 'Two-A')
})

test('14) device-auth adding 2nd bot (중립 테스트봇, orcaBotName empty) succeeds cleanly and slims oversized mindmap.trigger feed payloads', async () => {
  const h = install()
  const deviceCode = 'c'.repeat(43)
  h.fetchHandler = async (url) => {
    if (url.endsWith('/v1/bots/device-auth/start')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          device_code: deviceCode,
          user_code: 'JKMN-PQRS',
          interval: 3,
          expires_in: 3600,
          verification_uri: `${SERVER_A}/bot-connect`,
          verification_uri_complete: `${SERVER_A}/bot-connect?code=JKMN-PQRS`
        })
      }
    }
    if (url.endsWith('/v1/bots/device-auth/poll')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          status: 'approved',
          bot_token: TOKEN_B,
          server_url: SERVER_A,
          bot: { id: 'U_CADBOT', username: 'cadbot', display_name: '중립 테스트봇' },
          workspace: { id: 'W_CAD', name: 'CAD WS' }
        })
      }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }

  const host = mockHost({
    capabilities: CAPS,
    settings: {
      serverUrl: SERVER_A,
      autoConnect: true,
      notifyMentions: false,
      autoForwardMode: 'orca-bot',
      orcaBotName: 'Studio Manager'
    } as never,
    secrets: { [TOKEN_SECRET_KEY]: TOKEN_A }
  })
  host.respond('secrets.protection', { status: 'os-keyring' })
  const worker = await mountWorker(main, { host })
  await flush()

  const sockA = latestSocketFor(h, TOKEN_A)
  sockA.open()
  sockA.receive(readyFrame('U_A', 'W1', 'Alpha', 'WS Alpha'))
  await flush()

  // Approve 2nd bot '중립 테스트봇' with unassigned orcaBotName: "".
  assert.equal((await worker.request('startDeviceAuth', { serverUrl: SERVER_A, mode: 'add' })).ok, true)
  const pollTimer = h.timeouts.filter((t) => !t.cleared && t.ms === 3000).pop()
  assert.ok(pollTimer)
  pollTimer!.fn()
  await flush(16)

  const sockCad = latestSocketFor(h, TOKEN_B)
  sockCad.open()
  sockCad.receive(readyFrame('U_CADBOT', 'W_CAD', '중립 테스트봇', 'CAD WS'))
  await flush(16)

  // Oversized mindmap.trigger event with 200 x 1000-char recent_messages.
  sockA.receive({
    type: 'bot.event',
    event: 'mindmap.trigger',
    event_id: 'mm-huge-1',
    trigger_id: 'mm-huge-1',
    workspace_id: 'W1',
    channel_id: 'C1',
    mindmap_id: 'map_1',
    requested_by: 'U_USER',
    sender_name: 'Ada',
    mode: 'generate',
    prompt: 'Build huge map',
    recent_messages: Array.from({ length: 200 }, (_, i) => ({
      id: `M${i}`,
      user_id: 'U_USER',
      ts: `1700000000.${String(i).padStart(6, '0')}`,
      thread_ts: null,
      text: 'x'.repeat(1000)
    })),
    mindmap: { id: 'map_1', title: 'Big Map', layout: 'radial', version: 1 }
  })
  await flush(16)

  const state = await worker.request('getState')
  assert.equal(state.bots?.length, 2)
  const cad = state.bots?.find((b) => b.botDisplayName === '중립 테스트봇')
  assert.ok(cad)
  assert.equal(cad?.status, 'connected')
  assert.equal(cad?.autoForward.orcaBotName, '')
  assert.equal(state.deviceAuth, null)
  const mmFeed = state.feed.find((item) => item.eventId === 'mm-huge-1')
  assert.ok(mmFeed)
  assert.deepEqual(mmFeed?.mindmap?.recentMessages, [])
  const payloadBytes = Buffer.byteLength(JSON.stringify(state), 'utf8')
  assert.ok(payloadBytes < 200 * 1024, `expected slimmed payload < 200 KiB, got ${payloadBytes}`)
})

test('15) bot-first device-auth sends selected bot name/avatar, keeps pending binding, and auto-binds new & upserted bots immediately', async () => {
  const botsRoot = await mkdtemp(path.join(tmpdir(), 'stryl-bot-first-'))
  try {
    const cadDir = path.join(botsRoot, 'bot-cad')
    await mkdir(cadDir, { recursive: true })
    const png = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52
    ])
    await writeFile(
      path.join(cadDir, 'bot.json'),
      JSON.stringify({ id: 'ob-cad-1', name: '테스트봇', agent: 'codex', avatar: 'upload:1' }),
      'utf8'
    )
    await writeFile(path.join(cadDir, 'avatar.png'), png)

    const h = install({ localBotsDir: botsRoot })
    let stage = 0
    h.fetchHandler = async (url) => {
      if (url.endsWith('/v1/bots/device-auth/start')) {
        stage += 1
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            device_code: (stage === 1 ? 'a' : 'b').repeat(43),
            user_code: stage === 1 ? 'ABCD-EFGH' : 'JKMN-PQRS',
            interval: 3,
            expires_in: 3600,
            verification_uri: `${SERVER_A}/bot-connect`,
            verification_uri_complete: `${SERVER_A}/bot-connect?code=${stage === 1 ? 'ABCD-EFGH' : 'JKMN-PQRS'}`
          })
        }
      }
      if (url.endsWith('/v1/bots/device-auth/poll')) {
        return {
          ok: true,
          status: 200,
          json: async () =>
            stage === 1
              ? {
                  ok: true,
                  status: 'approved',
                  bot_token: TOKEN_B,
                  server_url: SERVER_A,
                  bot: { id: 'U_CAD_NEW', username: 'cadbot', display_name: 'Stryl CAD' },
                  workspace: { id: 'W1', name: 'WS 1' }
                }
              : {
                  ok: true,
                  status: 'approved',
                  bot_token: TOKEN_C,
                  server_url: SERVER_A,
                  bot: { id: 'U_ALPHA', username: 'alpha', display_name: 'Alpha Bot' },
                  workspace: { id: 'W1', name: 'WS 1' }
                }
        }
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) }
    }

    const host = mockHost({
      capabilities: CAPS,
      settings: {
        serverUrl: SERVER_A,
        autoConnect: true,
        notifyMentions: false,
        autoForwardMode: 'off',
        orcaBotName: ''
      } as never,
      secrets: { [TOKEN_SECRET_KEY]: TOKEN_A }
    })
    host.respond('secrets.protection', { status: 'os-keyring' })
    const worker = await mountWorker(main, { host })
    await flush()

    const sockA = latestSocketFor(h, TOKEN_A)
    sockA.open()
    sockA.receive(readyFrame('U_ALPHA', 'W1', 'Alpha Bot', 'WS 1'))
    await flush()

    // Invalid orcaBotName / orcaBotId are rejected before touching device auth.
    assert.equal((await worker.request('startDeviceAuth', { serverUrl: SERVER_A, mode: 'add', orcaBotName: '-bad' })).ok, false)
    assert.equal((await worker.request('startDeviceAuth', { serverUrl: SERVER_A, mode: 'add', orcaBotName: '테스트봇', orcaBotId: 'bad id' })).ok, false)

    // 1) New bot addition with pre-selected local Orca bot overrides global autoForwardMode='off'.
    const startedNew = await worker.request('startDeviceAuth', {
      serverUrl: SERVER_A,
      mode: 'add',
      orcaBotName: '테스트봇',
      orcaBotId: 'ob-cad-1'
    })
    assert.equal(startedNew.ok, true)
    const startReqBody = JSON.parse(h.fetches[0].init.body!)
    assert.deepEqual(Object.keys(startReqBody).sort(), [
      'client_name',
      'client_version',
      'suggested_avatar_url',
      'suggested_bot_name'
    ])
    assert.equal(startReqBody.suggested_bot_name, '테스트봇')
    assert.equal(startReqBody.suggested_avatar_url, `data:image/png;base64,${png.toString('base64')}`)

    const pendingState = await worker.request('getState')
    assert.equal(pendingState.deviceAuth?.status, 'pending')
    if (pendingState.deviceAuth?.status === 'pending') {
      assert.equal(pendingState.deviceAuth.orcaBotName, '테스트봇')
      assert.equal(pendingState.deviceAuth.orcaBotId, 'ob-cad-1')
    }

    const poll1 = h.timeouts.filter((t) => !t.cleared && t.ms === 3000).pop()
    assert.ok(poll1)
    poll1!.fn()
    await flush(16)

    const afterNew = await worker.request('getState')
    const newProfile = afterNew.bots?.find((b) => b.botDisplayName === 'Stryl CAD')
    assert.ok(newProfile)
    assert.equal(newProfile!.autoForward.mode, 'orca-bot')
    assert.equal(newProfile!.autoForward.orcaBotName, '테스트봇')
    assert.equal(newProfile!.autoForward.orcaBotId, 'ob-cad-1')
    assert.equal(newProfile!.autoForward.reuseThreadSession, true)

    // 2) Re-auth/upsert existing legacyMirror profile with pre-selected local Orca bot binds & mirrors settings.
    const alphaProfile = afterNew.bots?.find((b) => b.botDisplayName === 'Alpha Bot')
    assert.ok(alphaProfile)
    assert.equal(alphaProfile!.autoForward.mode, 'off')
    const startedUpsert = await worker.request('startDeviceAuth', {
      serverUrl: SERVER_A,
      botId: alphaProfile!.id,
      mode: 'reauth',
      orcaBotName: '테스트봇',
      orcaBotId: 'ob-cad-1'
    })
    assert.equal(startedUpsert.ok, true)
    const poll2 = h.timeouts.filter((t) => !t.cleared && t.ms === 3000).pop()
    assert.ok(poll2)
    poll2!.fn()
    await flush(16)

    const afterUpsert = await worker.request('getState')
    assert.equal(afterUpsert.bots?.length, 2)
    const updatedAlpha = afterUpsert.bots?.find((b) => b.id === alphaProfile!.id)
    assert.equal(updatedAlpha?.autoForward.mode, 'orca-bot')
    assert.equal(updatedAlpha?.autoForward.orcaBotName, '테스트봇')
    assert.equal(updatedAlpha?.autoForward.orcaBotId, 'ob-cad-1')
    assert.equal(updatedAlpha?.autoForward.reuseThreadSession, true)
    assert.equal(host.data().settings.autoForwardMode, 'orca-bot')
    assert.equal(host.data().settings.orcaBotName, '테스트봇')
  } finally {
    await rm(botsRoot, { recursive: true, force: true })
  }
})

test('16) manual token addBot auto-binds selected Orca bot and preserves binding on bot.ready dedup', async () => {
  const h = install()
  const host = mockHost({
    capabilities: CAPS,
    settings: { autoConnect: true, notifyMentions: false } as never
  })
  const worker = await mountWorker(main, { host })
  await flush()

  // Existing unassigned bot profile (orcaBotName: '').
  const first = await worker.request('addBot', {
    serverUrl: SERVER_A,
    token: TOKEN_A,
    label: 'Unassigned',
    autoForwardMode: 'orca-bot',
    orcaBotName: '',
    orcaBotId: 'orphan-id-ignored'
  })
  assert.equal(first.ok, true)
  const firstBefore = (await worker.request('getState')).bots?.[0]
  assert.equal(firstBefore?.autoForward.orcaBotName, '')
  assert.equal(firstBefore?.autoForward.orcaBotId, null)

  const sockA = latestSocketFor(h, TOKEN_A)
  sockA.open()
  sockA.receive(readyFrame('U_SAME', 'W1', 'Same Bot', 'WS 1'))
  await flush(12)

  // Manual token add with pre-selected Orca bot binds immediately.
  const second = await worker.request('addBot', {
    serverUrl: SERVER_A,
    token: TOKEN_B,
    label: 'Manual CAD',
    orcaBotName: '테스트봇',
    orcaBotId: 'ob-cad-2'
  })
  assert.equal(second.ok, true)
  const stateMid = await worker.request('getState')
  const secondProfile = stateMid.bots?.find((b) => b.id === second.botId)
  assert.equal(secondProfile?.autoForward.mode, 'orca-bot')
  assert.equal(secondProfile?.autoForward.orcaBotName, '테스트봇')
  assert.equal(secondProfile?.autoForward.orcaBotId, 'ob-cad-2')
  assert.equal(secondProfile?.autoForward.reuseThreadSession, true)

  // When bot.ready deduplicates onto the existing unassigned profile, the pre-selected binding is preserved.
  const sockB = latestSocketFor(h, TOKEN_B)
  sockB.open()
  sockB.receive(readyFrame('U_SAME', 'W1', 'Same Bot v2', 'WS 1'))
  await flush(16)

  const stateAfter = await worker.request('getState')
  assert.equal(stateAfter.bots?.length, 1)
  const survivor = stateAfter.bots![0]
  assert.equal(survivor.id, first.botId)
  assert.equal(survivor.autoForward.mode, 'orca-bot')
  assert.equal(survivor.autoForward.orcaBotName, '테스트봇')
  assert.equal(survivor.autoForward.orcaBotId, 'ob-cad-2')
  assert.equal(survivor.autoForward.reuseThreadSession, true)
})

test('17) getState enforces the 200 KiB payload cap and schedulePublishFlush drains microtask re-dirties cleanly', async () => {
  install()
  const hugeFeed = Array.from({ length: 50 }, (_, i) => ({
    eventId: `huge-cjk-${i}`,
    event: 'mention' as const,
    workspaceId: 'W1',
    channelId: 'C1',
    messageId: `M${i}`,
    ts: `1700000000.${String(i).padStart(6, '0')}`,
    threadTs: null,
    senderId: 'U1',
    senderName: 'Ada',
    text: '가'.repeat(3500),
    createdAt: '2026-12-30T00:00:00Z',
    receivedAt: 1_700_000_000_000 + i
  }))
  const host = mockHost({
    capabilities: CAPS,
    settings: { serverUrl: SERVER_A, autoConnect: false, notifyMentions: false } as never,
    storage: { [FEED_STORAGE_KEY]: hugeFeed }
  })
  const worker = await mountWorker(main, { host })
  await flush()

  const state = await worker.request('getState')
  const bytes = Buffer.byteLength(JSON.stringify(state), 'utf8')
  assert.ok(bytes <= 200 * 1024, `expected getState payload <= 200 KiB, got ${bytes}`)
  assert.equal(state.feed.length, 50)
  assert.ok(state.feed.every((item) => item.text.length <= 500))

  // Rapid sequential mutations chained in microtasks must all settle with the latest state published.
  const b1 = await worker.request('addBot', { serverUrl: SERVER_A, token: TOKEN_A, label: 'Start', autoForwardMode: 'off' })
  assert.equal(b1.ok, true)
  const updates: Promise<unknown>[] = []
  for (let i = 1; i <= 5; i += 1) {
    updates.push(
      Promise.resolve().then(() =>
        worker.request('updateBot', { botId: b1.botId!, label: `Step-${i}` })
      )
    )
  }
  await Promise.all(updates)
  await flush(16)
  const latestPost = worker.posts[worker.posts.length - 1]?.payload as {
    bots?: { id: string; label: string }[]
  }
  assert.equal(latestPost.bots?.find((b) => b.id === b1.botId)?.label, 'Step-5')
})
