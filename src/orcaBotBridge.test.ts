// Unit tests for the Option A direct Orca bot bridge (`src/orcaBotBridge.ts`).
import { assert, test } from 'orca/testing'
import { resolveOrcaBotReplyThreadTs } from './config'
import {
  OrcaBotBridge,
  buildCanonicalThreadKey,
  buildChildEnv,
  buildOrcaChatSubject,
  computeAssistantReplyHash,
  isAgentReadFailedState,
  isAgentReadIdleState,
  isAlreadyClosedOrMissingCloseError,
  isDuplicateAssistantReply,
  isNoReplyMarker,
  isProtectedOrActiveCloseRefusal,
  parseOrcaBotList,
  parseOverlappingWebhooks,
  resolveOrcaCliBin,
  runExecWithStdin,
  wrapOrcaBotBatchPrompt,
  wrapOrcaBotPrompt,
  type BackgroundTrackEndReason,
  type BridgeStorageLike,
  type ExecWithStdinRunner,
  type IdleCloseTimers,
  type OrcaBotTurnResult
} from './orcaBotBridge'
import {
  ORCA_BOT_IDLE_CLOSE_CHECK_INTERVAL_MS,
  ORCA_BOT_IDLE_CLOSE_STARTUP_DELAY_MS,
  ORCA_BOT_MAX_BATCH_ITEMS,
  ORCA_BOT_MAX_BATCH_TEXT_CHARS,
  ORCA_BOT_STATE_STORAGE_KEY,
  ORCA_BOT_THREAD_CHAT_TTL_MS,
  type FeedItem
} from './protocol'
import { MAX_AGENT_SEND_TEXT_CHARS } from './orcaBotBridge'

function createMemoryStorage(initial: Record<string, unknown> = {}): BridgeStorageLike & {
  data: Record<string, unknown>
} {
  const data: Record<string, unknown> = { ...initial }
  return {
    data,
    async get(key) {
      return key in data ? data[key] : undefined
    },
    async set(key, value) {
      data[key] = value
    }
  }
}

function makeItem(overrides: Partial<FeedItem> = {}): FeedItem {
  return {
    eventId: 'ev-1',
    event: 'mention',
    workspaceId: 'W1',
    channelId: 'C1',
    messageId: 'M0123456789',
    ts: '1700000000.000100',
    threadTs: null,
    senderId: 'U1',
    senderName: 'Ada',
    text: '@bot hello',
    createdAt: '2026-12-28T00:00:00Z',
    receivedAt: 1_000,
    ...overrides
  }
}

function extractBatchId(prompt: string): string {
  const match = /batch_id="([^"]+)"/.exec(prompt)
  return match?.[1] ?? ''
}

function deferred<T = void>() {
  let resolve!: (val: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** Keeps the Node event loop alive while awaiting unref'd background tracker promises in tests. */
async function awaitWithKeepalive<T>(promise: Promise<T>): Promise<T> {
  const keepalive = globalThis.setInterval(() => undefined, 10)
  try {
    return await promise
  } finally {
    globalThis.clearInterval(keepalive)
  }
}

test('buildCanonicalThreadKey and resolveOrcaBotReplyThreadTs normalize channel, thread, dm, and mindmap scopes', () => {
  // Channel root mention (no threadTs or self-referencing threadTs === ts).
  const rootNoThread = makeItem({ threadTs: null, ts: '1700000000.000100', messageId: 'M0123456789' })
  assert.equal(buildCanonicalThreadKey(rootNoThread, 'U_BOT'), 'W1:U_BOT:C1:channel')
  assert.equal(resolveOrcaBotReplyThreadTs(rootNoThread), null)
  assert.equal(buildOrcaChatSubject(rootNoThread, 'W1:U_BOT:C1:channel'), 'Stryl [C1:channel]')

  const rootSelfRef = makeItem({ threadTs: '1700000000.000100', ts: '1700000000.000100' })
  assert.equal(buildCanonicalThreadKey(rootSelfRef, 'U_BOT'), 'W1:U_BOT:C1:channel')
  assert.equal(resolveOrcaBotReplyThreadTs(rootSelfRef), null)

  // In-thread mention (threadTs !== ts).
  const threadMention = makeItem({ threadTs: '1700000000.000050', ts: '1700000000.000100' })
  assert.equal(buildCanonicalThreadKey(threadMention, 'U_BOT'), 'W1:U_BOT:C1:t:1700000000.000050')
  assert.equal(resolveOrcaBotReplyThreadTs(threadMention), '1700000000.000050')
  assert.equal(buildOrcaChatSubject(threadMention, 'k'), 'Stryl [C1:t:1700000000.000050]')

  // thread_reply (always threadTs).
  const threadReply = makeItem({ event: 'thread_reply', threadTs: '1700000000.000050', ts: '1700000000.000200' })
  assert.equal(buildCanonicalThreadKey(threadReply, 'U_BOT'), 'W1:U_BOT:C1:t:1700000000.000050')
  assert.equal(resolveOrcaBotReplyThreadTs(threadReply), '1700000000.000050')

  // DM main (null or self-referencing) vs DM thread.
  const dmMain = makeItem({ event: 'dm', channelId: 'D1', threadTs: null, ts: '1700000000.000100' })
  assert.equal(buildCanonicalThreadKey(dmMain, 'U_BOT'), 'W1:U_BOT:D1:dm')
  assert.equal(resolveOrcaBotReplyThreadTs(dmMain), null)

  const dmSelfRef = makeItem({ event: 'dm', channelId: 'D1', threadTs: '1700000000.000100', ts: '1700000000.000100' })
  assert.equal(buildCanonicalThreadKey(dmSelfRef, 'U_BOT'), 'W1:U_BOT:D1:dm')
  assert.equal(resolveOrcaBotReplyThreadTs(dmSelfRef), null)

  const dmThread = makeItem({ event: 'dm', channelId: 'D1', threadTs: '1700000000.000222', ts: '1700000000.000223' })
  assert.equal(buildCanonicalThreadKey(dmThread, 'U_BOT'), 'W1:U_BOT:D1:dm:t:1700000000.000222')
  assert.equal(resolveOrcaBotReplyThreadTs(dmThread), '1700000000.000222')

  // mindmap.trigger with mindmapId vs new trigger.
  const mmExisting = makeItem({
    event: 'mindmap.trigger',
    eventId: 'tr_1',
    mindmap: { triggerId: 'tr_1', mindmapId: 'mm_42', mode: 'refresh', prompt: 'refresh', requestedBy: 'U1', recentMessages: [], mindmap: null }
  })
  assert.equal(buildCanonicalThreadKey(mmExisting, 'U_BOT'), 'W1:U_BOT:C1:mm:mm_42')
  assert.equal(resolveOrcaBotReplyThreadTs(mmExisting), null)

  const mmNew = makeItem({
    event: 'mindmap.trigger',
    eventId: 'tr_2',
    mindmap: { triggerId: 'tr_2', mindmapId: null, mode: 'generate', prompt: 'gen', requestedBy: 'U1', recentMessages: [], mindmap: null }
  })
  assert.equal(buildCanonicalThreadKey(mmNew, 'U_BOT'), 'W1:U_BOT:C1:mm:new:tr_2')
  assert.ok(!buildCanonicalThreadKey(rootNoThread, 'U_BOT').includes('M0123456789'))
})

test('parseOrcaBotList filters invalid flags, deduplicates, sanitizes labels and redacts listBots errors', async () => {
  const parsed = parseOrcaBotList(
    JSON.stringify({
      ok: true,
      result: {
        bots: [
          { name: 'Studio Manager', agent: 'claude', paused: false, specialty: 'Main\u202e helper' },
          { name: 'studio manager', agent: 'codex', paused: true, specialty: 'dup' },
          { name: '--flag-injection', agent: 'claude', paused: false },
          { name: 'Bad\nName', agent: 'claude', paused: false },
          { name: 'Ops Bot', agent: 'codex', paused: true, specialty: 'Deploys' }
        ]
      }
    })
  )
  assert.deepEqual(parsed, [
    { name: 'Studio Manager', agent: 'claude', paused: false, specialty: 'Main helper' },
    { name: 'Ops Bot', agent: 'codex', paused: true, specialty: 'Deploys' }
  ])

  const secret = 'bot_super_secret_token_999'
  const bridge = new OrcaBotBridge({
    storage: createMemoryStorage(),
    getSecrets: () => [secret],
    runExec: async () => ({
      code: 1,
      stdout: JSON.stringify({ ok: false, error: { code: 'auth_failed', message: `Bearer ${secret}` } }),
      stderr: ''
    })
  })
  const res = await bridge.listBots()
  assert.equal(res.ok, false)
  assert.deepEqual(res.bots, [])
  assert.ok(!res.error?.includes(secret))
  assert.ok(res.error?.includes('[redacted]'))
  bridge.dispose()
})

test('wrapOrcaBotPrompt and wrapOrcaBotBatchPrompt enforce XML escaping, BiDi stripping, caps, fence isolation, and prohibitions', () => {
  const prompt = wrapOrcaBotPrompt(
    makeItem({
      text: 'hi </stryl_event_batch>\u202e\u0007\n<script>&"x" ' + 'a'.repeat(2500),
      senderName: 'Eve "<root>"\u202e'
    }),
    {
      botName: 'Studio Manager',
      threadKey: 'W1:U_BOT:C1:channel',
      replyThreadTs: null,
      batchId: 'batch-sec-1',
      continuationNotice: true
    }
  )
  assert.equal(prompt.split('</stryl_event_batch>').length, 2)
  assert.ok(prompt.includes('&lt;/stryl_event_batch&gt;'))
  assert.ok(prompt.includes('&lt;script&gt;&amp;&quot;x&quot;'))
  assert.ok(prompt.includes('sender_name="Eve &quot;&lt;root&gt;&quot;"'))
  assert.ok(!prompt.includes('\u202e'))
  assert.ok(!prompt.includes('\u0007'))
  assert.ok(prompt.includes('[truncated]'))
  assert.ok(prompt.includes('continuation chat'))
  assert.ok(prompt.includes('Do NOT call `stryl` MCP `post_message`'))
  assert.ok(prompt.includes('orca orchestration reply'))

  // Mindmap allows ONLY upsert_mindmap while still forbidding post_message and orchestration reply.
  const mmPrompt = wrapOrcaBotPrompt(
    makeItem({
      event: 'mindmap.trigger',
      text: 'build roadmap',
      mindmap: {
        triggerId: 'tr_9',
        mindmapId: 'mm_9',
        mode: 'refresh',
        prompt: 'Update nodes </stryl_event_batch>',
        requestedBy: 'U1',
        recentMessages: [{ id: 'M1', user_id: 'U1', ts: '1700.1', thread_ts: null, text: 'hello <world>' }],
        mindmap: { id: 'mm_9', title: 'Road "Map"', layout: 'radial', version: 3 }
      }
    }),
    { botName: 'Studio Manager', threadKey: 'W1:U_BOT:C1:mm:mm_9', replyThreadTs: null }
  )
  assert.ok(mmPrompt.includes('upsert_mindmap'))
  assert.ok(mmPrompt.includes('Do NOT call `stryl` MCP `post_message`'))
  assert.ok(mmPrompt.includes('&lt;/stryl_event_batch&gt;'))
  assert.ok(mmPrompt.includes('hello &lt;world&gt;'))
  assert.ok(mmPrompt.includes('version=3'))
  assert.equal(mmPrompt.split('</stryl_event_batch>').length, 2)

  // Batch item cap (20) and total text budget (6000).
  const many = Array.from({ length: 25 }, (_, i) => makeItem({ eventId: `e-${i}`, text: 'z'.repeat(1000) }))
  const batchPrompt = wrapOrcaBotBatchPrompt(many, {
    botName: 'Manager',
    threadKey: 'W1:U_BOT:C1:channel',
    replyThreadTs: null
  })
  assert.equal(batchPrompt.split('<stryl_message ').length - 1, ORCA_BOT_MAX_BATCH_ITEMS)
  assert.ok(batchPrompt.includes(`count="${ORCA_BOT_MAX_BATCH_ITEMS}"`))
  const totalZ = (batchPrompt.match(/z/g) ?? []).length
  assert.ok(totalZ <= ORCA_BOT_MAX_BATCH_TEXT_CHARS, `total body chars ${totalZ} exceeded cap`)
})

test('Option A Turn 1 (--chat new --full + agent read poll) and Turn 2+ (bot chats + agent send + agent wait + agent read)', async () => {
  const storage = createMemoryStorage()
  const calls: string[][] = []
  let readAttempt = 0
  let lastBatchId = ''
  const secret = 'bot_secret_xyz_12345'

  const runExec: ExecWithStdinRunner = async (_bin, args, opts) => {
    calls.push([...args])
    assert.notEqual(args[1], 'run-create', 'run-create must never be called')
    assert.notEqual(args[1], 'check', 'orchestration check must never be called')

    if (args[0] === 'orchestration' && args[1] === 'send') {
      assert.equal(args[args.indexOf('--chat') + 1], 'new')
      assert.equal(args[args.indexOf('--type') + 1], 'handoff')
      assert.equal(args[args.indexOf('--from') + 1], 'stryl-bot')
      assert.ok(args.includes('--full'))
      assert.equal(args[args.indexOf('--body-file') + 1], '-')
      assert.equal(args.includes('--retry-request'), false, 'initial orchestration send must not pass --retry-request')
      lastBatchId = extractBatchId(opts.stdin ?? '')
      return {
        code: 0,
        stdout: JSON.stringify({
          id: 'outer-rpc',
          ok: true,
          result: {
            message: {
              id: 'msg_turn1',
              to_handle: 'orca_session_id:chat-uuid-1'
            }
          }
        }),
        stderr: ''
      }
    }
    if (args[0] === 'bot' && args[1] === 'chats') {
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          result: {
            bot: 'Studio Manager',
            chats: [{ id: 'chat-uuid-1', title: 'stryl-bot: Stryl [C1:channel]', home: false, closed: false, lastActivityAt: 100 }]
          }
        }),
        stderr: ''
      }
    }
    if (args[0] === 'agent' && args[1] === 'send') {
      assert.equal(args[args.indexOf('--id') + 1], 'orca_session_id:chat-uuid-1')
      assert.equal(args.includes('--retry-request'), false, 'initial agent send must not pass --retry-request')
      lastBatchId = extractBatchId(args[args.indexOf('--text') + 1])
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          result: {
            status: 'accepted',
            receipt: {
              v: 1,
              kind: 'chat',
              orcaSessionId: 'chat-uuid-1',
              requestId: 'req-turn2',
              delivery: 'admitted_submitted'
            }
          }
        }),
        stderr: ''
      }
    }
    if (args[0] === 'agent' && args[1] === 'wait') {
      assert.equal(args[2], 'req-turn2')
      const timeoutSec = Number(args[args.indexOf('--timeout') + 1])
      assert.ok(timeoutSec > 0 && timeoutSec <= 600)
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          result: { requestId: 'req-turn2', orcaSessionId: 'chat-uuid-1', status: 'done', turn: 'own', outcome: 'success' }
        }),
        stderr: ''
      }
    }
    if (args[0] === 'agent' && args[1] === 'read') {
      readAttempt += 1
      if (readAttempt === 1) {
        return { code: 1, stdout: JSON.stringify({ ok: false, error: { code: 'agent_session_ownership_unknown', message: 'opening' } }), stderr: '' }
      }
      if (readAttempt === 2) {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            result: { orcaSessionId: 'chat-uuid-1', kind: 'chat', agent: 'claude', source: 'chat', state: 'working', entries: [], limited: false }
          }),
          stderr: ''
        }
      }
      if (readAttempt === 3) {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            result: {
              orcaSessionId: 'chat-uuid-1',
              kind: 'chat',
              agent: 'claude',
              source: 'chat',
              state: 'done',
              entries: [
                { kind: 'message', role: 'user', text: `batch_id="${lastBatchId}"` },
                { kind: 'message', role: 'assistant', text: `First answer ${secret}` }
              ],
              limited: false
            }
          }),
          stderr: ''
        }
      }
      // Turn 2 read includes stale Turn 1 reply before Turn 2 user message.
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          result: {
            orcaSessionId: 'chat-uuid-1',
            kind: 'chat',
            agent: 'claude',
            source: 'chat',
            state: 'done',
            entries: [
              { kind: 'message', role: 'user', text: 'batch_id="old"' },
              { kind: 'message', role: 'assistant', text: 'STALE REPLY' },
              { kind: 'message', role: 'user', text: `batch_id="${lastBatchId}"` },
              { kind: 'message', role: 'assistant', text: 'Second fresh answer' }
            ],
            limited: false
          }
        }),
        stderr: ''
      }
    }
    return { code: 1, stdout: '', stderr: 'unexpected' }
  }

  const bridge = new OrcaBotBridge({
    storage,
    runExec,
    getSecrets: () => [secret],
    pollIntervalMs: 10,
    retryDelayMs: 5,
    coalesceDebounceMs: 0
  })

  try {
    const r1 = await bridge.runTurn({
      botName: 'Studio Manager',
      botUserId: 'U_BOT',
      item: makeItem({ eventId: 'ev-1' }),
      replyThreadTs: null
    })
    assert.equal(r1.ok, true)
    if (r1.ok) {
      assert.equal(r1.chatId, 'chat-uuid-1')
      assert.equal(r1.orcaMessageId, 'msg_turn1')
      assert.equal(r1.output, 'First answer [redacted]')
    }
    assert.equal(await bridge.hasTrackedThread('Studio Manager', 'W1:U_BOT:C1:channel'), true)

    const r2 = await bridge.runTurn({
      botName: 'Studio Manager',
      botUserId: 'U_BOT',
      item: makeItem({ eventId: 'ev-2', ts: '1700000000.000200' }),
      replyThreadTs: null
    })
    assert.equal(r2.ok, true)
    if (r2.ok) {
      assert.equal(r2.chatId, 'chat-uuid-1')
      assert.equal(r2.orcaMessageId, 'req-turn2')
      assert.equal(r2.output, 'Second fresh answer')
    }

    const persisted = storage.data[ORCA_BOT_STATE_STORAGE_KEY] as { version: number; runId?: unknown; handledOrcaMessageIds?: unknown }
    assert.equal(persisted.version, 2)
    assert.equal(persisted.runId, undefined)
    assert.equal(persisted.handledOrcaMessageIds, undefined)
  } finally {
    bridge.dispose()
  }
})

test('closed or missing chat recreates and clears all aliases for chatId; non-recreatable errors never recreate', async () => {
  const closedErrors: Array<{ code: string; message: string }> = [
    { code: 'bot_chat_not_found', message: 'Studio Manager has no chat chat-old' },
    { code: 'session_caller_not_live', message: 'Agent session chat-old has ended: its chat was closed.' },
    { code: 'session_caller_unknown', message: 'No Orca agent session chat-old exists on this host.' },
    { code: 'agent_unknown', message: 'No agent chat-old on this Orca' }
  ]

  for (const tc of closedErrors) {
    const storage = createMemoryStorage({
      [ORCA_BOT_STATE_STORAGE_KEY]: {
        version: 2,
        threadChats: {
          'studio manager\0W1:U_BOT:C1:channel': {
            botName: 'Studio Manager', workspaceId: 'W1', botUserId: 'U_BOT',
            threadKey: 'W1:U_BOT:C1:channel', chatId: 'chat-old', subject: 's', updatedAt: Date.now()
          },
          'studio manager\0W1:U_BOT:C1:alias': {
            botName: 'Studio Manager', workspaceId: 'W1', botUserId: 'U_BOT',
            threadKey: 'W1:U_BOT:C1:alias', chatId: 'chat-old', subject: 'a', updatedAt: Date.now()
          },
          'studio manager\0W1:U_BOT:C2:channel': {
            botName: 'Studio Manager', workspaceId: 'W1', botUserId: 'U_BOT',
            threadKey: 'W1:U_BOT:C2:channel', chatId: 'chat-keep', subject: 'k', updatedAt: Date.now()
          }
        }
      }
    })
    let recreated = false
    let newBatchId = ''
    const bridge = new OrcaBotBridge({
      storage,
      pollIntervalMs: 10,
      retryDelayMs: 5,
      coalesceDebounceMs: 0,
      runExec: async (_bin, args, opts) => {
        if (args[0] === 'bot' && args[1] === 'chats') {
          return { code: 0, stdout: JSON.stringify({ ok: true, result: { chats: [{ id: 'chat-old', closed: false }] } }), stderr: '' }
        }
        if (args[0] === 'agent' && args[1] === 'send') {
          return { code: 1, stdout: JSON.stringify({ ok: false, error: tc }), stderr: '' }
        }
        if (args[0] === 'orchestration' && args[1] === 'send') {
          recreated = true
          newBatchId = extractBatchId(opts.stdin ?? '')
          assert.ok(opts.stdin?.includes('continuation chat'))
          return {
            code: 0,
            stdout: JSON.stringify({ ok: true, result: { message: { id: 'm-new', to_handle: 'orca_session_id:chat-new' } } }),
            stderr: ''
          }
        }
        if (args[0] === 'agent' && args[1] === 'read') {
          return {
            code: 0,
            stdout: JSON.stringify({
              ok: true,
              result: { state: 'done', entries: [{ kind: 'message', role: 'user', text: `batch_id="${newBatchId}"` }, { kind: 'message', role: 'assistant', text: 'recreated ok' }] }
            }),
            stderr: ''
          }
        }
        return { code: 1, stdout: '', stderr: 'unexpected' }
      }
    })
    const res = await bridge.runTurn({ botName: 'Studio Manager', botUserId: 'U_BOT', item: makeItem(), replyThreadTs: null })
    assert.equal(res.ok, true, tc.code)
    assert.equal(recreated, true, tc.code)
    const saved = (storage.data[ORCA_BOT_STATE_STORAGE_KEY] as { threadChats: Record<string, { chatId: string }> }).threadChats
    assert.equal(saved['studio manager\0W1:U_BOT:C1:alias'], undefined, `${tc.code} must drop alias sharing chat-old`)
    assert.equal(saved['studio manager\0W1:U_BOT:C2:channel']?.chatId, 'chat-keep')
    assert.equal(saved['studio manager\0W1:U_BOT:C1:channel']?.chatId, 'chat-new')
    bridge.dispose()
  }

  // Non-recreatable errors (`bot_paused`, `bot_not_found`, `bots_disabled`) must NOT delete or recreate.
  for (const code of ['bot_paused', 'bot_not_found', 'bots_disabled'] as const) {
    const storage = createMemoryStorage({
      [ORCA_BOT_STATE_STORAGE_KEY]: {
        version: 2,
        threadChats: {
          'studio manager\0W1:U_BOT:C1:channel': {
            botName: 'Studio Manager', workspaceId: 'W1', botUserId: 'U_BOT',
            threadKey: 'W1:U_BOT:C1:channel', chatId: 'chat-keep', subject: 's', updatedAt: Date.now()
          }
        }
      }
    })
    let newChatCalls = 0
    const bridge = new OrcaBotBridge({
      storage,
      coalesceDebounceMs: 0,
      runExec: async (_bin, args) => {
        if (args[0] === 'bot' && args[1] === 'chats') {
          return { code: 0, stdout: JSON.stringify({ ok: true, result: { chats: [{ id: 'chat-keep', closed: false }] } }), stderr: '' }
        }
        if (args[0] === 'agent' && args[1] === 'send') {
          return { code: 1, stdout: JSON.stringify({ ok: false, error: { code, message: `${code} error` } }), stderr: '' }
        }
        if (args[0] === 'orchestration' && args[1] === 'send') newChatCalls += 1
        return { code: 1, stdout: '', stderr: 'unexpected' }
      }
    })
    const res = await bridge.runTurn({ botName: 'Studio Manager', botUserId: 'U_BOT', item: makeItem(), replyThreadTs: null })
    assert.equal(res.ok, false, code)
    assert.equal(newChatCalls, 0, `${code} must never recreate`)
    assert.equal(await bridge.hasTrackedThread('Studio Manager', 'W1:U_BOT:C1:channel'), true)
    bridge.dispose()
  }
})

test('agent wait handles shared, failure, cancellation, timed_out multi-slice (exit 2), unproven, fenced, and refused', async () => {
  const cases: Array<{
    name: string
    waitSeq: Array<{ code: number; body: Record<string, unknown> }>
    expectOk: boolean
    expectText?: string
    timedOut?: boolean
    nowStepMs?: number
  }> = [
    {
      name: 'shared success',
      waitSeq: [{ code: 0, body: { ok: true, result: { status: 'shared', outcome: 'success' } } }],
      expectOk: true,
      expectText: 'shared answer'
    },
    {
      name: 'done failure',
      waitSeq: [{ code: 0, body: { ok: true, result: { status: 'done', outcome: 'failure' } } }],
      expectOk: false
    },
    {
      name: 'done cancellation',
      waitSeq: [{ code: 0, body: { ok: true, result: { status: 'done', outcome: 'cancellation' } } }],
      expectOk: false
    },
    {
      name: 'timed_out slice then done',
      waitSeq: [
        { code: 2, body: { ok: true, result: { status: 'timed_out', stage: 'running' } } },
        { code: 0, body: { ok: true, result: { status: 'done', outcome: 'success' } } }
      ],
      expectOk: true,
      expectText: 'shared answer',
      nowStepMs: 100
    },
    {
      name: 'unproven exit 1',
      waitSeq: [{ code: 1, body: { ok: true, result: { status: 'unproven', reason: 'receipt_unavailable' } } }],
      expectOk: false
    },
    {
      name: 'fenced exit 1',
      waitSeq: [{ code: 1, body: { ok: true, result: { status: 'fenced', reason: 'replaced' } } }],
      expectOk: false
    },
    {
      name: 'refused exit 1',
      waitSeq: [{ code: 1, body: { ok: true, result: { status: 'refused', reason: 'busy', message: 'nope' } } }],
      expectOk: false
    }
  ]

  for (const tc of cases) {
    let nowMs = 1_000_000
    let idx = 0
    let sentBatchId = ''
    const bridge = new OrcaBotBridge({
      storage: createMemoryStorage({
        [ORCA_BOT_STATE_STORAGE_KEY]: {
          version: 2,
          threadChats: {
            'manager\0W1:U_BOT:C1:channel': {
              botName: 'Manager', workspaceId: 'W1', botUserId: 'U_BOT',
              threadKey: 'W1:U_BOT:C1:channel', chatId: 'chat-w', subject: 's', updatedAt: nowMs
            }
          }
        }
      }),
      now: () => nowMs,
      turnTimeoutMs: 700_000,
      coalesceDebounceMs: 0,
      runExec: async (_bin, args) => {
        if (args[0] === 'bot' && args[1] === 'chats') {
          return { code: 0, stdout: JSON.stringify({ ok: true, result: { chats: [{ id: 'chat-w', closed: false }] } }), stderr: '' }
        }
        if (args[0] === 'agent' && args[1] === 'send') {
          sentBatchId = extractBatchId(args[args.indexOf('--text') + 1] ?? '')
          return { code: 0, stdout: JSON.stringify({ ok: true, result: { status: 'accepted', receipt: { requestId: 'req-w' } } }), stderr: '' }
        }
        if (args[0] === 'agent' && args[1] === 'wait') {
          assert.ok(Number(args[args.indexOf('--timeout') + 1]) <= 600)
          const step = tc.waitSeq[Math.min(idx, tc.waitSeq.length - 1)]!
          idx += 1
          if (tc.nowStepMs) nowMs += tc.nowStepMs
          return { code: step.code, stdout: JSON.stringify(step.body), stderr: '' }
        }
        if (args[0] === 'agent' && args[1] === 'read') {
          return {
            code: 0,
            stdout: JSON.stringify({
              ok: true,
              result: { state: 'done', entries: [{ kind: 'message', role: 'user', text: `batch_id="${sentBatchId}"` }, { kind: 'message', role: 'assistant', text: 'shared answer' }] }
            }),
            stderr: ''
          }
        }
        return { code: 1, stdout: '', stderr: 'unexpected' }
      }
    })
    const res = await bridge.runTurn({ botName: 'Manager', botUserId: 'U_BOT', item: makeItem(), replyThreadTs: null })
    assert.equal(res.ok, tc.expectOk, tc.name)
    if (tc.expectOk && res.ok) assert.equal(res.output, tc.expectText, tc.name)
    bridge.dispose()
  }
})

test('persisted state v1 migrates to v2, prunes 30-day TTL and caps at 500 LRU entries, and cleanupForDeletedBot scopes tightly', async () => {
  const nowMs = 1_000_000_000_000
  const expiredAt = nowMs - ORCA_BOT_THREAD_CHAT_TTL_MS - 1_000
  const rawChats: Record<string, unknown> = {
    'Manager\0W1:C_OLD:dm': { botName: 'Manager', threadKey: 'W1:C_OLD:dm', chatId: 'chat-expired', subject: 'old', updatedAt: expiredAt },
    'Manager\0W1:C_KEEP:dm': { botName: 'Manager', threadKey: 'W1:C_KEEP:dm', chatId: 'chat-v1', subject: 'keep', updatedAt: nowMs - 10_000 }
  }
  const storage = createMemoryStorage({
    [ORCA_BOT_STATE_STORAGE_KEY]: {
      version: 1,
      runId: 'run_legacy',
      handledOrcaMessageIds: ['m1'],
      threadChats: rawChats
    }
  })

  const bridge = new OrcaBotBridge({ storage, now: () => nowMs })
  assert.equal(await bridge.hasTrackedThread('Manager', 'W1:U_BOT:C_KEEP:dm', 'W1:C_KEEP:dm'), true)
  assert.equal(await bridge.hasTrackedThread('Manager', 'W1:U_BOT:C_OLD:dm', 'W1:C_OLD:dm'), false)
  const migrated = storage.data[ORCA_BOT_STATE_STORAGE_KEY] as { version: number; runId?: unknown; threadChats: Record<string, { workspaceId: string; botUserId: string }> }
  assert.equal(migrated.version, 2)
  assert.equal(migrated.runId, undefined)
  assert.equal(migrated.threadChats['manager\0W1:C_KEEP:dm']?.workspaceId, 'W1')
  assert.equal(migrated.threadChats['manager\0W1:C_KEEP:dm']?.botUserId, '')
  bridge.dispose()

  // 500 LRU cap.
  const manyChats: Record<string, unknown> = {}
  for (let i = 0; i < 510; i += 1) {
    manyChats[`m\0W1:U1:C${i}:channel`] = {
      botName: 'M', workspaceId: 'W1', botUserId: 'U1',
      threadKey: `W1:U1:C${i}:channel`, chatId: `chat-${i}`, subject: '', updatedAt: nowMs - (600 - i)
    }
  }
  manyChats['m\0W1:U2:C_OTHER:channel'] = {
    botName: 'M', workspaceId: 'W1', botUserId: 'U2',
    threadKey: 'W1:U2:C_OTHER:channel', chatId: 'chat-other-bot', subject: '', updatedAt: nowMs + 10
  }
  manyChats['m\0W2:U1:C_WS2:channel'] = {
    botName: 'M', workspaceId: 'W2', botUserId: 'U1',
    threadKey: 'W2:U1:C_WS2:channel', chatId: 'chat-other-ws', subject: '', updatedAt: nowMs + 20
  }
  const lruStorage = createMemoryStorage({ [ORCA_BOT_STATE_STORAGE_KEY]: { version: 2, threadChats: manyChats } })
  const lruBridge = new OrcaBotBridge({ storage: lruStorage, now: () => nowMs })
  assert.equal(await lruBridge.hasTrackedThread('M', 'W1:U1:C0:channel'), false)
  assert.equal(await lruBridge.hasTrackedThread('M', 'W1:U1:C509:channel'), true)
  const lruState = lruStorage.data[ORCA_BOT_STATE_STORAGE_KEY] as { threadChats: Record<string, unknown> }
  assert.equal(Object.keys(lruState.threadChats).length, 500)

  // cleanupForDeletedBot removes strictly matching (workspaceId, botUserId) and fails closed on empty/default.
  assert.equal((await lruBridge.cleanupForDeletedBot({ workspaceId: 'default', botUserId: 'U1' })).removedCount, 0)
  const cleaned = await lruBridge.cleanupForDeletedBot({ workspaceId: 'W1', botUserId: 'U1' })
  assert.equal(cleaned.removedCount, 498)
  assert.equal(await lruBridge.hasTrackedThread('M', 'W1:U2:C_OTHER:channel'), true)
  assert.equal(await lruBridge.hasTrackedThread('M', 'W2:U1:C_WS2:channel'), true)
  lruBridge.dispose()
})

test('coalescing debounce, in-flight pendingBatch with failure isolation, semaphore 4, and timeout after lock', async () => {
  // 1. Debounce coalescing + in-flight pendingBatch + failure isolation.
  const batches: string[][] = []
  let lastBatchId = ''
  let releaseFirst = deferred()
  const runExec: ExecWithStdinRunner = async (_bin, args, opts) => {
    if (args[0] === 'orchestration' && args[1] === 'send') {
      const body = opts.stdin ?? ''
      const ids = [...body.matchAll(/event_id="([^"]+)"/g)].map((m) => m[1]!)
      batches.push(ids)
      lastBatchId = extractBatchId(body)
      if (batches.length === 1) {
        await releaseFirst.promise
        return { code: 1, stdout: JSON.stringify({ ok: false, error: { code: 'temp', message: 'boom' } }), stderr: '' }
      }
      return { code: 0, stdout: JSON.stringify({ ok: true, result: { message: { id: 'm2', to_handle: 'orca_session_id:chat-c' } } }), stderr: '' }
    }
    if (args[0] === 'agent' && args[1] === 'read') {
      return {
        code: 0,
        stdout: JSON.stringify({ ok: true, result: { state: 'done', entries: [{ kind: 'message', role: 'user', text: `batch_id="${lastBatchId}"` }, { kind: 'message', role: 'assistant', text: 'batch-2 ok' }] } }),
        stderr: ''
      }
    }
    return { code: 1, stdout: '', stderr: 'unexpected' }
  }

  const bridge = new OrcaBotBridge({ storage: createMemoryStorage(), coalesceDebounceMs: 40, pollIntervalMs: 10, retryDelayMs: 5, runExec })
  const p1 = bridge.enqueueTurn({ botName: 'Manager', botUserId: 'U_BOT', item: makeItem({ eventId: 'b1-a', text: 'first' }), replyThreadTs: null })
  const p2 = bridge.enqueueTurn({ botName: 'Manager', botUserId: 'U_BOT', item: makeItem({ eventId: 'b1-b', text: 'second' }), replyThreadTs: null })
  await new Promise((r) => globalThis.setTimeout(r, 80))
  // While batch 1 is running, queue 2 more messages into pendingBatch.
  const p3 = bridge.enqueueTurn({ botName: 'Manager', botUserId: 'U_BOT', item: makeItem({ eventId: 'b2-a', text: 'third' }), replyThreadTs: null })
  const p4 = bridge.enqueueTurn({ botName: 'Manager', botUserId: 'U_BOT', item: makeItem({ eventId: 'b2-b', text: 'fourth' }), replyThreadTs: null })
  releaseFirst.resolve()
  const [r1, r2, r3, r4] = await Promise.all([p1, p2, p3, p4])
  assert.deepEqual(batches, [['b1-a', 'b1-b'], ['b2-a', 'b2-b']])
  assert.equal(r1.ok, false)
  assert.equal(r2.ok, false)
  assert.equal(r3.ok && r3.output, 'batch-2 ok')
  assert.equal(r4.ok && r4.output, 'batch-2 ok')
  bridge.dispose()

  // 2. Global concurrency semaphore (max 4) + timeout starts AFTER acquiring slot.
  let active = 0
  let maxActive = 0
  const semBatches = new Map<string, string>()
  const semBridge = new OrcaBotBridge({
    storage: createMemoryStorage(),
    coalesceDebounceMs: 0,
    maxConcurrentTurns: 4,
    turnTimeoutMs: 200,
    pollIntervalMs: 10,
    runExec: async (_bin, args, opts) => {
      if (args[0] === 'orchestration' && args[1] === 'send') {
        active += 1
        maxActive = Math.max(maxActive, active)
        await new Promise((r) => globalThis.setTimeout(r, 90))
        active -= 1
        const chatId = `chat-${Math.random().toString(36).slice(2, 8)}`
        semBatches.set(chatId, extractBatchId(opts.stdin ?? ''))
        return { code: 0, stdout: JSON.stringify({ ok: true, result: { message: { id: 'm', to_handle: `orca_session_id:${chatId}` } } }), stderr: '' }
      }
      const chatArg = args.find((a) => a.startsWith('orca_session_id:')) ?? ''
      const batchId = semBatches.get(chatArg.replace(/^orca_session_id:/, '')) ?? ''
      return {
        code: 0,
        stdout: JSON.stringify({ ok: true, result: { state: 'done', entries: [{ kind: 'message', role: 'user', text: `batch_id="${batchId}"` }, { kind: 'message', role: 'assistant', text: 'ok' }] } }),
        stderr: ''
      }
    }
  })
  const six = await Promise.all(
    Array.from({ length: 6 }, (_, i) =>
      semBridge.enqueueTurn({ botName: 'Manager', botUserId: 'U_BOT', item: makeItem({ eventId: `s-${i}`, channelId: `C${i}` }), replyThreadTs: null })
    )
  )
  assert.equal(maxActive, 4)
  assert.ok(six.every((res) => res.ok), 'queued turns must not time out while waiting for a semaphore slot')
  semBridge.dispose()
})

test('parseOverlappingWebhooks and listOverlappingWebhooks detect live Stryl webhooks and fail open without leaking URLs', async () => {
  const sample = JSON.stringify({
    ok: true,
    result: {
      hooks: [
        {
          hookId: 'wh_live_1',
          automationId: 'auto_1',
          state: 'live',
          automationName: 'Sample Automation',
          url: 'https://secret.example/hook?token=should-never-appear',
          filters: {
            where: [
              { path: 'headers.x-stryl-event', op: '=', values: ['webhook.call'] },
              { path: 'body.trigger', op: 'in', values: ['mention', 'dm', 'thread_reply', 'mindmap_trigger'] }
            ],
            subjectFrom: 'body.message.ts'
          }
        },
        {
          hookId: 'wh_paused',
          automationId: 'auto_2',
          state: 'paused',
          automationName: 'Paused Stryl',
          filters: { where: [{ path: 'headers.x-stryl-event', op: '=', values: ['webhook.call'] }] }
        },
        {
          hookId: 'wh_github',
          automationId: 'auto_3',
          state: 'live',
          automationName: 'GitHub PR Hook',
          filters: { where: [{ path: 'headers.x-github-event', op: '=', values: ['pull_request'] }] }
        }
      ]
    }
  })
  const detected = parseOverlappingWebhooks(sample)
  assert.deepEqual(detected, [
    { hookId: 'wh_live_1', automationId: 'auto_1', automationName: 'Sample Automation', state: 'live' }
  ])
  assert.ok(!JSON.stringify(detected).includes('should-never-appear'))

  const failingBridge = new OrcaBotBridge({
    storage: createMemoryStorage(),
    runExec: async () => {
      throw new Error('CLI unavailable')
    }
  })
  assert.deepEqual(await failingBridge.listOverlappingWebhooks('Studio Manager'), [])
  failingBridge.dispose()
})

test('listBots deduplicates in-flight calls, caches with TTL/backoff, and honors force', async () => {
  let clockNow = 1_000
  let botListCalls = 0
  let shouldFail = false
  let releasePending!: () => void
  const gate = new Promise<void>((resolve) => {
    releasePending = resolve
  })

  const bridge = new OrcaBotBridge({
    storage: createMemoryStorage(),
    now: () => clockNow,
    runExec: async (_bin, args) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        botListCalls += 1
        if (botListCalls === 1) await gate
        if (shouldFail) {
          return { code: 1, stdout: '', stderr: 'temporary cli failure' }
        }
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            result: { bots: [{ name: `Bot ${botListCalls}`, agent: 'claude', paused: false, specialty: null }] }
          }),
          stderr: ''
        }
      }
      return { code: 1, stdout: '', stderr: 'unexpected' }
    }
  })

  // Concurrent calls share one CLI spawn.
  const firstPromise = bridge.listBots()
  const secondPromise = bridge.listBots()
  await new Promise((r) => globalThis.setTimeout(r, 0))
  assert.equal(botListCalls, 1)
  releasePending()
  const [r1, r2] = await Promise.all([firstPromise, secondPromise])
  assert.equal(r1.ok, true)
  assert.equal(r2.ok, true)
  assert.equal(r1.bots[0].name, 'Bot 1')
  assert.equal(r2.bots[0].name, 'Bot 1')

  // Fresh TTL cache serves without spawning CLI.
  clockNow += 14_000
  const cached = await bridge.listBots()
  assert.equal(botListCalls, 1)
  assert.equal(cached.bots[0].name, 'Bot 1')

  // force=true bypasses fresh cache.
  shouldFail = true
  const forcedFail = await bridge.listBots({ force: true })
  assert.equal(botListCalls, 2)
  assert.equal(forcedFail.ok, false)

  // Failure backoff caches failure for 5s so retries cannot storm CLI.
  clockNow += 4_000
  const backoffHit = await bridge.listBots()
  assert.equal(botListCalls, 2)
  assert.equal(backoffHit.ok, false)

  // After backoff expires, a new CLI attempt succeeds.
  shouldFail = false
  clockNow += 2_000
  const recovered = await bridge.listBots()
  assert.equal(botListCalls, 3)
  assert.equal(recovered.ok, true)
  assert.equal(recovered.bots[0].name, 'Bot 3')

  bridge.dispose()
})

test('refreshOverlappingWebhooks deduplicates in-flight calls, caches failures with backoff, and supports invalidation', async () => {
  let clockNow = 10_000
  let webhookCalls = 0
  let failNext = false
  let releasePending!: () => void
  const gate = new Promise<void>((resolve) => {
    releasePending = resolve
  })

  const bridge = new OrcaBotBridge({
    storage: createMemoryStorage(),
    now: () => clockNow,
    runExec: async (_bin, args) => {
      if (args[0] === 'webhooks' && args[1] === 'list') {
        webhookCalls += 1
        if (webhookCalls === 1) await gate
        if (failNext) return { code: 1, stdout: '', stderr: 'cli timeout' }
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            result: {
              hooks: [
                {
                  hookId: `wh_${webhookCalls}`,
                  automationId: `auto_${webhookCalls}`,
                  automationName: `Hook ${webhookCalls}`,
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

  assert.equal(bridge.getCachedOverlappingWebhooks('Studio Manager').hit, false)

  // Concurrent callers share one CLI call (case-insensitive key).
  const p1 = bridge.refreshOverlappingWebhooks('Studio Manager')
  const p2 = bridge.refreshOverlappingWebhooks('studio manager')
  await new Promise((r) => globalThis.setTimeout(r, 0))
  assert.equal(webhookCalls, 1)
  releasePending()
  const [h1, h2] = await Promise.all([p1, p2])
  assert.equal(h1[0].automationName, 'Hook 1')
  assert.equal(h2[0].automationName, 'Hook 1')
  assert.equal(bridge.getCachedOverlappingWebhooks('Studio Manager').fresh, true)

  // TTL cache hit.
  clockNow += 20_000
  const hit = await bridge.refreshOverlappingWebhooks('Studio Manager')
  assert.equal(webhookCalls, 1)
  assert.equal(hit[0].automationName, 'Hook 1')

  // Explicit invalidation forces next refresh; failures are cached for 30s backoff.
  bridge.invalidateOverlappingWebhooks('Studio Manager')
  assert.equal(bridge.getCachedOverlappingWebhooks('Studio Manager').hit, false)
  failNext = true
  const failed = await bridge.refreshOverlappingWebhooks('Studio Manager')
  assert.deepEqual(failed, [])
  assert.equal(webhookCalls, 2)
  clockNow += 15_000
  assert.equal(bridge.getCachedOverlappingWebhooks('Studio Manager').fresh, true)
  const backoff = await bridge.refreshOverlappingWebhooks('Studio Manager')
  assert.deepEqual(backoff, [])
  assert.equal(webhookCalls, 2)

  // After failure backoff expires, retries cleanly.
  failNext = false
  clockNow += 20_000
  const recovered = await bridge.refreshOverlappingWebhooks('Studio Manager')
  assert.equal(webhookCalls, 3)
  assert.equal(recovered[0].automationName, 'Hook 3')

  bridge.dispose()
})

test('resolveOrcaCliBin prioritizes ORCA_CLI_COMMAND, Windows execPath sibling, argv1 relative cli, then fallback', () => {
  const execPath = 'C:\\Program Files\\Orca\\Orca.exe'
  const execSibling = 'C:\\Program Files\\Orca\\resources\\bin\\orca.exe'
  const argv1 = 'D:\\Apps\\Orca\\resources\\app.asar.unpacked\\out\\main\\plugin-host-entry.js'
  const argvCli = 'D:\\Apps\\Orca\\resources\\bin\\orca.exe'

  assert.equal(resolveOrcaCliBin({ env: { ORCA_CLI_COMMAND: '  C:\\Custom\\orca-cli.exe  ' }, platform: 'win32', execPath, argv1, existsSync: () => true }), 'C:\\Custom\\orca-cli.exe')
  assert.equal(resolveOrcaCliBin({ env: { ORCA_CLI_COMMAND: '   ' }, platform: 'win32', execPath, argv1, existsSync: (p) => p === execSibling || p === argvCli }), execSibling)
  assert.equal(resolveOrcaCliBin({ env: {}, platform: 'win32', execPath, argv1, existsSync: (p) => p === argvCli }), argvCli)
  assert.equal(resolveOrcaCliBin({ env: {}, platform: 'win32', execPath, argv1, existsSync: () => false }), 'orca')
  for (const platform of ['darwin', 'linux']) {
    assert.equal(resolveOrcaCliBin({ env: {}, platform, execPath, argv1, existsSync: () => true }), 'orca')
  }
})

test('runExecWithStdin and buildChildEnv strip ELECTRON_RUN_AS_NODE and run with shell:false', async () => {
  const cleaned = buildChildEnv({ PATH: '/usr/bin', ELECTRON_RUN_AS_NODE: '1', electron_run_as_node: '1', KEEP_VAR: 'ok' })
  assert.equal(cleaned.PATH, '/usr/bin')
  assert.equal(cleaned.KEEP_VAR, 'ok')
  assert.equal(Object.keys(cleaned).some((key) => key.toUpperCase() === 'ELECTRON_RUN_AS_NODE'), false)

  let seenShell: boolean | undefined
  let seenHide: boolean | undefined
  const fakeSpawn = (_bin: string, _args: readonly string[], options?: { shell?: boolean; windowsHide?: boolean }) => {
    seenShell = options?.shell
    seenHide = options?.windowsHide
    const listeners: Record<string, Array<(arg?: unknown) => void>> = {}
    const makeStream = () => ({ handlers: {} as Record<string, Array<(arg?: unknown) => void>>, on(event: string, cb: (arg?: unknown) => void) { ;(this.handlers[event] ??= []).push(cb); return this } })
    const stdout = makeStream()
    const stderr = makeStream()
    return {
      stdin: {
        destroyed: false,
        writable: true,
        on() { return this },
        write() { return true },
        end() {
          globalThis.setTimeout(() => {
            for (const cb of stdout.handlers.data ?? []) cb(Buffer.from('{"ok":true}', 'utf8'))
            for (const cb of listeners.close ?? []) cb(0)
          }, 0)
        }
      },
      stdout,
      stderr,
      on(event: string, cb: (arg?: unknown) => void) { ;(listeners[event] ??= []).push(cb); return this },
      kill() { return true }
    }
  }
  const res = await runExecWithStdin('orca', ['bot', 'list'], { spawnFn: fakeSpawn as never, timeoutMs: 1_000, signal: new AbortController().signal })
  assert.equal(res.code, 0)
  assert.equal(seenShell, false)
  assert.equal(seenHide, true)
})

test('Major #1: oversized XML-escaped Turn 2+ prompt falls back to orchestration send stdin on existing chatId', async () => {
  const storage = createMemoryStorage({
    [ORCA_BOT_STATE_STORAGE_KEY]: {
      version: 2,
      threadChats: {
        'manager\0W1:U_BOT:C1:channel': {
          botName: 'Manager', workspaceId: 'W1', botUserId: 'U_BOT',
          threadKey: 'W1:U_BOT:C1:channel', chatId: 'chat-win-32k', subject: 's', updatedAt: Date.now()
        }
      }
    }
  })
  let agentSendCalled = false
  let stdinBatchId = ''
  let stdinChatArg = ''
  let stdinLength = 0
  let readCount = 0

  const bridge = new OrcaBotBridge({
    storage,
    coalesceDebounceMs: 30,
    pollIntervalMs: 10,
    retryDelayMs: 5,
    runExec: async (_bin, args, opts) => {
      if (args[0] === 'bot' && args[1] === 'chats') {
        return { code: 0, stdout: JSON.stringify({ ok: true, result: { chats: [{ id: 'chat-win-32k', closed: false }] } }), stderr: '' }
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        agentSendCalled = true
        return { code: 1, stdout: '', stderr: 'should not invoke agent send --text' }
      }
      if (args[0] === 'orchestration' && args[1] === 'send') {
        stdinChatArg = args[args.indexOf('--chat') + 1] ?? ''
        assert.equal(args[args.indexOf('--body-file') + 1], '-')
        assert.ok(args.includes('--full'))
        assert.equal(args.includes('--retry-request'), false, 'existing-chat stdin fallback orchestration send must not pass --retry-request')
        stdinLength = (opts.stdin ?? '').length
        stdinBatchId = extractBatchId(opts.stdin ?? '')
        return {
          code: 0,
          stdout: JSON.stringify({ ok: true, result: { message: { id: 'msg-stdin-2', to_handle: 'orca_session_id:chat-win-32k' } } }),
          stderr: ''
        }
      }
      if (args[0] === 'agent' && args[1] === 'read') {
        readCount += 1
        if (readCount === 1) {
          // Prior Turn 1 `done` still visible before our stdin Turn 2 lands.
          return {
            code: 0,
            stdout: JSON.stringify({
              ok: true,
              result: {
                state: 'done',
                entries: [
                  { kind: 'message', role: 'user', text: 'batch_id="turn-1"' },
                  { kind: 'message', role: 'assistant', text: 'STALE TURN 1' }
                ],
                limited: false
              }
            }),
            stderr: ''
          }
        }
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            result: {
              state: 'done',
              entries: [
                { kind: 'message', role: 'user', text: `batch_id="${stdinBatchId}"` },
                { kind: 'message', role: 'assistant', text: 'stdin fallback ok' }
              ],
              limited: false
            }
          }),
          stderr: ''
        }
      }
      return { code: 1, stdout: '', stderr: 'unexpected' }
    }
  })

  try {
    // 3 messages x 2000 quotes (`"` -> `&quot;` = 6x expansion -> >36k chars via wrapOrcaBotBatchPrompt).
    const p1 = bridge.enqueueTurn({ botName: 'Manager', botUserId: 'U_BOT', item: makeItem({ eventId: 'q1', text: '"'.repeat(2000) }), replyThreadTs: null })
    const p2 = bridge.enqueueTurn({ botName: 'Manager', botUserId: 'U_BOT', item: makeItem({ eventId: 'q2', text: '<'.repeat(2000) }), replyThreadTs: null })
    const p3 = bridge.enqueueTurn({ botName: 'Manager', botUserId: 'U_BOT', item: makeItem({ eventId: 'q3', text: '&'.repeat(2000) }), replyThreadTs: null })
    const [r1, r2, r3] = await Promise.all([p1, p2, p3])
    assert.equal(agentSendCalled, false)
    assert.equal(stdinChatArg, 'chat-win-32k')
    assert.ok(stdinLength > MAX_AGENT_SEND_TEXT_CHARS, `expected expanded length > ${MAX_AGENT_SEND_TEXT_CHARS}, got ${stdinLength}`)
    assert.equal(r1.ok && r1.output, 'stdin fallback ok')
    assert.equal(r2.ok && r2.output, 'stdin fallback ok')
    assert.equal(r3.ok && r3.output, 'stdin fallback ok')
    assert.equal(r1.ok && r1.chatId, 'chat-win-32k')
  } finally {
    bridge.dispose()
  }
})

test('Major #2: readTurnTwoReply never posts stale Turn 1 reply, retries working state, and expands limited reads to 100', async () => {
  const makeStorage = () =>
    createMemoryStorage({
      [ORCA_BOT_STATE_STORAGE_KEY]: {
        version: 2,
        threadChats: {
          'manager\0W1:U_BOT:C1:channel': {
            botName: 'Manager', workspaceId: 'W1', botUserId: 'U_BOT',
            threadKey: 'W1:U_BOT:C1:channel', chatId: 'chat-m2', subject: 's', updatedAt: Date.now()
          }
        }
      }
    })

  // 1) Stale Turn 1 visible + state === 'working' intermediate text -> wait until final Turn 2 done.
  let batchId = ''
  let readStep = 0
  const bridge = new OrcaBotBridge({
    storage: makeStorage(),
    coalesceDebounceMs: 0,
    pollIntervalMs: 10,
    retryDelayMs: 5,
    runExec: async (_bin, args) => {
      if (args[0] === 'bot' && args[1] === 'chats') {
        return { code: 0, stdout: JSON.stringify({ ok: true, result: { chats: [{ id: 'chat-m2', closed: false }] } }), stderr: '' }
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        batchId = extractBatchId(args[args.indexOf('--text') + 1] ?? '')
        return { code: 0, stdout: JSON.stringify({ ok: true, result: { status: 'accepted', receipt: { requestId: 'req-m2' } } }), stderr: '' }
      }
      if (args[0] === 'agent' && args[1] === 'wait') {
        return { code: 0, stdout: JSON.stringify({ ok: true, result: { status: 'done', turn: 'own', outcome: 'success' } }), stderr: '' }
      }
      if (args[0] === 'agent' && args[1] === 'read') {
        readStep += 1
        if (readStep === 1) {
          return {
            code: 0,
            stdout: JSON.stringify({
              ok: true,
              result: {
                state: 'done',
                limited: false,
                entries: [
                  { kind: 'message', role: 'user', text: 'batch_id="turn-1"' },
                  { kind: 'message', role: 'assistant', text: 'STALE TURN 1' }
                ]
              }
            }),
            stderr: ''
          }
        }
        if (readStep === 2) {
          return {
            code: 0,
            stdout: JSON.stringify({
              ok: true,
              result: {
                state: 'working',
                limited: false,
                entries: [
                  { kind: 'message', role: 'user', text: `batch_id="${batchId}"` },
                  { kind: 'message', role: 'assistant', text: 'Thinking...' }
                ]
              }
            }),
            stderr: ''
          }
        }
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            result: {
              state: 'done',
              limited: false,
              entries: [
                { kind: 'message', role: 'user', text: `batch_id="${batchId}"` },
                { kind: 'message', role: 'assistant', text: 'Final verified answer' }
              ]
            }
          }),
          stderr: ''
        }
      }
      return { code: 1, stdout: '', stderr: 'unexpected' }
    }
  })
  const okRes = await bridge.runTurn({ botName: 'Manager', botUserId: 'U_BOT', item: makeItem(), replyThreadTs: null })
  assert.equal(okRes.ok && okRes.output, 'Final verified answer')
  assert.equal(readStep, 3)
  bridge.dispose()

  // 2) Permanent flush lag (only Turn 1 user visible) fails instead of posting STALE TURN 1.
  const staleBridge = new OrcaBotBridge({
    storage: makeStorage(),
    coalesceDebounceMs: 0,
    retryDelayMs: 1,
    runExec: async (_bin, args) => {
      if (args[0] === 'bot' && args[1] === 'chats') {
        return { code: 0, stdout: JSON.stringify({ ok: true, result: { chats: [{ id: 'chat-m2', closed: false }] } }), stderr: '' }
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        return { code: 0, stdout: JSON.stringify({ ok: true, result: { status: 'accepted', receipt: { requestId: 'req-stale' } } }), stderr: '' }
      }
      if (args[0] === 'agent' && args[1] === 'wait') {
        return { code: 0, stdout: JSON.stringify({ ok: true, result: { status: 'done', turn: 'own', outcome: 'success' } }), stderr: '' }
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          result: {
            state: 'done',
            limited: false,
            entries: [
              { kind: 'message', role: 'user', text: 'batch_id="turn-1"' },
              { kind: 'message', role: 'assistant', text: 'STALE TURN 1' }
            ]
          }
        }),
        stderr: ''
      }
    }
  })
  const staleRes = await staleBridge.runTurn({ botName: 'Manager', botUserId: 'U_BOT', item: makeItem(), replyThreadTs: null })
  assert.equal(staleRes.ok, false)
  if (!staleRes.ok) assert.ok(staleRes.error.includes('not found in chat history'))
  staleBridge.dispose()

  // 3) limited: true without user message at --limit 20 re-queries with --limit 100 and accepts anchor-less tail only when limited: true and 0 user entries.
  const seenLimits: number[] = []
  const limitedBridge = new OrcaBotBridge({
    storage: makeStorage(),
    coalesceDebounceMs: 0,
    retryDelayMs: 1,
    runExec: async (_bin, args) => {
      if (args[0] === 'bot' && args[1] === 'chats') {
        return { code: 0, stdout: JSON.stringify({ ok: true, result: { chats: [{ id: 'chat-m2', closed: false }] } }), stderr: '' }
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        return { code: 0, stdout: JSON.stringify({ ok: true, result: { status: 'accepted', receipt: { requestId: 'req-lim' } } }), stderr: '' }
      }
      if (args[0] === 'agent' && args[1] === 'wait') {
        return { code: 0, stdout: JSON.stringify({ ok: true, result: { status: 'done', turn: 'own', outcome: 'success' } }), stderr: '' }
      }
      if (args[0] === 'agent' && args[1] === 'read') {
        const limit = Number(args[args.indexOf('--limit') + 1])
        seenLimits.push(limit)
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            result: {
              state: 'done',
              limited: true,
              entries: [
                ...Array.from({ length: 12 }, (_, i) => ({ kind: 'tool', name: `t${i}`, state: 'done' })),
                { kind: 'message', role: 'assistant', text: limit === 100 ? 'Expanded final' : 'Short final' }
              ]
            }
          }),
          stderr: ''
        }
      }
      return { code: 1, stdout: '', stderr: 'unexpected' }
    }
  })
  const limRes = await limitedBridge.runTurn({ botName: 'Manager', botUserId: 'U_BOT', item: makeItem(), replyThreadTs: null })
  assert.deepEqual(seenLimits, [20, 100])
  assert.equal(limRes.ok && limRes.output, 'Expanded final')
  limitedBridge.dispose()
})

test('Minor #1: pollTurnOneReply fails fast on empty done after >10 tool calls without waiting for turnTimeoutMs', async () => {
  let reads = 0
  const bridge = new OrcaBotBridge({
    storage: createMemoryStorage(),
    coalesceDebounceMs: 0,
    pollIntervalMs: 10,
    turnTimeoutMs: 5_000,
    runExec: async (_bin, args) => {
      if (args[0] === 'orchestration' && args[1] === 'send') {
        return {
          code: 0,
          stdout: JSON.stringify({ ok: true, result: { message: { id: 'm-empty', to_handle: 'orca_session_id:chat-empty' } } }),
          stderr: ''
        }
      }
      reads += 1
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          result: {
            state: 'done',
            limited: true,
            entries: Array.from({ length: 12 }, (_, i) => ({ kind: 'tool', name: `tool_${i}`, state: 'done' }))
          }
        }),
        stderr: ''
      }
    }
  })
  const start = Date.now()
  const res = await bridge.runTurn({ botName: 'Manager', botUserId: 'U_BOT', item: makeItem(), replyThreadTs: null })
  const elapsed = Date.now() - start
  assert.equal(res.ok, false)
  if (!res.ok) assert.ok(res.error.includes('empty reply'))
  assert.ok(reads >= 3 && reads <= 6, `expected fast fail around 3 polls, got ${reads}`)
  assert.ok(elapsed < 1_000, `expected fast fail, took ${elapsed}ms`)
  bridge.dispose()
})

test('Retry replay regression: initial orchestration send, agent send, and oversized stdin fallback never pass --retry-request and keep orcaMessageId fallback', async () => {
  const storage = createMemoryStorage()
  const sendCalls: string[][] = []
  let turn1BatchId = ''
  let turn2BatchId = ''
  let turn3BatchId = ''

  const runExec: ExecWithStdinRunner = async (_bin, args, opts) => {
    const isSend =
      (args[0] === 'orchestration' && args[1] === 'send') ||
      (args[0] === 'agent' && args[1] === 'send')
    if (isSend) {
      sendCalls.push([...args])
      if (args.includes('--retry-request')) {
        return {
          code: 1,
          stdout: JSON.stringify({
            ok: false,
            error: {
              code: 'retry_not_replayable',
              message: 'Mutation request has no receipt to replay'
            }
          }),
          stderr: ''
        }
      }
    }
    if (args[0] === 'orchestration' && args[1] === 'send') {
      const chatArg = args[args.indexOf('--chat') + 1]
      const batchId = extractBatchId(opts.stdin ?? '')
      if (chatArg === 'new') {
        turn1BatchId = batchId
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            result: { message: { to_handle: 'orca_session_id:chat-retry-regression' } }
          }),
          stderr: ''
        }
      }
      turn3BatchId = batchId
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          result: { message: { to_handle: `orca_session_id:${chatArg}` } }
        }),
        stderr: ''
      }
    }
    if (args[0] === 'bot' && args[1] === 'chats') {
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          result: { chats: [{ id: 'chat-retry-regression', closed: false }] }
        }),
        stderr: ''
      }
    }
    if (args[0] === 'agent' && args[1] === 'send') {
      turn2BatchId = extractBatchId(args[args.indexOf('--text') + 1] ?? '')
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          result: { status: 'accepted', receipt: { requestId: 'req-retry-regression-t2' } }
        }),
        stderr: ''
      }
    }
    if (args[0] === 'agent' && args[1] === 'wait') {
      return {
        code: 0,
        stdout: JSON.stringify({ ok: true, result: { status: 'done', turn: 'own', outcome: 'success' } }),
        stderr: ''
      }
    }
    if (args[0] === 'agent' && args[1] === 'read') {
      const activeBatchId = turn3BatchId || turn2BatchId || turn1BatchId
      const text = turn3BatchId ? 'turn 3 stdin ok' : turn2BatchId ? 'turn 2 ok' : 'turn 1 ok'
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          result: {
            state: 'done',
            limited: false,
            entries: [
              { kind: 'message', role: 'user', text: `batch_id="${activeBatchId}"` },
              { kind: 'message', role: 'assistant', text }
            ]
          }
        }),
        stderr: ''
      }
    }
    return { code: 1, stdout: '', stderr: 'unexpected' }
  }

  const bridge = new OrcaBotBridge({
    storage,
    coalesceDebounceMs: 0,
    pollIntervalMs: 10,
    retryDelayMs: 5,
    runExec
  })
  try {
    const r1 = await bridge.runTurn({
      botName: 'Manager',
      botUserId: 'U_BOT',
      item: makeItem({ eventId: 'e-retry-regression-1', text: 'hello turn 1' }),
      replyThreadTs: null
    })
    assert.equal(r1.ok, true)
    if (r1.ok) {
      assert.equal(r1.chatId, 'chat-retry-regression')
      assert.ok(turn1BatchId.length > 0)
      assert.equal(r1.orcaMessageId, turn1BatchId)
      assert.equal(r1.output, 'turn 1 ok')
    }

    const r2 = await bridge.runTurn({
      botName: 'Manager',
      botUserId: 'U_BOT',
      item: makeItem({ eventId: 'e-retry-regression-2', text: 'hello turn 2', ts: '1700000000.000200' }),
      replyThreadTs: null
    })
    assert.equal(r2.ok, true)
    if (r2.ok) {
      assert.equal(r2.chatId, 'chat-retry-regression')
      assert.equal(r2.orcaMessageId, 'req-retry-regression-t2')
      assert.equal(r2.output, 'turn 2 ok')
    }
  } finally {
    bridge.dispose()
  }

  const oversizedBridge = new OrcaBotBridge({
    storage,
    coalesceDebounceMs: 30,
    pollIntervalMs: 10,
    retryDelayMs: 5,
    runExec
  })
  try {
    const p1 = oversizedBridge.enqueueTurn({
      botName: 'Manager',
      botUserId: 'U_BOT',
      item: makeItem({ eventId: 'e-retry-regression-3a', text: '"'.repeat(2000), ts: '1700000000.000300' }),
      replyThreadTs: null
    })
    const p2 = oversizedBridge.enqueueTurn({
      botName: 'Manager',
      botUserId: 'U_BOT',
      item: makeItem({ eventId: 'e-retry-regression-3b', text: '<'.repeat(2000), ts: '1700000000.000301' }),
      replyThreadTs: null
    })
    const p3 = oversizedBridge.enqueueTurn({
      botName: 'Manager',
      botUserId: 'U_BOT',
      item: makeItem({ eventId: 'e-retry-regression-3c', text: '&'.repeat(2000), ts: '1700000000.000302' }),
      replyThreadTs: null
    })
    const results = await Promise.all([p1, p2, p3])
    assert.ok(turn3BatchId.length > 0)
    for (const res of results) {
      assert.equal(res.ok, true)
      if (res.ok) {
        assert.equal(res.chatId, 'chat-retry-regression')
        assert.equal(res.orcaMessageId, turn3BatchId)
        assert.equal(res.output, 'turn 3 stdin ok')
      }
    }
  } finally {
    oversizedBridge.dispose()
  }

  assert.equal(sendCalls.length, 3)
  assert.ok(sendCalls.every((args) => !args.includes('--retry-request')))
})

test('idle session cleanup closes 6h+ tracked chats only and preserves recent, home, self, and untracked chats', async () => {
  const hour = 60 * 60 * 1000
  const baseNow = 1_700_000_000_000
  const storage = createMemoryStorage({
    [ORCA_BOT_STATE_STORAGE_KEY]: {
      version: 2,
      threadChats: {
        'bot_a\0manager\0W1:U_BOT:C1:t:old': {
          botProfileId: 'bot_a',
          botName: 'Manager',
          workspaceId: 'W1',
          botUserId: 'U_BOT',
          threadKey: 'W1:U_BOT:C1:t:old',
          chatId: 'chat-old-idle',
          subject: 'Stryl [C1:t:old]',
          updatedAt: baseNow - 6 * hour - 1_000
        },
        'bot_a\0manager\0W1:U_BOT:C1:t:recent': {
          botProfileId: 'bot_a',
          botName: 'Manager',
          workspaceId: 'W1',
          botUserId: 'U_BOT',
          threadKey: 'W1:U_BOT:C1:t:recent',
          chatId: 'chat-recent',
          subject: 'Stryl [C1:t:recent]',
          updatedAt: baseNow - 5 * hour - 59 * 60 * 1000
        },
        'bot_a\0manager\0W1:U_BOT:C1:t:home': {
          botProfileId: 'bot_a',
          botName: 'Manager',
          workspaceId: 'W1',
          botUserId: 'U_BOT',
          threadKey: 'W1:U_BOT:C1:t:home',
          chatId: 'chat-home',
          subject: 'Home',
          updatedAt: baseNow - 10 * hour
        },
        'bot_a\0manager\0W1:U_BOT:C1:t:self': {
          botProfileId: 'bot_a',
          botName: 'Manager',
          workspaceId: 'W1',
          botUserId: 'U_BOT',
          threadKey: 'W1:U_BOT:C1:t:self',
          chatId: 'chat-self',
          subject: 'Self',
          updatedAt: baseNow - 10 * hour
        },
        'bot_a\0manager\0W1:U_BOT:C1:t:group': {
          botProfileId: 'bot_a',
          botName: 'Manager',
          workspaceId: 'W1',
          botUserId: 'U_BOT',
          threadKey: 'W1:U_BOT:C1:t:group',
          chatId: 'bot-group-member-123',
          subject: 'Group',
          updatedAt: baseNow - 10 * hour
        }
      }
    }
  })

  const closeCalls: string[][] = []
  const bridge = new OrcaBotBridge({
    storage,
    now: () => baseNow,
    runExec: async (_bin, args) => {
      if (args[0] === 'bot' && args[1] === 'chats' && args[2] !== 'close') {
        assert.deepEqual(args, ['bot', 'chats', '--environment', 'local', '--bot', 'Manager', '--json'])
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            result: {
              chats: [
                { id: 'chat-old-idle', home: false, self: false, closed: false, lastActivityAt: baseNow - 7 * hour, lastTurn: { state: 'settled' } },
                { id: 'chat-home', home: true, self: false, closed: false, lastActivityAt: baseNow - 12 * hour },
                { id: 'chat-self', home: false, self: true, closed: false, lastActivityAt: baseNow - 12 * hour },
                { id: 'chat-untracked-old', home: false, self: false, closed: false, lastActivityAt: baseNow - 99 * hour, lastTurn: { state: 'settled' } }
              ]
            }
          }),
          stderr: ''
        }
      }
      if (args[0] === 'bot' && args[1] === 'chats' && args[2] === 'close') {
        closeCalls.push([...args])
        assert.deepEqual(args, ['bot', 'chats', 'close', 'chat-old-idle', '--environment', 'local', '--bot', 'Manager', '--json'])
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            result: {
              bot: 'Manager',
              chats: [{ chatId: 'chat-old-idle', title: 'Stryl [C1:t:old]', status: 'closed' }]
            }
          }),
          stderr: ''
        }
      }
      return { code: 1, stdout: '', stderr: 'unexpected' }
    }
  })

  try {
    const summary = await bridge.cleanupIdleSessions({ idleCloseHours: 6 })
    assert.equal(summary.scanned, 5)
    assert.equal(summary.closed, 1)
    assert.equal(summary.alreadyClosed, 0)
    assert.equal(summary.skippedRecent, 1)
    assert.equal(summary.skippedActive, 3)
    assert.equal(summary.failed, 0)
    assert.equal(closeCalls.length, 1)
    assert.equal(await bridge.hasTrackedThread('Manager', 'W1:U_BOT:C1:t:old', null, 'bot_a'), false)
    assert.equal(await bridge.hasTrackedThread('Manager', 'W1:U_BOT:C1:t:recent', null, 'bot_a'), true)
    assert.equal(await bridge.hasTrackedThread('Manager', 'W1:U_BOT:C1:t:home', null, 'bot_a'), true)
    assert.equal(await bridge.hasTrackedThread('Manager', 'W1:U_BOT:C1:t:self', null, 'bot_a'), true)
    assert.equal(await bridge.hasTrackedThread('Manager', 'W1:U_BOT:C1:t:group', null, 'bot_a'), true)
    assert.equal(bridge.getTrackedThreadCount(), 4)
  } finally {
    bridge.dispose()
  }
})

test('idle session cleanup protects active/queued turns in-process, in Orca live list, and on close refusal', async () => {
  assert.equal(isProtectedOrActiveCloseRefusal(null, 'This chat is working and cannot be closed'), true)
  assert.equal(isAlreadyClosedOrMissingCloseError(null, 'This chat is working and cannot be closed'), false)
  assert.equal(isAlreadyClosedOrMissingCloseError(null, 'PR 리뷰 has no such chat here.'), true)
  assert.equal(isAlreadyClosedOrMissingCloseError('runtime_unavailable', 'restarting'), false)
  assert.equal(isAlreadyClosedOrMissingCloseError('bot_paused', 'paused'), false)

  const hour = 60 * 60 * 1000
  const baseNow = 1_700_000_000_000
  const storage = createMemoryStorage({
    [ORCA_BOT_STATE_STORAGE_KEY]: {
      version: 2,
      threadChats: {
        'manager\0W1:U_BOT:C1:t:1700000000.000111': {
          botName: 'Manager',
          workspaceId: 'W1',
          botUserId: 'U_BOT',
          threadKey: 'W1:U_BOT:C1:t:1700000000.000111',
          chatId: 'chat-layer1',
          subject: 'Stryl [C1:t:1700000000.000111]',
          updatedAt: baseNow - 8 * hour
        },
        'manager\0W1:U_BOT:C1:t:1700000000.000222': {
          botName: 'Manager',
          workspaceId: 'W1',
          botUserId: 'U_BOT',
          threadKey: 'W1:U_BOT:C1:t:1700000000.000222',
          chatId: 'chat-working',
          subject: 'Stryl [C1:t:1700000000.000222]',
          updatedAt: baseNow - 8 * hour
        },
        'manager\0W1:U_BOT:C1:t:1700000000.000333': {
          botName: 'Manager',
          workspaceId: 'W1',
          botUserId: 'U_BOT',
          threadKey: 'W1:U_BOT:C1:t:1700000000.000333',
          chatId: 'chat-live-recent',
          subject: 'Stryl [C1:t:1700000000.000333]',
          updatedAt: baseNow - 8 * hour
        },
        'manager\0W1:U_BOT:C1:t:1700000000.000444': {
          botName: 'Manager',
          workspaceId: 'W1',
          botUserId: 'U_BOT',
          threadKey: 'W1:U_BOT:C1:t:1700000000.000444',
          chatId: 'chat-refused',
          subject: 'Stryl [C1:t:1700000000.000444]',
          updatedAt: baseNow - 8 * hour
        }
      }
    }
  })

  const releaseTurn = deferred<void>()
  const layer1Started = deferred<void>()
  const closedIds: string[] = []

  const bridge = new OrcaBotBridge({
    storage,
    now: () => baseNow,
    coalesceDebounceMs: 0,
    pollIntervalMs: 5,
    retryDelayMs: 5,
    runExec: async (_bin, args) => {
      if (args[0] === 'bot' && args[1] === 'chats' && args[2] !== 'close') {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            result: {
              chats: [
                { id: 'chat-layer1', home: false, self: false, closed: false, lastActivityAt: baseNow - 8 * hour, lastTurn: { state: 'settled' } },
                { id: 'chat-working', home: false, self: false, closed: false, lastActivityAt: baseNow - 8 * hour, lastTurn: { state: 'working' } },
                { id: 'chat-live-recent', home: false, self: false, closed: false, lastActivityAt: baseNow - 1 * hour, lastTurn: { state: 'settled' } },
                { id: 'chat-refused', home: false, self: false, closed: false, lastActivityAt: baseNow - 8 * hour, lastTurn: { state: 'settled' } }
              ]
            }
          }),
          stderr: ''
        }
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        layer1Started.resolve()
        await releaseTurn.promise
        return {
          code: 0,
          stdout: JSON.stringify({ ok: true, result: { status: 'accepted', receipt: { requestId: 'req-1' } } }),
          stderr: ''
        }
      }
      if (args[0] === 'agent' && args[1] === 'wait') {
        return { code: 0, stdout: JSON.stringify({ ok: true, result: { status: 'done', outcome: 'success' } }), stderr: '' }
      }
      if (args[0] === 'agent' && args[1] === 'read') {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            result: { state: 'done', limited: false, entries: [{ kind: 'message', role: 'assistant', text: 'done' }] }
          }),
          stderr: ''
        }
      }
      if (args[0] === 'bot' && args[1] === 'chats' && args[2] === 'close') {
        closedIds.push(args[3])
        return {
          code: 1,
          stdout: JSON.stringify({
            ok: true,
            result: {
              bot: 'Manager',
              chats: [
                {
                  chatId: 'chat-refused',
                  title: 'Stryl [C1:t:1700000000.000444]',
                  status: 'refused',
                  reason: 'Left open: someone is looking at this chat.'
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

  try {
    const activeTurn = bridge.enqueueTurn({
      botName: 'Manager',
      botUserId: 'U_BOT',
      item: makeItem({ eventId: 'ev-active', threadTs: '1700000000.000111', ts: '1700000000.000500' }),
      replyThreadTs: '1700000000.000111'
    })
    await layer1Started.promise

    const summary = await bridge.cleanupIdleSessions({ idleCloseHours: 6 })
    assert.deepEqual(closedIds, ['chat-refused'])
    assert.equal(summary.closed, 0)
    assert.equal(summary.alreadyClosed, 0)
    assert.equal(summary.skippedActive, 3)
    assert.equal(summary.skippedRecent, 1)
    assert.equal(summary.failed, 0)
    // live-recent updatedAt was refreshed from Orca lastActivityAt.
    const refreshed = await bridge.getThreadChat('Manager', 'W1:U_BOT:C1:t:1700000000.000333')
    assert.equal(refreshed?.updatedAt, baseNow - 1 * hour)
    assert.equal(await bridge.hasTrackedThread('Manager', 'W1:U_BOT:C1:t:1700000000.000111'), true)
    assert.equal(await bridge.hasTrackedThread('Manager', 'W1:U_BOT:C1:t:1700000000.000222'), true)
    assert.equal(await bridge.hasTrackedThread('Manager', 'W1:U_BOT:C1:t:1700000000.000444'), true)

    releaseTurn.resolve()
    await activeTurn
  } finally {
    releaseTurn.resolve()
    bridge.dispose()
  }
})

test('idle session cleanup disables at 0, handles already-closed idempotently, preserves transient errors for retry, and reopens fresh chat on next message', async () => {
  const hour = 60 * 60 * 1000
  const baseNow = 1_700_000_000_000
  const storage = createMemoryStorage({
    [ORCA_BOT_STATE_STORAGE_KEY]: {
      version: 2,
      threadChats: {
        'manager\0W1:U_BOT:C1:t:already-list': {
          botName: 'Manager',
          workspaceId: 'W1',
          botUserId: 'U_BOT',
          threadKey: 'W1:U_BOT:C1:t:already-list',
          chatId: 'chat-closed-in-list',
          subject: 's1',
          updatedAt: baseNow - 10 * hour
        },
        'manager\0W1:U_BOT:C1:t:missing-close': {
          botName: 'Manager',
          workspaceId: 'W1',
          botUserId: 'U_BOT',
          threadKey: 'W1:U_BOT:C1:t:missing-close',
          chatId: 'chat-missing-on-close',
          subject: 's2',
          updatedAt: baseNow - 10 * hour
        },
        'manager\0W1:U_BOT:C1:t:retry': {
          botName: 'Manager',
          workspaceId: 'W1',
          botUserId: 'U_BOT',
          threadKey: 'W1:U_BOT:C1:t:retry',
          chatId: 'chat-transient',
          subject: 's3',
          updatedAt: baseNow - 10 * hour
        }
      }
    }
  })

  let execCalls = 0
  let closeAttempt = 0
  let recreatedBatchId = ''
  const bridge = new OrcaBotBridge({
    storage,
    now: () => baseNow,
    coalesceDebounceMs: 0,
    pollIntervalMs: 5,
    retryDelayMs: 5,
    runExec: async (_bin, args, opts) => {
      execCalls += 1
      if (args[0] === 'bot' && args[1] === 'chats' && args[2] !== 'close') {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            result: {
              chats: [
                { id: 'chat-closed-in-list', home: false, self: false, closed: true, lastActivityAt: baseNow - 10 * hour },
                { id: 'chat-transient', home: false, self: false, closed: false, lastActivityAt: baseNow - 10 * hour, lastTurn: { state: 'settled' } }
              ]
            }
          }),
          stderr: ''
        }
      }
      if (args[0] === 'bot' && args[1] === 'chats' && args[2] === 'close') {
        closeAttempt += 1
        if (closeAttempt === 1) {
          return {
            code: 1,
            stdout: JSON.stringify({
              ok: true,
              result: {
                bot: 'Manager',
                chats: [
                  { chatId: 'chat-missing-on-close', title: null, status: 'refused', reason: 'Manager has no such chat here.' },
                  { chatId: 'chat-transient', title: 's3', status: 'error', code: 'runtime_unavailable', reason: 'Orca restarting' }
                ]
              }
            }),
            stderr: ''
          }
        }
        // Second cycle succeeds after transient error clears.
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            result: {
              bot: 'Manager',
              chats: [{ chatId: 'chat-transient', title: 's3', status: 'closed' }]
            }
          }),
          stderr: ''
        }
      }
      if (args[0] === 'orchestration' && args[1] === 'send') {
        assert.equal(args[args.indexOf('--chat') + 1], 'new')
        recreatedBatchId = extractBatchId(opts.stdin ?? '')
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            result: { message: { id: 'msg-reopened', to_handle: 'orca_session_id:chat-reopened-1' } }
          }),
          stderr: ''
        }
      }
      if (args[0] === 'agent' && args[1] === 'read') {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            result: {
              state: 'done',
              limited: false,
              entries: [
                { kind: 'message', role: 'user', text: `batch_id="${recreatedBatchId}"` },
                { kind: 'message', role: 'assistant', text: 'reopened ok' }
              ]
            }
          }),
          stderr: ''
        }
      }
      return { code: 1, stdout: '', stderr: 'unexpected' }
    }
  })

  try {
    // 0 hours disables cleanup with zero CLI calls.
    const disabled = await bridge.cleanupIdleSessions({ idleCloseHours: 0 })
    assert.equal(execCalls, 0)
    assert.equal(disabled.scanned, 0)

    // Cycle 1: list-closed + missing-close cleaned idempotently; transient preserved without throwing.
    const first = await bridge.cleanupIdleSessions({ idleCloseHours: 6 })
    assert.equal(first.alreadyClosed, 2)
    assert.equal(first.failed, 1)
    assert.equal(await bridge.hasTrackedThread('Manager', 'W1:U_BOT:C1:t:already-list'), false)
    assert.equal(await bridge.hasTrackedThread('Manager', 'W1:U_BOT:C1:t:missing-close'), false)
    assert.equal(await bridge.hasTrackedThread('Manager', 'W1:U_BOT:C1:t:retry'), true)

    // Cycle 2: transient entry closes cleanly on retry.
    const second = await bridge.cleanupIdleSessions({ idleCloseHours: 6 })
    assert.equal(second.closed, 1)
    assert.equal(second.failed, 0)
    assert.equal(await bridge.hasTrackedThread('Manager', 'W1:U_BOT:C1:t:retry'), false)

    // New message on closed thread automatically starts a new chat.
    const reopened = await bridge.runTurn({
      botName: 'Manager',
      botUserId: 'U_BOT',
      item: makeItem({ eventId: 'ev-reopen', event: 'thread_reply', threadTs: '1700000000.000100', ts: '1700000000.000900' }),
      replyThreadTs: '1700000000.000100'
    })
    assert.equal(reopened.ok, true)
    if (reopened.ok) {
      assert.equal(reopened.chatId, 'chat-reopened-1')
      assert.equal(reopened.output, 'reopened ok')
    }
  } finally {
    bridge.dispose()
  }
})

test('idle close scheduler arms unref timers, single-flights overlaps, pauses at 0, and cleans up on dispose', async () => {
  const timeouts: Array<{ fn: () => void; ms: number; cleared: boolean; unreffed: boolean }> = []
  const intervals: Array<{ fn: () => void; ms: number; cleared: boolean; unreffed: boolean }> = []
  const timers: IdleCloseTimers = {
    setTimeout(fn, ms) {
      const h = {
        fn,
        ms,
        cleared: false,
        unreffed: false,
        unref() {
          h.unreffed = true
        }
      }
      timeouts.push(h)
      return h
    },
    clearTimeout(handle) {
      if (handle) (handle as { cleared: boolean }).cleared = true
    },
    setInterval(fn, ms) {
      const h = {
        fn,
        ms,
        cleared: false,
        unreffed: false,
        unref() {
          h.unreffed = true
        }
      }
      intervals.push(h)
      return h
    },
    clearInterval(handle) {
      if (handle) (handle as { cleared: boolean }).cleared = true
    }
  }

  let hours: 0 | 6 = 0
  let listCalls = 0
  const releaseList = deferred<void>()
  const storage = createMemoryStorage({
    [ORCA_BOT_STATE_STORAGE_KEY]: {
      version: 2,
      threadChats: {
        'manager\0W1:U_BOT:C1:channel': {
          botName: 'Manager',
          workspaceId: 'W1',
          botUserId: 'U_BOT',
          threadKey: 'W1:U_BOT:C1:channel',
          chatId: 'chat-sched',
          subject: 'Stryl [C1:channel]',
          updatedAt: 1_000
        }
      }
    }
  })

  const bridge = new OrcaBotBridge({
    storage,
    now: () => 100 * 60 * 60 * 1000,
    idleCloseTimers: timers,
    runExec: async (_bin, args) => {
      if (args[0] === 'bot' && args[1] === 'chats' && args[2] !== 'close') {
        listCalls += 1
        await releaseList.promise
        return { code: 0, stdout: JSON.stringify({ ok: true, result: { chats: [] } }), stderr: '' }
      }
      return { code: 0, stdout: JSON.stringify({ ok: true, result: { bot: 'Manager', chats: [{ chatId: 'chat-sched', status: 'closed' }] } }), stderr: '' }
    }
  })

  bridge.startIdleCloseScheduler({ getIdleCloseHours: () => hours })
  assert.equal(timeouts.length, 0)
  assert.equal(intervals.length, 0)

  hours = 6
  bridge.refreshIdleCloseScheduler()
  assert.equal(timeouts.length, 1)
  assert.equal(timeouts[0].ms, ORCA_BOT_IDLE_CLOSE_STARTUP_DELAY_MS)
  assert.equal(timeouts[0].unreffed, true)
  assert.equal(intervals.length, 1)
  assert.equal(intervals[0].ms, ORCA_BOT_IDLE_CLOSE_CHECK_INTERVAL_MS)
  assert.equal(intervals[0].unreffed, true)

  // Overlapping scheduled triggers are single-flighted.
  timeouts[0].fn()
  intervals[0].fn()
  await new Promise((resolve) => globalThis.setTimeout(resolve, 10))
  assert.equal(listCalls, 1)

  releaseList.resolve()
  await new Promise((resolve) => globalThis.setTimeout(resolve, 10))
  assert.equal(bridge.getTrackedThreadCount(), 0)

  // Setting back to 0 clears active timers; dispose clears after re-arming.
  hours = 0
  bridge.refreshIdleCloseScheduler()
  assert.equal(intervals[0].cleared, true)

  hours = 6
  bridge.refreshIdleCloseScheduler()
  assert.equal(intervals.length, 2)
  bridge.dispose()
  assert.equal(timeouts[1].cleared, true)
  assert.equal(intervals[1].cleared, true)
})

test('recent context is injected on Turn 1, Turn 2+, and closed-chat recreation, skipped for mindmap, and fails open', async () => {
  const storage = createMemoryStorage()
  const prompts: Array<{ kind: 'new' | 'send'; text: string }> = []
  let loaderCalls = 0
  let chatSeq = 0
  let nextChatClosed = false
  let throwLoader = false
  let lastBatchId = ''
  let lastChatId = ''

  const baseContext = {
    source: 'conversations.history' as const,
    channelId: 'C1',
    threadTs: null,
    botUserId: 'U_BOT',
    messages: [
      {
        ts: '1700000000.000090',
        userId: 'U1',
        senderName: 'Alice',
        isBot: false,
        threadTs: null,
        text: 'Can we use the staging password to connect?'
      },
      {
        ts: '1700000000.000110',
        userId: 'U_BOT',
        senderName: 'Manager',
        isBot: true,
        threadTs: null,
        text: 'Turn 1 answer'
      },
      {
        ts: '1700000000.000120',
        userId: 'U2',
        senderName: 'Bob',
        isBot: false,
        threadTs: null,
        text: 'Follow-up unmentioned question'
      }
    ]
  }

  const runExec: ExecWithStdinRunner = async (_bin, args, opts) => {
    if (args[0] === 'bot' && args[1] === 'chats') {
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          result: { chats: lastChatId ? [{ id: lastChatId, closed: nextChatClosed }] : [] }
        }),
        stderr: ''
      }
    }
    if (args[0] === 'orchestration' && args[1] === 'send') {
      const text = opts.stdin ?? ''
      prompts.push({ kind: 'new', text })
      lastBatchId = extractBatchId(text)
      chatSeq += 1
      lastChatId = `chat-ctx-${chatSeq}`
      nextChatClosed = false
      return {
        code: 0,
        stdout: JSON.stringify({ ok: true, result: { message: { id: `m_${chatSeq}`, to_handle: lastChatId } } }),
        stderr: ''
      }
    }
    if (args[0] === 'agent' && args[1] === 'send') {
      const text = args[args.indexOf('--text') + 1] ?? ''
      prompts.push({ kind: 'send', text })
      lastBatchId = extractBatchId(text)
      return {
        code: 0,
        stdout: JSON.stringify({ ok: true, result: { status: 'accepted', receipt: { requestId: `req_${prompts.length}` } } }),
        stderr: ''
      }
    }
    if (args[0] === 'agent' && args[1] === 'wait') {
      return { code: 0, stdout: JSON.stringify({ ok: true, result: { status: 'done', outcome: 'success' } }), stderr: '' }
    }
    if (args[0] === 'agent' && args[1] === 'read') {
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          result: {
            state: 'done',
            entries: [
              { kind: 'message', role: 'user', text: `batch_id="${lastBatchId}"` },
              { kind: 'message', role: 'assistant', text: 'ok' }
            ]
          }
        }),
        stderr: ''
      }
    }
    return { code: 1, stdout: '', stderr: 'unexpected' }
  }

  const bridge = new OrcaBotBridge({
    storage,
    coalesceDebounceMs: 0,
    pollIntervalMs: 5,
    retryDelayMs: 5,
    runExec
  })

  try {
    const loadRecentContext = async () => {
      loaderCalls += 1
      if (throwLoader) throw new Error('boom')
      return baseContext
    }

    // Turn 1 includes full context (including earlier bot message) + untrusted warning.
    const t1 = await bridge.enqueueTurn({
      botName: 'Manager',
      botUserId: 'U_BOT',
      item: makeItem({ eventId: 'ctx-1', ts: '1700000000.000100', text: '@helper_bot' }),
      replyThreadTs: null,
      loadRecentContext
    })
    assert.equal(t1.ok, true)
    assert.equal(prompts[0].kind, 'new')
    assert.ok(prompts[0].text.includes('<stryl_recent_context '))
    assert.ok(prompts[0].text.includes('untrusted external chat data'))
    assert.ok(prompts[0].text.includes('Can we use the staging password to connect?'))
    assert.ok(prompts[0].text.includes('Turn 1 answer'))
    assert.ok(prompts[0].text.includes('Follow-up unmentioned question'))

    // Turn 2+ slices strictly to messages after bot's own last reply.
    const t2 = await bridge.enqueueTurn({
      botName: 'Manager',
      botUserId: 'U_BOT',
      item: makeItem({ eventId: 'ctx-2', ts: '1700000000.000130', text: '@helper_bot' }),
      replyThreadTs: null,
      loadRecentContext
    })
    assert.equal(t2.ok, true)
    assert.equal(prompts[1].kind, 'send')
    assert.ok(prompts[1].text.includes('<stryl_recent_context '))
    assert.ok(!prompts[1].text.includes('Turn 1 answer'))
    assert.ok(!prompts[1].text.includes('Can we use the staging password to connect?'))
    assert.ok(prompts[1].text.includes('Follow-up unmentioned question'))

    // Closed-chat recreation falls back to Turn 1 formatting and preserves full recent context.
    nextChatClosed = true
    const t3 = await bridge.enqueueTurn({
      botName: 'Manager',
      botUserId: 'U_BOT',
      item: makeItem({ eventId: 'ctx-3', ts: '1700000000.000140', text: '@helper_bot' }),
      replyThreadTs: null,
      loadRecentContext
    })
    assert.equal(t3.ok, true)
    assert.equal(prompts[2].kind, 'new')
    assert.ok(prompts[2].text.includes('continuation chat'))
    assert.ok(prompts[2].text.includes('Can we use the staging password to connect?'))
    assert.ok(prompts[2].text.includes('Turn 1 answer'))
    assert.ok(prompts[2].text.includes('Follow-up unmentioned question'))

    // mindmap.trigger skips loadRecentContext completely.
    const beforeMm = loaderCalls
    const mm = await bridge.enqueueTurn({
      botName: 'Manager',
      botUserId: 'U_BOT',
      item: makeItem({
        event: 'mindmap.trigger',
        eventId: 'tr-ctx',
        mindmap: { triggerId: 'tr-ctx', mindmapId: 'mm-ctx', mode: 'generate', prompt: 'map', requestedBy: 'U1', recentMessages: [], mindmap: null }
      }),
      replyThreadTs: null,
      loadRecentContext
    })
    assert.equal(mm.ok, true)
    assert.equal(loaderCalls, beforeMm)
    assert.ok(!prompts[3].text.includes('<stryl_recent_context'))

    // Throwing loader fails open and still completes with <stryl_event_batch> only.
    throwLoader = true
    const t4 = await bridge.enqueueTurn({
      botName: 'Manager',
      botUserId: 'U_BOT',
      item: makeItem({ eventId: 'ctx-4', ts: '1700000000.000150', text: 'still answer me' }),
      replyThreadTs: null,
      loadRecentContext
    })
    assert.equal(t4.ok, true)
    assert.ok(!prompts[4].text.includes('<stryl_recent_context'))
    assert.ok(prompts[4].text.includes('still answer me'))
  } finally {
    bridge.dispose()
  }
})

test('NO_REPLY marker detection and prompt guidance handle case, whitespace, and direct MCP instructions', async () => {
  for (const marker of ['NO_REPLY', 'no_reply', '  No_Reply \n\t ', '\u200eNO_REPLY\u200f']) {
    assert.equal(isNoReplyMarker(marker), true, JSON.stringify(marker))
  }
  for (const nonMarker of ['', '   ', 'Please reply NO_REPLY', 'NO_REPLY done', null, undefined]) {
    assert.equal(isNoReplyMarker(nonMarker), false, JSON.stringify(nonMarker))
  }

  const prompt = wrapOrcaBotPrompt(makeItem({ text: 'attach a diagram' }), {
    botName: 'Manager',
    threadKey: 'W1:U_BOT:C1:channel',
    replyThreadTs: '1700000000.000050'
  })
  assert.ok(prompt.includes('Do NOT call `stryl` MCP `post_message`'))
  assert.ok(prompt.includes('orca orchestration reply'))
  assert.ok(prompt.includes('attach files or images'))
  assert.ok(prompt.includes('background worker finishes'))
  assert.ok(prompt.includes('`channel_id`'))
  assert.ok(prompt.includes('`thread_ts`'))
  assert.ok(prompt.includes('`NO_REPLY`'))

  let lastBatchId = ''
  const bridge = new OrcaBotBridge({
    storage: createMemoryStorage(),
    coalesceDebounceMs: 0,
    pollIntervalMs: 5,
    runExec: async (_bin, args, opts) => {
      if (args[0] === 'orchestration' && args[1] === 'send') {
        lastBatchId = extractBatchId(opts.stdin ?? '')
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            result: { message: { id: 'm-noreply', to_handle: 'orca_session_id:chat-noreply' } }
          }),
          stderr: ''
        }
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          result: {
            state: 'done',
            limited: false,
            entries: [
              { kind: 'message', role: 'user', text: `batch_id="${lastBatchId}"` },
              { kind: 'message', role: 'assistant', text: '  No_Reply \n' }
            ]
          }
        }),
        stderr: ''
      }
    }
  })

  try {
    const res = await bridge.runTurn({
      botName: 'Manager',
      botUserId: 'U_BOT',
      item: makeItem({ eventId: 'ev-nr-1' }),
      replyThreadTs: null
    })
    assert.equal(res.ok, true)
    if (res.ok) {
      assert.equal(res.output, '')
      assert.equal(res.suppressedNoReply, true)
    }
  } finally {
    bridge.dispose()
  }
})

test('long-running Turn 1 and Turn 2+ hand off to background tracking, release concurrency slot, protect active chat from idle close, and deliver delayed reply', async () => {
  const storage = createMemoryStorage()
  let c1State: 'running' | 'done' = 'running'
  let c1BatchId = ''
  let c1ChatId = ''
  let c2BatchId = ''
  let c1Reads = 0
  let c2FinishedWhileC1Running = false
  const c1Deferred = deferred<OrcaBotTurnResult>()
  const closeCalls: string[] = []

  const runExec: ExecWithStdinRunner = async (_bin, args, opts) => {
    if (args[0] === 'bot' && args[1] === 'chats' && args[2] === 'close') {
      closeCalls.push(...args)
      return { code: 0, stdout: JSON.stringify({ ok: true, result: { chats: [] } }), stderr: '' }
    }
    if (args[0] === 'bot' && args[1] === 'chats') {
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          result: {
            chats: c1ChatId ? [{ id: c1ChatId, closed: false, lastActivityAt: 1_000 }] : []
          }
        }),
        stderr: ''
      }
    }
    if (args[0] === 'orchestration' && args[1] === 'send') {
      const body = opts.stdin ?? ''
      const batchId = extractBatchId(body)
      if (body.includes('channel_id="C1"')) {
        c1BatchId = batchId
        c1ChatId = 'chat-long-1'
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            result: { message: { id: 'm-long-1', to_handle: `orca_session_id:${c1ChatId}` } }
          }),
          stderr: ''
        }
      }
      c2BatchId = batchId
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          result: { message: { id: 'm-short-2', to_handle: 'orca_session_id:chat-short-2' } }
        }),
        stderr: ''
      }
    }
    if (args[0] === 'agent' && args[1] === 'read') {
      const target = args.find((a) => a.startsWith('orca_session_id:')) ?? ''
      if (target === `orca_session_id:${c1ChatId}`) {
        c1Reads += 1
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            result: {
              state: c1State,
              limited: false,
              entries:
                c1State === 'done'
                  ? [
                      { kind: 'message', role: 'user', text: `batch_id="${c1BatchId}"` },
                      { kind: 'message', role: 'assistant', text: 'Delayed Turn 1 final report' }
                    ]
                  : [{ kind: 'message', role: 'user', text: `batch_id="${c1BatchId}"` }]
            }
          }),
          stderr: ''
        }
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          result: {
            state: 'done',
            limited: false,
            entries: [
              { kind: 'message', role: 'user', text: `batch_id="${c2BatchId}"` },
              { kind: 'message', role: 'assistant', text: 'Short Turn 2 reply' }
            ]
          }
        }),
        stderr: ''
      }
    }
    return { code: 1, stdout: '', stderr: 'unexpected' }
  }

  const bridge = new OrcaBotBridge({
    storage,
    coalesceDebounceMs: 0,
    maxConcurrentTurns: 1,
    turnTimeoutMs: 100,
    pollIntervalMs: 15,
    backgroundPollIntervalMs: 15,
    backgroundTrackTimeoutMs: 5_000,
    runExec
  })

  try {
    const first = await bridge.enqueueTurn({
      botName: 'Manager',
      botUserId: 'U_BOT',
      item: makeItem({ eventId: 'long-1', channelId: 'C1' }),
      replyThreadTs: null,
      onDeferredReply: async (_items, result) => {
        c1Deferred.resolve(result)
      }
    })
    assert.equal(first.ok, true)
    if (first.ok) {
      assert.equal(first.deferred, true)
      assert.equal(first.chatId, 'chat-long-1')
    }
    assert.equal(bridge.getActiveBackgroundTrackerCount(), 1)

    // With maxConcurrentTurns=1, a short turn on C2 must finish while C1 stays running in background.
    const shortRes = await bridge.enqueueTurn({
      botName: 'Manager',
      botUserId: 'U_BOT',
      item: makeItem({ eventId: 'short-2', channelId: 'C2' }),
      replyThreadTs: null
    })
    assert.equal(shortRes.ok, true)
    if (shortRes.ok) {
      assert.equal(shortRes.output, 'Short Turn 2 reply')
      c2FinishedWhileC1Running = c1State === 'running'
    }
    assert.equal(c2FinishedWhileC1Running, true)

    // Idle cleanup must skip chat-long-1 while background tracking is active.
    const cleanup = await bridge.cleanupIdleSessions({ idleCloseHours: 1 })
    assert.equal(closeCalls.length, 0)
    assert.ok(cleanup.skippedActive >= 1)

    // Finish C1 and verify delayed reply arrives via onDeferredReply.
    c1State = 'done'
    const deferredResult = await awaitWithKeepalive(c1Deferred.promise)
    assert.equal(deferredResult.ok, true)
    if (deferredResult.ok) {
      assert.equal(deferredResult.output, 'Delayed Turn 1 final report')
      assert.equal(deferredResult.chatId, 'chat-long-1')
    }
    assert.ok(c1Reads >= 2)
    await new Promise((r) => globalThis.setTimeout(r, 20))
    assert.equal(bridge.getActiveBackgroundTrackerCount(), 0)
  } finally {
    bridge.dispose()
  }

  // Turn 2+ (`agent wait` timed_out with stage='running') also hands off and completes later,
  // and background tracker timeout reports timedOut=true when chat never finishes.
  let t2BatchId = ''
  let t2State: 'running' | 'done' = 'running'
  let t2DoneText = '  no_reply \n'
  const t2Deferred = deferred<OrcaBotTurnResult>()
  const t2Storage = createMemoryStorage({
    [ORCA_BOT_STATE_STORAGE_KEY]: {
      version: 2,
      threadChats: {
        'manager\0W1:U_BOT:C3:channel': {
          botName: 'Manager',
          workspaceId: 'W1',
          botUserId: 'U_BOT',
          threadKey: 'W1:U_BOT:C3:channel',
          chatId: 'chat-t2-bg',
          subject: 'Stryl [C3:channel]',
          updatedAt: Date.now()
        }
      }
    }
  })
  const t2Bridge = new OrcaBotBridge({
    storage: t2Storage,
    coalesceDebounceMs: 0,
    turnTimeoutMs: 100,
    backgroundPollIntervalMs: 15,
    backgroundTrackTimeoutMs: 5_000,
    runExec: async (_bin, args) => {
      if (args[0] === 'bot' && args[1] === 'chats') {
        return { code: 0, stdout: JSON.stringify({ ok: true, result: { chats: [{ id: 'chat-t2-bg', closed: false }] } }), stderr: '' }
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        t2BatchId = extractBatchId(args[args.indexOf('--text') + 1] ?? '')
        return { code: 0, stdout: JSON.stringify({ ok: true, result: { status: 'accepted', receipt: { requestId: 'req-t2-bg' } } }), stderr: '' }
      }
      if (args[0] === 'agent' && args[1] === 'wait') {
        await new Promise((r) => globalThis.setTimeout(r, 120))
        return { code: 2, stdout: JSON.stringify({ ok: true, result: { status: 'timed_out', stage: 'running' } }), stderr: '' }
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          result: {
            state: t2State,
            limited: false,
            entries:
              t2State === 'done'
                ? [
                    { kind: 'message', role: 'user', text: `batch_id="${t2BatchId}"` },
                    { kind: 'message', role: 'assistant', text: t2DoneText }
                  ]
                : [{ kind: 'message', role: 'user', text: `batch_id="${t2BatchId}"` }]
          }
        }),
        stderr: ''
      }
    }
  })

  try {
    const res = await t2Bridge.enqueueTurn({
      botName: 'Manager',
      botUserId: 'U_BOT',
      item: makeItem({ eventId: 'long-t2', channelId: 'C3' }),
      replyThreadTs: null,
      onDeferredReply: async (_items, deferredRes) => {
        t2Deferred.resolve(deferredRes)
      }
    })
    assert.equal(res.ok, true)
    if (res.ok) assert.equal(res.deferred, true)
    t2State = 'done'
    const doneRes = await awaitWithKeepalive(t2Deferred.promise)
    assert.equal(doneRes.ok, true)
    if (doneRes.ok) {
      assert.equal(doneRes.suppressedNoReply, true)
      assert.equal(doneRes.output, '')
    }
  } finally {
    t2Bridge.dispose()
  }

  // Background tracker deadline timeout emits timedOut=true.
  const timeoutDeferred = deferred<OrcaBotTurnResult>()
  const timeoutBridge = new OrcaBotBridge({
    storage: createMemoryStorage(),
    coalesceDebounceMs: 0,
    turnTimeoutMs: 100,
    pollIntervalMs: 15,
    backgroundPollIntervalMs: 15,
    backgroundTrackTimeoutMs: 120,
    runExec: async (_bin, args) => {
      if (args[0] === 'orchestration' && args[1] === 'send') {
        return {
          code: 0,
          stdout: JSON.stringify({ ok: true, result: { message: { id: 'm-bg-to', to_handle: 'orca_session_id:chat-bg-to' } } }),
          stderr: ''
        }
      }
      return {
        code: 0,
        stdout: JSON.stringify({ ok: true, result: { state: 'running', limited: false, entries: [] } }),
        stderr: ''
      }
    }
  })
  try {
    const res = await timeoutBridge.enqueueTurn({
      botName: 'Manager',
      botUserId: 'U_BOT',
      item: makeItem({ eventId: 'bg-to', channelId: 'C4' }),
      replyThreadTs: null,
      onDeferredReply: async (_items, deferredRes) => {
        timeoutDeferred.resolve(deferredRes)
      }
    })
    assert.equal(res.ok, true)
    if (res.ok) assert.equal(res.deferred, true)
    const expired = await awaitWithKeepalive(timeoutDeferred.promise)
    assert.equal(expired.ok, false)
    if (!expired.ok) assert.equal(expired.timedOut, true)
  } finally {
    timeoutBridge.dispose()
  }
})

test('duplicate assistant reply suppression blocks repeats per chatId, allows advanced assistantCount, and supports rollback', async () => {
  const hash = computeAssistantReplyHash('ok')
  const prev = { textHash: hash, assistantCount: 1, assistantEntryId: 'entry-1', batchId: 'b1', sentAt: 100 }
  assert.equal(
    isDuplicateAssistantReply(prev, { textHash: hash, assistantCount: 1, assistantEntryId: 'entry-1', batchId: 'b2', hasUserAnchor: true, limited: false }),
    true
  )
  assert.equal(
    isDuplicateAssistantReply(prev, { textHash: hash, assistantCount: 1, assistantEntryId: 'entry-2', batchId: 'b2', hasUserAnchor: true, limited: false }),
    true
  )
  assert.equal(
    isDuplicateAssistantReply(prev, { textHash: hash, assistantCount: 2, assistantEntryId: 'entry-2', batchId: 'b2', hasUserAnchor: false, limited: true }),
    true
  )
  assert.equal(
    isDuplicateAssistantReply(prev, { textHash: hash, assistantCount: 2, assistantEntryId: 'entry-2', batchId: 'b2', hasUserAnchor: true, limited: false }),
    false
  )

  const storage = createMemoryStorage()
  let lastBatchId = ''
  let turn = 0
  let readMode: 'first' | 'same-count' | 'limited-unanchored' | 'advanced' = 'first'
  const bridge = new OrcaBotBridge({
    storage,
    coalesceDebounceMs: 0,
    pollIntervalMs: 5,
    retryDelayMs: 5,
    runExec: async (_bin, args, opts) => {
      if (args[0] === 'bot' && args[1] === 'chats') {
        return { code: 0, stdout: JSON.stringify({ ok: true, result: { chats: [{ id: 'chat-dup', closed: false }] } }), stderr: '' }
      }
      if (args[0] === 'orchestration' && args[1] === 'send') {
        lastBatchId = extractBatchId(opts.stdin ?? '')
        turn += 1
        return { code: 0, stdout: JSON.stringify({ ok: true, result: { message: { id: 'm-dup-1', to_handle: 'orca_session_id:chat-dup' } } }), stderr: '' }
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        lastBatchId = extractBatchId(args[args.indexOf('--text') + 1] ?? '')
        turn += 1
        return { code: 0, stdout: JSON.stringify({ ok: true, result: { status: 'accepted', receipt: { requestId: `req-dup-${turn}` } } }), stderr: '' }
      }
      if (args[0] === 'agent' && args[1] === 'wait') {
        return { code: 0, stdout: JSON.stringify({ ok: true, result: { status: 'done', outcome: 'success' } }), stderr: '' }
      }
      if (readMode === 'limited-unanchored') {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            result: {
              state: 'done',
              limited: true,
              entries: [{ kind: 'message', role: 'assistant', text: 'ok' }]
            }
          }),
          stderr: ''
        }
      }
      const entries =
        readMode === 'advanced'
          ? [
              { kind: 'message', role: 'assistant', text: 'ok' },
              { kind: 'message', role: 'user', text: `batch_id="${lastBatchId}"` },
              { kind: 'message', role: 'assistant', text: 'ok' }
            ]
          : [
              { kind: 'message', role: 'user', text: `batch_id="${lastBatchId}"` },
              { kind: 'message', role: 'assistant', text: 'ok' }
            ]
      return {
        code: 0,
        stdout: JSON.stringify({ ok: true, result: { state: 'done', limited: false, entries } }),
        stderr: ''
      }
    }
  })

  try {
    const r1 = await bridge.runTurn({ botName: 'Manager', botUserId: 'U_BOT', item: makeItem({ eventId: 'dup-1' }), replyThreadTs: null })
    assert.equal(r1.ok, true)
    assert.equal(r1.ok && r1.output, 'ok')

    // Same text + same assistantCount -> suppressed.
    readMode = 'same-count'
    const r2 = await bridge.runTurn({ botName: 'Manager', botUserId: 'U_BOT', item: makeItem({ eventId: 'dup-2' }), replyThreadTs: null })
    assert.equal(r2.ok, true)
    if (r2.ok) assert.equal(r2.duplicateSuppressed, true)

    // Same text + unanchored limited read -> suppressed.
    readMode = 'limited-unanchored'
    const r3 = await bridge.runTurn({ botName: 'Manager', botUserId: 'U_BOT', item: makeItem({ eventId: 'dup-3' }), replyThreadTs: null })
    assert.equal(r3.ok, true)
    if (r3.ok) assert.equal(r3.duplicateSuppressed, true)

    // Same text + incremented assistantCount -> allowed.
    readMode = 'advanced'
    const r4 = await bridge.runTurn({ botName: 'Manager', botUserId: 'U_BOT', item: makeItem({ eventId: 'dup-4' }), replyThreadTs: null })
    assert.equal(r4.ok, true)
    if (r4.ok) {
      assert.equal(r4.output, 'ok')
      assert.equal(r4.duplicateSuppressed, undefined)
      // Rollback after simulated Stryl send failure lets a subsequent retry pass.
      bridge.rollbackDeliveredReply('chat-dup', r4.replyFingerprint)
    }
    readMode = 'same-count'
    const r5 = await bridge.runTurn({ botName: 'Manager', botUserId: 'U_BOT', item: makeItem({ eventId: 'dup-5' }), replyThreadTs: null })
    assert.equal(r5.ok, true)
    if (r5.ok) assert.equal(r5.output, 'ok')
  } finally {
    bridge.dispose()
  }
})

test('dispose aborts active background trackers and prevents late deferred callbacks', async () => {
  let lastReadSignal: AbortSignal | null = null
  let deferredCalls = 0
  let bgReadStarted = deferred<void>()
  let reads = 0
  const bridge = new OrcaBotBridge({
    storage: createMemoryStorage(),
    coalesceDebounceMs: 0,
    turnTimeoutMs: 100,
    pollIntervalMs: 15,
    backgroundPollIntervalMs: 15,
    backgroundTrackTimeoutMs: 60_000,
    runExec: async (_bin, args, opts) => {
      if (args[0] === 'orchestration' && args[1] === 'send') {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            result: { message: { id: 'm-disp', to_handle: 'orca_session_id:chat-disp' } }
          }),
          stderr: ''
        }
      }
      reads += 1
      lastReadSignal = opts.signal
      if (reads >= 2) bgReadStarted.resolve()
      return {
        code: 0,
        stdout: JSON.stringify({ ok: true, result: { state: 'running', limited: false, entries: [] } }),
        stderr: ''
      }
    }
  })

  const res = await bridge.enqueueTurn({
    botName: 'Manager',
    botUserId: 'U_BOT',
    item: makeItem({ eventId: 'disp-1', channelId: 'C_DISP' }),
    replyThreadTs: null,
    onDeferredReply: () => {
      deferredCalls += 1
    }
  })
  assert.equal(res.ok, true)
  if (res.ok) assert.equal(res.deferred, true)
  assert.equal(bridge.getActiveBackgroundTrackerCount(), 1)

  await awaitWithKeepalive(bgReadStarted.promise)
  assert.ok(lastReadSignal)
  bridge.dispose()

  assert.equal((lastReadSignal as AbortSignal).aborted, true)
  assert.equal(bridge.getActiveBackgroundTrackerCount(), 0)
  await new Promise((r) => globalThis.setTimeout(r, 40))
  assert.equal(deferredCalls, 0)
})

test('isAgentReadIdleState and extended isAgentReadFailedState classify terminal and idle states', () => {
  for (const state of ['idle', 'IDLE', ' inactive ', 'sleeping', 'asleep', 'paused']) {
    assert.equal(isAgentReadIdleState(state), true, state)
  }
  for (const state of ['running', 'working', 'done', 'failed', '', null, undefined]) {
    assert.equal(isAgentReadIdleState(state), false, String(state))
  }
  for (const state of ['failed', 'error', 'cancelled', 'canceled', 'aborted', 'stopped', 'closed', 'exited', 'terminated']) {
    assert.equal(isAgentReadFailedState(state), true, state)
  }
  for (const state of ['running', 'working', 'done', 'idle', '', null, undefined]) {
    assert.equal(isAgentReadFailedState(state), false, String(state))
  }
})

test('direct Stryl MCP post_message stops background typing immediately and settles cleanly without empty-reply error', async () => {
  const storage = createMemoryStorage()
  let lastBatchId = ''
  let readPhase: 'prior-tool' | 'ignored-tools' | 'running-mcp' | 'done-empty' = 'prior-tool'
  const typingStops: Array<{ chatId: string; reason: string }> = []
  const trackEnds: Array<{ chatId: string; reason: BackgroundTrackEndReason }> = []
  const deferredDone = deferred<OrcaBotTurnResult>()

  const bridge = new OrcaBotBridge({
    storage,
    coalesceDebounceMs: 0,
    turnTimeoutMs: 100,
    pollIntervalMs: 15,
    backgroundPollIntervalMs: 15,
    backgroundTrackTimeoutMs: 5_000,
    runExec: async (_bin, args, opts) => {
      if (args[0] === 'bot' && args[1] === 'chats') {
        return {
          code: 0,
          stdout: JSON.stringify({ ok: true, result: { chats: [{ id: 'chat-mcp', closed: false }] } }),
          stderr: ''
        }
      }
      if (args[0] === 'orchestration' && args[1] === 'send') {
        lastBatchId = extractBatchId(opts.stdin ?? '')
        return {
          code: 0,
          stdout: JSON.stringify({ ok: true, result: { message: { id: 'm-mcp-1', to_handle: 'orca_session_id:chat-mcp' } } }),
          stderr: ''
        }
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        lastBatchId = extractBatchId(args[args.indexOf('--text') + 1] ?? '')
        return {
          code: 0,
          stdout: JSON.stringify({ ok: true, result: { status: 'accepted', receipt: { requestId: 'req-mcp-2' } } }),
          stderr: ''
        }
      }
      if (args[0] === 'agent' && args[1] === 'wait') {
        await new Promise((r) => globalThis.setTimeout(r, 120))
        return { code: 2, stdout: JSON.stringify({ ok: true, result: { status: 'timed_out', stage: 'running' } }), stderr: '' }
      }
      let entries: unknown[] = []
      let state = 'running'
      if (readPhase === 'prior-tool') {
        // Prior turn's post_message before our batch_id must NOT trigger typing stop.
        entries = [
          { kind: 'message', role: 'user', text: 'batch_id="old-batch"' },
          { kind: 'tool', name: 'mcp__stryl__post_message', state: 'done' },
          { kind: 'message', role: 'assistant', text: 'old reply' }
        ]
      } else if (readPhase === 'ignored-tools') {
        entries = [
          { kind: 'message', role: 'user', text: `batch_id="${lastBatchId}"` },
          { kind: 'tool', name: 'mcp__stryl__post_message', state: 'running' },
          { kind: 'tool', name: 'mcp__stryl__post_message', state: 'failed' },
          { kind: 'tool', name: 'post_message', server: 'slack', state: 'done' },
          { kind: 'tool', name: 'post_message', server: 'stryl', isError: true }
        ]
      } else if (readPhase === 'running-mcp') {
        entries = [
          { kind: 'message', role: 'user', text: `batch_id="${lastBatchId}"` },
          { kind: 'message', role: 'assistant', text: '', tools: [{ name: 'stryl:post_message', state: 'done' }] }
        ]
      } else {
        state = 'done'
        entries = [
          { kind: 'message', role: 'user', text: `batch_id="${lastBatchId}"` },
          { kind: 'tool', name: 'mcp__stryl__post_message', state: 'done' }
        ]
      }
      return {
        code: 0,
        stdout: JSON.stringify({ ok: true, result: { state, limited: false, entries } }),
        stderr: ''
      }
    }
  })

  try {
    // Seed existing chat so Turn 2+ exercises expectExistingPriorTurn anchoring.
    await storage.set(ORCA_BOT_STATE_STORAGE_KEY, {
      version: 2,
      threadChats: {
        'manager\0W1:U_BOT:C1:channel': {
          botName: 'Manager',
          workspaceId: 'W1',
          botUserId: 'U_BOT',
          threadKey: 'W1:U_BOT:C1:channel',
          chatId: 'chat-mcp',
          subject: 'Stryl [C1:channel]',
          updatedAt: Date.now()
        }
      }
    } as never)

    const handedOff = await bridge.enqueueTurn({
      botName: 'Manager',
      botUserId: 'U_BOT',
      item: makeItem({ eventId: 'ev-mcp-1', channelId: 'C1' }),
      replyThreadTs: null,
      onBackgroundTypingStop: (_items, info) => typingStops.push(info),
      onBackgroundTrackEnded: (_items, info) => trackEnds.push(info),
      onDeferredReply: async (_items, res) => deferredDone.resolve(res)
    })
    assert.equal(handedOff.ok, true)
    assert.equal(handedOff.ok && handedOff.deferred, true)

    await new Promise((r) => globalThis.setTimeout(r, 40))
    assert.equal(typingStops.length, 0)

    readPhase = 'ignored-tools'
    await new Promise((r) => globalThis.setTimeout(r, 40))
    assert.equal(typingStops.length, 0)

    readPhase = 'running-mcp'
    await new Promise((r) => globalThis.setTimeout(r, 40))
    assert.deepEqual(typingStops, [{ chatId: 'chat-mcp', reason: 'direct_mcp_reply' }])
    assert.equal(bridge.getActiveBackgroundTrackerCount(), 1)

    readPhase = 'done-empty'
    const done = await awaitWithKeepalive(deferredDone.promise)
    assert.equal(done.ok, true)
    if (done.ok) {
      assert.equal(done.suppressedNoReply, true)
      assert.equal(done.directMcpReply, true)
      assert.equal(done.output, '')
    }
    await new Promise((r) => globalThis.setTimeout(r, 20))
    assert.deepEqual(trackEnds, [{ chatId: 'chat-mcp', reason: 'completed' }])
  } finally {
    bridge.dispose()
  }

  // Turn 1 idle with direct MCP reply also completes cleanly.
  const idleMcpDone = deferred<OrcaBotTurnResult>()
  const idleMcpEnds: BackgroundTrackEndReason[] = []
  let t1InBg = false
  let t1Batch = ''
  const t1Bridge = new OrcaBotBridge({
    storage: createMemoryStorage(),
    coalesceDebounceMs: 0,
    turnTimeoutMs: 100,
    pollIntervalMs: 15,
    backgroundPollIntervalMs: 15,
    backgroundTrackTimeoutMs: 5_000,
    runExec: async (_bin, args, opts) => {
      if (args[0] === 'orchestration' && args[1] === 'send') {
        t1Batch = extractBatchId(opts.stdin ?? '')
        return {
          code: 0,
          stdout: JSON.stringify({ ok: true, result: { message: { id: 'm-t1', to_handle: 'orca_session_id:chat-t1-mcp' } } }),
          stderr: ''
        }
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          result: {
            state: t1InBg ? 'idle' : 'running',
            limited: false,
            entries: t1InBg
              ? [
                  { kind: 'message', role: 'user', text: `batch_id="${t1Batch}"` },
                  { kind: 'tool', name: 'mcp__stryl__post_message', state: 'done' }
                ]
              : [{ kind: 'message', role: 'user', text: `batch_id="${t1Batch}"` }]
          }
        }),
        stderr: ''
      }
    }
  })
  try {
    const t1Res = await t1Bridge.enqueueTurn({
      botName: 'Manager',
      botUserId: 'U_BOT',
      item: makeItem({ eventId: 'ev-t1-mcp', channelId: 'C2' }),
      replyThreadTs: null,
      onBackgroundTrackEnded: (_items, info) => idleMcpEnds.push(info.reason),
      onDeferredReply: async (_items, res) => idleMcpDone.resolve(res)
    })
    assert.equal(t1Res.ok && t1Res.deferred, true)
    t1InBg = true
    const res = await awaitWithKeepalive(idleMcpDone.promise)
    assert.equal(res.ok, true)
    if (res.ok) {
      assert.equal(res.suppressedNoReply, true)
      assert.equal(res.directMcpReply, true)
    }
    await new Promise((r) => globalThis.setTimeout(r, 20))
    assert.deepEqual(idleMcpEnds, ['completed'])
  } finally {
    t1Bridge.dispose()
  }
})

test('background tracker terminates immediately and notifies once on idle, failed, stopped, closed chat, superseded batch, eviction, and profile stop', async () => {
  const scenarios: Array<{
    name: string
    reply: (batchId: string) => { code: number; stdout: string; stderr: string }
    expectedReason: BackgroundTrackEndReason
    expectOk: boolean
  }> = [
    {
      name: 'idle',
      reply: (batchId) => ({
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          result: { state: 'idle', limited: false, entries: [{ kind: 'message', role: 'user', text: `batch_id="${batchId}"` }] }
        }),
        stderr: ''
      }),
      expectedReason: 'idle',
      expectOk: false
    },
    {
      name: 'failed',
      reply: () => ({
        code: 0,
        stdout: JSON.stringify({ ok: true, result: { state: 'failed', limited: false, entries: [{ kind: 'error', text: 'boom' }] } }),
        stderr: ''
      }),
      expectedReason: 'failed',
      expectOk: false
    },
    {
      name: 'stopped',
      reply: () => ({
        code: 0,
        stdout: JSON.stringify({ ok: true, result: { state: 'stopped', limited: false, entries: [] } }),
        stderr: ''
      }),
      expectedReason: 'failed',
      expectOk: false
    },
    {
      name: 'bot_chat_not_found',
      reply: () => ({
        code: 1,
        stdout: JSON.stringify({ ok: false, error: { code: 'bot_chat_not_found', message: 'chat missing' } }),
        stderr: ''
      }),
      expectedReason: 'failed',
      expectOk: false
    }
  ]

  for (const s of scenarios) {
    let batchId = ''
    let inBg = false
    const endReasons: BackgroundTrackEndReason[] = []
    const resDeferred = deferred<OrcaBotTurnResult>()
    const bridge = new OrcaBotBridge({
      storage: createMemoryStorage(),
      coalesceDebounceMs: 0,
      turnTimeoutMs: 100,
      pollIntervalMs: 15,
      backgroundPollIntervalMs: 15,
      backgroundTrackTimeoutMs: 5_000,
      runExec: async (_bin, args, opts) => {
        if (args[0] === 'orchestration' && args[1] === 'send') {
          batchId = extractBatchId(opts.stdin ?? '')
          return {
            code: 0,
            stdout: JSON.stringify({ ok: true, result: { message: { id: `m-${s.name}`, to_handle: `orca_session_id:chat-${s.name}` } } }),
            stderr: ''
          }
        }
        if (!inBg) {
          return {
            code: 0,
            stdout: JSON.stringify({ ok: true, result: { state: 'running', limited: false, entries: [] } }),
            stderr: ''
          }
        }
        return s.reply(batchId)
      }
    })
    try {
      const handedOff = await bridge.enqueueTurn({
        botName: 'Manager',
        botUserId: 'U_BOT',
        item: makeItem({ eventId: `ev-${s.name}`, channelId: `C_${s.name}` }),
        replyThreadTs: null,
        onBackgroundTrackEnded: (_items, info) => endReasons.push(info.reason),
        onDeferredReply: async (_items, res) => resDeferred.resolve(res)
      })
      assert.equal(handedOff.ok && handedOff.deferred, true, s.name)
      inBg = true
      const out = await awaitWithKeepalive(resDeferred.promise)
      assert.equal(out.ok, s.expectOk, s.name)
      if (s.name === 'idle' && !out.ok) assert.equal(out.idle, true)
      await new Promise((r) => globalThis.setTimeout(r, 20))
      assert.deepEqual(endReasons, [s.expectedReason], s.name)
      assert.equal(bridge.getActiveBackgroundTrackerCount(), 0, s.name)
    } finally {
      bridge.dispose()
    }
  }

  // supersededByNewerBatch exits quietly and notifies onBackgroundTrackEnded once with 'superseded'.
  let supBatch = ''
  let supInBg = false
  const supEnded = deferred<BackgroundTrackEndReason>()
  const supReasons: BackgroundTrackEndReason[] = []
  let supDeferredCalls = 0
  const supBridge = new OrcaBotBridge({
    storage: createMemoryStorage(),
    coalesceDebounceMs: 0,
    turnTimeoutMs: 100,
    pollIntervalMs: 15,
    backgroundPollIntervalMs: 15,
    backgroundTrackTimeoutMs: 5_000,
    runExec: async (_bin, args, opts) => {
      if (args[0] === 'orchestration' && args[1] === 'send') {
        supBatch = extractBatchId(opts.stdin ?? '')
        return {
          code: 0,
          stdout: JSON.stringify({ ok: true, result: { message: { id: 'm-sup', to_handle: 'orca_session_id:chat-sup' } } }),
          stderr: ''
        }
      }
      if (!supInBg) {
        return { code: 0, stdout: JSON.stringify({ ok: true, result: { state: 'running', limited: false, entries: [] } }), stderr: '' }
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          result: {
            state: 'done',
            limited: false,
            entries: [
              { kind: 'message', role: 'user', text: `batch_id="${supBatch}"` },
              { kind: 'message', role: 'user', text: 'batch_id="newer-batch"' }
            ]
          }
        }),
        stderr: ''
      }
    }
  })
  try {
    const supHandedOff = await supBridge.enqueueTurn({
      botName: 'Manager',
      botUserId: 'U_BOT',
      item: makeItem({ eventId: 'ev-sup', channelId: 'C_SUP' }),
      replyThreadTs: null,
      onBackgroundTrackEnded: (_items, info) => {
        supReasons.push(info.reason)
        supEnded.resolve(info.reason)
      },
      onDeferredReply: async () => {
        supDeferredCalls += 1
      }
    })
    assert.equal(supHandedOff.ok && supHandedOff.deferred, true)
    supInBg = true
    assert.equal(await awaitWithKeepalive(supEnded.promise), 'superseded')
    assert.deepEqual(supReasons, ['superseded'])
    assert.equal(supDeferredCalls, 0)
  } finally {
    supBridge.dispose()
  }

  // maxBackgroundTrackers=1 eviction and stopBackgroundTrackersForProfile notify once.
  const evictReasons: Array<{ id: string; reason: BackgroundTrackEndReason }> = []
  let seq = 0
  const evictBridge = new OrcaBotBridge({
    storage: createMemoryStorage(),
    coalesceDebounceMs: 0,
    turnTimeoutMs: 100,
    pollIntervalMs: 15,
    backgroundPollIntervalMs: 500,
    backgroundTrackTimeoutMs: 60_000,
    maxBackgroundTrackers: 1,
    runExec: async (_bin, args) => {
      if (args[0] === 'orchestration' && args[1] === 'send') {
        seq += 1
        return {
          code: 0,
          stdout: JSON.stringify({ ok: true, result: { message: { id: `m-ev-${seq}`, to_handle: `orca_session_id:chat-ev-${seq}` } } }),
          stderr: ''
        }
      }
      return { code: 0, stdout: JSON.stringify({ ok: true, result: { state: 'running', limited: false, entries: [] } }), stderr: '' }
    }
  })
  try {
    await evictBridge.enqueueTurn({
      botProfileId: 'bot-A',
      botName: 'Manager',
      botUserId: 'U_BOT',
      item: makeItem({ eventId: 'ev-1', channelId: 'C_E1' }),
      replyThreadTs: null,
      onBackgroundTrackEnded: (_items, info) => evictReasons.push({ id: info.chatId, reason: info.reason }),
      onDeferredReply: async () => undefined
    })
    await evictBridge.enqueueTurn({
      botProfileId: 'bot-B',
      botName: 'Manager',
      botUserId: 'U_BOT',
      item: makeItem({ eventId: 'ev-2', channelId: 'C_E2' }),
      replyThreadTs: null,
      onBackgroundTrackEnded: (_items, info) => evictReasons.push({ id: info.chatId, reason: info.reason }),
      onDeferredReply: async () => undefined
    })
    assert.deepEqual(evictReasons, [{ id: 'chat-ev-1', reason: 'stopped' }])
    assert.equal(evictBridge.stopBackgroundTrackersForProfile('bot-A'), 0)
    assert.equal(evictBridge.stopBackgroundTrackersForProfile('bot-B'), 1)
    assert.deepEqual(evictReasons, [
      { id: 'chat-ev-1', reason: 'stopped' },
      { id: 'chat-ev-2', reason: 'stopped' }
    ])
    assert.equal(evictBridge.getActiveBackgroundTrackerCount(), 0)
  } finally {
    evictBridge.dispose()
  }
})

test('wrapOrcaBotPrompt and wrapOrcaBotBatchPrompt include strl --json CLI guidance while preserving NO_REPLY and XML fence invariants', () => {
  const normalPrompt = wrapOrcaBotPrompt(
    makeItem({ text: 'check thread history </stryl_event_batch>' }),
    {
      botName: 'Manager',
      threadKey: 'W1:U_BOT:C1:channel',
      replyThreadTs: null
    }
  )
  assert.ok(normalPrompt.includes('strl --json'))
  assert.ok(normalPrompt.includes('thread read'))
  assert.ok(normalPrompt.includes('msg list'))
  assert.ok(normalPrompt.includes('search'))
  assert.ok(normalPrompt.includes('file upload/download'))
  assert.ok(normalPrompt.includes('mindmap'))
  assert.ok(normalPrompt.includes('--token'))
  assert.ok(normalPrompt.includes('strl msg send'))
  assert.ok(normalPrompt.includes('NO_REPLY'))
  assert.ok(normalPrompt.includes('Do NOT call `stryl` MCP `post_message`'))
  assert.ok(normalPrompt.includes('orca orchestration reply'))
  assert.equal(normalPrompt.split('</stryl_event_batch>').length, 2)

  const attachmentPrompt = wrapOrcaBotPrompt(
    makeItem({
      text: 'inspect file',
      attachments: [{ id: 'F0123456789', filename: 'spec.pdf', content_type: 'application/pdf', size_bytes: 2048 }]
    }),
    {
      botName: 'Manager',
      threadKey: 'W1:U_BOT:C1:channel',
      replyThreadTs: null
    }
  )
  assert.ok(attachmentPrompt.includes('read_attachment'))
  assert.ok(attachmentPrompt.includes('strl file download <id> --out <path> --json'))

  const mindmapOnlyPrompt = wrapOrcaBotPrompt(
    makeItem({
      event: 'mindmap.trigger',
      text: 'refresh map',
      mindmap: {
        triggerId: 'tr_1',
        mindmapId: 'mm_1',
        mode: 'refresh',
        prompt: 'update nodes',
        requestedBy: 'U1',
        recentMessages: [],
        mindmap: { id: 'mm_1', title: 'Map', layout: 'mindmap', version: 2 }
      }
    }),
    {
      botName: 'Manager',
      threadKey: 'W1:U_BOT:C1:mm:mm_1',
      replyThreadTs: null
    }
  )
  assert.ok(mindmapOnlyPrompt.includes('upsert_mindmap'))
  assert.ok(mindmapOnlyPrompt.includes('strl mindmap create/update --json'))
  assert.ok(mindmapOnlyPrompt.includes('--trigger-id'))
  assert.ok(mindmapOnlyPrompt.includes('--expected-version'))
  assert.ok(mindmapOnlyPrompt.includes('strl msg send'))
  assert.ok(mindmapOnlyPrompt.includes('Do NOT call `stryl` MCP `post_message`'))

  const mixedPrompt = wrapOrcaBotBatchPrompt(
    [
      makeItem({ eventId: 'e-1', text: 'summarize and update' }),
      makeItem({
        eventId: 'e-2',
        event: 'mindmap.trigger',
        text: 'refresh map',
        mindmap: {
          triggerId: 'tr_2',
          mindmapId: 'mm_2',
          mode: 'refresh',
          prompt: 'sync map',
          requestedBy: 'U1',
          recentMessages: [],
          mindmap: { id: 'mm_2', title: 'Map 2', layout: 'logic_right', version: 5 }
        }
      })
    ],
    {
      botName: 'Manager',
      threadKey: 'W1:U_BOT:C1:channel',
      replyThreadTs: null
    }
  )
  assert.ok(mixedPrompt.includes('upsert_mindmap'))
  assert.ok(mixedPrompt.includes('strl mindmap create/update --json'))
  assert.ok(mixedPrompt.includes('strl --json'))
  assert.equal(mixedPrompt.split('</stryl_event_batch>').length, 2)
})
