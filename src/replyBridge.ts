// Local loopback HTTP bridge issuing one-time tokens bound to a single Stryl channel/thread.
// Lets any launched Orca agent reply without exposing the bot token or relying solely on MCP.
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { MAX_REPLY_LENGTH, type ReplyResult } from './protocol'

export const REPLY_BRIDGE_HOST = '127.0.0.1'
export const REPLY_BRIDGE_TTL_MS = 5 * 60 * 1000
export const REPLY_BRIDGE_MAX_PENDING = 64
export const REPLY_BRIDGE_MAX_BODY_BYTES = 16 * 1024
export const REPLY_BRIDGE_TOKEN_BYTES = 24

interface TokenEntry {
  channelId: string
  threadTs: string | null
  eventId?: string
  botProfileId?: string
  expiresAt: number
}

export interface ReplyBridgeGrant {
  url: string
  token: string
  expiresAt: number
}

export interface ReplyBridgeDeliverInput {
  channelId: string
  threadTs: string | null
  text: string
  eventId?: string
  botProfileId?: string
}

export interface ReplyBridgeOptions {
  deliver(input: ReplyBridgeDeliverInput): Promise<ReplyResult>
  onReplied?(eventId: string, botProfileId?: string): void
  now?: () => number
  ttlMs?: number
  maxPending?: number
  maxBodyBytes?: number
}

const TOKEN_HEX_PATTERN = /^[0-9a-f]{48}$/

function sendJson(res: ServerResponse, status: number, body: Record<string, unknown>, extraHeaders?: Record<string, string>): void {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v)
  }
  res.end(JSON.stringify(body))
}

function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; status: number; error: string }
> {
  const lengthHeader = req.headers['content-length']
  const rawLength = Array.isArray(lengthHeader) ? lengthHeader[0] : lengthHeader
  if (rawLength !== undefined) {
    const parsedLength = Number(rawLength)
    if (!Number.isFinite(parsedLength) || parsedLength < 0) {
      return Promise.resolve({ ok: false, status: 400, error: 'invalid_content_length' })
    }
    if (parsedLength > maxBytes) {
      return Promise.resolve({ ok: false, status: 413, error: 'payload_too_large' })
    }
  }

  return new Promise((resolve) => {
    const chunks: Uint8Array[] = []
    let total = 0
    let done = false

    const finish = (result: { ok: true; data: Record<string, unknown> } | { ok: false; status: number; error: string }) => {
      if (done) return
      done = true
      resolve(result)
    }

    req.on('data', (chunk) => {
      if (done) return
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      total += buf.byteLength
      if (total > maxBytes) {
        finish({ ok: false, status: 413, error: 'payload_too_large' })
        return
      }
      chunks.push(buf)
    })

    req.on('end', () => {
      if (done) return
      const raw = Buffer.concat(chunks).toString('utf8')
      try {
        const parsed = JSON.parse(raw)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          finish({ ok: false, status: 400, error: 'invalid_json' })
          return
        }
        finish({ ok: true, data: parsed as Record<string, unknown> })
      } catch {
        finish({ ok: false, status: 400, error: 'invalid_json' })
      }
    })

    req.on('error', () => {
      finish({ ok: false, status: 400, error: 'request_aborted' })
    })
  })
}

/**
 * Lazy-started loopback HTTP server (`127.0.0.1:0`) that issues one-time Bearer tokens
 * strictly pinned to a single `{ channelId, threadTs }`.
 */
export class ReplyBridge {
  private readonly deliver: ReplyBridgeOptions['deliver']
  private readonly onReplied?: (eventId: string, botProfileId?: string) => void
  private readonly now: () => number
  private readonly ttlMs: number
  private readonly maxPending: number
  private readonly maxBodyBytes: number
  private readonly tokens = new Map<string, TokenEntry>()
  private server: Server | null = null
  private port: number | null = null
  private starting: Promise<number> | null = null
  private closed = false

  constructor(options: ReplyBridgeOptions) {
    this.deliver = options.deliver
    this.onReplied = options.onReplied
    this.now = options.now ?? (() => Date.now())
    this.ttlMs = options.ttlMs ?? REPLY_BRIDGE_TTL_MS
    this.maxPending = options.maxPending ?? REPLY_BRIDGE_MAX_PENDING
    this.maxBodyBytes = options.maxBodyBytes ?? REPLY_BRIDGE_MAX_BODY_BYTES
  }

  get pendingCount(): number {
    this.pruneExpired(this.now())
    return this.tokens.size
  }

  private pruneExpired(now: number): void {
    for (const [key, entry] of this.tokens) {
      if (entry.expiresAt <= now) {
        this.tokens.delete(key)
      }
    }
  }

  private async ensureStarted(): Promise<number> {
    if (this.closed) {
      throw new Error('ReplyBridge is closed.')
    }
    if (this.port !== null) return this.port
    if (this.starting) return this.starting

    this.starting = new Promise<number>((resolve, reject) => {
      const server = createServer((req, res) => {
        void this.handleRequest(req, res)
      })
      const onStartupError = (err: Error) => {
        this.server = null
        this.port = null
        this.starting = null
        reject(err)
      }
      server.once('error', onStartupError)
      server.listen(0, REPLY_BRIDGE_HOST, () => {
        server.removeListener('error', onStartupError)
        // Runtime errors after startup should not crash the worker process.
        server.on('error', () => undefined)
        server.unref?.()
        const addr = server.address()
        if (!addr || typeof addr === 'string' || !addr.port) {
          server.close()
          this.starting = null
          reject(new Error('Failed to bind ReplyBridge port.'))
          return
        }
        this.server = server
        this.port = addr.port
        this.starting = null
        resolve(addr.port)
      })
    })
    return this.starting
  }

  async issueGrant(target: {
    channelId: string
    threadTs: string | null
    eventId?: string
    botProfileId?: string
  }): Promise<ReplyBridgeGrant> {
    const port = await this.ensureStarted()
    if (this.closed) {
      throw new Error('ReplyBridge is closed.')
    }
    const now = this.now()
    this.pruneExpired(now)
    while (this.tokens.size >= this.maxPending) {
      const oldest = this.tokens.keys().next().value
      if (oldest === undefined) break
      this.tokens.delete(oldest)
    }
    const token = randomBytes(REPLY_BRIDGE_TOKEN_BYTES).toString('hex')
    const expiresAt = now + this.ttlMs
    this.tokens.set(token, {
      channelId: target.channelId,
      threadTs: target.threadTs,
      eventId: target.eventId,
      botProfileId: target.botProfileId,
      expiresAt
    })
    return {
      url: `http://${REPLY_BRIDGE_HOST}:${port}/reply`,
      token,
      expiresAt
    }
  }

  revoke(token: string): void {
    this.tokens.delete(token)
  }

  private consumeToken(authHeader: string | string[] | undefined): TokenEntry | null {
    const raw = Array.isArray(authHeader) ? authHeader[0] : authHeader
    if (typeof raw !== 'string') return null
    const match = /^Bearer\s+([0-9a-f]{48})$/i.exec(raw.trim())
    if (!match) return null
    const candidate = match[1].toLowerCase()
    if (!TOKEN_HEX_PATTERN.test(candidate)) return null

    const candidateBuf = Buffer.from(candidate, 'utf8')
    const now = this.now()
    let matchedKey: string | null = null
    for (const key of this.tokens.keys()) {
      const keyBuf = Buffer.from(key, 'utf8')
      if (keyBuf.byteLength === candidateBuf.byteLength && timingSafeEqual(keyBuf, candidateBuf)) {
        matchedKey = key
      }
    }
    if (!matchedKey) return null
    const entry = this.tokens.get(matchedKey)
    // Consume immediately before awaiting I/O so concurrent requests cannot reuse a token.
    this.tokens.delete(matchedKey)
    if (!entry || entry.expiresAt <= now) return null
    return entry
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const reqPath = (req.url ?? '').split('?')[0]
    if (reqPath !== '/reply') {
      sendJson(res, 404, { ok: false, error: 'not_found' })
      return
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method_not_allowed' }, { Allow: 'POST' })
      return
    }

    const entry = this.consumeToken(req.headers.authorization)
    if (!entry) {
      sendJson(res, 401, { ok: false, error: 'unauthorized' })
      return
    }

    const parsed = await readJsonBody(req, this.maxBodyBytes)
    if (!parsed.ok) {
      sendJson(
        res,
        parsed.status,
        { ok: false, error: parsed.error },
        parsed.status === 413 ? { Connection: 'close' } : undefined
      )
      return
    }

    const rawText = parsed.data.text
    const text = typeof rawText === 'string' ? rawText.trim() : ''
    if (!text) {
      sendJson(res, 400, { ok: false, error: 'invalid_text' })
      return
    }
    if (text.length > MAX_REPLY_LENGTH) {
      sendJson(res, 400, { ok: false, error: 'text_too_long' })
      return
    }

    try {
      // Ignore any channel/thread fields in the request body; deliver only to the bound target.
      const result = await this.deliver({
        channelId: entry.channelId,
        threadTs: entry.threadTs,
        text,
        eventId: entry.eventId,
        ...(entry.botProfileId !== undefined ? { botProfileId: entry.botProfileId } : {})
      })
      if (!result.ok) {
        sendJson(res, 502, { ok: false, error: result.error ?? 'delivery_failed' })
        return
      }
      if (entry.eventId) {
        this.onReplied?.(entry.eventId, entry.botProfileId)
      }
      sendJson(res, 200, { ok: true, ...(result.ts ? { ts: result.ts } : {}) })
    } catch {
      sendJson(res, 502, { ok: false, error: 'delivery_failed' })
    }
  }

  async close(): Promise<void> {
    this.closed = true
    this.tokens.clear()
    if (this.starting) {
      await this.starting.catch(() => undefined)
    }
    const server = this.server
    this.server = null
    this.port = null
    if (!server) return
    await new Promise<void>((resolve) => {
      server.closeAllConnections?.()
      server.close(() => resolve())
    })
  }
}
