import type { MessageKey } from './i18n'
// Pure helpers shared by the worker and the panel: server and webhook URL validation, secret
// redaction, and the auto-forward settings' value sets.

export type ServerUrlResult =
  | { ok: true; baseUrl: string; wsUrl: string; mcpUrl: string; postMessageUrl: string }
  | { ok: false; error: MessageKey }

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * Accepts `https://host[:port][/prefix]`, or `http://` only for a loopback host. Refuses other
 * schemes, credentials in the URL, query strings and fragments, so nothing secret or surprising
 * can ride along in the address the worker connects to.
 */
export function parseServerUrl(raw: unknown): ServerUrlResult {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { ok: false, error: 'invalidServer' }
  }
  const text = raw.trim()
  if (text.length > 2048 || /[\s\u0000-\u001f\\]/.test(text)) {
    return { ok: false, error: 'invalidServer' }
  }
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return { ok: false, error: 'invalidServer' }
  }
  const host = url.hostname.toLowerCase()
  if (url.protocol === 'http:') {
    if (!LOOPBACK_HOSTS.has(host)) {
      return {
        ok: false,
        error: 'https'
      }
    }
  } else if (url.protocol !== 'https:') {
    return { ok: false, error: 'https' }
  }
  if (!host) return { ok: false, error: 'invalidServer' }
  if (url.username || url.password) {
    return { ok: false, error: 'credentials' }
  }
  if (url.search || url.hash || text.includes('?') || text.includes('#')) {
    return { ok: false, error: 'query' }
  }
  const path = url.pathname.replace(/\/+$/, '')
  const baseUrl = `${url.protocol}//${url.host}${path}`
  const wsScheme = url.protocol === 'https:' ? 'wss:' : 'ws:'
  return {
    ok: true,
    baseUrl,
    wsUrl: `${wsScheme}//${url.host}${path}/v1/bots/ws`,
    mcpUrl: `${baseUrl}/mcp`,
    postMessageUrl: `${baseUrl}/api/chat.postMessage`
  }
}

/**
 * Hosts a webhook must never reach, even over https: the well-known cloud metadata names and
 * addresses, and the unspecified address. Link-local ranges are checked separately below.
 */
const BLOCKED_WEBHOOK_HOSTS = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  'instance-data',
  'instance-data.ec2.internal',
  '0.0.0.0',
  '[::]',
  '100.100.100.200',
  '[fd00:ec2::254]'
])

function ipv4Octets(host: string): number[] | null {
  const parts = host.split('.')
  if (parts.length !== 4) return null
  const octets = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : Number.NaN))
  return octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? octets : null
}

/** The IPv4 address behind an IPv4-mapped IPv6 literal (`[::ffff:a9fe:a9fe]`, as URL writes it). */
function mappedIpv4(host: string): string | null {
  const hex = /^\[::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/.exec(host)
  if (hex) {
    const hi = parseInt(hex[1], 16)
    const lo = parseInt(hex[2], 16)
    return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`
  }
  const dotted = /^\[::ffff:(\d{1,3}(?:\.\d{1,3}){3})\]$/.exec(host)
  return dotted ? dotted[1] : null
}

/** True for a host a webhook must not target: link-local, cloud metadata or unspecified. */
export function isBlockedWebhookHost(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/\.$/, '')
  if (BLOCKED_WEBHOOK_HOSTS.has(host)) return true
  const mapped = mappedIpv4(host)
  if (mapped && BLOCKED_WEBHOOK_HOSTS.has(mapped)) return true
  const v4 = ipv4Octets(mapped ?? host)
  if (v4) {
    // 169.254.0.0/16 is link-local and holds 169.254.169.254; 0.0.0.0/8 is "this network".
    return (v4[0] === 169 && v4[1] === 254) || v4[0] === 0
  }
  if (host.startsWith('[') && host.endsWith(']')) {
    const inner = host.slice(1, -1)
    if (/^fe[89ab][0-9a-f]?:/.test(inner)) return true // fe80::/10 link-local
    if (/^[0:]+$/.test(inner)) return true // the unspecified address
  }
  return false
}

export type WebhookUrlResult = { ok: true; url: string; host: string } | { ok: false; error: MessageKey }

/**
 * Accepts the address of an Orca bot webhook (or any receiver): `https://`, or `http://` only for
 * a loopback host. Refuses other schemes, credentials before the host, fragments, and link-local
 * or cloud metadata hosts. A query string is allowed, because many webhook URLs carry their secret
 * there; that is also why the URL is kept in `orca.secrets` and never shown or logged.
 */
export function parseWebhookUrl(raw: unknown): WebhookUrlResult {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { ok: false, error: 'invalidHook' }
  }
  const text = raw.trim()
  if (text.length > 2048 || /[\s\u0000-\u001f\\]/.test(text)) {
    return { ok: false, error: 'invalidHook' }
  }
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return { ok: false, error: 'invalidHook' }
  }
  const host = url.hostname.toLowerCase()
  if (url.protocol === 'http:') {
    if (!LOOPBACK_HOSTS.has(host)) {
      return {
        ok: false,
        error: 'hookHttps'
      }
    }
  } else if (url.protocol !== 'https:') {
    return { ok: false, error: 'hookHttps' }
  }
  if (!host) return { ok: false, error: 'invalidHook' }
  if (url.username || url.password) {
    return { ok: false, error: 'credentials' }
  }
  if (url.hash || text.includes('#')) {
    return { ok: false, error: 'fragment' }
  }
  if (isBlockedWebhookHost(host)) {
    return { ok: false, error: 'metadata' }
  }
  return { ok: true, url: url.toString(), host }
}

/** Query keys whose values are treated as secrets wherever a URL shows up in a message. */
const SECRET_QUERY = /([?&](?:token|access_token|key|api_key|apikey|secret|sig|signature|code|auth)=)[^&\s"']+/gi

/**
 * Replaces bearer tokens, the given secrets (the bot token, the webhook URL) and known secret
 * shapes, so a log line, status detail or error never leaks one.
 */
export function redact(message: string, ...secrets: (string | null | undefined)[]): string {
  let out = String(message)
  // Longest first, so a webhook URL is masked whole before any token inside it.
  const known = secrets
    .filter((s): s is string => typeof s === 'string' && s.length >= 4)
    .sort((a, b) => b.length - a.length)
  for (const secret of known) {
    if (/^https?:\/\//i.test(secret)) {
      // The URL as given, and as URL serialization may print it (with or without a final slash).
      const variants = new Set([secret, secret.replace(/\/+$/, ''), `${secret.replace(/\/+$/, '')}/`])
      for (const variant of [...variants].sort((a, b) => b.length - a.length)) {
        if (variant.length >= 8) out = out.split(variant).join('[webhook-url]')
      }
    } else {
      out = out.split(secret).join('[redacted]')
    }
  }
  out = out.replace(/(bearer\s+)[^\s"',;]+/gi, '$1[redacted]')
  out = out.replace(/(\bdevice_code\b["']?\s*[:=]\s*["']?)[A-Za-z0-9_-]+/gi, '$1[redacted]')
  out = out.replace(SECRET_QUERY, '$1[redacted]')
  // Credentials written before a host (`https://user:pass@host`).
  out = out.replace(/(\bhttps?:\/\/)[^\s/@"']+:[^\s/@"']+@/gi, '$1[redacted]@')
  return out
}

export const AUTO_FORWARD_MODES = ['orca-bot', 'agent', 'webhook', 'off'] as const
export type AutoForwardMode = (typeof AUTO_FORWARD_MODES)[number]

/** Agent kinds the bridge offers; each is an `agent` value Orca's `agent.launch` accepts. */
export const AGENT_KINDS = [
  'claude',
  'codex',
  'antigravity',
  'gemini',
  'cursor',
  'copilot',
  'opencode',
  'hermes'
] as const
export type AgentKind = (typeof AGENT_KINDS)[number]

export const AUTO_AGENT = 'auto' as const
export const FALLBACK_AGENT_KIND: AgentKind = 'claude'
export const AGENT_SELECTION_KINDS = [AUTO_AGENT, ...AGENT_KINDS] as const
export type AgentSelectionKind = (typeof AGENT_SELECTION_KINDS)[number]

export function isAgentKind(value: unknown): value is AgentKind {
  return typeof value === 'string' && (AGENT_KINDS as readonly unknown[]).includes(value)
}

export function isAgentSelectionKind(value: unknown): value is AgentSelectionKind {
  return typeof value === 'string' && (AGENT_SELECTION_KINDS as readonly unknown[]).includes(value)
}

export function toAutoForwardMode(value: unknown): AutoForwardMode {
  if (value === 'orca-agent') return 'agent'
  return (AUTO_FORWARD_MODES as readonly unknown[]).includes(value) ? (value as AutoForwardMode) : 'orca-bot'
}

export function toAgentKind(value: unknown): AgentSelectionKind {
  return isAgentSelectionKind(value) ? value : AUTO_AGENT
}

const ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/

export function isSafeId(value: unknown): value is string {
  return typeof value === 'string' && ID_PATTERN.test(value)
}

const MESSAGE_TS_PATTERN = /^\d+(?:\.\d+)?$/
export const MAX_MESSAGE_TS_LENGTH = 64

/** Accepts Stryl message timestamps (`digits` or `digits.digits`), rejecting `M0...` IDs. */
export function sanitizeMessageTs(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > MAX_MESSAGE_TS_LENGTH) return null
  return MESSAGE_TS_PATTERN.test(trimmed) ? trimmed : null
}

/** Resolves the thread timestamp to reply/type into: `threadTs` first, then `ts`, never `messageId`. */
export function resolveEventThreadTs(item: { threadTs?: string | null; ts?: string | null }): string | null {
  return sanitizeMessageTs(item.threadTs) ?? sanitizeMessageTs(item.ts)
}

/**
 * Resolves the real parent thread timestamp for Item 1917 routing and session keys.
 * Returns `null` for channel root mentions, DM main messages, self-referencing roots
 * (`threadTs === ts`), and `mindmap.trigger` events.
 */
export function resolveEffectiveParentThreadTs(item: {
  event: string
  threadTs?: string | null
  ts?: string | null
}): string | null {
  if (item.event === 'mindmap.trigger') return null
  const threadTs = sanitizeMessageTs(item.threadTs)
  if (!threadTs) return null
  if (item.event === 'thread_reply') return threadTs
  const messageTs = sanitizeMessageTs(item.ts)
  if (messageTs && threadTs === messageTs) return null
  return threadTs
}

/**
 * Item 1917 reply destination for `orca-bot` mode:
 * omit `thread_ts` for channel root mentions, DM main messages, and mindmap triggers;
 * pass `threadTs` only for thread replies and in-thread mentions/DM replies.
 */
export function resolveOrcaBotReplyThreadTs(item: {
  event: string
  threadTs?: string | null
  ts?: string | null
}): string | null {
  return resolveEffectiveParentThreadTs(item)
}

export const MAX_ORCA_BOT_NAME_CHARS = 80
export const MAX_ORCA_ID_CHARS = 128

/** Validates a local Orca bot name so control chars and leading CLI flags (`-`) are rejected. */
export function isValidOrcaBotName(value: unknown): value is string {
  if (typeof value !== 'string') return false
  if (/[\u0000-\u001f\u007f]/.test(value)) return false
  const trimmed = value.trim()
  return trimmed.length >= 1 && trimmed.length <= MAX_ORCA_BOT_NAME_CHARS && !trimmed.startsWith('-')
}

/** Validates an Orca CLI identifier (run ID, chat ID, message ID) against injection/flags. */
export function sanitizeSafeOrcaId(raw: unknown, maxLen = MAX_ORCA_ID_CHARS): string | null {
  if (typeof raw !== 'string') return null
  if (/[\s\u0000-\u001f\u007f]/.test(raw)) return null
  if (!raw || raw.length > maxLen || raw.startsWith('-')) return null
  return raw
}

/** Strips an optional `orca_session_id:` prefix and validates the remaining Orca chat ID. */
export function normalizeOrcaChatId(raw: unknown, maxLen = MAX_ORCA_ID_CHARS): string | null {
  if (typeof raw !== 'string') return null
  if (/[\s\u0000-\u001f\u007f]/.test(raw)) return null
  if (!raw) return null
  const withoutPrefix = /^orca_session_id:/i.test(raw)
    ? raw.slice('orca_session_id:'.length)
    : raw
  return sanitizeSafeOrcaId(withoutPrefix, maxLen)
}

/**
 * Parses the `autoForwardChannels` allow-list: channel ids separated by commas or whitespace.
 * Returns null when an entry is not a channel id. An empty list means every channel.
 */
export function parseChannelList(raw: unknown): string[] | null {
  if (raw === undefined || raw === null) return []
  if (typeof raw !== 'string' || raw.length > 4096) return null
  const ids = raw
    .split(/[\s,]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
  if (ids.length > 200 || !ids.every((id) => ID_PATTERN.test(id))) return null
  return [...new Set(ids)]
}

/** Unicode BiDi control characters stripped from display labels and rendered text. */
export const BIDI_CONTROL_PATTERN = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g

/** Strict Crockford Base32 Stryl user/bot ID pattern (`U0` + 9 chars). */
const RAW_USER_ID_PATTERN = /^U0[0-9A-HJKMNP-TV-Z]{9}$/

/**
 * Bot identity metadata shared across config/state boundaries.
 * `botDisplayName` is primary; `botUsername` is kept strictly as a legacy read fallback.
 */
export interface BotIdentityConfig {
  botDisplayName?: string | null
  /** @deprecated Legacy config read fallback only. Never prefix with `@` in UI. */
  botUsername?: string | null
  workspaceName?: string | null
}

/** Returns true when `value` matches a raw Crockford Base32 Stryl user/bot ID (`U0...`). */
export function isRawUserId(value: unknown): boolean {
  return typeof value === 'string' && RAW_USER_ID_PATTERN.test(value.trim())
}

/** Strips Unicode control and BiDi characters from a display label and caps its length. */
export function sanitizeDisplayLabel(raw: unknown, maxLength = 120): string | null {
  if (typeof raw !== 'string') return null
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
    .replace(BIDI_CONTROL_PATTERN, '')
    .trim()
  if (!cleaned) return null
  return cleaned.slice(0, maxLength)
}

export const MAX_BOT_LABEL_CHARS = 80

/** Sanitizes a user-chosen bot profile alias/label, returning '' when absent or blank. */
export function sanitizeBotLabel(raw: unknown): string {
  return sanitizeDisplayLabel(raw, MAX_BOT_LABEL_CHARS) ?? ''
}

/**
 * Accepts `https://` or loopback `http://` avatar URLs without credentials or fragments.
 * Returns the normalized URL string or `null` when invalid or unsafe.
 */
export function sanitizeAvatarUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const text = raw.trim()
  if (!text || text.length > 2048 || /[\s\u0000-\u001f\\]/.test(text)) return null
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return null
  }
  const host = url.hostname.toLowerCase()
  if (url.protocol === 'http:') {
    if (!LOOPBACK_HOSTS.has(host)) return null
  } else if (url.protocol !== 'https:') {
    return null
  }
  if (!host || url.username || url.password || url.hash || text.includes('#')) return null
  return url.toString()
}

/** Builds a 1-2 character uppercase monogram for rounded-square bot avatars. */
export function buildAvatarInitials(name: string): string {
  const cleaned = sanitizeDisplayLabel(name, 120)
  if (!cleaned) return 'SB'
  const words = cleaned.split(/[\s._-]+/).filter(Boolean)
  if (words.length >= 2) {
    const first = Array.from(words[0] ?? '')[0] ?? ''
    const second = Array.from(words[1] ?? '')[0] ?? ''
    return `${first}${second}`.toUpperCase() || 'SB'
  }
  const chars = Array.from(cleaned)
  return chars.slice(0, 2).join('').toUpperCase() || 'SB'
}

/**
 * Resolves the user-facing bot display name, preferring `botDisplayName` and falling back
 * to legacy `botUsername` only when `botDisplayName` is absent or blank.
 */
export function resolveBotDisplayName(config: BotIdentityConfig | null | undefined): string | null {
  if (!config) return null
  return sanitizeDisplayLabel(config.botDisplayName) ?? sanitizeDisplayLabel(config.botUsername)
}

export const IDLE_CLOSE_HOURS_OPTIONS = [0, 1, 6, 24, 72] as const
export type IdleCloseHours = (typeof IDLE_CLOSE_HOURS_OPTIONS)[number]
export const DEFAULT_IDLE_CLOSE_HOURS: IdleCloseHours = 6

const IDLE_CLOSE_HOURS_SET = new Set<number>(IDLE_CLOSE_HOURS_OPTIONS)
const IDLE_CLOSE_HOURS_STRING_PATTERN = /^(?:0|1|6|24|72)$/

export function isIdleCloseHours(value: unknown): value is IdleCloseHours {
  return typeof value === 'number' && Number.isInteger(value) && IDLE_CLOSE_HOURS_SET.has(value)
}

export function parseIdleCloseHours(value: unknown): IdleCloseHours | null {
  if (isIdleCloseHours(value)) return value
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (IDLE_CLOSE_HOURS_STRING_PATTERN.test(trimmed)) {
      return Number(trimmed) as IdleCloseHours
    }
  }
  return null
}

export function toIdleCloseHours(value: unknown): IdleCloseHours {
  return parseIdleCloseHours(value) ?? DEFAULT_IDLE_CLOSE_HOURS
}
