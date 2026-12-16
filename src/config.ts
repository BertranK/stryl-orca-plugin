// Pure helpers shared by the worker and the panel: server and webhook URL validation, secret
// redaction, and the auto-forward settings' value sets.

export type ServerUrlResult =
  | { ok: true; baseUrl: string; wsUrl: string; mcpUrl: string; postMessageUrl: string }
  | { ok: false; error: string }

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * Accepts `https://host[:port][/prefix]`, or `http://` only for a loopback host. Refuses other
 * schemes, credentials in the URL, query strings and fragments, so nothing secret or surprising
 * can ride along in the address the worker connects to.
 */
export function parseServerUrl(raw: unknown): ServerUrlResult {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { ok: false, error: 'Enter your Stryl server URL.' }
  }
  const text = raw.trim()
  if (text.length > 2048 || /[\s\u0000-\u001f\\]/.test(text)) {
    return { ok: false, error: 'The server URL contains characters that are not allowed.' }
  }
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return { ok: false, error: 'The server URL is not a valid URL.' }
  }
  const host = url.hostname.toLowerCase()
  if (url.protocol === 'http:') {
    if (!LOOPBACK_HOSTS.has(host)) {
      return {
        ok: false,
        error: 'Use https://. Plain http:// is only allowed for localhost, 127.0.0.1 or [::1].'
      }
    }
  } else if (url.protocol !== 'https:') {
    return { ok: false, error: 'Only https:// (or loopback http://) server URLs are allowed.' }
  }
  if (!host) return { ok: false, error: 'The server URL has no host.' }
  if (url.username || url.password) {
    return { ok: false, error: 'Do not put credentials in the server URL; save the token instead.' }
  }
  if (url.search || url.hash || text.includes('?') || text.includes('#')) {
    return { ok: false, error: 'The server URL must not have a query string or fragment.' }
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

export type WebhookUrlResult = { ok: true; url: string; host: string } | { ok: false; error: string }

/**
 * Accepts the address of an Orca bot webhook (or any receiver): `https://`, or `http://` only for
 * a loopback host. Refuses other schemes, credentials before the host, fragments, and link-local
 * or cloud metadata hosts. A query string is allowed, because many webhook URLs carry their secret
 * there; that is also why the URL is kept in `orca.secrets` and never shown or logged.
 */
export function parseWebhookUrl(raw: unknown): WebhookUrlResult {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { ok: false, error: 'Enter the webhook URL.' }
  }
  const text = raw.trim()
  if (text.length > 2048 || /[\s\u0000-\u001f\\]/.test(text)) {
    return { ok: false, error: 'The webhook URL contains characters that are not allowed.' }
  }
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return { ok: false, error: 'The webhook URL is not a valid URL.' }
  }
  const host = url.hostname.toLowerCase()
  if (url.protocol === 'http:') {
    if (!LOOPBACK_HOSTS.has(host)) {
      return {
        ok: false,
        error: 'Use https:// for the webhook. Plain http:// is only allowed for localhost, 127.0.0.1 or [::1].'
      }
    }
  } else if (url.protocol !== 'https:') {
    return { ok: false, error: 'Only https:// (or loopback http://) webhook URLs are allowed.' }
  }
  if (!host) return { ok: false, error: 'The webhook URL has no host.' }
  if (url.username || url.password) {
    return { ok: false, error: 'Do not put credentials before the host in the webhook URL.' }
  }
  if (url.hash || text.includes('#')) {
    return { ok: false, error: 'The webhook URL must not have a fragment.' }
  }
  if (isBlockedWebhookHost(host)) {
    return { ok: false, error: 'Link-local and cloud metadata addresses are not allowed as webhooks.' }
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
  out = out.replace(SECRET_QUERY, '$1[redacted]')
  // Credentials written before a host (`https://user:pass@host`).
  out = out.replace(/(\bhttps?:\/\/)[^\s/@"']+:[^\s/@"']+@/gi, '$1[redacted]@')
  return out
}

export const AUTO_FORWARD_MODES = ['off', 'webhook', 'agent'] as const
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

export function toAutoForwardMode(value: unknown): AutoForwardMode {
  return (AUTO_FORWARD_MODES as readonly unknown[]).includes(value) ? (value as AutoForwardMode) : 'off'
}

export function toAgentKind(value: unknown): AgentKind {
  return (AGENT_KINDS as readonly unknown[]).includes(value) ? (value as AgentKind) : 'claude'
}

const ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/

export function isSafeId(value: unknown): value is string {
  return typeof value === 'string' && ID_PATTERN.test(value)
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
