// The panel <-> worker contract, declared once: src/panel.tsx and src/main.ts both read it.
// Nothing here ever carries the bot token: the panel hands it to the worker once (saveToken)
// and the worker keeps it in orca.secrets only. The same goes for the auto-forward webhook URL.
import type { Language } from './i18n'
import type { AgentKind, AgentSelectionKind, AutoForwardMode } from './config'

export type ConnectionStatus =
  | 'not_configured'
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'auth_failed'
  | 'error'

export type BotEventKind = 'mention' | 'dm'

export interface BotEventMention {
  user_id: string
  display_name: string
  is_bot?: boolean
}

/** Incoming `bot.ready` WebSocket frame from Stryl server (`/v1/bots/ws`). */
export interface BotReady {
  type: 'bot.ready'
  bot_user_id: string
  bot_display_name?: string
  workspace_id: string
  workspace_name?: string
  heartbeat_interval_ms?: number
}

/** Incoming `bot.event` WebSocket frame from Stryl server (`/v1/bots/ws`). */
export interface BotEvent {
  type?: 'bot.event'
  event_id: string
  event: BotEventKind
  workspace_id?: string
  channel_id: string
  message_id?: string
  thread_ts?: string | null
  sender_id?: string
  sender_name?: string
  text?: string
  display_text?: string
  mentions?: BotEventMention[]
  created_at?: string
}

/** One @mention or DM, as kept in the recent feed (storage key `feed`). */
export interface FeedItem {
  eventId: string
  event: BotEventKind
  workspaceId: string
  channelId: string
  messageId: string
  threadTs: string | null
  senderId: string
  senderName: string
  text: string
  mentions?: BotEventMention[]
  createdAt: string
  receivedAt: number
}

/** `undelivered`: the agent launched, but nothing shows the prompt reached it. */
export type ForwardStatus = 'pending' | 'ok' | 'failed' | 'undelivered'

/** The outcome of the last automatic forward (webhook POST or agent launch). */
export interface ForwardResult {
  at: number
  ok: boolean
  status?: ForwardStatus
  target: 'webhook' | 'agent'
  eventId: string
  /** What happened, already redacted: never the webhook URL or a token. */
  detail: string
}

/**
 * The auto-reply bridge as the panel sees it. `hasWebhookUrl` is a flag, never the URL: the URL
 * may carry a secret and lives in orca.secrets only.
 */
export interface AutoForwardState {
  mode: AutoForwardMode
  hasWebhookUrl: boolean
  agentWorkspaceId: string
  agentKind: AgentSelectionKind
  resolvedAgentKind: AgentKind
  /** The allow-list as saved; empty means every channel. */
  channels: string[]
  /** Forwards allowed per minute before the bridge starts dropping events. */
  ratePerMinute: number
  /** Events dropped by the rate limit since the worker started. */
  dropped: number
  last: ForwardResult | null
}

export interface PendingAuth {
  status: 'pending'
  userCode: string
  verificationUri: string
  verificationUriComplete: string
  expiresAt: number
  interval: number
}

export type DeviceAuthState = PendingAuth | { status: 'denied' | 'expired' | 'error' | 'saving' }

/** Everything the panel draws. `hasToken` is a flag, never the token. */
export interface BotState {
  language: Language
  deviceAuth: DeviceAuthState | null
  botDisplayName: string | null
  /** @deprecated Legacy fallback only; UI should prefer botDisplayName. */
  botUsername?: string | null
  workspaceName: string | null
  status: ConnectionStatus
  detail: string | null
  serverUrl: string
  hasToken: boolean
  autoConnect: boolean
  notifyMentions: boolean
  botUserId: string | null
  workspaceId: string | null
  feed: FeedItem[]
  autoForward: AutoForwardState
}

export interface ActionResult {
  ok: boolean
  error?: string
}

export interface DeviceAuthStartResult extends ActionResult {
  /** The validated approval link, so the panel can open it in the same press without a state round trip. */
  verificationUriComplete?: string
}

export interface ReplyResult extends ActionResult {
  ts?: string
}

/** One Orca workspace the agent bridge can launch into. */
export interface WorkspaceOption {
  id: string
  name: string
  branch: string | null
  project: string | null
}

export interface WorkspacesResult extends ActionResult {
  workspaces: WorkspaceOption[]
}

export interface AutoForwardInput {
  mode?: AutoForwardMode
  agentWorkspaceId?: string
  agentKind?: AgentSelectionKind
  channels?: string
}

export const FEED_LIMIT = 50
export const FEED_STORAGE_KEY = 'feed'
export const TOKEN_SECRET_KEY = 'botToken'
export const WEBHOOK_SECRET_KEY = 'webhookUrl'
export const MAX_REPLY_LENGTH = 4000
/** Sliding-window cap on automatic forwards, so a chat flood cannot fan out into agents. */
export const AUTO_FORWARD_PER_MINUTE = 6
export const WEBHOOK_TIMEOUT_MS = 10_000
/** Longest chat text placed in an agent prompt or a webhook payload. */
export const FORWARD_TEXT_LIMIT = 2000
export const WORKSPACE_OPTION_LIMIT = 200

declare module 'orca' {
  interface PluginRequests {
    getState: { input: { hostLocale: string } | undefined; output: BotState }
    saveLanguage: { input: { language: Language }; output: ActionResult }
    startDeviceAuth: { output: DeviceAuthStartResult }
    cancelDeviceAuth: { output: ActionResult }
    saveToken: { input: { token: string }; output: ActionResult }
    clearToken: { output: ActionResult }
    saveServerUrl: { input: { serverUrl: string }; output: ActionResult }
    connect: { output: ActionResult }
    disconnect: { output: ActionResult }
    sendReply: {
      input: { channelId: string; text: string; threadTs?: string | null }
      output: ReplyResult
    }
    saveWebhookUrl: { input: { url: string }; output: ActionResult }
    clearWebhookUrl: { output: ActionResult }
    saveAutoForward: { input: AutoForwardInput; output: ActionResult }
    listWorkspaces: { output: WorkspacesResult }
  }
  interface PluginPanelEvents {
    /** Posted to every open panel whenever the connection or the feed changes. */
    stateChanged: BotState
  }
}
