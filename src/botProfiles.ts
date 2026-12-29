// Multi-bot profile schema, secret key helpers, upsert identity matching, and idempotent
// lossless migration from the legacy single-bot configuration.
import { randomUUID } from 'node:crypto'
import {
  isSafeId,
  parseServerUrl,
  resolveBotDisplayName,
  sanitizeAvatarUrl,
  sanitizeBotLabel,
  sanitizeDisplayLabel,
  toAgentKind,
  toAutoForwardMode,
  type AgentSelectionKind,
  type AutoForwardMode
} from './config'
import {
  LAST_CONNECTED_IDENTITY_STORAGE_KEY,
  TOKEN_SECRET_KEY,
  WEBHOOK_SECRET_KEY,
  type LastConnectedIdentity
} from './protocol'
import {
  isConcreteScopeId,
  normalizeServerOrigin,
  sanitizeLastConnectedIdentity
} from './webhookProvisioner'

export const BOT_PROFILES_STORAGE_KEY = 'botProfiles'
export const BOT_PROFILES_SCHEMA_VERSION = 1
export const MAX_BOT_PROFILES = 25
export const DEFAULT_SERVER_URL = 'https://app.stryl.dev'

const PROFILE_ID_PATTERN = /^bot_[A-Za-z0-9_-]{4,64}$/
const TOKEN_FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/

export function botTokenSecretKey(botId: string): string {
  return `${TOKEN_SECRET_KEY}:${botId}`
}

export function webhookUrlSecretKey(botId: string): string {
  return `${WEBHOOK_SECRET_KEY}:${botId}`
}

export interface BotProfileIdentity {
  serverOrigin: string
  workspaceId: string
  botUserId: string
  tokenFingerprint?: string
  displayName?: string | null
  username?: string | null
  workspaceName?: string | null
  avatarUrl?: string | null
}

export interface PersistedBotProfile {
  id: string
  label: string
  enabled: boolean
  serverUrl: string
  autoForwardMode: AutoForwardMode
  orcaBotName: string
  orcaBotId: string | null
  reuseThreadSession: boolean
  agentWorkspaceId: string
  agentKind: AgentSelectionKind
  autoForwardChannels: string
  lastConnectedIdentity: BotProfileIdentity | null
  legacyMirror?: boolean
  createdAt: number
  updatedAt: number
}

export interface PersistedBotProfilesStore {
  version: 1
  migratedFromLegacy: boolean
  activeBotId: string | null
  bots: PersistedBotProfile[]
}

export interface ProfileStorageLike {
  get(key: string): Promise<unknown>
  set(key: string, value: never): Promise<void>
}

export interface ProfileSecretsLike {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
}

export interface MigrationDeps {
  storage: ProfileStorageLike
  secrets: ProfileSecretsLike
  settings: Record<string, unknown>
  now: number
  log?: (message: string, ...secrets: (string | null | undefined)[]) => void
  migrateBridgeSessions?: (
    botProfileId: string,
    legacyIdentity: LastConnectedIdentity | null
  ) => Promise<void>
  migrateFeedItems?: (botProfileId: string) => Promise<void>
}

export function createBotProfileId(): string {
  return `bot_${randomUUID().replace(/-/g, '').slice(0, 16)}`
}

export function buildBotUpsertKey(
  serverOrigin: unknown,
  workspaceId: unknown,
  botUserId: unknown
): string | null {
  const origin = normalizeServerOrigin(serverOrigin)
  if (!origin) return null
  if (!isConcreteScopeId(workspaceId) || !isConcreteScopeId(botUserId)) return null
  return `${origin}\0${workspaceId.trim()}\0${botUserId.trim()}`
}

export function findProfileByUpsertKey(
  profiles: readonly PersistedBotProfile[],
  identity: { serverOrigin: unknown; workspaceId: unknown; botUserId: unknown }
): PersistedBotProfile | null {
  const targetKey = buildBotUpsertKey(
    identity.serverOrigin,
    identity.workspaceId,
    identity.botUserId
  )
  if (!targetKey) return null
  for (const profile of profiles) {
    const id = profile.lastConnectedIdentity
    if (!id) continue
    if (buildBotUpsertKey(id.serverOrigin, id.workspaceId, id.botUserId) === targetKey) {
      return profile
    }
  }
  return null
}

function asPlainObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

export function sanitizeBotProfileIdentity(raw: unknown): BotProfileIdentity | null {
  const obj = asPlainObject(raw)
  if (!obj) return null
  const serverOrigin = normalizeServerOrigin(obj.serverOrigin)
  if (!serverOrigin) return null
  if (!isConcreteScopeId(obj.workspaceId) || !isConcreteScopeId(obj.botUserId)) return null
  const tokenFingerprint =
    typeof obj.tokenFingerprint === 'string' && TOKEN_FINGERPRINT_PATTERN.test(obj.tokenFingerprint.trim())
      ? obj.tokenFingerprint.trim()
      : undefined
  return {
    serverOrigin,
    workspaceId: obj.workspaceId.trim(),
    botUserId: obj.botUserId.trim(),
    ...(tokenFingerprint ? { tokenFingerprint } : {}),
    displayName: sanitizeDisplayLabel(obj.displayName),
    username: sanitizeDisplayLabel(obj.username),
    workspaceName: sanitizeDisplayLabel(obj.workspaceName),
    avatarUrl: sanitizeAvatarUrl(obj.avatarUrl)
  }
}

function sanitizeServerUrlField(raw: unknown): string {
  if (typeof raw !== 'string') return DEFAULT_SERVER_URL
  const trimmed = raw.trim()
  if (!trimmed) return DEFAULT_SERVER_URL
  const parsed = parseServerUrl(trimmed)
  return parsed.ok ? parsed.baseUrl : trimmed
}

export function sanitizeBotProfile(raw: unknown, now: number): PersistedBotProfile | null {
  const obj = asPlainObject(raw)
  if (!obj) return null
  const id = typeof obj.id === 'string' ? obj.id.trim() : ''
  if (!PROFILE_ID_PATTERN.test(id)) return null
  const createdAt =
    typeof obj.createdAt === 'number' && Number.isFinite(obj.createdAt) && obj.createdAt > 0
      ? obj.createdAt
      : now
  const updatedAt =
    typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) && obj.updatedAt > 0
      ? obj.updatedAt
      : createdAt
  const orcaBotId = typeof obj.orcaBotId === 'string' && isSafeId(obj.orcaBotId.trim())
    ? obj.orcaBotId.trim()
    : null
  return {
    id,
    label: sanitizeBotLabel(obj.label),
    enabled: obj.enabled !== false,
    serverUrl: sanitizeServerUrlField(obj.serverUrl),
    autoForwardMode: toAutoForwardMode(obj.autoForwardMode),
    orcaBotName: typeof obj.orcaBotName === 'string' ? obj.orcaBotName.trim() : '',
    orcaBotId,
    reuseThreadSession: obj.reuseThreadSession !== false,
    agentWorkspaceId: typeof obj.agentWorkspaceId === 'string' ? obj.agentWorkspaceId.trim() : '',
    agentKind: toAgentKind(obj.agentKind),
    autoForwardChannels: typeof obj.autoForwardChannels === 'string' ? obj.autoForwardChannels : '',
    lastConnectedIdentity: sanitizeBotProfileIdentity(obj.lastConnectedIdentity),
    ...(obj.legacyMirror === true ? { legacyMirror: true } : {}),
    createdAt,
    updatedAt
  }
}

export function sanitizeBotProfilesStore(raw: unknown, now: number): PersistedBotProfilesStore | null {
  const obj = asPlainObject(raw)
  if (!obj || obj.version !== BOT_PROFILES_SCHEMA_VERSION || !Array.isArray(obj.bots)) {
    return null
  }
  const seenIds = new Set<string>()
  const bots: PersistedBotProfile[] = []
  for (const rawBot of obj.bots.slice(0, MAX_BOT_PROFILES)) {
    const profile = sanitizeBotProfile(rawBot, now)
    if (!profile || seenIds.has(profile.id)) continue
    seenIds.add(profile.id)
    bots.push(profile)
  }
  const rawActive = typeof obj.activeBotId === 'string' ? obj.activeBotId.trim() : null
  const activeBotId = rawActive && seenIds.has(rawActive) ? rawActive : (bots[0]?.id ?? null)
  return {
    version: BOT_PROFILES_SCHEMA_VERSION,
    migratedFromLegacy: obj.migratedFromLegacy !== false,
    activeBotId,
    bots
  }
}

export function resolveProfileDisplayName(
  profile: Pick<PersistedBotProfile, 'label' | 'serverUrl' | 'lastConnectedIdentity'>,
  fallback: string
): string {
  const label = sanitizeBotLabel(profile.label)
  if (label) return label
  const identityName = resolveBotDisplayName({
    botDisplayName: profile.lastConnectedIdentity?.displayName,
    botUsername: profile.lastConnectedIdentity?.username
  })
  if (identityName) return identityName
  const parsed = parseServerUrl(profile.serverUrl)
  if (parsed.ok) {
    try {
      const host = new URL(parsed.baseUrl).hostname
      if (host) return host
    } catch {
      // fall through
    }
  }
  return fallback
}

async function copySecretVerified(
  secrets: ProfileSecretsLike,
  targetKey: string,
  value: string,
  label: string,
  log?: (message: string, ...secrets: (string | null | undefined)[]) => void
): Promise<boolean> {
  try {
    await secrets.set(targetKey, value)
    const verified = await secrets.get(targetKey)
    if (verified === value) return true
    log?.(`secret migration read-back mismatch for ${label}; keeping legacy fallback`, value)
    return false
  } catch (error) {
    log?.(`secret migration failed for ${label}: ${(error as Error).message}; keeping legacy fallback`, value)
    return false
  }
}

async function readTrimmedSecret(secrets: ProfileSecretsLike, key: string): Promise<string | null> {
  const raw = await secrets.get(key).catch(() => null)
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null
}

/**
 * Losslessly and idempotently migrates the legacy single-bot configuration into `botProfiles`.
 * Copies secrets to profile-namespaced keys with read-back verification while preserving legacy
 * keys via `legacyMirror: true` so a mid-flight failure never drops a saved token or webhook URL.
 */
export async function migrateLegacySingleBot(deps: MigrationDeps): Promise<PersistedBotProfilesStore> {
  const existingRaw = await deps.storage.get(BOT_PROFILES_STORAGE_KEY).catch(() => null)
  const existing = sanitizeBotProfilesStore(existingRaw, deps.now)
  if (existing) {
    const mirror = existing.bots.find((bot) => bot.legacyMirror === true)
    if (mirror) {
      const [profileToken, legacyToken] = await Promise.all([
        readTrimmedSecret(deps.secrets, botTokenSecretKey(mirror.id)),
        readTrimmedSecret(deps.secrets, TOKEN_SECRET_KEY)
      ])
      if (!profileToken && legacyToken) {
        await copySecretVerified(deps.secrets, botTokenSecretKey(mirror.id), legacyToken, 'botToken', deps.log)
      }
      const [profileWebhook, legacyWebhook] = await Promise.all([
        readTrimmedSecret(deps.secrets, webhookUrlSecretKey(mirror.id)),
        readTrimmedSecret(deps.secrets, WEBHOOK_SECRET_KEY)
      ])
      if (!profileWebhook && legacyWebhook) {
        await copySecretVerified(deps.secrets, webhookUrlSecretKey(mirror.id), legacyWebhook, 'webhookUrl', deps.log)
      }
    }
    return existing
  }

  const [legacyToken, legacyWebhook, rawIdentity] = await Promise.all([
    readTrimmedSecret(deps.secrets, TOKEN_SECRET_KEY),
    readTrimmedSecret(deps.secrets, WEBHOOK_SECRET_KEY),
    deps.storage.get(LAST_CONNECTED_IDENTITY_STORAGE_KEY).catch(() => null)
  ])
  const legacyIdentity = sanitizeLastConnectedIdentity(rawIdentity)

  if (legacyToken === null && legacyIdentity === null) {
    const emptyStore: PersistedBotProfilesStore = {
      version: BOT_PROFILES_SCHEMA_VERSION,
      migratedFromLegacy: true,
      activeBotId: null,
      bots: []
    }
    await deps.storage.set(BOT_PROFILES_STORAGE_KEY, emptyStore as never)
    return emptyStore
  }

  const id = createBotProfileId()
  if (legacyToken) {
    await copySecretVerified(deps.secrets, botTokenSecretKey(id), legacyToken, 'botToken', deps.log)
  }
  if (legacyWebhook) {
    await copySecretVerified(deps.secrets, webhookUrlSecretKey(id), legacyWebhook, 'webhookUrl', deps.log)
  }

  const settings = deps.settings
  const serverUrl = sanitizeServerUrlField(settings.serverUrl)
  const migratedProfile: PersistedBotProfile = {
    id,
    label: '',
    enabled: true,
    serverUrl,
    autoForwardMode: toAutoForwardMode(settings.autoForwardMode),
    orcaBotName: typeof settings.orcaBotName === 'string' ? settings.orcaBotName.trim() : '',
    orcaBotId: null,
    reuseThreadSession: true,
    agentWorkspaceId: typeof settings.agentWorkspaceId === 'string' ? settings.agentWorkspaceId.trim() : '',
    agentKind: toAgentKind(settings.agentKind),
    autoForwardChannels: typeof settings.autoForwardChannels === 'string' ? settings.autoForwardChannels : '',
    lastConnectedIdentity: legacyIdentity
      ? {
          serverOrigin: legacyIdentity.serverOrigin,
          workspaceId: legacyIdentity.workspaceId,
          botUserId: legacyIdentity.botUserId,
          tokenFingerprint: legacyIdentity.tokenFingerprint,
          displayName: null,
          username: null,
          workspaceName: null,
          avatarUrl: null
        }
      : null,
    legacyMirror: true,
    createdAt: deps.now,
    updatedAt: deps.now
  }

  await deps.migrateBridgeSessions?.(id, legacyIdentity)
  await deps.migrateFeedItems?.(id)

  const store: PersistedBotProfilesStore = {
    version: BOT_PROFILES_SCHEMA_VERSION,
    migratedFromLegacy: true,
    activeBotId: id,
    bots: [migratedProfile]
  }
  await deps.storage.set(BOT_PROFILES_STORAGE_KEY, store as never)
  return store
}
