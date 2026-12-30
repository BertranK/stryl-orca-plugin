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
        botDisplayName: 'Studio Manager',
        workspaceName: 'Alpha',
        deviceAuth: null,
        autoForward: {
          ...pending.autoForward,
          mode: 'webhook',
          orcaBotName: 'Studio Manager',
          hasWebhookUrl: false,
          webhookAutomation: {
            botName: 'Studio Manager',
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
          { name: 'Studio Manager', agent: 'claude', paused: false, specialty: 'Workspace manager' }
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
        botDisplayName: 'Studio Manager',
        workspaceName: 'Alpha',
        deviceAuth: null,
        autoForward: {
          ...pending.autoForward,
          mode: 'orca-bot',
          orcaBotName: 'Studio Manager'
        }
      },
      listOrcaBots: {
        ok: true,
        bots: [
          { name: 'Studio Manager', agent: 'claude', paused: false, specialty: 'Workspace manager' }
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
        botDisplayName: 'Studio Manager',
        workspaceName: 'Alpha',
        deviceAuth: null,
        autoForward: {
          ...pending.autoForward,
          mode: 'orca-bot',
          orcaBotName: 'Studio Manager',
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
          { name: 'Studio Manager', agent: 'claude', paused: false, specialty: 'Workspace manager' }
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
        botDisplayName: 'Studio Manager',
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
  },
  multiBotConnected: {
    requests: {
      getState: {
        ...pending,
        language: 'ko',
        status: 'connected',
        hasToken: true,
        botDisplayName: 'Alpha Bot',
        workspaceName: 'Alpha Team',
        deviceAuth: null,
        activeBotId: 'bot_alpha1234567890',
        bots: [
          {
            id: 'bot_alpha1234567890',
            label: 'Alpha Bot',
            displayName: 'Alpha Bot',
            botDisplayName: 'Alpha Bot',
            workspaceName: 'Alpha Team',
            avatarUrl: null,
            enabled: true,
            status: 'connected',
            detail: null,
            serverUrl: 'https://app.stryl.dev',
            hasToken: true,
            botUserId: 'U0ALPHA0001',
            workspaceId: 'W0ALPHA',
            autoForward: {
              ...pending.autoForward,
              mode: 'orca-bot',
              orcaBotName: 'Studio Manager',
              reuseThreadSession: true,
              overlappingWebhooks: [
                {
                  hookId: 'wh_demo',
                  automationId: 'auto_demo',
                  automationName: 'Duplicate Hook',
                  state: 'live'
                }
              ]
            }
          },
          {
            id: 'bot_beta12345678901',
            label: '',
            displayName: 'Beta Ops',
            botDisplayName: 'Beta Ops',
            workspaceName: 'Beta Team',
            avatarUrl: null,
            enabled: false,
            status: 'paused',
            detail: null,
            serverUrl: 'https://app.stryl.dev',
            hasToken: true,
            botUserId: 'U0BETA00002',
            workspaceId: 'W0BETA',
            autoForward: {
              ...pending.autoForward,
              mode: 'webhook',
              orcaBotName: 'Ops Bot',
              reuseThreadSession: true,
              hasWebhookUrl: true
            }
          }
        ],
        feed: [
          {
            eventId: 'ev-mb-1',
            event: 'mention',
            workspaceId: 'W0ALPHA',
            channelId: 'C1',
            messageId: 'M1',
            ts: '1765756800.000001',
            threadTs: null,
            senderId: 'U1',
            senderName: 'Ada',
            text: '@Alpha Bot check build',
            botProfileId: 'bot_alpha1234567890',
            botDisplayName: 'Alpha Bot',
            createdAt: '2026-12-29T00:00:00Z',
            receivedAt: 1765756800000
          }
        ]
      },
      listOrcaBots: {
        ok: true,
        bots: [
          { name: 'Studio Manager', agent: 'claude', paused: false, specialty: 'Main' },
          { name: 'Ops Bot', agent: 'codex', paused: false, specialty: 'Ops' }
        ]
      }
    }
  },
  multiBotMixedStates: {
    requests: {
      getState: {
        ...pending,
        language: 'en',
        status: 'reconnecting',
        hasToken: true,
        botDisplayName: 'Bot One',
        workspaceName: 'WS One',
        deviceAuth: null,
        activeBotId: 'bot_one123456789012',
        bots: [
          {
            id: 'bot_one123456789012',
            label: 'Bot One',
            displayName: 'Bot One',
            botDisplayName: 'Bot One',
            workspaceName: 'WS One',
            avatarUrl: null,
            enabled: true,
            status: 'reconnecting',
            detail: '1006 Retrying in 2 s.',
            serverUrl: 'https://app.stryl.dev',
            hasToken: true,
            botUserId: 'U0ONE000001',
            workspaceId: 'W0ONE',
            autoForward: {
              ...pending.autoForward,
              mode: 'orca-bot',
              orcaBotName: 'Studio Manager',
              reuseThreadSession: false
            }
          },
          {
            id: 'bot_two123456789012',
            label: 'Bot Two',
            displayName: 'Bot Two',
            botDisplayName: 'Bot Two',
            workspaceName: 'WS Two',
            avatarUrl: null,
            enabled: true,
            status: 'error',
            detail: 'Connection error',
            serverUrl: 'https://app.stryl.dev',
            hasToken: true,
            botUserId: 'U0TWO000002',
            workspaceId: 'W0TWO',
            autoForward: {
              ...pending.autoForward,
              mode: 'off',
              reuseThreadSession: true
            }
          }
        ]
      },
      listOrcaBots: {
        ok: true,
        bots: [{ name: 'Studio Manager', agent: 'claude', paused: false, specialty: null }]
      }
    }
  },
  multiBotUnassignedOrcaBot: {
    requests: {
      getState: {
        ...pending,
        language: 'ko',
        status: 'connected',
        hasToken: true,
        botDisplayName: '중립 테스트봇',
        workspaceName: 'CAD Team',
        deviceAuth: null,
        activeBotId: 'bot_7d9ef83b362f4ac3',
        bots: [
          {
            id: 'bot_alpha1234567890',
            label: 'Alpha Bot',
            displayName: 'Alpha Bot',
            botDisplayName: 'Alpha Bot',
            workspaceName: 'Alpha Team',
            avatarUrl: null,
            enabled: true,
            status: 'connected',
            detail: null,
            serverUrl: 'https://app.stryl.dev',
            hasToken: true,
            botUserId: 'U0ALPHA0001',
            workspaceId: 'W0ALPHA',
            autoForward: {
              ...pending.autoForward,
              mode: 'orca-bot',
              orcaBotName: 'Studio Manager',
              reuseThreadSession: true
            }
          },
          {
            id: 'bot_7d9ef83b362f4ac3',
            label: '',
            displayName: '중립 테스트봇',
            botDisplayName: '중립 테스트봇',
            workspaceName: 'CAD Team',
            avatarUrl: null,
            enabled: true,
            status: 'connected',
            detail: null,
            serverUrl: 'https://app.stryl.dev',
            hasToken: true,
            botUserId: 'U0CADBOT002',
            workspaceId: 'W0CAD',
            autoForward: {
              ...pending.autoForward,
              mode: 'orca-bot',
              orcaBotName: '',
              reuseThreadSession: true
            }
          }
        ]
      },
      listOrcaBots: {
        ok: true,
        bots: [{ name: 'Studio Manager', agent: 'claude', paused: false, specialty: 'Main' }]
      }
    }
  },
  onboardingBotFirst: {
    requests: {
      getState: {
        ...pending,
        language: 'ko',
        status: 'not_configured',
        deviceAuth: null,
        bots: [],
        activeBotId: null
      },
      listOrcaBots: {
        ok: true,
        bots: [
          { id: 'ob-cad', name: '테스트봇', agent: 'codex', paused: false, specialty: 'CAD' },
          { id: 'ob-mgr', name: '예제 매니저', agent: 'claude', paused: false, specialty: 'Manager' }
        ]
      }
    }
  },
  pendingDeviceAuthWithBot: {
    requests: {
      getState: {
        ...pending,
        language: 'ko',
        bots: [],
        activeBotId: null,
        deviceAuth: {
          ...pending.deviceAuth!,
          orcaBotName: '테스트봇',
          orcaBotId: 'ob-cad'
        }
      },
      listOrcaBots: {
        ok: true,
        bots: [
          { id: 'ob-cad', name: '테스트봇', agent: 'codex', paused: false, specialty: 'CAD' }
        ]
      }
    }
  },
  idleSessionCleanup: {
    requests: {
      getState: {
        ...pending,
        language: 'en',
        status: 'connected',
        hasToken: true,
        botDisplayName: 'Studio Manager',
        workspaceName: 'Alpha',
        deviceAuth: null,
        idleCloseHours: 6,
        idleSessions: {
          idleCloseHours: 6,
          trackedCount: 4,
          running: false,
          lastCleanup: {
            at: 1765757200000,
            manual: true,
            scanned: 6,
            closed: 2,
            alreadyClosed: 0,
            skippedActive: 1,
            skippedRecent: 3,
            failed: 0
          }
        },
        autoForward: {
          ...pending.autoForward,
          mode: 'orca-bot',
          orcaBotName: 'Studio Manager'
        }
      },
      listOrcaBots: {
        ok: true,
        bots: [
          { name: 'Studio Manager', agent: 'claude', paused: false, specialty: 'Workspace manager' }
        ]
      }
    }
  },
  paginatedFeed: {
    requests: {
      getState: {
        ...pending,
        language: 'ko',
        status: 'connected',
        hasToken: true,
        botDisplayName: 'Alpha Bot',
        workspaceName: 'Alpha Team',
        deviceAuth: null,
        activeBotId: 'bot_alpha1234567890',
        bots: [
          {
            id: 'bot_alpha1234567890',
            label: 'Alpha Bot',
            displayName: 'Alpha Bot',
            botDisplayName: 'Alpha Bot',
            workspaceName: 'Alpha Team',
            avatarUrl: null,
            enabled: true,
            status: 'connected',
            detail: null,
            serverUrl: 'https://app.stryl.dev',
            hasToken: true,
            botUserId: 'U0ALPHA0001',
            workspaceId: 'W0ALPHA',
            autoForward: {
              ...pending.autoForward,
              mode: 'orca-bot',
              orcaBotName: 'Stryl Manager',
              reuseThreadSession: true
            }
          },
          {
            id: 'bot_beta12345678901',
            label: 'Beta Ops',
            displayName: 'Beta Ops',
            botDisplayName: 'Beta Ops',
            workspaceName: 'Beta Team',
            avatarUrl: null,
            enabled: true,
            status: 'connected',
            detail: null,
            serverUrl: 'https://app.stryl.dev',
            hasToken: true,
            botUserId: 'U0BETA00002',
            workspaceId: 'W0BETA',
            autoForward: {
              ...pending.autoForward,
              mode: 'off',
              reuseThreadSession: true
            }
          }
        ],
        feed: Array.from({ length: 7 }, (_, i) => ({
          eventId: `ev-pg-${i + 1}`,
          event: i % 2 === 0 ? 'mention' : 'dm',
          workspaceId: i < 4 ? 'W0ALPHA' : 'W0BETA',
          channelId: i % 2 === 0 ? 'C1' : 'D1',
          messageId: `M-${i + 1}`,
          ts: `1765756800.${String(100 - i).padStart(6, '0')}`,
          threadTs: null,
          senderId: `U${i + 1}`,
          senderName: `User ${i + 1}`,
          text: `Feed item ${i + 1}`,
          botProfileId: i < 4 ? 'bot_alpha1234567890' : 'bot_beta12345678901',
          botDisplayName: i < 4 ? 'Alpha Bot' : 'Beta Ops',
          createdAt: '2026-12-29T00:00:00Z',
          receivedAt: 1765756800000 - i * 1000
        }))
      },
      listOrcaBots: {
        ok: true,
        bots: [
          { name: 'Stryl Manager', agent: 'claude', paused: false, specialty: 'Main' }
        ]
      }
    }
  }
})
