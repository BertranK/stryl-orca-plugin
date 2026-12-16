// `orca plugin check` renders the panel once per scenario with the real worker on a fresh host.
// No scenario stores a token or a webhook URL, so the worker never opens a network connection
// and never forwards anything during check.
import { defineCheck } from 'orca/testing'

export default defineCheck({
  fresh: {},
  configuredNoToken: {
    settings: { serverUrl: 'https://your-stryl-server.example.com' }
  },
  webhookBridge: {
    settings: { serverUrl: 'https://app.stryl.dev', autoForwardMode: 'webhook', autoForwardChannels: 'C1, C2' }
  },
  agentBridge: {
    settings: {
      serverUrl: 'https://app.stryl.dev',
      autoForwardMode: 'agent',
      agentWorkspaceId: 'ws-1',
      agentKind: 'codex'
    }
  },
  withFeed: {
    settings: { serverUrl: 'https://your-stryl-server.example.com', notifyMentions: true },
    storage: {
      feed: [
        {
          eventId: 'ev-1',
          event: 'mention',
          workspaceId: 'W1',
          channelId: 'C1',
          messageId: 'M1',
          threadTs: null,
          senderId: 'U1',
          senderName: 'Ada',
          text: '@bot can you post the build status?',
          createdAt: '2026-12-15T00:00:00Z',
          receivedAt: 1765756800000
        },
        {
          eventId: 'ev-2',
          event: 'dm',
          workspaceId: 'W1',
          channelId: 'D1',
          messageId: 'M2',
          threadTs: null,
          senderId: 'U2',
          senderName: 'Lin',
          text: 'Ping me when the deploy is done.',
          createdAt: '2026-12-15T00:05:00Z',
          receivedAt: 1765757100000
        }
      ]
    }
  }
})
