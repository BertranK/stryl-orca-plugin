// `orca plugin check` renders the panel once per scenario with the real worker on a fresh host.
// No scenario stores a token or a webhook URL, so the worker never opens a network connection
// and never forwards anything during check.
import { defineCheck } from 'orca/testing'
import type { BotState } from './protocol'

const pending: BotState = {
  language: 'ja',
  status: 'not_configured', detail: null, serverUrl: 'https://app.stryl.dev',
  hasToken: false, autoConnect: true, notifyMentions: true,
  botUserId: null, workspaceId: null, botDisplayName: null, botUsername: null, workspaceName: null, feed: [],
  autoForward: {
    mode: 'orca-bot', orcaBotName: '', hasWebhookUrl: false, webhookAutomation: null, agentWorkspaceId: '', agentKind: 'auto', resolvedAgentKind: 'claude',
    channels: [], ratePerMinute: 6, dropped: 0, last: null
  },
  deviceAuth: {
    status: 'pending', userCode: 'ABCD-EFGH', interval: 3, expiresAt: Date.now() + 3_600_000,
    verificationUri: 'https://app.stryl.dev/bot-connect',
    verificationUriComplete: 'https://app.stryl.dev/bot-connect?code=ABCD-EFGH'
  }
}

export default defineCheck({
  fresh: {},
  disabledBridge: { settings: { autoForwardMode: 'off' } },
  korean: { settings: { language: 'ko' } },
  traditional: { settings: { language: 'zh-TW' } },
  pendingDeviceAuth: { requests: { getState: pending } },
  configuredNoToken: {
    settings: { serverUrl: 'https://your-stryl-server.example.com' }
  },
  webhookBridge: {
    settings: { serverUrl: 'https://app.stryl.dev', autoForwardMode: 'webhook', autoForwardChannels: 'C1, C2' }
  },
  webhookProvisioned: {
    requests: {
      getState: {
        ...pending,
        language: 'en',
        status: 'connected',
        hasToken: true,
        botDisplayName: 'Stryl Manager',
        workspaceName: 'Alpha',
        deviceAuth: null,
        autoForward: {
          ...pending.autoForward,
          mode: 'webhook',
          orcaBotName: 'Stryl Manager',
          hasWebhookUrl: false,
          webhookAutomation: {
            botName: 'Stryl Manager',
            automationId: 'auto_1',
            hookId: 'hook_1',
            automationName: 'Stryl Bot (Alpha)',
            updatedAt: 1765756800000,
            action: 'created',
            hookState: 'live'
          }
        }
      },
      listOrcaBots: {
        ok: true,
        bots: [
          { name: 'Stryl Manager', agent: 'claude', paused: false, specialty: 'Workspace manager' }
        ]
      }
    }
  },
  orcaBotBridge: {
    requests: {
      getState: {
        ...pending,
        language: 'en',
        status: 'connected',
        hasToken: true,
        botDisplayName: 'Stryl Manager',
        workspaceName: 'Alpha',
        deviceAuth: null,
        autoForward: {
          ...pending.autoForward,
          mode: 'orca-bot',
          orcaBotName: 'Stryl Manager'
        }
      },
      listOrcaBots: {
        ok: true,
        bots: [
          { name: 'Stryl Manager', agent: 'claude', paused: false, specialty: 'Workspace manager' }
        ]
      }
    }
  },
  orcaBotOverlapWarning: {
    requests: {
      getState: {
        ...pending,
        language: 'en',
        status: 'connected',
        hasToken: true,
        botDisplayName: 'Stryl Manager',
        workspaceName: 'Alpha',
        deviceAuth: null,
        autoForward: {
          ...pending.autoForward,
          mode: 'orca-bot',
          orcaBotName: 'Stryl Manager',
          overlappingWebhooks: [
            {
              hookId: 'wh_demo',
              automationId: 'auto_demo',
              automationName: 'Stryl Bot (Alpha)',
              state: 'live'
            }
          ]
        }
      },
      listOrcaBots: {
        ok: true,
        bots: [
          { name: 'Stryl Manager', agent: 'claude', paused: false, specialty: 'Workspace manager' }
        ]
      }
    }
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
          ts: '1765756800.000001',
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
          ts: '1765757100.000001',
          threadTs: null,
          senderId: 'U2',
          senderName: 'Lin',
          text: 'Ping me when the deploy is done.',
          createdAt: '2026-12-15T00:05:00Z',
          receivedAt: 1765757100000
        }
      ]
    }
  },
  failedForward: {
    requests: {
      getState: {
        ...pending,
        status: 'connected',
        hasToken: true,
        botDisplayName: 'Stryl Manager',
        workspaceName: 'Alpha',
        deviceAuth: null,
        autoForward: {
          ...pending.autoForward,
          agentKind: 'auto',
          resolvedAgentKind: 'antigravity',
          last: {
            at: 1765757200000,
            ok: false,
            status: 'failed',
            target: 'agent',
            eventId: 'ev-err',
            detail: 'Agent launch failed · claude · term-9 · MCP config file not found'
          }
        }
      }
    }
  }
})
