// Fail-open recent conversation context fetcher and XML prompt formatter for `orca-bot` mode.
// Uses Stryl compat endpoints:
// - Channel root / DM main: GET /api/conversations.history?channel=<id>&limit=15 (returns DESC)
// - Thread reply / in-thread mention: GET /api/conversations.replies?channel=<id>&ts=<ts>&limit=15 (returns [root, ...replies ASC])
import {
  BIDI_CONTROL_PATTERN,
  isRawUserId,
  isSafeId,
  parseServerUrl,
  redact,
  resolveEffectiveParentThreadTs,
  sanitizeDisplayLabel,
  sanitizeMessageTs
} from './config'
import type { FeedItem } from './protocol'

export const RECENT_CONTEXT_FETCH_LIMIT = 15
export const RECENT_CONTEXT_TIMEOUT_MS = 4_000
export const RECENT_CONTEXT_MAX_MESSAGES = 12
export const RECENT_CONTEXT_MAX_MESSAGE_CHARS = 500
export const RECENT_CONTEXT_MAX_TOTAL_CHARS = 4_000

const MAX_ATTACHMENTS_PER_MESSAGE = 10
const TRUNCATION_SUFFIX = '… [truncated]'
const CONTROL_CHAR_PATTERN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g

export type RecentContextSource = 'conversations.history' | 'conversations.replies'

export interface RecentContextTarget {
  source: RecentContextSource
  channelId: string
  threadTs: string | null
}

export interface RecentContextAttachment {
  id: string
  filename: string
  mimeType?: string
  sizeBytes?: number
}

export interface RecentContextMessage {
  ts: string
  id?: string
  userId: string
  senderName: string
  isBot: boolean
  threadTs: string | null
  text: string
  attachments?: RecentContextAttachment[]
}

export interface RecentContextData {
  source: RecentContextSource
  channelId: string
  threadTs: string | null
  messages: RecentContextMessage[]
  botUserId?: string | null
}

export interface FormattedRecentContext {
  block: string
  count: number
  hasAttachments: boolean
}

export type RecentContextFetchFn = (
  url: string,
  init: {
    method: string
    headers: Record<string, string>
    body?: string
    signal?: AbortSignal
    redirect?: 'error' | 'follow' | 'manual'
  }
) => Promise<{
  ok: boolean
  status: number
  json(): Promise<unknown>
}>

export interface FetchRecentContextOptions {
  serverUrl: string
  botToken: string | null | undefined
  botUserId?: string | null
  batchItems: readonly FeedItem[]
  replyThreadTs?: string | null
  limit?: number
  timeoutMs?: number
  signal?: AbortSignal
  fetch?: RecentContextFetchFn
  setTimeout?: (fn: () => void, ms: number) => unknown
  clearTimeout?: (handle: unknown) => void
  log?: (message: string) => void
}

function asPlainObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function isMindmapEvent(event: string): boolean {
  return event === 'mindmap.trigger' || event === 'mindmap_trigger'
}

/** True when a batch is empty or contains only mindmap trigger events. */
export function isMindmapOnlyBatch(batchItems: readonly FeedItem[]): boolean {
  return batchItems.length === 0 || batchItems.every((item) => isMindmapEvent(item.event))
}

/** Chooses `conversations.history` (channel/DM root) or `conversations.replies` (thread). */
export function resolveRecentContextTarget(
  batchItems: readonly FeedItem[],
  replyThreadTs?: string | null
): RecentContextTarget | null {
  if (isMindmapOnlyBatch(batchItems)) return null
  let primary: FeedItem | null = null
  for (let i = batchItems.length - 1; i >= 0; i -= 1) {
    const candidate = batchItems[i]
    if (candidate && !isMindmapEvent(candidate.event)) {
      primary = candidate
      break
    }
  }
  if (!primary) return null
  const channelId = typeof primary.channelId === 'string' ? primary.channelId.trim() : ''
  if (!isSafeId(channelId)) return null

  if (primary.event === 'thread_reply') {
    const threadTs = sanitizeMessageTs(primary.threadTs) ?? sanitizeMessageTs(replyThreadTs)
    if (threadTs) {
      return { source: 'conversations.replies', channelId, threadTs }
    }
    return { source: 'conversations.history', channelId, threadTs: null }
  }

  const parentThreadTs = resolveEffectiveParentThreadTs(primary)
  if (parentThreadTs) {
    return { source: 'conversations.replies', channelId, threadTs: parentThreadTs }
  }
  return { source: 'conversations.history', channelId, threadTs: null }
}

/** Builds the Stryl compat API URL for fetching recent channel or thread messages. */
export function buildRecentContextUrl(
  baseUrl: string,
  target: RecentContextTarget,
  limit = RECENT_CONTEXT_FETCH_LIMIT
): string {
  const safeBase = baseUrl.replace(/\/+$/, '')
  const rawLimit = typeof limit === 'number' && Number.isFinite(limit) ? Math.floor(limit) : RECENT_CONTEXT_FETCH_LIMIT
  const safeLimit = Math.max(1, Math.min(50, rawLimit))
  const channelParam = encodeURIComponent(target.channelId)
  if (target.source === 'conversations.replies' && target.threadTs) {
    return `${safeBase}/api/conversations.replies?channel=${channelParam}&ts=${encodeURIComponent(target.threadTs)}&limit=${safeLimit}`
  }
  return `${safeBase}/api/conversations.history?channel=${channelParam}&limit=${safeLimit}`
}

function stripLeadingZeros(digits: string): string {
  const stripped = digits.replace(/^0+/, '')
  return stripped.length > 0 ? stripped : '0'
}

function compareUnsignedDigits(a: string, b: string): number {
  const normA = stripLeadingZeros(a)
  const normB = stripLeadingZeros(b)
  if (normA.length !== normB.length) {
    return normA.length < normB.length ? -1 : 1
  }
  if (normA === normB) return 0
  return normA < normB ? -1 : 1
}

/** Compares Stryl `{unix_sec}.{micro}` timestamps without floating-point precision loss. */
export function compareMessageTs(a: string, b: string): number {
  const dotA = a.indexOf('.')
  const dotB = b.indexOf('.')
  const aSec = dotA >= 0 ? a.slice(0, dotA) : a
  const aSub = dotA >= 0 ? a.slice(dotA + 1) : '0'
  const bSec = dotB >= 0 ? b.slice(0, dotB) : b
  const bSub = dotB >= 0 ? b.slice(dotB + 1) : '0'
  const secCmp = compareUnsignedDigits(aSec || '0', bSec || '0')
  if (secCmp !== 0) return secCmp
  const subCmp = compareUnsignedDigits(aSub || '0', bSub || '0')
  if (subCmp !== 0) return subCmp
  if (a === b) return 0
  return a < b ? -1 : 1
}

function cleanMessageText(raw: string, botToken?: string | null): string {
  let cleaned = raw
    .replace(CONTROL_CHAR_PATTERN, '')
    .replace(BIDI_CONTROL_PATTERN, '')
  if (botToken && botToken.length >= 8) {
    cleaned = cleaned.split(botToken).join('[redacted]')
  }
  return cleaned.trim()
}

function parseMessageAttachments(raw: unknown): RecentContextAttachment[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: RecentContextAttachment[] = []
  for (const entry of raw.slice(0, MAX_ATTACHMENTS_PER_MESSAGE)) {
    const rec = asPlainObject(entry)
    if (!rec) continue
    const id = nonEmptyString(rec.id)
    if (!id || !isSafeId(id)) continue
    const filename = sanitizeDisplayLabel(rec.filename, 120) ?? id
    const rawMime = nonEmptyString(rec.mime_type) ?? nonEmptyString(rec.content_type)
    const mimeType = rawMime ? (sanitizeDisplayLabel(rawMime, 80) ?? undefined) : undefined
    const sizeRaw = rec.size_bytes
    const sizeBytes =
      typeof sizeRaw === 'number' && Number.isFinite(sizeRaw) && Number.isInteger(sizeRaw) && sizeRaw >= 0
        ? sizeRaw
        : undefined
    out.push({
      id,
      filename,
      ...(mimeType ? { mimeType } : {}),
      ...(sizeBytes !== undefined ? { sizeBytes } : {})
    })
  }
  return out.length > 0 ? out : undefined
}

function resolveSenderName(rec: Record<string, unknown>, userId: string): string {
  const displayName = sanitizeDisplayLabel(rec.display_name, 80)
  if (displayName && !isRawUserId(displayName)) return displayName
  const userName = sanitizeDisplayLabel(rec.user_name, 80)
  if (userName && !isRawUserId(userName)) return userName
  return displayName ?? userName ?? sanitizeDisplayLabel(userId, 64) ?? 'Unknown user'
}

/**
 * Parses `conversations.history` / `conversations.replies` JSON responses, deduplicates
 * current batch messages and duplicate `ts` values, strips control/BiDi chars, and sorts ASC.
 */
export function parseRecentContextMessages(
  payload: unknown,
  options: {
    excludeTs?: ReadonlySet<string>
    excludeMessageIds?: ReadonlySet<string>
    botUserId?: string | null
    botToken?: string | null
  } = {}
): RecentContextMessage[] {
  const root = asPlainObject(payload)
  if (!root || root.ok !== true || !Array.isArray(root.messages)) return []

  const botUserId = nonEmptyString(options.botUserId)
  const seenTs = new Set<string>()
  const out: RecentContextMessage[] = []

  for (const entry of root.messages) {
    const rec = asPlainObject(entry)
    if (!rec) continue
    if (nonEmptyString(rec.deleted_at) !== null) continue

    const ts = sanitizeMessageTs(rec.ts)
    if (!ts) continue
    const id = nonEmptyString(rec.id) ?? undefined
    if (options.excludeTs?.has(ts)) continue
    if (id && options.excludeMessageIds?.has(id)) continue
    if (seenTs.has(ts)) continue
    seenTs.add(ts)

    const userId = nonEmptyString(rec.user_id) ?? nonEmptyString(rec.user) ?? ''
    const senderName = resolveSenderName(rec, userId)
    const isBot = rec.is_bot === true || Boolean(botUserId && userId && userId === botUserId)
    const threadTs = sanitizeMessageTs(rec.thread_ts)
    const attachments = parseMessageAttachments(rec.attachments)
    const rawText = typeof rec.text === 'string' ? rec.text : ''
    const text = cleanMessageText(rawText, options.botToken)

    if (!text && !attachments?.length) continue

    out.push({
      ts,
      ...(id ? { id } : {}),
      userId,
      senderName,
      isBot,
      threadTs,
      text,
      ...(attachments ? { attachments } : {})
    })
  }

  out.sort((a, b) => compareMessageTs(a.ts, b.ts))
  return out
}

/**
 * Selects up to `maxMessages` messages in chronological order.
 * On Turn 2+ (`isExistingChat: true`), slices to messages strictly after the bot's own last reply
 * when that reply is still inside the fetched window; falls back to the latest window otherwise.
 */
export function selectRecentContextMessages(
  data: RecentContextData,
  options: {
    isExistingChat?: boolean
    maxMessages?: number
  } = {}
): RecentContextMessage[] {
  const rawMax =
    typeof options.maxMessages === 'number' && Number.isFinite(options.maxMessages)
      ? Math.floor(options.maxMessages)
      : RECENT_CONTEXT_MAX_MESSAGES
  const maxMessages = Math.max(1, Math.min(50, rawMax))

  let list = data.messages
  const botUserId = nonEmptyString(data.botUserId)
  if (options.isExistingChat === true && botUserId) {
    let lastBotIdx = -1
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (list[i]?.userId === botUserId) {
        lastBotIdx = i
        break
      }
    }
    if (lastBotIdx >= 0) {
      list = list.slice(lastBotIdx + 1)
    }
  }

  if (list.length > maxMessages) {
    if (
      data.source === 'conversations.replies' &&
      data.threadTs &&
      list[0]?.ts === data.threadTs &&
      maxMessages >= 2
    ) {
      list = [list[0], ...list.slice(-(maxMessages - 1))]
    } else {
      list = list.slice(-maxMessages)
    }
  }

  return list
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function escapeAttr(value: string, limit = 160): string {
  const cleaned = value
    .replace(CONTROL_CHAR_PATTERN, '')
    .replace(BIDI_CONTROL_PATTERN, '')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
  return escapeXml(cleaned.length > limit ? cleaned.slice(0, limit) : cleaned)
}

function capRawBody(value: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  if (value.length <= maxChars) return value
  if (maxChars <= TRUNCATION_SUFFIX.length) {
    return value.slice(0, maxChars)
  }
  return `${value.slice(0, maxChars - TRUNCATION_SUFFIX.length)}${TRUNCATION_SUFFIX}`
}

function buildMessageBody(msg: RecentContextMessage, maxMessageChars: number): string {
  const parts: string[] = []
  if (msg.text) {
    parts.push(msg.text.replace(CONTROL_CHAR_PATTERN, '').replace(BIDI_CONTROL_PATTERN, ''))
  }
  if (msg.attachments && msg.attachments.length > 0) {
    const summary = msg.attachments
      .map((att) => {
        const fields = [`id=${att.id}`, `filename=${att.filename}`]
        if (att.mimeType) fields.push(`mime_type=${att.mimeType}`)
        return fields.join(' ')
      })
      .join('; ')
    parts.push(`[Attachments: ${summary.replace(CONTROL_CHAR_PATTERN, '').replace(BIDI_CONTROL_PATTERN, '')}]`)
  }
  return capRawBody(parts.join('\n'), maxMessageChars)
}

function buildOpenTag(data: RecentContextData, count: number): string {
  const attrs = [
    `source="${escapeAttr(data.source, 64)}"`,
    `channel_id="${escapeAttr(data.channelId, 128)}"`
  ]
  if (data.threadTs) {
    attrs.push(`thread_ts="${escapeAttr(data.threadTs, 64)}"`)
  }
  attrs.push(`count="${count}"`)
  return `<stryl_recent_context ${attrs.join(' ')}>`
}

function buildMessagePrefix(msg: RecentContextMessage): string {
  const attrs = [
    `ts="${escapeAttr(msg.ts, 64)}"`,
    `sender_id="${escapeAttr(msg.userId, 128)}"`,
    `sender_name="${escapeAttr(msg.senderName, 80)}"`
  ]
  if (msg.isBot) attrs.push('is_bot="true"')
  return `<context_message ${attrs.join(' ')}>`
}

const CONTEXT_MESSAGE_CLOSE = '</context_message>'
const RECENT_CONTEXT_CLOSE = '</stryl_recent_context>'

/**
 * Formats selected recent messages into a single bounded `<stryl_recent_context>` XML block.
 * Packs from newest to oldest so the immediately preceding message is preserved first, and
 * shrinks unescaped text via binary search when needed so XML entities are never split.
 */
export function formatRecentContextBlock(
  data: RecentContextData | null | undefined,
  options: {
    isExistingChat?: boolean
    maxMessages?: number
    maxMessageChars?: number
    maxTotalChars?: number
  } = {}
): FormattedRecentContext | null {
  if (!data) return null
  const selected = selectRecentContextMessages(data, options)
  if (selected.length === 0) return null

  const maxMessageChars = Math.max(
    1,
    typeof options.maxMessageChars === 'number' && Number.isFinite(options.maxMessageChars)
      ? Math.floor(options.maxMessageChars)
      : RECENT_CONTEXT_MAX_MESSAGE_CHARS
  )
  const maxTotalChars = Math.max(
    1,
    typeof options.maxTotalChars === 'number' && Number.isFinite(options.maxTotalChars)
      ? Math.floor(options.maxTotalChars)
      : RECENT_CONTEXT_MAX_TOTAL_CHARS
  )

  const openTagMaxLen = buildOpenTag(data, selected.length).length
  const envelopeOverhead = openTagMaxLen + 1 + RECENT_CONTEXT_CLOSE.length

  const keptReversed: Array<{ line: string; hasAttachments: boolean }> = []
  let usedLinesChars = 0

  for (let i = selected.length - 1; i >= 0; i -= 1) {
    const msg = selected[i]
    if (!msg) continue
    const prefix = buildMessagePrefix(msg)
    const rawBody = buildMessageBody(msg, maxMessageChars)
    const fullLine = `${prefix}${escapeXml(rawBody)}${CONTEXT_MESSAGE_CLOSE}`

    if (envelopeOverhead + usedLinesChars + fullLine.length + 1 <= maxTotalChars) {
      keptReversed.push({
        line: fullLine,
        hasAttachments: Boolean(msg.attachments && msg.attachments.length > 0)
      })
      usedLinesChars += fullLine.length + 1
      continue
    }

    if (keptReversed.length === 0) {
      const availableLineChars = maxTotalChars - envelopeOverhead - 1
      const availableBodyChars = availableLineChars - prefix.length - CONTEXT_MESSAGE_CLOSE.length
      if (availableBodyChars > 0) {
        let lo = 0
        let hi = rawBody.length
        let best = ''
        while (lo <= hi) {
          const mid = Math.floor((lo + hi) / 2)
          const candidate = mid < rawBody.length ? capRawBody(rawBody, mid) : rawBody
          const escaped = escapeXml(candidate)
          if (escaped.length <= availableBodyChars) {
            best = escaped
            lo = mid + 1
          } else {
            hi = mid - 1
          }
        }
        if (best.length > 0) {
          keptReversed.push({
            line: `${prefix}${best}${CONTEXT_MESSAGE_CLOSE}`,
            hasAttachments: Boolean(msg.attachments && msg.attachments.length > 0)
          })
        }
      }
    }
    break
  }

  if (keptReversed.length === 0) return null

  const kept = keptReversed.reverse()
  const block = [buildOpenTag(data, kept.length), ...kept.map((entry) => entry.line), RECENT_CONTEXT_CLOSE].join('\n')
  return {
    block,
    count: kept.length,
    hasAttachments: kept.some((entry) => entry.hasAttachments)
  }
}

/**
 * Fetches recent channel or thread messages before invoking the local Orca bot.
 * Strictly fail-open: returns `null` on disabled/mindmap batches, HTTP errors, timeouts,
 * aborts, malformed JSON, or any unexpected failure without exposing `botToken`.
 */
export async function fetchRecentContext(
  options: FetchRecentContextOptions
): Promise<RecentContextData | null> {
  if (options.signal?.aborted) return null
  const target = resolveRecentContextTarget(options.batchItems, options.replyThreadTs)
  if (!target) return null

  const parsedUrl = parseServerUrl(options.serverUrl)
  if (!parsedUrl.ok) return null

  const token = typeof options.botToken === 'string' && options.botToken.trim() ? options.botToken.trim() : null
  if (!token) return null

  const fetchFn = options.fetch ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null)
  if (!fetchFn) return null

  const setTimeoutFn = options.setTimeout ?? ((fn, ms) => globalThis.setTimeout(fn, ms))
  const clearTimeoutFn =
    options.clearTimeout ?? ((h) => globalThis.clearTimeout(h as ReturnType<typeof globalThis.setTimeout>))
  const timeoutMs = Math.max(
    100,
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs)
      ? options.timeoutMs
      : RECENT_CONTEXT_TIMEOUT_MS
  )

  const url = buildRecentContextUrl(parsedUrl.baseUrl, target, options.limit)
  const controller = typeof AbortController === 'function' ? new AbortController() : null
  const onParentAbort = () => {
    controller?.abort()
  }
  if (options.signal) {
    options.signal.addEventListener('abort', onParentAbort, { once: true })
  }

  let timer: unknown = null
  let timedOut = false
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeoutFn(() => {
      timedOut = true
      controller?.abort()
      reject(new Error(`recent context fetch timed out after ${timeoutMs}ms`))
    }, timeoutMs)
  })
  timeoutPromise.catch(() => undefined)

  try {
    const response = await Promise.race([
      fetchFn(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json'
        },
        signal: controller?.signal,
        redirect: 'error'
      }),
      timeoutPromise
    ])

    if (!response.ok) {
      options.log?.(redact(`recent context fetch skipped (HTTP ${response.status})`, token))
      return null
    }

    const payload = await Promise.race([
      response.json().catch(() => null),
      timeoutPromise
    ])
    const root = asPlainObject(payload)
    if (!root || root.ok !== true) {
      const code = nonEmptyString(root?.error) ?? 'invalid_response'
      options.log?.(redact(`recent context fetch skipped (${code})`, token))
      return null
    }

    const excludeTs = new Set<string>()
    const excludeMessageIds = new Set<string>()
    for (const item of options.batchItems) {
      const ts = sanitizeMessageTs(item.ts)
      if (ts) excludeTs.add(ts)
      const messageId = nonEmptyString(item.messageId)
      if (messageId) excludeMessageIds.add(messageId)
    }

    const messages = parseRecentContextMessages(payload, {
      excludeTs,
      excludeMessageIds,
      botUserId: options.botUserId,
      botToken: token
    })
    if (messages.length === 0) return null

    return {
      source: target.source,
      channelId: target.channelId,
      threadTs: target.threadTs,
      messages,
      botUserId: options.botUserId ?? null
    }
  } catch (error) {
    if (!options.signal?.aborted) {
      const reason = timedOut
        ? `timeout after ${timeoutMs}ms`
        : error instanceof Error
          ? error.message
          : String(error ?? 'error')
      options.log?.(redact(`recent context fetch skipped (${reason})`, token))
    }
    return null
  } finally {
    if (timer !== null) clearTimeoutFn(timer)
    if (options.signal) {
      options.signal.removeEventListener('abort', onParentAbort)
    }
  }
}
