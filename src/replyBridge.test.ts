import { assert, test } from 'orca/testing'
import { MAX_REPLY_LENGTH } from './protocol'
import {
  REPLY_BRIDGE_MAX_BODY_BYTES,
  REPLY_BRIDGE_MAX_PENDING,
  REPLY_BRIDGE_TTL_MS,
  ReplyBridge,
  type ReplyBridgeDeliverInput
} from './replyBridge'

test('ReplyBridge delivers one-time reply strictly to the bound channel and thread', async () => {
  const delivered: ReplyBridgeDeliverInput[] = []
  const repliedEvents: string[] = []
  const bridge = new ReplyBridge({
    deliver: async (input) => {
      delivered.push(input)
      return { ok: true, ts: '1700000001.000200' }
    },
    onReplied: (eventId) => repliedEvents.push(eventId)
  })
  try {
    const grant = await bridge.issueGrant({
      channelId: 'C_BOUND',
      threadTs: '1700000000.000100',
      eventId: 'ev-1'
    })
    assert.match(grant.url, /^http:\/\/127\.0\.0\.1:\d+\/reply$/)
    assert.match(grant.token, /^[0-9a-f]{48}$/)
    assert.equal(bridge.pendingCount, 1)

    // Attempt to override channel/thread in JSON body: must be ignored.
    const first = await fetch(grant.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${grant.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        text: '  Hello from agent  ',
        channel: 'C_OTHER',
        channel_id: 'C_OTHER',
        thread_ts: '9999'
      })
    })
    assert.equal(first.status, 200)
    assert.deepEqual(await first.json(), { ok: true, ts: '1700000001.000200' })
    assert.deepEqual(delivered, [
      { channelId: 'C_BOUND', threadTs: '1700000000.000100', text: 'Hello from agent', eventId: 'ev-1' }
    ])
    assert.deepEqual(repliedEvents, ['ev-1'])
    assert.equal(bridge.pendingCount, 0)

    // One-time token cannot be reused.
    const replay = await fetch(grant.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${grant.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ text: 'replay' })
    })
    assert.equal(replay.status, 401)
    assert.equal(delivered.length, 1)
  } finally {
    await bridge.close()
  }
})

test('ReplyBridge prevents concurrent reuse, expires after TTL and bounds pending tokens to 64', async () => {
  let now = 1_000_000
  const delivered: ReplyBridgeDeliverInput[] = []
  const bridge = new ReplyBridge({
    now: () => now,
    deliver: async (input) => {
      await new Promise((resolve) => globalThis.setTimeout(resolve, 20))
      delivered.push(input)
      return { ok: true, ts: '1.1' }
    }
  })
  try {
    // Concurrent POSTs with the same token: exactly one succeeds.
    const raceGrant = await bridge.issueGrant({ channelId: 'C1', threadTs: null, eventId: 'race' })
    const [r1, r2] = await Promise.all([
      fetch(raceGrant.url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${raceGrant.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'one' })
      }),
      fetch(raceGrant.url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${raceGrant.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'two' })
      })
    ])
    assert.deepEqual([r1.status, r2.status].sort(), [200, 401])
    assert.equal(delivered.length, 1)

    // Expired grant returns 401 after 5 minutes.
    const expGrant = await bridge.issueGrant({ channelId: 'C2', threadTs: null })
    now += REPLY_BRIDGE_TTL_MS
    const expired = await fetch(expGrant.url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${expGrant.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'late' })
    })
    assert.equal(expired.status, 401)

    // Pending tokens are capped at 64 (oldest evicted).
    const issued: string[] = []
    for (let i = 0; i < REPLY_BRIDGE_MAX_PENDING + 1; i++) {
      const g = await bridge.issueGrant({ channelId: `C${i}`, threadTs: null })
      issued.push(g.token)
    }
    assert.equal(bridge.pendingCount, REPLY_BRIDGE_MAX_PENDING)
    const evictedRes = await fetch(expGrant.url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${issued[0]}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'evicted' })
    })
    assert.equal(evictedRes.status, 401)
    const newestRes = await fetch(expGrant.url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${issued[issued.length - 1]}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'kept' })
    })
    assert.equal(newestRes.status, 200)
  } finally {
    await bridge.close()
  }
})

test('ReplyBridge validates path, method, auth, body size and text payload', async () => {
  const bridge = new ReplyBridge({
    deliver: async () => ({ ok: true, ts: '1.0' })
  })
  try {
    const grant = await bridge.issueGrant({ channelId: 'C1', threadTs: null })
    const base = grant.url.replace(/\/reply$/, '')

    assert.equal((await fetch(`${base}/other`, { method: 'POST' })).status, 404)
    assert.equal((await fetch(grant.url, { method: 'GET' })).status, 405)
    assert.equal((await fetch(grant.url, { method: 'POST', body: '{}' })).status, 401)

    const g1 = await bridge.issueGrant({ channelId: 'C1', threadTs: null })
    const oversized = await fetch(g1.url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${g1.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'a'.repeat(REPLY_BRIDGE_MAX_BODY_BYTES + 100) })
    })
    assert.equal(oversized.status, 413)

    const g2 = await bridge.issueGrant({ channelId: 'C1', threadTs: null })
    const emptyText = await fetch(g2.url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${g2.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '   ' })
    })
    assert.equal(emptyText.status, 400)

    const g3 = await bridge.issueGrant({ channelId: 'C1', threadTs: null })
    const tooLong = await fetch(g3.url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${g3.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'x'.repeat(MAX_REPLY_LENGTH + 1) })
    })
    assert.equal(tooLong.status, 400)
  } finally {
    await bridge.close()
  }
})
