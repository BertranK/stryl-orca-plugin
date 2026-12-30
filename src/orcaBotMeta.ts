// Reads local Orca `<workspace>/bot.json` metadata (bot name, default agent, and avatar)
// safely on the trusted-worker host without ever bundling third-party mascot assets.
import { lstat, readdir, readFile, type StatsLike } from 'node:fs/promises'
import { homedir } from 'node:os'
import * as path from 'node:path'
import { FALLBACK_AGENT_KIND, isAgentKind, type AgentKind } from './config'
import {
  AVATAR_DATA_URL_MAX_LENGTH,
  AVATAR_MAX_BYTES,
  fetchRemoteAvatarDataUrl,
  isPngBytes,
  isWebpBytes,
  type AvatarHostLookup,
  type AvatarTransport
} from './remoteAvatar'
import {
  DEFAULT_BOT_AVATAR_COLOR,
  composeMascotAvatarPngDataUrl,
  isDarkBotAvatarColor,
  normalizeBotAvatarColor,
  normalizeBotAvatarOutfit,
  resolveMascotOutfitAssets
} from './mascotAvatarComposer'

export {
  AVATAR_DATA_URL_MAX_LENGTH,
  AVATAR_MAX_BYTES,
  isGifBytes,
  isJpegBytes,
  isPngBytes,
  isWebpBytes,
  sniffAvatarMime
} from './remoteAvatar'

export const DEFAULT_ORCA_BOT_NAME = 'Orca Bot'
export const BOT_JSON_MAX_BYTES = 64 * 1024
const MAX_LOCAL_BOT_SCAN_ENTRIES = 200

const MASCOT_ID_PATTERN = /^[A-Z][0-9]$/

export interface LocalOrcaBotMeta {
  name: string
  agent: AgentKind | null
  avatarDataUrl: string | null
  source: 'bot.json' | 'fallback'
}

export interface WorkspaceContextLike {
  workspaceId?: string
  defaultAgent?: unknown
}

export interface WorkspaceListEntryLike {
  id: string
  path?: string
  hostId?: string | null
  defaultAgent?: unknown
}

export interface BotMetaHostLike {
  call(method: 'workspace.readContext', params?: Record<string, never>): Promise<unknown>
  call(method: 'workspace.list', params?: { includeStatus?: boolean }): Promise<unknown>
}

export interface BotMetaFsOps {
  lstat(targetPath: string): Promise<StatsLike>
  readFile(targetPath: string): Promise<Buffer>
  readdir(targetPath: string): Promise<string[]>
}

const defaultFsOps: BotMetaFsOps = {
  lstat: (targetPath) => lstat(targetPath),
  readFile: (targetPath) => readFile(targetPath),
  readdir: (targetPath) => readdir(targetPath)
}

/**
 * Removes control characters, trims whitespace, and truncates to at most 64 Unicode code points
 * to match Stage 1 `suggested_bot_name` validation. Falls back to `Orca Bot` when empty.
 */
export function sanitizeBotName(raw: unknown): string {
  if (typeof raw !== 'string') return DEFAULT_ORCA_BOT_NAME
  const cleaned = raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim()
  if (!cleaned) return DEFAULT_ORCA_BOT_NAME
  const bounded = Array.from(cleaned).slice(0, 64).join('').trim()
  return bounded || DEFAULT_ORCA_BOT_NAME
}

function isLocalHostId(hostId: unknown): boolean {
  return hostId === null || hostId === 'local'
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

async function readRegularFileLimited(
  filePath: string,
  maxBytes: number,
  fsOps: BotMetaFsOps
): Promise<Buffer | null> {
  try {
    const stats = await fsOps.lstat(filePath)
    if (stats.isSymbolicLink() || !stats.isFile() || stats.size < 0 || stats.size > maxBytes) {
      return null
    }
    const buf = await fsOps.readFile(filePath)
    if (buf.byteLength > maxBytes) return null
    return buf
  } catch {
    return null
  }
}

async function readLocalBotJson(
  wsPath: string,
  fsOps: BotMetaFsOps
): Promise<Record<string, unknown> | null> {
  const buf = await readRegularFileLimited(path.join(wsPath, 'bot.json'), BOT_JSON_MAX_BYTES, fsOps)
  if (!buf) return null
  try {
    const parsed = JSON.parse(buf.toString('utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

async function resolveAvatarDataUrl(
  avatarValue: unknown,
  avatarColorValue: unknown,
  avatarOutfitValue: unknown,
  wsPath: string,
  pluginHostScriptPath: string | undefined,
  fsOps: BotMetaFsOps,
  transport: AvatarTransport | undefined,
  lookupHost: AvatarHostLookup | undefined
): Promise<string | null> {
  if (typeof avatarValue !== 'string') return null
  const trimmed = avatarValue.trim()
  if (!trimmed) return null

  if (/^https?:\/\//i.test(trimmed)) {
    return fetchRemoteAvatarDataUrl(trimmed, { transport, lookupHost })
  }

  if (trimmed.startsWith('upload:')) {
    const buf = await readRegularFileLimited(path.join(wsPath, 'avatar.png'), AVATAR_MAX_BYTES, fsOps)
    if (!buf || !isPngBytes(buf)) return null
    const dataUrl = `data:image/png;base64,${buf.toString('base64')}`
    return dataUrl.length <= AVATAR_DATA_URL_MAX_LENGTH ? dataUrl : null
  }

  if (trimmed.startsWith('mascot:')) {
    const id = trimmed.slice('mascot:'.length)
    if (!MASCOT_ID_PATTERN.test(id)) return null
    const scriptPath =
      isNonEmptyString(pluginHostScriptPath)
        ? pluginHostScriptPath
        : typeof process !== 'undefined' && Array.isArray(process.argv) && isNonEmptyString(process.argv[1])
          ? process.argv[1]
          : null
    if (!scriptPath) return null
    const assetsDir = path.resolve(path.dirname(scriptPath), '../renderer/assets')
    let entries: string[]
    try {
      entries = await fsOps.readdir(assetsDir)
    } catch {
      return null
    }
    const filePattern = new RegExp(`^${id}-[A-Za-z0-9_-]+\\.webp$`)
    const candidates = entries
      .filter((name) => filePattern.test(name) && !name.includes('-rim-') && !name.includes('-cut-'))
      .sort()
    for (const fileName of candidates) {
      const buf = await readRegularFileLimited(path.join(assetsDir, fileName), AVATAR_MAX_BYTES, fsOps)
      if (!buf || !isWebpBytes(buf)) continue
      const color = normalizeBotAvatarColor(avatarColorValue)
      const outfit = normalizeBotAvatarOutfit(avatarOutfitValue)
      const outfitAssets = outfit
        ? await resolveMascotOutfitAssets({
            assetsDir,
            entries,
            mascotId: id,
            outfit,
            readFileLimited: (filePath, maxBytes) => readRegularFileLimited(filePath, maxBytes, fsOps)
          })
        : null
      if (outfitAssets !== null || color !== null) {
        let rimWebp: Buffer | null = null
        if (isDarkBotAvatarColor(color ?? DEFAULT_BOT_AVATAR_COLOR)) {
          const rimPattern = new RegExp(`^${id}-rim-[A-Za-z0-9_-]+\\.webp$`)
          const rimFile = entries.filter((name) => rimPattern.test(name)).sort()[0]
          if (rimFile) {
            const rimBuf = await readRegularFileLimited(
              path.join(assetsDir, rimFile),
              AVATAR_MAX_BYTES,
              fsOps
            )
            if (rimBuf && isWebpBytes(rimBuf)) rimWebp = rimBuf
          }
        }
        const composed = composeMascotAvatarPngDataUrl({
          baseWebp: buf,
          rimWebp,
          avatarColor: color,
          outfitAssets,
          maxBytes: AVATAR_MAX_BYTES,
          maxDataUrlLength: AVATAR_DATA_URL_MAX_LENGTH
        })
        if (composed) return composed
      }
      const dataUrl = `data:image/webp;base64,${buf.toString('base64')}`
      if (dataUrl.length <= AVATAR_DATA_URL_MAX_LENGTH) return dataUrl
    }
    return null
  }

  return null
}

async function listWorkspacesSafe(host: BotMetaHostLike): Promise<WorkspaceListEntryLike[]> {
  try {
    const res = (await host.call('workspace.list')) as { workspaces?: unknown } | null
    if (!res || !Array.isArray(res.workspaces)) return []
    return res.workspaces.filter(
      (ws): ws is WorkspaceListEntryLike => Boolean(ws && typeof ws === 'object' && typeof (ws as { id?: unknown }).id === 'string')
    )
  } catch {
    return []
  }
}

async function readContextSafe(host: BotMetaHostLike): Promise<WorkspaceContextLike | null> {
  try {
    const ctx = await host.call('workspace.readContext', {})
    if (!ctx || typeof ctx !== 'object') return null
    return ctx as WorkspaceContextLike
  } catch {
    return null
  }
}

export interface ResolveLocalOrcaBotMetaOptions {
  host: BotMetaHostLike
  preferredWorkspaceId?: string | null
  preferredOrcaBotName?: string | null
  preferredOrcaBotId?: string | null
  localBotsDir?: string | null
  pluginHostScriptPath?: string
  fsOps?: BotMetaFsOps
  /** Tests swap the network and DNS used for an external `https://` avatar. */
  avatarTransport?: AvatarTransport
  lookupHost?: AvatarHostLookup
}

function defaultLocalBotsDir(): string | null {
  try {
    const home = homedir()
    return isNonEmptyString(home) ? path.join(home, '.orca', 'bots') : null
  } catch {
    return null
  }
}

function isRealDirectory(stats: StatsLike): boolean {
  if (stats.isSymbolicLink()) return false
  return typeof stats.isDirectory === 'function' ? stats.isDirectory() : !stats.isFile()
}

function normalizeDirKey(targetPath: string): string {
  return path.resolve(targetPath).replace(/[\\/]+$/, '').toLowerCase()
}

async function resolveSelectedOrcaBotMeta(
  options: ResolveLocalOrcaBotMetaOptions,
  fsOps: BotMetaFsOps
): Promise<LocalOrcaBotMeta> {
  const targetId = isNonEmptyString(options.preferredOrcaBotId)
    ? options.preferredOrcaBotId.trim()
    : null
  const targetName = isNonEmptyString(options.preferredOrcaBotName)
    ? options.preferredOrcaBotName.trim()
    : null
  const targetNameLower = targetName ? sanitizeBotName(targetName).toLowerCase() : null
  const seenDirs = new Set<string>()
  let idWinner: { dir: string; parsed: Record<string, unknown> } | null = null
  let nameCandidate: { dir: string; parsed: Record<string, unknown> } | null = null

  const workspaces = await listWorkspacesSafe(options.host)
  for (const ws of workspaces.slice(0, MAX_LOCAL_BOT_SCAN_ENTRIES)) {
    if (!isLocalHostId(ws.hostId) || !isNonEmptyString(ws.path)) continue
    const dirKey = normalizeDirKey(ws.path)
    if (seenDirs.has(dirKey)) continue
    seenDirs.add(dirKey)
    const parsed = await readLocalBotJson(ws.path, fsOps)
    if (!parsed) continue
    const parsedId = typeof parsed.id === 'string' && parsed.id.trim() ? parsed.id.trim() : null
    if (targetId !== null && (ws.id === targetId || parsedId === targetId)) {
      idWinner = { dir: ws.path, parsed }
      break
    }
    if (
      !nameCandidate &&
      targetNameLower !== null &&
      sanitizeBotName(parsed.name).toLowerCase() === targetNameLower
    ) {
      nameCandidate = { dir: ws.path, parsed }
    }
  }

  if (!idWinner && (targetId !== null || !nameCandidate)) {
    const botsRoot =
      options.localBotsDir !== undefined ? options.localBotsDir : defaultLocalBotsDir()
    if (isNonEmptyString(botsRoot)) {
      try {
        const rootStats = await fsOps.lstat(botsRoot)
        if (isRealDirectory(rootStats)) {
          const entries = (await fsOps.readdir(botsRoot)).sort().slice(0, MAX_LOCAL_BOT_SCAN_ENTRIES)
          for (const entry of entries) {
            if (!entry || entry === '.' || entry === '..' || entry.includes('/') || entry.includes('\\')) {
              continue
            }
            const childDir = path.join(botsRoot, entry)
            const dirKey = normalizeDirKey(childDir)
            if (seenDirs.has(dirKey)) continue
            seenDirs.add(dirKey)
            let childStats: StatsLike
            try {
              childStats = await fsOps.lstat(childDir)
            } catch {
              continue
            }
            if (!isRealDirectory(childStats)) continue
            const parsed = await readLocalBotJson(childDir, fsOps)
            if (!parsed) continue
            const parsedId = typeof parsed.id === 'string' && parsed.id.trim() ? parsed.id.trim() : null
            if (targetId !== null && parsedId === targetId) {
              idWinner = { dir: childDir, parsed }
              break
            }
            if (
              !nameCandidate &&
              targetNameLower !== null &&
              sanitizeBotName(parsed.name).toLowerCase() === targetNameLower
            ) {
              nameCandidate = { dir: childDir, parsed }
            }
          }
        }
      } catch {
        // Ignore missing or unreadable local bots directory.
      }
    }
  }

  const winner = idWinner ?? nameCandidate
  if (!winner) {
    return {
      name: sanitizeBotName(targetName),
      agent: null,
      avatarDataUrl: null,
      source: 'fallback'
    }
  }

  const avatarDataUrl = await resolveAvatarDataUrl(
    winner.parsed.avatar,
    winner.parsed.avatarColor,
    winner.parsed.avatarOutfit,
    winner.dir,
    options.pluginHostScriptPath,
    fsOps,
    options.avatarTransport,
    options.lookupHost
  )

  return {
    name: sanitizeBotName(targetName ?? winner.parsed.name),
    agent: isAgentKind(winner.parsed.agent) ? winner.parsed.agent : null,
    avatarDataUrl,
    source: 'bot.json'
  }
}

/**
 * Resolves bot display name, default agent kind, and raster avatar data URL from the selected
 * local Orca bot or the local workspace's `bot.json` file. Never reads across non-local
 * (`ssh:`, `runtime:`, etc.) paths or symlinks, and always returns safe fallbacks when unavailable.
 */
export async function resolveLocalOrcaBotMeta(
  options: ResolveLocalOrcaBotMetaOptions
): Promise<LocalOrcaBotMeta> {
  const fsOps = options.fsOps ?? defaultFsOps
  if (isNonEmptyString(options.preferredOrcaBotName) || isNonEmptyString(options.preferredOrcaBotId)) {
    return resolveSelectedOrcaBotMeta(options, fsOps)
  }

  const fallback: LocalOrcaBotMeta = {
    name: DEFAULT_ORCA_BOT_NAME,
    agent: null,
    avatarDataUrl: null,
    source: 'fallback'
  }

  let workspaceId = isNonEmptyString(options.preferredWorkspaceId)
    ? options.preferredWorkspaceId.trim()
    : null
  if (!workspaceId) {
    const context = await readContextSafe(options.host)
    if (isNonEmptyString(context?.workspaceId)) {
      workspaceId = context.workspaceId.trim()
    }
  }
  if (!workspaceId) return fallback

  const workspaces = await listWorkspacesSafe(options.host)
  const entry = workspaces.find((ws) => ws.id === workspaceId)
  if (!entry || !isLocalHostId(entry.hostId) || !isNonEmptyString(entry.path)) {
    return fallback
  }

  const parsed = await readLocalBotJson(entry.path, fsOps)
  if (!parsed) return fallback

  const avatarDataUrl = await resolveAvatarDataUrl(
    parsed.avatar,
    parsed.avatarColor,
    parsed.avatarOutfit,
    entry.path,
    options.pluginHostScriptPath,
    fsOps,
    options.avatarTransport,
    options.lookupHost
  )

  return {
    name: sanitizeBotName(parsed.name),
    agent: isAgentKind(parsed.agent) ? parsed.agent : null,
    avatarDataUrl,
    source: 'bot.json'
  }
}

export interface ResolveWorkspaceDefaultAgentOptions {
  host: BotMetaHostLike
  workspaceId: string
  context?: WorkspaceContextLike | null
  fsOps?: BotMetaFsOps
}

/**
 * Resolves the effective agent kind when `agentKind === 'auto'`:
 * 1. Host API `defaultAgent` on context or workspace entry when present and allowed;
 * 2. Local `<workspace>/bot.json` `agent` field when allowed;
 * 3. `FALLBACK_AGENT_KIND` (`claude`).
 */
export async function resolveWorkspaceDefaultAgent(
  options: ResolveWorkspaceDefaultAgentOptions
): Promise<AgentKind> {
  const fsOps = options.fsOps ?? defaultFsOps
  if (
    options.context &&
    options.context.workspaceId === options.workspaceId &&
    isAgentKind(options.context.defaultAgent)
  ) {
    return options.context.defaultAgent
  }

  const workspaces = await listWorkspacesSafe(options.host)
  const entry = workspaces.find((ws) => ws.id === options.workspaceId)
  if (entry && isAgentKind(entry.defaultAgent)) {
    return entry.defaultAgent
  }
  if (entry && isLocalHostId(entry.hostId) && isNonEmptyString(entry.path)) {
    const parsed = await readLocalBotJson(entry.path, fsOps)
    if (parsed && isAgentKind(parsed.agent)) {
      return parsed.agent
    }
  }
  return FALLBACK_AGENT_KIND
}
