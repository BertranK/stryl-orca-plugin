// Mounts src/panel.tsx with Orca's runtime and checks; the worker is stood in by `requests`.
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { AutoForwardState, BotState, FeedItem } from './protocol'

const TOKEN = 'panel-test-token-0123456789'
const WEBHOOK = 'https://hooks.example.com/bot/incoming?token=panel-webhook-secret-42'

function bridge(overrides: Partial<AutoForwardState> = {}): AutoForwardState {
  return {
    mode: 'agent',
    orcaBotName: '',
    hasWebhookUrl: false,
    webhookAutomation: null,
    agentWorkspaceId: '',
    agentKind: 'auto',
    resolvedAgentKind: 'claude',
    channels: [],
    ratePerMinute: 6,
    dropped: 0,
    last: null,
    ...overrides
  }
}

function baseState(overrides: Partial<BotState> = {}): BotState {
  return {
    language: 'auto',
    autoForward: bridge(),
    deviceAuth: null,
    botDisplayName: null,
    botUsername: null,
    workspaceName: null,
    status: 'disconnected',
    detail: null,
    serverUrl: 'https://your-stryl-server.example.com',
    hasToken: true,
    autoConnect: true,
    notifyMentions: true,
    botUserId: null,
    workspaceId: null,
    feed: [],
    ...overrides
  }
}

test('saves a token through the worker and clears the field', async () => {
  let state = baseState({ hasToken: false })
  const saved: string[] = []
  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
    requests: {
      getState: () => state,
      saveToken: ({ token }) => {
        saved.push(token)
        state = { ...state, hasToken: true }
        return { ok: true }
      },
      clearToken: () => {
        state = { ...state, hasToken: false }
        return { ok: true }
      }
    }
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: 'Not set up' }) === null)
  await view.toggle({ type: 'Collapsible', text: /Manual setup/ })
  await view.type({ label: 'Bot token' }, TOKEN)
  await view.press({ text: 'Save token' })
  assert.deepEqual(saved, [TOKEN])
  assert.equal(view.valueOf({ label: 'Bot token' }), '')
  assert.ok(!JSON.stringify(view.tree()).includes(TOKEN))
  await view.press({ text: 'Clear token' })
  assert.equal(state.hasToken, false)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('Connect with Stryl reuses a saved token in one press and there is no separate Connect button', async () => {
  let state = baseState({ hasToken: true, status: 'disconnected' })
  const calls: string[] = []
  const host = mockHost({
    requests: {
      getState: () => state,
      connect: () => {
        calls.push('connect')
        state = { ...state, status: 'connecting' }
        return { ok: true }
      },
      startDeviceAuth: () => {
        calls.push('startDeviceAuth')
        // State stays without deviceAuth: the panel must open the link it got back, not one it
        // would only learn from a later getState round trip.
        return { ok: true, verificationUriComplete: 'https://your-stryl-server.example.com/bot-connect?code=ABCD-EFGH' }
      }
    }
  })
  const view = await mount(panel, { host })
  assert.equal(view.find({ text: 'Connect' }), null)
  await view.press({ text: 'Connect with Stryl' })
  assert.deepEqual(calls, ['connect'])
  assert.deepEqual(host.callsOf('shell.openExternal'), [])
  // A rejected token needs a fresh approval instead of another reconnect.
  await view.post('stateChanged', baseState({ hasToken: true, status: 'auth_failed' }))
  state = baseState({ hasToken: true, status: 'auth_failed' })
  await view.press({ text: 'Connect with Stryl' })
  assert.deepEqual(calls, ['connect', 'startDeviceAuth'])
  assert.deepEqual(host.callsOf('shell.openExternal'), [
    { url: 'https://your-stryl-server.example.com/bot-connect?code=ABCD-EFGH' }
  ])
})

test('an equivalent server URL edit (trailing slash) still reuses the saved token', async () => {
  const state = baseState({ hasToken: true, status: 'disconnected' })
  const calls: string[] = []
  const host = mockHost({
    requests: {
      getState: () => state,
      connect: () => {
        calls.push('connect')
        return { ok: true }
      },
      saveServerUrl: () => {
        calls.push('saveServerUrl')
        return { ok: true }
      },
      startDeviceAuth: () => {
        calls.push('startDeviceAuth')
        return { ok: true }
      }
    }
  })
  const view = await mount(panel, { host })
  await view.type({ label: 'Server URL' }, 'https://your-stryl-server.example.com/', { replace: true })
  await view.press({ text: 'Connect with Stryl' })
  assert.deepEqual(calls, ['connect'])
  await view.type({ label: 'Server URL' }, 'https://other-stryl.example.com', { replace: true })
  await view.press({ text: 'Connect with Stryl' })
  assert.deepEqual(calls, ['connect', 'saveServerUrl', 'startDeviceAuth'])
})

test('Connect with Stryl opens the approval page in the same press, can reopen and stops on Cancel', async () => {
  let state = baseState({ hasToken: false })
  const uri = 'https://app.stryl.dev/bot-connect'
  const link = uri + '?code=ABCD-EFGH'
  const host = mockHost({
    results: { 'shell.openExternal': { opened: false, reason: 'cancelled' } },
    requests: {
      getState: () => state,
      saveServerUrl: ({ serverUrl }) => {
        state = { ...state, serverUrl }
        return { ok: true }
      },
      startDeviceAuth: () => {
        state = { ...state, deviceAuth: {
          status: 'pending', userCode: 'ABCD-EFGH', verificationUri: uri,
          verificationUriComplete: link, interval: 3, expiresAt: Date.now() + 3_600_000
        } }
        return { ok: true, verificationUriComplete: link }
      },
      cancelDeviceAuth: () => {
        state = { ...state, deviceAuth: null }
        return { ok: true }
      }
    }
  })
  const view = await mount(panel, { host })
  await view.type({ label: 'Server URL' }, 'https://app.stryl.dev', { replace: true })
  await view.press({ text: 'Connect with Stryl' })
  assert.equal(state.serverUrl, 'https://app.stryl.dev')
  assert.ok(view.find({ text: 'ABCD-EFGH' }))
  assert.ok(view.find({ type: 'RelativeTime' }))
  assert.deepEqual(host.callsOf('shell.openExternal'), [{ url: link }])
  await view.press({ text: 'Open Stryl approval page' })
  await view.press({ text: 'Open Stryl approval page' })
  assert.deepEqual(host.callsOf('shell.openExternal'), [{ url: link }, { url: link }, { url: link }])
  await view.press({ text: 'Cancel' })
  assert.equal(state.deviceAuth, null)
  assert.equal(view.find({ text: 'ABCD-EFGH' }), null)
  for (const status of ['denied', 'expired'] as const) {
    await view.post('stateChanged', baseState({ deviceAuth: { status } }))
    assert.ok(view.find({ text: new RegExp(status) }))
    assert.ok(view.find({ text: 'Connect with Stryl' }))
  }
  await view.post('stateChanged', baseState({
    status: 'connected',
    botDisplayName: 'Studio Manager',
    botUsername: 'helper',
    workspaceName: 'Alpha',
    workspaceId: 'W0123456789'
  }))
  assert.ok(view.find({ text: 'Studio Manager · Alpha' }))
  assert.equal(view.find({ text: /@helper/ }), null)
  assert.equal(view.find({ text: /W0123456789/ }), null)
  await view.post('stateChanged', baseState({
    status: 'connected',
    botDisplayName: null,
    botUsername: 'helper',
    workspaceName: 'Alpha'
  }))
  assert.ok(view.find({ text: 'helper · Alpha' }))
  assert.equal(view.find({ text: /@helper/ }), null)
  assert.deepEqual(view.refusals, [])
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

test('flags an insecure server URL before saving', async () => {
  const host = mockHost({ requests: { getState: () => baseState({ serverUrl: '' }) } })
  const view = await mount(panel, { host })
  await view.type({ label: 'Server URL' }, 'http://remote.example.com')
  assert.ok(view.find({ text: /Use https:\/\// }))
  await view.unmount()
})

test('shows the feed and sends a threaded reply', async () => {
  const replies: unknown[] = []
  const state = baseState({
    status: 'connected',
    feed: [
      {
        eventId: 'ev-1',
        event: 'mention',
        workspaceId: 'W1',
        channelId: 'C1',
        messageId: 'M1',
        ts: '1700000000.000001',
        threadTs: null,
        senderId: 'U1',
        senderName: 'Ada',
        text: '@bot status please',
        createdAt: '2026-12-15T00:00:00Z',
        receivedAt: 1
      }
    ]
  })
  const host = mockHost({
    requests: {
      getState: () => state,
      sendReply: (input) => {
        replies.push(input)
        return { ok: true, ts: '1.2' }
      }
    }
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: 'Online' }))
  await view.press({ text: /@mention from Ada/ })
  await view.type({ label: 'Reply to Ada' }, 'All green.')
  await view.press({ text: 'Send reply' })
  assert.deepEqual(replies, [{ channelId: 'C1', text: 'All green.', threadTs: '1700000000.000001' }])
  assert.ok(view.find({ text: 'Reply sent.' }))
  await view.unmount()
})

test('auth failure shows a re-authentication callout; Open Stryl only on press', async () => {
  const host = mockHost({
    requests: {
      getState: () =>
        baseState({ status: 'auth_failed', detail: 'The bot token was revoked or has expired.' })
    }
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: /revoked or has expired/ }))
  assert.equal(host.callsOf('shell.openExternal').length, 0)
  await view.press({ text: 'Open Stryl' })
  assert.deepEqual(host.callsOf('shell.openExternal'), [{ url: 'https://your-stryl-server.example.com' }])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('worker posts update the panel', async () => {
  const host = mockHost({ requests: { getState: () => baseState() } })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: 'Disconnected' }))
  await view.post('stateChanged', baseState({ status: 'reconnecting', detail: 'Retrying in 2 s.' }))
  assert.ok(view.find({ text: 'Reconnecting' }))
  await view.unmount()
})

test('picking a bridge mode saves it through the worker', async () => {
  const saved: unknown[] = []
  let state = baseState()
  const host = mockHost({
    requests: {
      getState: () => state,
      saveAutoForward: (input) => {
        saved.push(input)
        state = { ...state, autoForward: bridge({ mode: input.mode ?? 'agent' }) }
        return { ok: true }
      }
    }
  })
  const view = await mount(panel, { host })
  assert.equal(view.valueOf({ label: 'Auto-forward mode' }), 'agent')
  await view.select({ label: 'Auto-forward mode' }, 'off')
  assert.equal(view.find({ label: 'Workspace' }), null)
  assert.equal(view.find({ label: 'Webhook URL' }), null)
  await view.select({ label: 'Auto-forward mode' }, 'webhook')
  assert.deepEqual(saved, [{ mode: 'off' }, { mode: 'webhook' }])
  assert.ok(view.find({ label: 'Webhook URL' }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('webhook URL is validated, handed to the worker once and never drawn', async () => {
  const saved: string[] = []
  let state = baseState({ autoForward: bridge({ mode: 'webhook' }) })
  const host = mockHost({
    requests: {
      getState: () => state,
      saveWebhookUrl: ({ url }) => {
        saved.push(url)
        state = { ...state, autoForward: bridge({ mode: 'webhook', hasWebhookUrl: true }) }
        return { ok: true }
      }
    }
  })
  const view = await mount(panel, { host })
  await view.type({ label: 'Webhook URL' }, 'http://hooks.example.com/x')
  assert.ok(view.find({ text: /Use https:\/\/ for the webhook/ }))
  await view.type({ label: 'Webhook URL' }, 'https://169.254.169.254/latest', { replace: true })
  assert.ok(view.find({ text: /Link-local and cloud metadata/ }))
  await view.type({ label: 'Webhook URL' }, WEBHOOK, { replace: true })
  await view.press({ text: 'Save webhook' })
  assert.deepEqual(saved, [WEBHOOK])
  assert.equal(view.valueOf({ label: 'Webhook URL' }), '')
  assert.ok(view.find({ text: /saved in Orca secrets/ }))
  assert.ok(!JSON.stringify(view.tree()).includes('panel-webhook-secret-42'))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('agent mode loads workspaces and saves the workspace and agent', async () => {
  const saved: unknown[] = []
  let state = baseState()
  const host = mockHost({
    requests: {
      getState: () => state,
      listWorkspaces: () => ({
        ok: true,
        workspaces: [
          { id: 'ws-1', name: 'main', branch: 'main', project: 'app' },
          { id: 'ws-2', name: 'feature', branch: 'feat/x', project: 'app' }
        ]
      }),
      saveAutoForward: (input) => {
        saved.push(input)
        if (input.agentWorkspaceId !== undefined) {
          state = { ...state, autoForward: bridge({ agentWorkspaceId: input.agentWorkspaceId }) }
        }
        return { ok: true }
      }
    }
  })
  const view = await mount(panel, { host })
  assert.equal(view.valueOf({ label: 'Workspace' }), '__focused__')
  assert.equal(view.valueOf({ label: 'Agent' }), 'auto')
  const agentSelect = view.find({ label: 'Agent' })
  assert.deepEqual((agentSelect?.props.options as { value: string; label: string }[])?.[0], {
    value: 'auto',
    label: 'Auto (Bot default)'
  })
  assert.ok(view.find({ text: 'Using claude' }))
  await view.press({ text: 'Load workspaces' })
  assert.ok(view.find({ label: 'Workspace' }))
  await view.select({ label: 'Workspace' }, 'ws-2')
  assert.equal(view.valueOf({ label: 'Workspace' }), 'ws-2')
  await view.select({ label: 'Workspace' }, '__focused__')
  assert.equal(view.valueOf({ label: 'Workspace' }), '__focused__')
  await view.select({ label: 'Agent' }, 'codex')
  assert.deepEqual(saved, [{ agentWorkspaceId: 'ws-2' }, { agentWorkspaceId: '' }, { agentKind: 'codex' }])
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('agent panel displays resolved bot default hint, pending verification and failure callout', async () => {
  const host = mockHost({
    requests: {
      getState: () =>
        baseState({
          autoForward: bridge({
            agentKind: 'auto',
            resolvedAgentKind: 'antigravity',
            last: {
              at: 1765756800000,
              ok: false,
              status: 'pending',
              target: 'agent',
              eventId: 'ev-1',
              detail: 'Checking agent launch… · antigravity · term-1'
            }
          })
        })
    }
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: 'Using antigravity' }))
  assert.ok(view.find({ text: /Checking agent launch/ }))
  assert.equal(view.find({ type: 'Callout' }), null)

  await view.post(
    'stateChanged',
    baseState({
      autoForward: bridge({
        agentKind: 'auto',
        resolvedAgentKind: 'claude',
        last: {
          at: 1765756805000,
          ok: false,
          status: 'failed',
          target: 'agent',
          eventId: 'ev-1',
          detail: 'Agent launch failed · claude · term-1 · MCP config file not found'
        }
      })
    })
  )
  assert.ok(view.find({ type: 'Callout' }))
  assert.ok(view.find({ text: /MCP config file not found/ }))
  await view.unmount()
})

test('channel allow-list is isolated in a collapsed advanced section and checked before saving', async () => {
  const saved: unknown[] = []
  const host = mockHost({
    requests: {
      getState: () => baseState({ autoForward: bridge({ mode: 'agent', agentWorkspaceId: 'ws-1' }) }),
      saveAutoForward: (input) => {
        saved.push(input)
        return { ok: true }
      }
    }
  })
  const view = await mount(panel, { host })
  const channelCollapsible = view.find({ type: 'Collapsible', text: /Channel filter/ })
  assert.ok(channelCollapsible)
  assert.equal(channelCollapsible?.props.description, 'All channels')
  assert.equal(view.find({ label: 'Only these channels' }), null)
  await view.toggle({ type: 'Collapsible', text: /Channel filter/ })
  await view.type({ label: 'Only these channels' }, 'C1; nope')
  await assert.rejects(() => view.press({ text: 'Save channels' }), /disabled/)
  assert.deepEqual(saved, [])
  await view.type({ label: 'Only these channels' }, 'C1, C2', { replace: true })
  await view.press({ text: 'Save channels' })
  assert.deepEqual(saved, [{ channels: 'C1, C2' }])
  await view.unmount()
})

test('bridge status shows the last forward and rate-limit drops', async () => {
  const host = mockHost({
    requests: {
      getState: () =>
        baseState({
          autoForward: bridge({
            mode: 'webhook',
            hasWebhookUrl: true,
            dropped: 3,
            last: { at: 1765756800000, ok: false, target: 'webhook', eventId: 'ev-9', detail: 'The webhook answered HTTP 500.' }
          })
        })
    }
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: /Last forward failed/ }))
  assert.ok(view.find({ text: 'The webhook answered HTTP 500.' }))
  assert.ok(view.find({ text: /3 events dropped by the rate limit/ }))
  await view.post(
    'stateChanged',
    baseState({
      autoForward: bridge({
        mode: 'webhook',
        hasWebhookUrl: true,
        last: { at: 1765756900000, ok: true, target: 'webhook', eventId: 'ev-10', detail: 'Delivered (HTTP 204).' }
      })
    })
  )
  assert.ok(view.find({ text: /Last forward succeeded/ }))
  assert.equal(view.find({ text: /dropped by the rate limit/ }), null)
  await view.unmount()
})

test('an undelivered agent forward shows a not-delivered warning, never success', async () => {
  const host = mockHost({
    requests: {
      getState: () =>
        baseState({
          autoForward: bridge({
            mode: 'agent',
            last: {
              at: 1765756800000,
              ok: false,
              status: 'undelivered',
              target: 'agent',
              eventId: 'ev-idle',
              detail: 'claude · term-idle · no agent state'
            }
          })
        })
    }
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: /Not delivered/ }))
  // Named once: no callout title or detail prefix repeats the label.
  assert.equal(JSON.stringify(view.tree()).split('Not delivered').length - 1, 1)
  assert.ok(view.find({ text: /Switch auto-reply to Webhook/ }))
  assert.ok(view.find({ text: /term-idle/ }))
  assert.equal(view.find({ text: /Last forward succeeded/ }), null)
  await view.unmount()
})

test('the panel syncs Orca locale and switches language without reopening', async () => {
  let state = baseState()
  const saved: string[] = []
  const locales: string[] = []
  const host = mockHost({
    requests: {
      getState: (input) => {
        locales.push(input?.hostLocale ?? '')
        return state
      },
      saveLanguage: ({ language }) => {
        saved.push(language)
        state = { ...state, language }
        return { ok: true }
      }
    }
  })
  const view = await mount(panel, { host, locale: 'ko-KR' })
  assert.ok(view.find({ text: 'Stryl로 연결' }))
  await view.select({ label: '언어' }, 'en')
  assert.ok(view.find({ text: 'Connect with Stryl' }))
  await view.select({ label: 'Language' }, 'ja')
  assert.ok(view.find({ text: 'Stryl に接続' }))
  await view.select({ label: '言語' }, 'ko')
  assert.ok(view.find({ label: '서버 URL' }))
  await view.select({ label: '언어' }, 'auto')
  assert.equal(view.valueOf({ label: '언어' }), 'auto')
  assert.deepEqual(saved, ['en', 'ja', 'ko', 'auto'])
  assert.deepEqual(locales, Array(5).fill('ko-KR'))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('unloaded agentWorkspaceId renders a localized friendly label without exposing the raw ID', async () => {
  const host = mockHost({
    requests: {
      getState: () => baseState({ autoForward: bridge({ mode: 'agent', agentWorkspaceId: 'ws-internal-id-999' }) }),
      listWorkspaces: () => ({
        ok: true,
        workspaces: [{ id: 'ws-internal-id-999', name: 'my-project', branch: 'main', project: 'repo' }]
      })
    }
  })
  const view = await mount(panel, { host })
  const selectBefore = view.find({ label: 'Workspace' })
  const optionsBefore = selectBefore?.props.options as { value: string; label: string }[]
  const savedOption = optionsBefore.find((o) => o.value === 'ws-internal-id-999')
  assert.deepEqual(savedOption, { value: 'ws-internal-id-999', label: 'Saved workspace (load to view)' })
  assert.equal(view.valueOf({ label: 'Workspace' }), 'ws-internal-id-999')
  assert.equal(view.find({ text: /ws-internal-id-999/ }), null)

  await view.press({ text: 'Load workspaces' })
  const selectAfter = view.find({ label: 'Workspace' })
  const optionsAfter = selectAfter?.props.options as { value: string; label: string }[]
  assert.equal(optionsAfter.find((o) => o.value === 'ws-internal-id-999')?.label, 'repo · my-project · main')
  await view.unmount()

  const koView = await mount(panel, {
    host: mockHost({
      requests: {
        getState: () => baseState({ language: 'ko', autoForward: bridge({ mode: 'agent', agentWorkspaceId: 'ws-internal-id-999' }) })
      }
    })
  })
  const koSelect = koView.find({ label: '워크스페이스' })
  const koOptions = koSelect?.props.options as { value: string; label: string }[]
  assert.equal(koOptions.find((o) => o.value === 'ws-internal-id-999')?.label, '저장된 워크스페이스 (불러오기 대기)')
  await koView.unmount()
})

test('collapsed channel filter hides raw channel IDs behind count summary and feed replaces raw sender IDs', async () => {
  const host = mockHost({
    requests: {
      getState: () =>
        baseState({
          status: 'connected',
          botDisplayName: '중립 매니저',
          workspaceName: 'Alpha',
          autoForward: bridge({ mode: 'agent', channels: ['C0123456789', 'C0987654321'] }),
          feed: [
            {
              eventId: 'ev-1',
              event: 'mention',
              workspaceId: 'W0123456789',
              channelId: 'C0123456789',
              messageId: 'M0123456789',
              threadTs: null,
              senderId: 'U0123456789',
              senderName: 'U0123456789',
              text: '@중립 매니저 안녕하세요',
              createdAt: '2026-12-18T00:00:00Z',
              receivedAt: 1
            }
          ]
        })
    }
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: '중립 매니저 · Alpha' }))
  const channelCollapsible = view.find({ type: 'Collapsible', text: /Channel filter/ })
  assert.ok(channelCollapsible)
  assert.equal(channelCollapsible?.props.description, 'Limited to 2 channel(s)')
  assert.equal(view.find({ label: 'Only these channels' }), null)
  assert.equal(view.find({ text: /C0123456789/ }), null)
  assert.equal(view.find({ text: /U0123456789/ }), null)
  const feedItem = view.find({ type: 'ListItem', text: /@mention from Unknown user/ })
  assert.ok(feedItem)
  assert.equal(feedItem?.props.title, '@mention from Unknown user')
  assert.equal(feedItem?.props.description, '@중립 매니저 안녕하세요')

  await view.toggle({ type: 'Collapsible', text: /Channel filter/ })
  assert.equal(view.valueOf({ label: 'Only these channels' }), 'C0123456789, C0987654321')
  await view.unmount()
})

test('orca-bot mode is first, loads local bots, saves selection without typing, and renders thread_reply items', async () => {
  const saved: unknown[] = []
  let listCalls = 0
  let state = baseState({
    status: 'connected',
    autoForward: bridge({ mode: 'orca-bot', orcaBotName: '' }),
    feed: [
      {
        eventId: 'ev-tr-1',
        event: 'thread_reply',
        workspaceId: 'W1',
        channelId: 'C1',
        messageId: 'M0123456789',
        ts: '1700000000.000099',
        threadTs: '1700000000.000010',
        senderId: 'U1',
        senderName: 'Ada',
        text: 'follow up',
        createdAt: '2026-12-24T00:00:00Z',
        receivedAt: 10
      },
      {
        eventId: 'ev-no-ts',
        event: 'mention',
        workspaceId: 'W1',
        channelId: 'C1',
        messageId: 'M0999999999',
        threadTs: null,
        senderId: 'U2',
        senderName: 'Lin',
        text: 'hi without ts',
        createdAt: '2026-12-24T00:01:00Z',
        receivedAt: 11
      }
    ]
  })
  const replies: unknown[] = []
  const host = mockHost({
    requests: {
      getState: () => state,
      listOrcaBots: () => {
        listCalls += 1
        return {
          ok: true,
          bots: [
            { name: 'Studio Manager', agent: 'claude', paused: false, specialty: 'Main' },
            { name: 'Ops Bot', agent: 'codex', paused: true, specialty: null }
          ]
        }
      },
      saveAutoForward: (input) => {
        saved.push(input)
        state = {
          ...state,
          autoForward: bridge({
            mode: input.mode ?? state.autoForward.mode,
            orcaBotName: input.orcaBotName ?? state.autoForward.orcaBotName,
            last: {
              at: 1765756800000,
              ok: false,
              status: 'pending',
              target: 'orca-bot',
              eventId: 'ev-tr-1',
              detail: 'Waiting for Orca bot reply… · Studio Manager'
            }
          })
        }
        return { ok: true }
      },
      sendReply: (input) => {
        replies.push(input)
        return { ok: true, ts: '1.3' }
      }
    }
  })

  const view = await mount(panel, { host })
  const modeSelect = view.find({ label: 'Auto-forward mode' })
  assert.equal((modeSelect?.props.options as { value: string }[])[0].value, 'orca-bot')
  assert.ok(listCalls >= 1)
  assert.ok(view.find({ label: 'Orca bot' }))
  await view.press({ text: 'Refresh bots' })
  assert.ok(listCalls >= 2)
  await view.select({ label: 'Orca bot' }, 'Studio Manager')
  assert.deepEqual(saved, [{ orcaBotName: 'Studio Manager' }])
  assert.ok(view.find({ text: /Waiting for Orca bot reply/ }))
  assert.ok(view.find({ text: /Thread reply from Ada/ }))

  // threadTs takes precedence over ts; missing ts omits M0... messageId.
  await view.press({ text: /Thread reply from Ada/ })
  await view.type({ label: 'Reply to Ada' }, 'got it')
  await view.press({ text: 'Send reply' })
  await view.press({ text: /@mention from Lin/ })
  await view.type({ label: 'Reply to Lin' }, 'hello')
  await view.press({ text: 'Send reply' })
  assert.deepEqual(replies, [
    { channelId: 'C1', text: 'got it', threadTs: '1700000000.000010' },
    { channelId: 'C1', text: 'hello', threadTs: null }
  ])
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('webhook mode supports one-click automation provisioning, Copy URL guide, fallback callout, and secret hygiene', async () => {
  let state = baseState({
    autoForward: bridge({ mode: 'webhook', orcaBotName: 'Studio Manager', hasWebhookUrl: false, webhookAutomation: null })
  })
  let failNext = false
  const host = mockHost({
    requests: {
      getState: () => state,
      listOrcaBots: () => ({
        ok: true,
        bots: [{ name: 'Studio Manager', agent: 'claude', paused: false, specialty: 'Main' }]
      }),
      provisionWebhookAutomation: (input) => {
        if (failNext) {
          failNext = false
          return { ok: false, errorCode: 'cli_not_found', error: 'Orca CLI was not found on this machine.' }
        }
        const automation = {
          botName: input?.botName ?? 'Studio Manager',
          automationId: 'auto_1',
          hookId: 'hook_1',
          automationName: 'Stryl Bot (Alpha)',
          updatedAt: 1765756800000,
          action: 'created' as const,
          hookState: 'live'
        }
        state = {
          ...state,
          autoForward: {
            ...state.autoForward,
            webhookAutomation: automation
          }
        }
        return { ok: true, action: 'created', automation }
      },
      saveWebhookUrl: () => {
        state = {
          ...state,
          autoForward: { ...state.autoForward, hasWebhookUrl: true }
        }
        return { ok: true }
      }
    }
  })

  const view = await mount(panel, { host })
  assert.ok(view.find({ text: 'Set up webhook automation' }))
  failNext = true
  await view.press({ text: 'Set up webhook automation' })
  assert.ok(view.find({ text: /Orca CLI was not found/ }))
  assert.ok(view.find({ text: /switch back to Orca bot/ }))

  await view.press({ text: 'Set up webhook automation' })
  assert.ok(view.find({ text: /Webhook automation created: Stryl Bot \(Alpha\)/ }))
  assert.ok(view.find({ text: /Copy URL/ }))

  await view.type({ label: 'Webhook URL' }, WEBHOOK, { replace: true })
  await view.press({ text: 'Save webhook' })
  assert.equal(view.valueOf({ label: 'Webhook URL' }), '')
  assert.ok(!JSON.stringify(view.tree()).includes('panel-webhook-secret-42'))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('orca-bot mode warns on overlapping live webhook automations and renders mindmap.trigger items', async () => {
  const host = mockHost({
    requests: {
      getState: () =>
        baseState({
          status: 'connected',
          autoForward: bridge({
            mode: 'orca-bot',
            orcaBotName: 'Studio Manager',
            overlappingWebhooks: [
              {
                hookId: 'wh_overlap_1',
                automationId: 'auto_overlap_1',
                automationName: 'Stryl Chat & Mindmap (CAD Bot)',
                state: 'live'
              }
            ]
          }),
          feed: [
            {
              eventId: 'trig-1',
              event: 'mindmap.trigger',
              workspaceId: 'W1',
              channelId: 'C1',
              messageId: 'trig-1',
              threadTs: null,
              senderId: 'U1',
              senderName: 'Ada',
              text: 'Summarize project milestones',
              createdAt: '2026-12-28T00:00:00Z',
              receivedAt: 10
            }
          ]
        }),
      listOrcaBots: () => ({
        ok: true,
        bots: [{ name: 'Studio Manager', agent: 'claude', paused: false, specialty: null }]
      })
    }
  })

  const view = await mount(panel, { host })
  assert.ok(view.find({ text: /Overlapping webhook automation detected/ }))
  assert.ok(view.find({ text: /Stryl Chat & Mindmap \(CAD Bot\)/ }))
  assert.ok(view.find({ text: /Pause the webhook automation in Orca/ }))
  assert.ok(view.find({ text: /Mindmap request from Ada/ }))
  assert.ok(!JSON.stringify(view.tree()).includes('panel-webhook-secret-42'))

  // Cleared overlaps hide the warning callout.
  await view.post(
    'stateChanged',
    baseState({
      status: 'connected',
      autoForward: bridge({ mode: 'orca-bot', orcaBotName: 'Studio Manager', overlappingWebhooks: [] })
    })
  )
  assert.equal(view.find({ text: /Overlapping webhook automation detected/ }), null)

  // Non-orca-bot modes never show the overlap warning.
  await view.post(
    'stateChanged',
    baseState({
      status: 'connected',
      autoForward: bridge({
        mode: 'webhook',
        orcaBotName: 'Studio Manager',
        overlappingWebhooks: [
          { hookId: 'wh_1', automationId: 'auto_1', automationName: 'Overlap', state: 'live' }
        ]
      })
    })
  )
  assert.equal(view.find({ text: /Overlapping webhook automation detected/ }), null)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('switching between orca-bot and webhook preserves orcaBotName and changing bot clears provision error', async () => {
  let state = baseState({
    autoForward: bridge({ mode: 'orca-bot', orcaBotName: 'Studio Manager', hasWebhookUrl: false, webhookAutomation: null })
  })
  const saved: unknown[] = []
  const host = mockHost({
    requests: {
      getState: () => state,
      listOrcaBots: () => ({
        ok: true,
        bots: [
          { name: 'Studio Manager', agent: 'claude', paused: false, specialty: 'Main' },
          { name: 'Ops Bot', agent: 'codex', paused: false, specialty: 'Ops' }
        ]
      }),
      saveAutoForward: (input) => {
        saved.push(input)
        state = {
          ...state,
          autoForward: {
            ...state.autoForward,
            ...(input.mode !== undefined ? { mode: input.mode } : {}),
            ...(input.orcaBotName !== undefined ? { orcaBotName: input.orcaBotName } : {})
          }
        }
        return { ok: true }
      },
      provisionWebhookAutomation: () => ({
        ok: false,
        errorCode: 'cli_failed',
        error: 'Provision failed for current bot.'
      })
    }
  })

  const view = await mount(panel, { host })
  assert.equal(view.valueOf({ label: 'Orca bot' }), 'Studio Manager')
  await view.select({ label: 'Auto-forward mode' }, 'webhook')
  assert.equal(view.valueOf({ label: 'Orca bot' }), 'Studio Manager')

  await view.press({ text: 'Set up webhook automation' })
  assert.ok(view.find({ text: /Provision failed for current bot/ }))

  await view.select({ label: 'Orca bot' }, 'Ops Bot')
  assert.equal(view.valueOf({ label: 'Orca bot' }), 'Ops Bot')
  assert.equal(view.find({ text: /Provision failed for current bot/ }), null)

  await view.select({ label: 'Auto-forward mode' }, 'orca-bot')
  assert.equal(view.valueOf({ label: 'Orca bot' }), 'Ops Bot')
  assert.deepEqual(saved, [
    { mode: 'webhook' },
    { orcaBotName: 'Ops Bot' },
    { mode: 'orca-bot' }
  ])
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('multi-bot panel renders avatars, status/overlap badges, toggle, settings, delete confirm, add bot, and feed filter/badges', async () => {
  const calls: { name: string; input: unknown }[] = []
  let state: BotState = baseState({
    language: 'en',
    status: 'connected',
    activeBotId: 'bot_alpha1234567890',
    bots: [
      {
        id: 'bot_alpha1234567890',
        label: 'Alpha Bot',
        displayName: 'Alpha Bot',
        botDisplayName: 'Alpha Bot',
        workspaceName: 'WS Alpha',
        avatarUrl: null,
        enabled: true,
        status: 'connected',
        detail: null,
        serverUrl: 'https://app.stryl.dev',
        hasToken: true,
        botUserId: 'U0ALPHA0001',
        workspaceId: 'W0ALPHA',
        autoForward: bridge({
          mode: 'orca-bot',
          orcaBotName: 'Studio Manager',
          reuseThreadSession: true,
          overlappingWebhooks: [
            { hookId: 'wh_1', automationId: 'auto_1', automationName: 'Overlap Hook', state: 'live' }
          ]
        })
      },
      {
        id: 'bot_beta12345678901',
        label: 'Beta Ops',
        displayName: 'Beta Ops',
        botDisplayName: 'Beta Ops',
        workspaceName: 'WS Beta',
        avatarUrl: null,
        enabled: false,
        status: 'paused',
        detail: null,
        serverUrl: 'https://app.stryl.dev',
        hasToken: true,
        botUserId: 'U0BETA00002',
        workspaceId: 'W0BETA',
        autoForward: bridge({ mode: 'off', reuseThreadSession: true })
      }
    ],
    feed: [
      {
        eventId: 'ev-a',
        event: 'mention',
        workspaceId: 'W0ALPHA',
        channelId: 'C1',
        messageId: 'M1',
        ts: '1700000000.000001',
        threadTs: null,
        senderId: 'U1',
        senderName: 'Ada',
        text: 'Alpha ping',
        botProfileId: 'bot_alpha1234567890',
        botDisplayName: 'Alpha Bot',
        createdAt: '2026-12-29T00:00:00Z',
        receivedAt: 10
      },
      {
        eventId: 'ev-b',
        event: 'dm',
        workspaceId: 'W0BETA',
        channelId: 'D1',
        messageId: 'M2',
        ts: '1700000000.000002',
        threadTs: null,
        senderId: 'U2',
        senderName: 'Lin',
        text: 'Beta dm',
        botProfileId: 'bot_beta12345678901',
        botDisplayName: 'Beta Ops',
        createdAt: '2026-12-29T00:01:00Z',
        receivedAt: 20
      }
    ]
  })
  const host = mockHost({
    requests: {
      getState: () => state,
      listOrcaBots: () => ({
        ok: true,
        bots: [{ id: 'ob-1', name: 'Studio Manager', agent: 'claude', paused: false, specialty: null }]
      }),
      toggleBotEnabled: (input) => {
        calls.push({ name: 'toggleBotEnabled', input })
        state = {
          ...state,
          bots: state.bots?.map((b) =>
            b.id === input.botId ? { ...b, enabled: input.enabled, status: input.enabled ? 'connecting' : 'paused' } : b
          )
        }
        return { ok: true }
      },
      updateBot: (input) => {
        calls.push({ name: 'updateBot', input })
        return { ok: true, botId: input.botId }
      },
      reconnectBot: (input) => {
        calls.push({ name: 'reconnectBot', input })
        return { ok: true }
      },
      deleteBot: (input) => {
        calls.push({ name: 'deleteBot', input })
        state = {
          ...state,
          bots: state.bots?.filter((b) => b.id !== input.botId),
          feed: state.feed.filter((f) => f.botProfileId !== input.botId)
        }
        return { ok: true }
      },
      addBot: (input) => {
        calls.push({ name: 'addBot', input })
        return { ok: true, botId: 'bot_new123456789012', upserted: false }
      },
      sendReply: (input) => {
        calls.push({ name: 'sendReply', input })
        return { ok: true, ts: '1.9' }
      }
    }
  })

  const view = await mount(panel, { host })
  // Aggregate status header, rounded-square avatars, display names, badges, and zero raw user IDs.
  assert.ok(view.find({ text: '1/1 online' }))
  assert.ok(view.find({ text: 'AB' }))
  assert.ok(view.find({ text: 'BO' }))
  assert.ok(view.find({ text: 'Duplicate webhook' }))
  assert.ok(view.find({ text: 'Paused' }))
  assert.equal(view.find({ text: /U0ALPHA0001/ }), null)
  assert.equal(view.find({ text: /U0BETA00002/ }), null)

  // Feed filter & reply pass botId.
  await view.select({ label: 'Bot filter' }, 'bot_alpha1234567890')
  assert.ok(view.find({ text: /Alpha ping/ }))
  assert.equal(view.find({ text: /Beta dm/ }), null)
  await view.press({ text: /@mention from Ada/ })
  await view.type({ label: 'Reply to Ada' }, 'On it')
  await view.press({ text: 'Send reply' })
  assert.deepEqual(calls.find((c) => c.name === 'sendReply')?.input, {
    channelId: 'C1',
    text: 'On it',
    threadTs: '1700000000.000001',
    botId: 'bot_alpha1234567890'
  })

  // Edit settings: webhook section collapsed by default; reuseThreadSession toggle updates bot.
  await view.press({ text: 'Settings' })
  assert.equal(view.find({ label: 'Webhook URL' }), null)
  await view.toggle({ label: 'Reuse thread sessions' })
  assert.deepEqual(calls.find((c) => c.name === 'updateBot')?.input, {
    botId: 'bot_alpha1234567890',
    reuseThreadSession: false
  })
  await view.press({ text: 'Close settings' })

  // Manual reconnect.
  await view.press({ text: 'Reconnect' })
  assert.deepEqual(calls.find((c) => c.name === 'reconnectBot')?.input, { botId: 'bot_alpha1234567890' })

  // Add bot via manual token clears secret immediately before calling worker.
  await view.press({ text: 'Add bot' })
  await view.toggle({ type: 'Collapsible', text: /Manual setup/ })
  await view.type({ label: 'Display alias' }, 'Gamma')
  await view.type({ label: 'Bot token' }, TOKEN)
  await view.press({ text: 'Add bot with token' })
  assert.ok(!JSON.stringify(view.tree()).includes(TOKEN))
  assert.deepEqual(calls.find((c) => c.name === 'addBot')?.input, {
    serverUrl: 'https://app.stryl.dev',
    token: TOKEN,
    label: 'Gamma'
  })

  // Delete confirmation flow.
  await view.press({ text: 'Delete' })
  assert.ok(view.find({ text: /Delete Alpha Bot\?/ }))
  await view.press({ text: 'Delete bot' })
  assert.deepEqual(calls.find((c) => c.name === 'deleteBot')?.input, { botId: 'bot_alpha1234567890' })
  assert.equal(view.find({ text: 'Alpha Bot' }), null)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

test('multi-bot panel displays denied, expired, and error feedback during reauth when Add bot drawer is closed', async () => {
  const reauthCalls: unknown[] = []
  const alpha = {
    id: 'bot_alpha1234567890',
    label: 'Alpha Bot',
    displayName: 'Alpha Bot',
    botDisplayName: 'Alpha Bot',
    workspaceName: 'WS Alpha',
    avatarUrl: null,
    enabled: true,
    status: 'connected' as const,
    detail: null,
    serverUrl: 'https://app.stryl.dev',
    hasToken: true,
    botUserId: 'U0ALPHA0001',
    workspaceId: 'W0ALPHA',
    autoForward: bridge({ mode: 'orca-bot', orcaBotName: 'Studio Manager', reuseThreadSession: true })
  }
  let state = baseState({
    language: 'en',
    status: 'connected',
    activeBotId: alpha.id,
    bots: [alpha]
  })
  const host = mockHost({
    requests: {
      getState: () => state,
      listOrcaBots: () => ({ ok: true, bots: [] }),
      startDeviceAuth: (input) => {
        reauthCalls.push(input)
        state = {
          ...state,
          deviceAuth: {
            status: 'pending',
            userCode: 'ABCD-EFGH',
            verificationUri: 'https://app.stryl.dev/bot-connect',
            verificationUriComplete: 'https://app.stryl.dev/bot-connect?code=ABCD-EFGH',
            interval: 3,
            expiresAt: Date.now() + 60_000
          }
        }
        return { ok: true, verificationUriComplete: 'https://app.stryl.dev/bot-connect?code=ABCD-EFGH' }
      }
    }
  })

  const view = await mount(panel, { host })
  await view.press({ text: 'Settings' })
  await view.toggle({ type: 'Collapsible', text: /Manual setup/ })
  await view.press({ text: 'Connect with Stryl' })
  assert.deepEqual(reauthCalls, [{
    serverUrl: 'https://app.stryl.dev',
    botId: alpha.id,
    mode: 'reauth'
  }])

  for (const [status, expected] of [
    ['denied', 'Approval denied. Try again.'],
    ['expired', 'Code expired. Request another.'],
    ['error', 'Authorization failed. Check the server and OS key store.']
  ] as const) {
    await view.post('stateChanged', { ...state, deviceAuth: { status } })
    assert.ok(view.find({ text: expected }), `expected feedback for ${status}`)
  }

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

test('multi-bot panel closes Add bot drawer after device-auth adds 2nd bot (중립 테스트봇, orcaBotName empty) and renders settings safely', async () => {
  const alpha = {
    id: 'bot_alpha1234567890',
    label: 'Alpha Bot',
    displayName: 'Alpha Bot',
    botDisplayName: 'Alpha Bot',
    workspaceName: 'WS Alpha',
    avatarUrl: null,
    enabled: true,
    status: 'connected' as const,
    detail: null,
    serverUrl: 'https://app.stryl.dev',
    hasToken: true,
    botUserId: 'U0ALPHA0001',
    workspaceId: 'W0ALPHA',
    autoForward: bridge({ mode: 'orca-bot', orcaBotName: 'Studio Manager', reuseThreadSession: true })
  }
  const cadBot = {
    id: 'bot_7d9ef83b362f4ac3',
    label: '',
    displayName: '중립 테스트봇',
    botDisplayName: '중립 테스트봇',
    workspaceName: 'CAD WS',
    avatarUrl: null,
    enabled: true,
    status: 'connected' as const,
    detail: null,
    serverUrl: 'https://app.stryl.dev',
    hasToken: true,
    botUserId: 'U0CADBOT002',
    workspaceId: 'W0CAD',
    autoForward: bridge({ mode: 'orca-bot', orcaBotName: '', reuseThreadSession: true })
  }
  let state = baseState({
    language: 'en',
    status: 'connected',
    activeBotId: alpha.id,
    bots: [alpha]
  })
  const listForces: Array<boolean | undefined> = []
  const host = mockHost({
    requests: {
      getState: () => state,
      listOrcaBots: (input) => {
        listForces.push(input?.force)
        return {
          ok: true,
          bots: [{ id: 'ob-1', name: 'Studio Manager', agent: 'claude', paused: false, specialty: null }]
        }
      },
      startDeviceAuth: () => {
        state = {
          ...state,
          deviceAuth: {
            status: 'pending',
            userCode: 'JKMN-PQRS',
            verificationUri: 'https://app.stryl.dev/bot-connect',
            verificationUriComplete: 'https://app.stryl.dev/bot-connect?code=JKMN-PQRS',
            interval: 3,
            expiresAt: Date.now() + 60_000
          }
        }
        return { ok: true, verificationUriComplete: 'https://app.stryl.dev/bot-connect?code=JKMN-PQRS' }
      }
    }
  })

  const view = await mount(panel, { host })
  assert.deepEqual(listForces, [undefined])
  await view.press({ text: 'Add bot' })
  assert.ok(view.find({ text: 'Add a Stryl bot' }))
  await view.press({ text: 'Connect with Stryl' })
  assert.ok(view.find({ text: 'JKMN-PQRS' }))

  await view.post('stateChanged', { ...state, deviceAuth: { status: 'saving' } })
  state = baseState({
    language: 'en',
    status: 'connected',
    activeBotId: cadBot.id,
    deviceAuth: null,
    bots: [alpha, cadBot]
  })
  await view.post('stateChanged', state)

  // Add bot drawer closes automatically on completion and new bot renders with Korean initials.
  assert.equal(view.find({ text: 'Add a Stryl bot' }), null)
  assert.ok(view.find({ text: '중립 테스트봇' }))
  assert.ok(view.find({ text: '중테' }))

  // Opening Settings on the 2nd bot with orcaBotName="" renders Select safely with needOrcaBot hint.
  const settingsButtons = view.findAll({ type: 'Button', text: 'Settings' })
  assert.equal(settingsButtons.length, 2)
  await view.press({ type: 'Button', text: 'Settings' })
  await view.press({ type: 'Button', text: 'Close settings' })
  // Check explicit unassigned hint via single-bot view state containing only cadBot.
  await view.post('stateChanged', { ...state, bots: [cadBot], activeBotId: cadBot.id })
  await view.press({ type: 'Button', text: 'Settings' })
  assert.equal(view.valueOf({ label: 'Orca bot' }), '__none__')
  assert.ok(view.find({ text: /Select a local Orca bot first/ }))

  // Manual refresh passes force: true.
  await view.press({ text: 'Refresh bots' })
  assert.equal(listForces[listForces.length - 1], true)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('stale getState response does not overwrite newer stateChanged and unmount during in-flight requests is clean', async () => {
  const initState = baseState({
    language: 'en',
    status: 'connected',
    bots: [
      {
        id: 'bot_init',
        label: 'Init Bot',
        displayName: 'Init Bot',
        botDisplayName: 'Init Bot',
        workspaceName: 'WS',
        avatarUrl: null,
        enabled: true,
        status: 'connected',
        detail: null,
        serverUrl: 'https://app.stryl.dev',
        hasToken: true,
        botUserId: 'U0INIT',
        workspaceId: 'W0INIT',
        autoForward: bridge({ mode: 'off' })
      }
    ]
  })
  let resolveGetState2: ((value: BotState) => void) | undefined
  let getStateCalls = 0
  let resolveSlowBots: ((value: { ok: boolean; bots: [] }) => void) | undefined
  let botListCalls = 0
  const host = mockHost({
    requests: {
      getState: () => {
        getStateCalls += 1
        if (getStateCalls === 1) return initState
        return new Promise<BotState>((resolve) => {
          resolveGetState2 = resolve
        })
      },
      listOrcaBots: () => {
        botListCalls += 1
        return new Promise<{ ok: boolean; bots: [] }>((resolve) => {
          resolveSlowBots = resolve
        })
      },
      saveLanguage: () => ({ ok: true })
    }
  })

  const view = await mount(panel, { host })
  assert.ok(view.find({ text: 'Init Bot' }))
  assert.equal(botListCalls, 0)

  // Trigger a slow getState #2 via saveLanguage (changing en -> ko), without awaiting settle yet.
  const selectPromise = view.select({ label: 'Language' }, 'ko')
  await new Promise((r) => globalThis.setTimeout(r, 10))
  assert.equal(getStateCalls, 2)
  assert.equal(typeof resolveGetState2, 'function')

  // Push a newer stateChanged while getState #2 is still in flight.
  const freshState: BotState = {
    ...initState,
    language: 'en',
    bots: [
      {
        ...initState.bots![0],
        label: 'Fresh Bot',
        displayName: 'Fresh Bot',
        botDisplayName: 'Fresh Bot',
        autoForward: bridge({ mode: 'off' })
      }
    ]
  }
  const postFreshPromise = view.post('stateChanged', freshState)
  await new Promise((r) => globalThis.setTimeout(r, 10))

  // Resolve stale getState #2; it must NOT overwrite Fresh Bot.
  resolveGetState2!({
    ...initState,
    language: 'en',
    bots: [
      {
        ...initState.bots![0],
        label: 'Stale Bot',
        displayName: 'Stale Bot',
        botDisplayName: 'Stale Bot',
        autoForward: bridge({ mode: 'off' })
      }
    ]
  })
  await Promise.all([selectPromise, postFreshPromise])
  assert.ok(view.find({ text: 'Fresh Bot' }))
  assert.equal(view.find({ text: 'Stale Bot' }), null)

  // Trigger an in-flight listOrcaBots and unmount before it resolves: must not throw or log errors.
  const postOrcaBotPromise = view.post('stateChanged', {
    ...freshState,
    bots: [
      {
        ...freshState.bots![0],
        autoForward: bridge({ mode: 'orca-bot', orcaBotName: '' })
      }
    ]
  })
  await new Promise((r) => globalThis.setTimeout(r, 10))
  assert.equal(botListCalls, 1)
  assert.equal(typeof resolveSlowBots, 'function')

  const unmountPromise = view.unmount()
  await new Promise((r) => globalThis.setTimeout(r, 10))
  resolveSlowBots!({ ok: true, bots: [] })
  await Promise.all([postOrcaBotPromise, unmountPromise])
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('bot-first initial onboarding picks local Orca bot, sends hint on Connect with Stryl, shows pending auto-bind, and supports manual fallback', async () => {
  const startCalls: unknown[] = []
  let listCalls = 0
  let state = baseState({
    language: 'en',
    status: 'not_configured',
    serverUrl: 'https://custom.stryl.example',
    hasToken: false,
    bots: [],
    activeBotId: null
  })
  const host = mockHost({
    requests: {
      getState: () => state,
      listOrcaBots: () => {
        listCalls += 1
        return {
          ok: true,
          bots: [
            { id: 'ob-cad', name: '테스트봇', agent: 'codex', paused: false, specialty: 'CAD' },
            { id: 'ob-mgr', name: '예제 매니저', agent: 'claude', paused: false, specialty: 'Manager' }
          ]
        }
      },
      startDeviceAuth: (input) => {
        startCalls.push(input)
        state = {
          ...state,
          deviceAuth: {
            status: 'pending',
            userCode: 'ABCD-EFGH',
            verificationUri: 'https://custom.stryl.example/bot-connect',
            verificationUriComplete: 'https://custom.stryl.example/bot-connect?code=ABCD-EFGH',
            interval: 3,
            expiresAt: Date.now() + 60_000,
            orcaBotName: input?.orcaBotName,
            orcaBotId: input?.orcaBotId ?? null
          }
        }
        return { ok: true, verificationUriComplete: 'https://custom.stryl.example/bot-connect?code=ABCD-EFGH' }
      }
    }
  })

  const view = await mount(panel, { host })
  assert.ok(listCalls >= 1)
  assert.ok(view.find({ label: '1. Local Orca bot' }))
  assert.equal(view.valueOf({ label: 'Server URL' }), 'https://custom.stryl.example')

  await view.press({ text: 'Refresh bots' })
  assert.ok(listCalls >= 2)
  await view.select({ label: '1. Local Orca bot' }, '테스트봇')
  assert.ok(view.find({ text: /테스트봇's name and avatar will be suggested/ }))

  await view.press({ text: 'Connect with Stryl' })
  assert.deepEqual(startCalls, [
    {
      serverUrl: 'https://custom.stryl.example',
      mode: 'add',
      orcaBotName: '테스트봇',
      orcaBotId: 'ob-cad'
    }
  ])
  assert.ok(view.find({ text: 'Auto-binding to local Orca bot: 테스트봇' }))

  state = baseState({
    language: 'en',
    status: 'connected',
    serverUrl: 'https://custom.stryl.example',
    deviceAuth: null,
    activeBotId: 'bot_cad_new',
    bots: [
      {
        id: 'bot_cad_new',
        label: '',
        displayName: '테스트봇',
        botDisplayName: '테스트봇',
        workspaceName: 'CAD WS',
        avatarUrl: null,
        enabled: true,
        status: 'connected',
        detail: null,
        serverUrl: 'https://custom.stryl.example',
        hasToken: true,
        botUserId: 'U0CAD',
        workspaceId: 'W0CAD',
        autoForward: bridge({ mode: 'orca-bot', orcaBotName: '테스트봇', orcaBotId: 'ob-cad', reuseThreadSession: true })
      }
    ]
  })
  await view.post('stateChanged', state)
  assert.equal(view.find({ label: '1. Local Orca bot' }), null)
  assert.ok(view.find({ text: 'orca-bot' }) || view.find({ text: /Orca bot · 테스트봇/ }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('add-bot drawer marks already-linked Orca bots, warns on duplicate selection, auto-binds manual token, and handles 0 bots fallback', async () => {
  const addCalls: unknown[] = []
  let botsList = [
    { id: 'ob-mgr', name: 'Sample Manager', agent: 'claude', paused: false, specialty: null },
    { id: 'ob-sample', name: '샘플봇', agent: 'opencode', paused: false, specialty: null }
  ]
  const state = baseState({
    language: 'en',
    status: 'connected',
    activeBotId: 'bot_alpha1234567890',
    bots: [
      {
        id: 'bot_alpha1234567890',
        label: 'Alpha Bot',
        displayName: 'Alpha Bot',
        botDisplayName: 'Alpha Bot',
        workspaceName: 'WS Alpha',
        avatarUrl: null,
        enabled: true,
        status: 'connected',
        detail: null,
        serverUrl: 'https://app.stryl.dev',
        hasToken: true,
        botUserId: 'U0ALPHA0001',
        workspaceId: 'W0ALPHA',
        autoForward: bridge({ mode: 'orca-bot', orcaBotName: 'Sample Manager', orcaBotId: 'ob-mgr', reuseThreadSession: true })
      }
    ]
  })
  const host = mockHost({
    requests: {
      getState: () => state,
      listOrcaBots: () => ({ ok: true, bots: botsList }),
      addBot: (input) => {
        addCalls.push(input)
        return { ok: true, botId: 'bot_xi_1', upserted: false }
      }
    }
  })

  const view = await mount(panel, { host })
  await view.press({ text: 'Add bot' })
  const select = view.find({ label: '1. Local Orca bot' })
  const options = select?.props.options as { value: string; label: string }[]
  assert.ok(options.some((o) => o.value === 'Sample Manager' && o.label.includes('already linked')))
  assert.ok(options.some((o) => o.value === '샘플봇' && !o.label.includes('already linked')))

  // Selecting an already-linked Orca bot shows duplicate warning Callout.
  await view.select({ label: '1. Local Orca bot' }, 'Sample Manager')
  assert.ok(view.find({ text: /Orca bot already connected/ }))
  assert.ok(view.find({ text: /Sample Manager is already linked to Alpha Bot/ }))

  // Selecting an unlinked Orca bot clears warning and manual token add auto-binds it.
  await view.select({ label: '1. Local Orca bot' }, '샘플봇')
  assert.equal(view.find({ text: /Orca bot already connected/ }), null)
  await view.toggle({ type: 'Collapsible', text: /Manual setup/ })
  await view.type({ label: 'Bot token' }, TOKEN)
  await view.press({ text: 'Add bot with token' })
  assert.ok(!JSON.stringify(view.tree()).includes(TOKEN))
  assert.deepEqual(addCalls, [
    {
      serverUrl: 'https://app.stryl.dev',
      token: TOKEN,
      label: '',
      autoForwardMode: 'orca-bot',
      orcaBotName: '샘플봇',
      orcaBotId: 'ob-sample',
      reuseThreadSession: true
    }
  ])

  // When 0 local Orca bots exist, show safe fallback guidance and keep Connect enabled.
  botsList = []
  await view.press({ text: 'Add bot' })
  await view.press({ text: 'Refresh bots' })
  assert.ok(view.find({ text: /No local Orca bots found\. You can still connect to Stryl now/ }))
  assert.ok(view.find({ type: 'Button', text: 'Connect with Stryl' }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('idle session cleanup card renders in multi-bot and legacy views, saves timeout, disables cleanup at Off, and runs manual cleanup', async () => {
  const savedHours: unknown[] = []
  let cleanupCalls = 0
  let state: BotState = baseState({
    language: 'en',
    idleCloseHours: 6,
    idleSessions: {
      idleCloseHours: 6,
      trackedCount: 3,
      running: false,
      lastCleanup: null
    },
    activeBotId: 'bot_idle_1',
    bots: [
      {
        id: 'bot_idle_1',
        label: 'Main Bot',
        displayName: 'Main Bot',
        botDisplayName: 'Main Bot',
        workspaceName: 'Alpha',
        avatarUrl: null,
        enabled: true,
        status: 'connected',
        detail: null,
        serverUrl: 'https://app.stryl.dev',
        hasToken: true,
        botUserId: 'U_BOT',
        workspaceId: 'W_1',
        autoForward: bridge({ mode: 'orca-bot', orcaBotName: 'Studio Manager', reuseThreadSession: true })
      }
    ]
  })
  const host = mockHost({
    requests: {
      getState: () => state,
      listOrcaBots: () => ({ ok: true, bots: [{ name: 'Studio Manager', agent: 'claude', paused: false, specialty: null }] }),
      saveIdleCloseHours: ({ idleCloseHours }) => {
        savedHours.push(idleCloseHours)
        const hours = Number(idleCloseHours) as 0 | 1 | 6 | 24 | 72
        state = {
          ...state,
          idleCloseHours: hours,
          idleSessions: { ...state.idleSessions!, idleCloseHours: hours }
        }
        return { ok: true }
      },
      cleanupIdleSessions: () => {
        cleanupCalls += 1
        state = {
          ...state,
          idleSessions: {
            ...state.idleSessions!,
            trackedCount: 1,
            lastCleanup: {
              at: Date.now(),
              manual: true,
              scanned: 3,
              closed: 2,
              alreadyClosed: 0,
              skippedActive: 0,
              skippedRecent: 1,
              failed: 0
            }
          }
        }
        return { ok: true, summary: state.idleSessions!.lastCleanup! }
      }
    }
  })

  const view = await mount(panel, { host })
  assert.ok(view.find({ label: 'Idle session cleanup' }))
  assert.ok(view.find({ text: /Closes idle Stryl chats after 6h \(3 tracked\)/ }))

  await view.press({ text: 'Clean up idle sessions now' })
  assert.equal(cleanupCalls, 1)
  assert.ok(view.find({ text: 'Closed 2 idle session(s).' }))
  assert.ok(view.find({ text: /Last cleanup closed 2 session\(s\)\./ }))

  await view.select({ label: 'Auto-close idle sessions' }, '0')
  assert.deepEqual(savedHours, [0])
  assert.ok(view.find({ text: /Auto-close is disabled/ }))
  const cleanBtn = view.find({ type: 'Button', text: 'Clean up idle sessions now' })
  assert.equal(cleanBtn?.props.disabled, true)
  await view.unmount()

  // Legacy single-bot view renders Korean idle session controls too.
  const koLegacyHost = mockHost({
    requests: {
      getState: () =>
        baseState({
          language: 'ko',
          idleCloseHours: 24,
          idleSessions: { idleCloseHours: 24, trackedCount: 2, running: false, lastCleanup: null }
        })
    }
  })
  const koView = await mount(panel, { host: koLegacyHost })
  assert.ok(koView.find({ label: '유휴 세션 정리' }))
  assert.ok(koView.find({ text: /24시간 동안 유휴 상태인 Stryl 세션을 자동으로 닫아요 \(추적 중 2개\)/ }))
  assert.ok(koView.find({ type: 'Button', text: '유휴 세션 지금 정리' }))
  assert.deepEqual(koView.errors, [])
  await koView.unmount()
})

function makeFeedItem(index: number, overrides: Partial<FeedItem> = {}): FeedItem {
  return {
    eventId: `ev-${index}`,
    event: index % 2 === 0 ? 'dm' : 'mention',
    workspaceId: 'W1',
    channelId: index % 2 === 0 ? 'D1' : 'C1',
    messageId: `M-${index}`,
    ts: `1700000000.${String(1000 - index).padStart(6, '0')}`,
    threadTs: null,
    senderId: `U${index}`,
    senderName: `Sender${index}`,
    text: `Message body ${index}`,
    createdAt: '2026-12-29T00:00:00Z',
    receivedAt: 1000 - index,
    ...overrides
  }
}

function feedDescriptions(view: { findAll(q: { type: string }): readonly { props: Readonly<Record<string, unknown>> }[] }): unknown[] {
  return view.findAll({ type: 'ListItem' }).map((item) => item.props.description)
}

test('FeedList hides pagination controls when 5 or fewer items exist', async () => {
  const feed = Array.from({ length: 5 }, (_, i) => makeFeedItem(i + 1))
  const host = mockHost({
    requests: {
      getState: () => baseState({ language: 'en', status: 'connected', feed })
    }
  })
  const view = await mount(panel, { host })
  assert.deepEqual(
    feedDescriptions(view),
    ['Message body 1', 'Message body 2', 'Message body 3', 'Message body 4', 'Message body 5']
  )
  assert.equal(view.find({ type: 'Button', text: 'Previous' }), null)
  assert.equal(view.find({ type: 'Button', text: 'Next' }), null)
  assert.equal(view.find({ text: '1 / 1' }), null)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('FeedList paginates 6+ items by 5 with boundary disabled states, reply close, and Korean labels', async () => {
  const feed = Array.from({ length: 12 }, (_, i) => makeFeedItem(i + 1))
  const host = mockHost({
    requests: {
      getState: () => baseState({ language: 'en', status: 'connected', feed })
    }
  })
  const view = await mount(panel, { host })

  // Page 1: latest 5 items (ev-1..ev-5), Previous disabled, Next enabled.
  assert.deepEqual(
    feedDescriptions(view),
    ['Message body 1', 'Message body 2', 'Message body 3', 'Message body 4', 'Message body 5']
  )
  assert.ok(view.find({ text: '1 / 3' }))
  assert.equal(view.find({ type: 'Button', text: 'Previous' })?.props.disabled, true)
  assert.equal(Boolean(view.find({ type: 'Button', text: 'Next' })?.props.disabled), false)

  // Page 2: items 6..10, both buttons enabled.
  await view.press({ type: 'Button', text: 'Next' })
  assert.deepEqual(
    feedDescriptions(view),
    ['Message body 6', 'Message body 7', 'Message body 8', 'Message body 9', 'Message body 10']
  )
  assert.ok(view.find({ text: '2 / 3' }))
  assert.equal(Boolean(view.find({ type: 'Button', text: 'Previous' })?.props.disabled), false)
  assert.equal(Boolean(view.find({ type: 'Button', text: 'Next' })?.props.disabled), false)

  // Opening reply on Page 2 item, then moving to Page 3 closes the reply composer.
  await view.press({ type: 'ListItem', text: /Sender6/ })
  assert.ok(view.find({ label: 'Reply to Sender6' }))
  await view.press({ type: 'Button', text: 'Next' })
  assert.equal(view.find({ label: 'Reply to Sender6' }), null)
  assert.deepEqual(feedDescriptions(view), ['Message body 11', 'Message body 12'])
  assert.ok(view.find({ text: '3 / 3' }))
  assert.equal(Boolean(view.find({ type: 'Button', text: 'Previous' })?.props.disabled), false)
  assert.equal(view.find({ type: 'Button', text: 'Next' })?.props.disabled, true)

  // Pressing Previous returns to Page 2.
  await view.press({ type: 'Button', text: 'Previous' })
  assert.ok(view.find({ text: '2 / 3' }))
  assert.deepEqual(
    feedDescriptions(view),
    ['Message body 6', 'Message body 7', 'Message body 8', 'Message body 9', 'Message body 10']
  )
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()

  // Korean localization renders 이전 / 1 / 2 / 다음 for 6 items.
  const koHost = mockHost({
    requests: {
      getState: () => baseState({
        language: 'ko',
        status: 'connected',
        feed: Array.from({ length: 6 }, (_, i) => makeFeedItem(i + 1))
      })
    }
  })
  const koView = await mount(panel, { host: koHost })
  assert.equal(koView.findAll({ type: 'ListItem' }).length, 5)
  assert.ok(koView.find({ text: '1 / 2' }))
  assert.equal(koView.find({ type: 'Button', text: '이전' })?.props.disabled, true)
  assert.equal(Boolean(koView.find({ type: 'Button', text: '다음' })?.props.disabled), false)
  await koView.press({ type: 'Button', text: '다음' })
  assert.deepEqual(feedDescriptions(koView), ['Message body 6'])
  assert.ok(koView.find({ text: '2 / 2' }))
  assert.equal(koView.find({ type: 'Button', text: '다음' })?.props.disabled, true)
  assert.deepEqual(koView.errors, [])
  assert.deepEqual(koView.warnings, [])
  assert.deepEqual(koView.refusals, [])
  await koView.unmount()
})

test('FeedList resets page to 1 when switching bot filters and hides pagination for 5 or fewer matches', async () => {
  const bots = [
    {
      id: 'bot_alpha',
      label: 'Alpha Bot',
      displayName: 'Alpha Bot',
      botDisplayName: 'Alpha Bot',
      workspaceName: 'WS A',
      avatarUrl: null,
      enabled: true,
      status: 'connected' as const,
      detail: null,
      serverUrl: 'https://app.stryl.dev',
      hasToken: true,
      botUserId: 'U0ALPHA',
      workspaceId: 'W0A',
      autoForward: bridge({ mode: 'off' })
    },
    {
      id: 'bot_beta',
      label: 'Beta Bot',
      displayName: 'Beta Bot',
      botDisplayName: 'Beta Bot',
      workspaceName: 'WS B',
      avatarUrl: null,
      enabled: true,
      status: 'connected' as const,
      detail: null,
      serverUrl: 'https://app.stryl.dev',
      hasToken: true,
      botUserId: 'U0BETA',
      workspaceId: 'W0B',
      autoForward: bridge({ mode: 'off' })
    },
    {
      id: 'bot_gamma',
      label: 'Gamma Bot',
      displayName: 'Gamma Bot',
      botDisplayName: 'Gamma Bot',
      workspaceName: 'WS G',
      avatarUrl: null,
      enabled: true,
      status: 'connected' as const,
      detail: null,
      serverUrl: 'https://app.stryl.dev',
      hasToken: true,
      botUserId: 'U0GAMMA',
      workspaceId: 'W0G',
      autoForward: bridge({ mode: 'off' })
    }
  ]
  const feed: FeedItem[] = [
    ...Array.from({ length: 7 }, (_, i) => makeFeedItem(i + 1, {
      eventId: `alpha-${i + 1}`,
      senderName: `AlphaUser${i + 1}`,
      text: `Alpha item ${i + 1}`,
      botProfileId: 'bot_alpha',
      botDisplayName: 'Alpha Bot'
    })),
    ...Array.from({ length: 6 }, (_, i) => makeFeedItem(i + 20, {
      eventId: `beta-${i + 1}`,
      senderName: `BetaUser${i + 1}`,
      text: `Beta item ${i + 1}`,
      botProfileId: 'bot_beta',
      botDisplayName: 'Beta Bot'
    })),
    ...Array.from({ length: 2 }, (_, i) => makeFeedItem(i + 40, {
      eventId: `gamma-${i + 1}`,
      senderName: `GammaUser${i + 1}`,
      text: `Gamma item ${i + 1}`,
      botProfileId: 'bot_gamma',
      botDisplayName: 'Gamma Bot'
    }))
  ]
  const host = mockHost({
    requests: {
      getState: () => baseState({ language: 'en', status: 'connected', activeBotId: 'bot_alpha', bots, feed })
    }
  })
  const view = await mount(panel, { host })

  // All bots: 15 items -> 3 pages. Move to Page 2.
  assert.ok(view.find({ text: '1 / 3' }))
  await view.press({ type: 'Button', text: 'Next' })
  assert.ok(view.find({ text: '2 / 3' }))

  // Switch to Alpha (7 items): resets to Page 1 of 2 with latest 5 Alpha items.
  await view.select({ label: 'Bot filter' }, 'bot_alpha')
  assert.ok(view.find({ text: '1 / 2' }))
  assert.deepEqual(
    feedDescriptions(view),
    ['Alpha item 1', 'Alpha item 2', 'Alpha item 3', 'Alpha item 4', 'Alpha item 5']
  )
  assert.equal(view.find({ type: 'Button', text: 'Previous' })?.props.disabled, true)
  assert.equal(Boolean(view.find({ type: 'Button', text: 'Next' })?.props.disabled), false)

  // Move to Alpha Page 2, then switch to Beta (6 items): resets to Beta Page 1 of 2.
  await view.press({ type: 'Button', text: 'Next' })
  assert.ok(view.find({ text: '2 / 2' }))
  assert.deepEqual(feedDescriptions(view), ['Alpha item 6', 'Alpha item 7'])
  await view.select({ label: 'Bot filter' }, 'bot_beta')
  assert.ok(view.find({ text: '1 / 2' }))
  assert.deepEqual(
    feedDescriptions(view),
    ['Beta item 1', 'Beta item 2', 'Beta item 3', 'Beta item 4', 'Beta item 5']
  )

  // Switch to Gamma (2 items): resets to Page 1 and hides pagination controls.
  await view.select({ label: 'Bot filter' }, 'bot_gamma')
  assert.deepEqual(feedDescriptions(view), ['Gamma item 1', 'Gamma item 2'])
  assert.equal(view.find({ type: 'Button', text: 'Previous' }), null)
  assert.equal(view.find({ type: 'Button', text: 'Next' }), null)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('FeedList auto-clamps current page when feed shrinks via stateChanged or bot deletion', async () => {
  // Part 1: stateChanged shrinkage clamps stored feedPage atom and avoids stale jumps on growth.
  const twelve = Array.from({ length: 12 }, (_, i) => makeFeedItem(i + 1))
  const host = mockHost({
    requests: {
      getState: () => baseState({ language: 'en', status: 'connected', feed: twelve })
    }
  })
  const view = await mount(panel, { host })
  await view.press({ type: 'Button', text: 'Next' })
  await view.press({ type: 'Button', text: 'Next' })
  assert.ok(view.find({ text: '3 / 3' }))

  // Shrink 12 -> 7 items: clamps to 2 / 2, Next disabled; pressing Previous goes straight to 1 / 2.
  await view.post('stateChanged', baseState({ language: 'en', status: 'connected', feed: twelve.slice(0, 7) }))
  assert.ok(view.find({ text: '2 / 2' }))
  assert.deepEqual(feedDescriptions(view), ['Message body 6', 'Message body 7'])
  assert.equal(view.find({ type: 'Button', text: 'Next' })?.props.disabled, true)
  await view.press({ type: 'Button', text: 'Previous' })
  assert.ok(view.find({ text: '1 / 2' }))

  // Move to Page 2, shrink to 3 items then clear (0 items): pagination hides and atom resets to 1.
  await view.press({ type: 'Button', text: 'Next' })
  assert.ok(view.find({ text: '2 / 2' }))
  await view.post('stateChanged', baseState({ language: 'en', status: 'connected', feed: twelve.slice(0, 3) }))
  assert.deepEqual(feedDescriptions(view), ['Message body 1', 'Message body 2', 'Message body 3'])
  assert.equal(view.find({ type: 'Button', text: 'Previous' }), null)
  assert.equal(view.find({ type: 'Button', text: 'Next' }), null)
  await view.post('stateChanged', baseState({ language: 'en', status: 'connected', feed: [] }))
  assert.ok(view.find({ type: 'EmptyState', label: 'No mentions yet' }))

  // Expanding back to 8 items stays on 1 / 2 (no stale page jump).
  await view.post('stateChanged', baseState({ language: 'en', status: 'connected', feed: twelve.slice(0, 8) }))
  assert.ok(view.find({ text: '1 / 2' }))
  assert.deepEqual(
    feedDescriptions(view),
    ['Message body 1', 'Message body 2', 'Message body 3', 'Message body 4', 'Message body 5']
  )
  await view.unmount()

  // Part 2a: Bot deletion under All bots clamps Page 3 (13 items) to Page 2 (6 items).
  const makeBots = () => [
    {
      id: 'bot_alpha',
      label: 'Alpha Bot',
      displayName: 'Alpha Bot',
      botDisplayName: 'Alpha Bot',
      workspaceName: 'WS A',
      avatarUrl: null,
      enabled: true,
      status: 'connected' as const,
      detail: null,
      serverUrl: 'https://app.stryl.dev',
      hasToken: true,
      botUserId: 'U0ALPHA',
      workspaceId: 'W0A',
      autoForward: bridge({ mode: 'off' })
    },
    {
      id: 'bot_beta',
      label: 'Beta Bot',
      displayName: 'Beta Bot',
      botDisplayName: 'Beta Bot',
      workspaceName: 'WS B',
      avatarUrl: null,
      enabled: true,
      status: 'connected' as const,
      detail: null,
      serverUrl: 'https://app.stryl.dev',
      hasToken: true,
      botUserId: 'U0BETA',
      workspaceId: 'W0B',
      autoForward: bridge({ mode: 'off' })
    }
  ]
  const makeMultiFeed = (): FeedItem[] => [
    ...Array.from({ length: 7 }, (_, i) => makeFeedItem(i + 1, {
      eventId: `del-a-${i + 1}`,
      senderName: `DelA${i + 1}`,
      text: `DelAlpha ${i + 1}`,
      botProfileId: 'bot_alpha',
      botDisplayName: 'Alpha Bot'
    })),
    ...Array.from({ length: 6 }, (_, i) => makeFeedItem(i + 20, {
      eventId: `del-b-${i + 1}`,
      senderName: `DelB${i + 1}`,
      text: `DelBeta ${i + 1}`,
      botProfileId: 'bot_beta',
      botDisplayName: 'Beta Bot'
    }))
  ]

  let delState = baseState({
    language: 'en',
    status: 'connected',
    activeBotId: 'bot_alpha',
    bots: makeBots(),
    feed: makeMultiFeed()
  })
  const delAllView = await mount(panel, {
    host: mockHost({
      requests: {
        getState: () => delState,
        deleteBot: ({ botId }) => {
          delState = {
            ...delState,
            bots: delState.bots?.filter((b) => b.id !== botId),
            feed: delState.feed.filter((f) => f.botProfileId !== botId)
          }
          return { ok: true }
        }
      }
    })
  })
  await delAllView.press({ type: 'Button', text: 'Next' })
  await delAllView.press({ type: 'Button', text: 'Next' })
  assert.ok(delAllView.find({ text: '3 / 3' }))
  await delAllView.press({ type: 'Button', text: 'Delete' })
  await delAllView.press({ type: 'Button', text: 'Delete bot' })
  assert.ok(delAllView.find({ text: '2 / 2' }))
  assert.deepEqual(feedDescriptions(delAllView), ['DelBeta 6'])
  assert.equal(delAllView.find({ type: 'Button', text: 'Next' })?.props.disabled, true)
  assert.deepEqual(delAllView.errors, [])
  await delAllView.unmount()

  // Part 2b: Bot deletion while filtered to that bot resets filter to All bots and page to 1.
  let delFilteredState = baseState({
    language: 'en',
    status: 'connected',
    activeBotId: 'bot_alpha',
    bots: makeBots(),
    feed: makeMultiFeed()
  })
  const delFilteredView = await mount(panel, {
    host: mockHost({
      requests: {
        getState: () => delFilteredState,
        deleteBot: ({ botId }) => {
          delFilteredState = {
            ...delFilteredState,
            bots: delFilteredState.bots?.filter((b) => b.id !== botId),
            feed: delFilteredState.feed.filter((f) => f.botProfileId !== botId)
          }
          return { ok: true }
        }
      }
    })
  })
  await delFilteredView.select({ label: 'Bot filter' }, 'bot_alpha')
  await delFilteredView.press({ type: 'Button', text: 'Next' })
  assert.ok(delFilteredView.find({ text: '2 / 2' }))
  assert.deepEqual(feedDescriptions(delFilteredView), ['DelAlpha 6', 'DelAlpha 7'])
  await delFilteredView.press({ type: 'Button', text: 'Delete' })
  await delFilteredView.press({ type: 'Button', text: 'Delete bot' })
  assert.equal(delFilteredView.valueOf({ label: 'Bot filter' }), '__all__')
  assert.ok(delFilteredView.find({ text: '1 / 2' }))
  assert.deepEqual(
    feedDescriptions(delFilteredView),
    ['DelBeta 1', 'DelBeta 2', 'DelBeta 3', 'DelBeta 4', 'DelBeta 5']
  )
  assert.deepEqual(delFilteredView.errors, [])
  assert.deepEqual(delFilteredView.warnings, [])
  assert.deepEqual(delFilteredView.refusals, [])
  await delFilteredView.unmount()
})
