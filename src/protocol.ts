// The panel <-> worker contract, declared once: src/panel.tsx and src/main.ts both read it.
// Nothing here ever carries the bot token: the panel hands it to the worker once (saveToken)
// and the worker keeps it in orca.secrets only. The same goes for the auto-forward webhook URL.
import type { Language } from './i18n'
import type { AgentKind, AgentSelectionKind, AutoForwardMode, IdleCloseHours } from './config'

export type ConnectionStatus =
  | 'not_configured'
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'paused'
  | 'auth_failed'
  | 'error'

export type BotEventKind = 'mention' | 'dm' | 'thread_reply' | 'mindmap.trigger'

export interface BotMindmapRecentMessage {
  id: string
  user_id: string
  ts: string
  thread_ts: string | null
  text: string
}

export interface BotMindmapSummary {
  id: string
  title: string
  layout: string
  version: number
}

export interface BotMindmapContext {
  triggerId: string
  mindmapId: string | null
  mode: 'generate' | 'refresh'
  prompt: string | null
  requestedBy: string
  recentMessages: BotMindmapRecentMessage[]
  mindmap: BotMindmapSummary | null
}

/** Public metadata for an overlapping live Orca webhook automation (never URLs or secrets). */
export interface OverlappingWebhookInfo {
  hookId: string
  automationId: string
  automationName: string
  state: string
}

export interface BotEventMention {
  user_id: string
  display_name: string
  is_bot?: boolean
}

export interface BotEventAttachment {
  id: string
  filename: string
  content_type?: string
  mime_type?: string
  size_bytes?: number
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
  ts?: string | null
  thread_ts?: string | null
  sender_id?: string
  sender_name?: string
  text?: string
  display_text?: string
  mentions?: BotEventMention[]
  attachments?: BotEventAttachment[]
  created_at?: string
  trigger_id?: string
  mindmap_id?: string | null
  requested_by?: string
  mode?: 'generate' | 'refresh' | string
  prompt?: string | null
  recent_messages?: BotMindmapRecentMessage[]
  mindmap?: BotMindmapSummary | null
}

/** One @mention, DM, thread reply, or mindmap trigger kept in the recent feed (storage key `feed`). */
export interface FeedItem {
  eventId: string
  event: BotEventKind
  workspaceId: string
  channelId: string
  messageId: string
  ts?: string
  threadTs: string | null
  senderId: string
  senderName: string
  text: string
  mentions?: BotEventMention[]
  attachments?: BotEventAttachment[]
  mindmap?: BotMindmapContext
  /** Bot profile that received this event (optional for legacy stored feed entries). */
  botProfileId?: string
  /** Display name of the bot profile that received this event. */
  botDisplayName?: string | null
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
  target: 'orca-bot' | 'webhook' | 'agent'
  eventId: string
  /** What happened, already redacted: never the webhook URL or a token. */
  detail: string
}

export type WebhookProvisionAction = 'created' | 'reused' | 'updated'
export type WebhookProvisionErrorCode =
  | 'invalid_bot'
  | 'cli_not_found'
  | 'bot_not_found'
  | 'group_room_denied'
  | 'cli_failed'

export interface WebhookAutomationSummary {
  botName: string
  automationId: string
  hookId: string | null
  automationName: string
  updatedAt: number
  action?: WebhookProvisionAction
  hookState?: string | null
}

export interface ProvisionWebhookResult extends ActionResult {
  action?: WebhookProvisionAction
  errorCode?: WebhookProvisionErrorCode
  automation?: WebhookAutomationSummary
}

/**
 * The auto-reply bridge as the panel sees it. `hasWebhookUrl` is a flag, never the URL: the URL
 * may carry a secret and lives in orca.secrets only.
 */
export interface AutoForwardState {
  mode: AutoForwardMode
  orcaBotName: string
  orcaBotId?: string | null
  reuseThreadSession?: boolean
  hasWebhookUrl: boolean
  webhookAutomation: WebhookAutomationSummary | null
  /** Live Orca webhook automations overlapping with `orca-bot` mode (names/IDs only, never URLs). */
  overlappingWebhooks?: OverlappingWebhookInfo[]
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
  orcaBotName?: string
  orcaBotId?: string | null
}

export type DeviceAuthState = PendingAuth | { status: 'denied' | 'expired' | 'error' | 'saving' }

export interface BotProfileState {
  id: string
  label: string
  displayName: string
  botDisplayName: string | null
  botUsername?: string | null
  workspaceName: string | null
  avatarUrl: string | null
  enabled: boolean
  status: ConnectionStatus
  detail: string | null
  serverUrl: string
  hasToken: boolean
  botUserId: string | null
  workspaceId: string | null
  autoForward: AutoForwardState
}

export interface IdleSessionCleanupSummary {
  at: number
  manual: boolean
  scanned: number
  closed: number
  alreadyClosed: number
  skippedActive: number
  skippedRecent: number
  failed: number
}

export interface IdleSessionState {
  idleCloseHours: IdleCloseHours
  trackedCount: number
  running: boolean
  lastCleanup: IdleSessionCleanupSummary | null
}

export interface CleanupIdleSessionsResult extends ActionResult {
  summary?: IdleSessionCleanupSummary
}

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
  /** Configured idle-session auto-close threshold in hours (`0` = disabled). */
  idleCloseHours?: IdleCloseHours
  /** Background idle-session cleanup snapshot; never triggers blocking CLI calls. */
  idleSessions?: IdleSessionState
  /** All configured bot profiles; omitted only in legacy single-bot test fixtures. */
  bots?: BotProfileState[]
  /** Currently selected/active bot profile ID. */
  activeBotId?: string | null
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

/** One local Orca bot returned by `orca bot list --json`. */
export interface OrcaBotOption {
  id?: string | null
  name: string
  agent: string | null
  paused: boolean
  specialty: string | null
}

export interface OrcaBotsResult extends ActionResult {
  bots: OrcaBotOption[]
}

export interface AutoForwardInput {
  botId?: string
  mode?: AutoForwardMode
  orcaBotName?: string
  orcaBotId?: string | null
  reuseThreadSession?: boolean
  agentWorkspaceId?: string
  agentKind?: AgentSelectionKind
  channels?: string
}

export interface AddBotInput {
  serverUrl: string
  token: string
  label?: string
  autoForwardMode?: AutoForwardMode
  orcaBotName?: string
  orcaBotId?: string | null
  reuseThreadSession?: boolean
  enabled?: boolean
}

export interface UpdateBotInput {
  botId: string
  label?: string
  serverUrl?: string
  autoForwardMode?: AutoForwardMode
  orcaBotName?: string
  orcaBotId?: string | null
  reuseThreadSession?: boolean
  agentWorkspaceId?: string
  agentKind?: AgentSelectionKind
  channels?: string
}

export interface BotMutationResult extends ActionResult {
  botId?: string
  upserted?: boolean
}

export interface DeviceAuthStartInput {
  serverUrl?: string
  botId?: string
  mode?: 'add' | 'reauth'
  orcaBotName?: string
  orcaBotId?: string | null
}

export interface LastConnectedIdentity {
  serverOrigin: string
  workspaceId: string
  botUserId: string
  tokenFingerprint: string
}

export const FEED_LIMIT = 50
export const FEED_STORAGE_KEY = 'feed'
export const BOT_PROFILES_STORAGE_KEY = 'botProfiles'
export const ORCA_BOT_STATE_STORAGE_KEY = 'orcaBotBridgeState'
export const WEBHOOK_PROVISION_STORAGE_KEY = 'webhookAutomationState'
export const LAST_CONNECTED_IDENTITY_STORAGE_KEY = 'lastConnectedIdentity'
export const TOKEN_SECRET_KEY = 'botToken'
export const WEBHOOK_SECRET_KEY = 'webhookUrl'
export const MAX_REPLY_LENGTH = 4000
/** Sliding-window cap on automatic forwards, so a chat flood cannot fan out into agents. */
export const AUTO_FORWARD_PER_MINUTE = 6
export const WEBHOOK_TIMEOUT_MS = 10_000
/** Longest chat text placed in an agent prompt or a webhook payload. */
export const FORWARD_TEXT_LIMIT = 2000
export const WORKSPACE_OPTION_LIMIT = 200
export const ORCA_BOT_OPTION_LIMIT = 200
export const TYPING_KEEPALIVE_MS = 4_000
export const ORCA_BOT_TURN_TIMEOUT_MS = 300_000
/** Maximum duration (60 min) for lightweight background completion tracking after foreground timeout. */
export const ORCA_BOT_BACKGROUND_TRACK_TIMEOUT_MS = 60 * 60 * 1000
/** Lightweight `orca agent read` polling interval (7.5 s) during background completion tracking. */
export const ORCA_BOT_BACKGROUND_POLL_INTERVAL_MS = 7_500
/** Hard cap on concurrent background completion trackers per bridge instance. */
export const ORCA_BOT_MAX_BACKGROUND_TRACKERS = 32
export const ORCA_BOT_THREAD_CHAT_TTL_MS = 30 * 24 * 60 * 60 * 1000
export const ORCA_BOT_MAX_THREAD_CHATS = 500
export const ORCA_BOT_COALESCE_DEBOUNCE_MS = 800
export const ORCA_BOT_MAX_BATCH_ITEMS = 20
export const ORCA_BOT_MAX_BATCH_TEXT_CHARS = 6_000
export const ORCA_BOT_MAX_CONCURRENT_TURNS = 4
export const ORCA_BOT_POLL_INTERVAL_MS = 1_500
export const ORCA_BOT_AGENT_WAIT_MAX_SECONDS = 600
export const ORCA_BOT_IDLE_CLOSE_DEFAULT_HOURS = 6
export const ORCA_BOT_IDLE_CLOSE_CHECK_INTERVAL_MS = 15 * 60 * 1000
export const ORCA_BOT_IDLE_CLOSE_STARTUP_DELAY_MS = 30 * 1000
/** Default device-auth waiting TTL matching the Stryl server's 1-hour expiry. */
export const DEFAULT_DEVICE_AUTH_EXPIRES_IN_SECONDS = 3_600

declare module 'orca' {
  interface PluginRequests {
    getState: { input: { hostLocale: string } | undefined; output: BotState }
    saveLanguage: { input: { language: Language }; output: ActionResult }
    startDeviceAuth: { input: DeviceAuthStartInput | undefined; output: DeviceAuthStartResult }
    cancelDeviceAuth: { output: ActionResult }
    saveToken: { input: { token: string; botId?: string }; output: ActionResult }
    clearToken: { input: { botId?: string } | undefined; output: ActionResult }
    saveServerUrl: { input: { serverUrl: string; botId?: string }; output: ActionResult }
    connect: { input: { botId?: string } | undefined; output: ActionResult }
    disconnect: { input: { botId?: string } | undefined; output: ActionResult }
    sendReply: {
      input: { channelId: string; text: string; threadTs?: string | null; botId?: string }
      output: ReplyResult
    }
    saveWebhookUrl: { input: { url: string; botId?: string }; output: ActionResult }
    clearWebhookUrl: { input: { botId?: string } | undefined; output: ActionResult }
    saveAutoForward: { input: AutoForwardInput; output: ActionResult }
    listWorkspaces: { output: WorkspacesResult }
    listOrcaBots: { input: { force?: boolean } | undefined; output: OrcaBotsResult }
    provisionWebhookAutomation: {
      input: { botName?: string; botId?: string } | undefined
      output: ProvisionWebhookResult
    }
    addBot: { input: AddBotInput; output: BotMutationResult }
    updateBot: { input: UpdateBotInput; output: BotMutationResult }
    toggleBotEnabled: { input: { botId: string; enabled: boolean }; output: ActionResult }
    reconnectBot: { input: { botId: string }; output: ActionResult }
    deleteBot: { input: { botId: string }; output: ActionResult }
    selectBot: { input: { botId: string }; output: ActionResult }
    saveIdleCloseHours: { input: { idleCloseHours: IdleCloseHours | string }; output: ActionResult }
    cleanupIdleSessions: { input: { botId?: string } | undefined; output: CleanupIdleSessionsResult }
  }
  interface PluginPanelEvents {
    /** Posted to every open panel whenever the connection or the feed changes. */
    stateChanged: BotState
  }
}
