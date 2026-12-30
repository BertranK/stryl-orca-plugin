// Stryl Bot panel: Orca components, no build step. The worker (src/main.ts) owns the sockets and
// tokens; this panel only hands a newly typed token/webhook URL over once and then forgets it.
import {
  atom,
  env,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Collapsible,
  EmptyState,
  Heading,
  Input,
  List,
  ListItem,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  set,
  shell,
  Stack,
  Switch,
  Text,
  Textarea,
  type PanelContext
} from 'orca'
import {
  AGENT_SELECTION_KINDS,
  AUTO_AGENT,
  buildAvatarInitials,
  DEFAULT_IDLE_CLOSE_HOURS,
  IDLE_CLOSE_HOURS_OPTIONS,
  isRawUserId,
  parseChannelList,
  parseIdleCloseHours,
  parseServerUrl,
  parseWebhookUrl,
  resolveBotDisplayName,
  resolveEventThreadTs,
  sanitizeDisplayLabel,
  type AgentSelectionKind,
  type AutoForwardMode,
  type IdleCloseHours
} from './config'
import { isLanguage, nativeNames, resolveLocale, translate, type MessageKey } from './i18n'
import type {
  AutoForwardState,
  BotProfileState,
  BotState,
  ConnectionStatus,
  FeedItem,
  OrcaBotOption,
  WebhookProvisionAction,
  WorkspaceOption
} from './protocol'

const state = atom<BotState | null>(null)
const serverDraft = atom<string | null>(null)
const tokenDraft = atom('')
const webhookDraft = atom('')
const channelsDraft = atom<string | null>(null)
const workspaces = atom<WorkspaceOption[] | null>(null)
const orcaBots = atom<OrcaBotOption[] | null>(null)
const orcaBotsLoading = atom(false)
const webhookProvisioning = atom(false)
const webhookProvisionError = atom<string | null>(null)
const webhookProvisionErrorsByBot = atom<Record<string, string | null>>({})
const idleCleanupRunning = atom(false)
const replyTo = atom<string | null>(null)
const replyDraft = atom('')
const notice = atom<{ tone: 'success' | 'danger'; text: string } | null>(null)
const busy = atom(false)

// Multi-bot management panel state
const editingBotId = atom<string | null>(null)
const confirmDeleteBotId = atom<string | null>(null)
const showAddBot = atom(false)
const addServerDraft = atom<string | null>(null)
const addOrcaBotName = atom('')
const addLabelDraft = atom('')
const addTokenDraft = atom('')
const feedBotFilter = atom('__all__')
const feedPage = atom(1)
const labelDrafts = atom<Record<string, string>>({})
const webhookDrafts = atom<Record<string, string>>({})
const channelsDrafts = atom<Record<string, string>>({})
const tokenDrafts = atom<Record<string, string>>({})

const ALL_BOTS_FILTER = '__all__'
export const FEED_PAGE_SIZE = 5

function resolveEffectiveFeedFilter(
  bots: readonly BotProfileState[] | undefined,
  activeFilter: string
): string {
  return bots && activeFilter !== ALL_BOTS_FILTER && bots.some((b) => b.id === activeFilter)
    ? activeFilter
    : ALL_BOTS_FILTER
}

function filterFeedItems(
  feed: readonly FeedItem[],
  bots: readonly BotProfileState[] | undefined,
  activeFilter: string
): FeedItem[] {
  const effectiveFilter = resolveEffectiveFeedFilter(bots, activeFilter)
  return effectiveFilter === ALL_BOTS_FILTER
    ? [...feed]
    : feed.filter((entry) => entry.botProfileId === effectiveFilter)
}

function clampFeedPage(page: number, itemCount: number, pageSize = FEED_PAGE_SIZE): number {
  const totalPages = Math.max(1, Math.ceil(itemCount / pageSize))
  const normalized = Number.isFinite(page) ? Math.trunc(page) : 1
  return Math.min(Math.max(1, normalized), totalPages)
}

let panelSignal: AbortSignal | null = null
let refreshInFlight: Promise<void> | null = null
let stateSeq = 0
let addBotAuthPending = false

function isPanelDisposed(): boolean {
  return panelSignal?.aborted === true
}

function applyIncomingState(next: BotState): void {
  if (isPanelDisposed()) return
  stateSeq += 1
  if (next.language !== read(state)?.language) set(notice, null)
  if (addBotAuthPending) {
    if (next.deviceAuth === null) {
      addBotAuthPending = false
      if (read(showAddBot)) {
        set(showAddBot, false)
      }
      set(addLabelDraft, '')
      set(addTokenDraft, '')
      set(addOrcaBotName, '')
      set(addServerDraft, null)
    } else if (
      next.deviceAuth.status === 'denied' ||
      next.deviceAuth.status === 'expired' ||
      next.deviceAuth.status === 'error'
    ) {
      addBotAuthPending = false
    }
  }
  set(state, next)
  const activeFilter = read(feedBotFilter)
  if (
    Array.isArray(next.bots) &&
    activeFilter !== ALL_BOTS_FILTER &&
    !next.bots.some((b) => b.id === activeFilter)
  ) {
    set(feedBotFilter, ALL_BOTS_FILTER)
    set(feedPage, 1)
    set(replyTo, null)
  } else {
    const visibleCount = filterFeedItems(next.feed, next.bots, activeFilter).length
    const currentPage = read(feedPage)
    const clampedPage = clampFeedPage(currentPage, visibleCount)
    if (clampedPage !== currentPage) {
      set(feedPage, clampedPage)
      set(replyTo, null)
    }
  }
  if (needsOrcaBotsList(next) && read(orcaBots) === null && !read(orcaBotsLoading)) {
    void loadOrcaBots(true)
  }
}

function t(key: MessageKey, args?: Record<string, string | number>): string {
  return translate(resolveLocale(read(state)?.language, env.locale), key, args)
}

const tones: Record<ConnectionStatus, 'neutral' | 'accent' | 'success' | 'warning' | 'danger'> = {
  not_configured: 'warning',
  disconnected: 'neutral',
  connecting: 'accent',
  connected: 'success',
  reconnecting: 'warning',
  paused: 'neutral',
  auth_failed: 'danger',
  error: 'danger'
}

function avatarBorder(status: ConnectionStatus): boolean | 'neutral' | 'accent' | 'success' | 'warning' | 'danger' {
  if (status === 'connected') return 'success'
  if (status === 'reconnecting') return 'warning'
  if (status === 'connecting') return 'accent'
  if (status === 'auth_failed' || status === 'error') return 'danger'
  return true
}

function needsOrcaBotsList(next: BotState): boolean {
  if ((Array.isArray(next.bots) && next.bots.length === 0) || read(showAddBot)) return true
  if (next.autoForward.mode === 'orca-bot' || next.autoForward.mode === 'webhook') return true
  return (next.bots ?? []).some(
    (bot) => bot.autoForward.mode === 'orca-bot' || bot.autoForward.mode === 'webhook'
  )
}

function refresh(): Promise<void> {
  if (refreshInFlight) return refreshInFlight
  const seqBefore = stateSeq
  const task = plugin
    .request('getState', { hostLocale: env.locale })
    .then((next) => {
      if (isPanelDisposed()) return
      if (stateSeq === seqBefore) {
        applyIncomingState(next)
      }
    })
    .finally(() => {
      if (refreshInFlight === task) refreshInFlight = null
    })
  refreshInFlight = task
  return task
}

async function run(action: () => Promise<{ ok: boolean; error?: string }>, success: string): Promise<boolean> {
  set(busy, true)
  try {
    const result = await action()
    if (isPanelDisposed()) return result.ok
    set(notice, result.ok ? (success ? { tone: 'success', text: success } : null) : { tone: 'danger', text: result.error ?? t('failed') })
    await refresh()
    return result.ok
  } catch {
    if (!isPanelDisposed()) set(notice, { tone: 'danger', text: t('failed') })
    return false
  } finally {
    if (!isPanelDisposed()) set(busy, false)
  }
}

async function saveServer(): Promise<void> {
  const draft = read(serverDraft) ?? read(state)?.serverUrl ?? ''
  const ok = await run(() => plugin.request('saveServerUrl', { serverUrl: draft }), t('saved'))
  if (ok) set(serverDraft, null)
}

async function saveToken(botId?: string): Promise<void> {
  if (botId) {
    const currentDrafts = read(tokenDrafts)
    const token = currentDrafts[botId] ?? ''
    set(tokenDrafts, { ...currentDrafts, [botId]: '' })
    await run(() => plugin.request('saveToken', { token, botId }), t('saved'))
    return
  }
  const token = read(tokenDraft)
  set(tokenDraft, '')
  await run(() => plugin.request('saveToken', { token }), t('saved'))
}

async function saveWebhook(botId?: string): Promise<void> {
  if (botId) {
    const currentDrafts = read(webhookDrafts)
    const url = currentDrafts[botId] ?? ''
    set(webhookDrafts, { ...currentDrafts, [botId]: '' })
    await run(() => plugin.request('saveWebhookUrl', { url, botId }), t('saved'))
    return
  }
  const url = read(webhookDraft)
  set(webhookDraft, '')
  await run(() => plugin.request('saveWebhookUrl', { url }), t('saved'))
}

async function saveChannels(botId?: string): Promise<void> {
  if (botId) {
    const bot = read(state)?.bots?.find((entry) => entry.id === botId)
    const currentDrafts = read(channelsDrafts)
    const channels = currentDrafts[botId] ?? bot?.autoForward.channels.join(', ') ?? ''
    const ok = await run(() => plugin.request('saveAutoForward', { botId, channels }), t('saved'))
    if (ok) {
      const next = { ...read(channelsDrafts) }
      delete next[botId]
      set(channelsDrafts, next)
    }
    return
  }
  const channels = read(channelsDraft) ?? read(state)?.autoForward.channels.join(', ') ?? ''
  const ok = await run(() => plugin.request('saveAutoForward', { channels }), t('saved'))
  if (ok) set(channelsDraft, null)
}

async function saveBotLabel(bot: BotProfileState): Promise<void> {
  const currentDrafts = read(labelDrafts)
  const label = currentDrafts[bot.id] ?? bot.label
  const ok = await run(() => plugin.request('updateBot', { botId: bot.id, label }), t('botUpdated'))
  if (ok) {
    const next = { ...read(labelDrafts) }
    delete next[bot.id]
    set(labelDrafts, next)
  }
}

function resolveAddServerUrl(current: BotState): string {
  const draft = read(addServerDraft)
  if (draft !== null) return draft
  if ((current.bots?.length ?? 0) === 0 && parseServerUrl(current.serverUrl).ok) {
    return current.serverUrl
  }
  return 'https://app.stryl.dev'
}

function findSelectedOrcaBot(name: string): OrcaBotOption | undefined {
  const clean = name.trim()
  if (!clean) return undefined
  return (read(orcaBots) ?? []).find((entry) => entry.name === clean)
}

function findLinkedProfilesForOrcaBot(
  bots: readonly BotProfileState[],
  orcaBot: Pick<OrcaBotOption, 'id' | 'name'>
): BotProfileState[] {
  const targetId = typeof orcaBot.id === 'string' && orcaBot.id.trim() ? orcaBot.id.trim() : null
  const targetNameLower = orcaBot.name.trim().toLowerCase()
  return bots.filter((bot) => {
    const linkedId =
      typeof bot.autoForward.orcaBotId === 'string' && bot.autoForward.orcaBotId.trim()
        ? bot.autoForward.orcaBotId.trim()
        : null
    if (targetId && linkedId && targetId === linkedId) return true
    const linkedNameLower = (bot.autoForward.orcaBotName ?? '').trim().toLowerCase()
    return Boolean(targetNameLower && linkedNameLower && targetNameLower === linkedNameLower)
  })
}

async function addBotWithToken(current: BotState): Promise<void> {
  const serverUrl = resolveAddServerUrl(current)
  const label = read(addLabelDraft)
  const token = read(addTokenDraft)
  const selectedName = read(addOrcaBotName).trim()
  const matched = findSelectedOrcaBot(selectedName)
  // Clear token from panel state immediately before crossing the worker boundary.
  set(addTokenDraft, '')
  const ok = await run(
    () =>
      plugin.request('addBot', {
        serverUrl,
        token,
        label,
        ...(selectedName
          ? {
              autoForwardMode: 'orca-bot' as const,
              orcaBotName: selectedName,
              orcaBotId: matched?.id ?? null,
              reuseThreadSession: true
            }
          : {})
      }),
    t('botAdded')
  )
  if (ok) {
    set(addLabelDraft, '')
    set(addOrcaBotName, '')
    set(addServerDraft, null)
    set(showAddBot, false)
  }
}

async function startAddBotDeviceAuth(current: BotState): Promise<void> {
  const serverUrl = resolveAddServerUrl(current)
  const selectedName = read(addOrcaBotName).trim()
  const matched = findSelectedOrcaBot(selectedName)
  await run(async () => {
    const started = await plugin.request('startDeviceAuth', {
      serverUrl,
      mode: 'add',
      ...(selectedName
        ? {
            orcaBotName: selectedName,
            ...(matched?.id ? { orcaBotId: matched.id } : {})
          }
        : {})
    })
    if (started.ok) {
      addBotAuthPending = true
      if (started.verificationUriComplete) {
        void shell.openExternal(started.verificationUriComplete).catch(() => undefined)
      }
    }
    return started
  }, '')
}

async function startBotReauth(bot: BotProfileState): Promise<void> {
  await run(async () => {
    const started = await plugin.request('startDeviceAuth', {
      serverUrl: bot.serverUrl,
      botId: bot.id,
      mode: 'reauth'
    })
    if (started.ok && started.verificationUriComplete) {
      void shell.openExternal(started.verificationUriComplete).catch(() => undefined)
    }
    return started
  }, '')
}

async function confirmDeleteBot(botId: string): Promise<void> {
  const ok = await run(() => plugin.request('deleteBot', { botId }), t('botDeletedSuccess'))
  if (ok) {
    set(confirmDeleteBotId, null)
    if (read(editingBotId) === botId) set(editingBotId, null)
    if (read(feedBotFilter) === botId) {
      set(feedBotFilter, ALL_BOTS_FILTER)
      set(feedPage, 1)
    }
  }
}

async function loadWorkspaces(): Promise<void> {
  set(busy, true)
  try {
    const result = await plugin.request('listWorkspaces')
    if (isPanelDisposed()) return
    set(workspaces, result.workspaces)
    if (!result.ok) set(notice, { tone: 'danger', text: result.error ?? t('failed') })
  } catch {
    if (!isPanelDisposed()) set(notice, { tone: 'danger', text: t('failed') })
  } finally {
    if (!isPanelDisposed()) set(busy, false)
  }
}

async function loadOrcaBots(quiet = false): Promise<void> {
  if (read(orcaBotsLoading) || isPanelDisposed()) return
  set(orcaBotsLoading, true)
  try {
    const result = quiet
      ? await plugin.request('listOrcaBots')
      : await plugin.request('listOrcaBots', { force: true })
    if (isPanelDisposed()) return
    set(orcaBots, Array.isArray(result?.bots) ? result.bots : [])
    if (!result.ok && !quiet) set(notice, { tone: 'danger', text: result.error ?? t('failed') })
    if (!quiet) {
      const current = read(state)
      if (current && needsOrcaBotsList(current)) {
        await refresh()
      }
    }
  } catch {
    if (isPanelDisposed()) return
    set(orcaBots, [])
    if (!quiet) set(notice, { tone: 'danger', text: t('failed') })
  } finally {
    if (!isPanelDisposed()) set(orcaBotsLoading, false)
  }
}

function webhookProvisionActionKey(action: WebhookProvisionAction | undefined): MessageKey {
  if (action === 'reused') return 'webhookProvisionReused'
  if (action === 'updated') return 'webhookProvisionUpdated'
  return 'webhookProvisionCreated'
}

async function provisionWebhook(botName: string, botId?: string): Promise<void> {
  if (!botName || read(webhookProvisioning)) return
  set(webhookProvisioning, true)
  if (botId) {
    set(webhookProvisionErrorsByBot, { ...read(webhookProvisionErrorsByBot), [botId]: null })
  } else {
    set(webhookProvisionError, null)
  }
  try {
    const result = await plugin.request('provisionWebhookAutomation', botId ? { botName, botId } : { botName })
    if (isPanelDisposed()) return
    if (result.ok && result.automation) {
      set(notice, { tone: 'success', text: t(webhookProvisionActionKey(result.action), { name: result.automation.automationName }) })
    } else if (botId) {
      set(webhookProvisionErrorsByBot, {
        ...read(webhookProvisionErrorsByBot),
        [botId]: result.error ?? t('webhookProvisionFailed')
      })
    } else {
      set(webhookProvisionError, result.error ?? t('webhookProvisionFailed'))
    }
    await refresh()
  } catch {
    if (isPanelDisposed()) return
    if (botId) {
      set(webhookProvisionErrorsByBot, {
        ...read(webhookProvisionErrorsByBot),
        [botId]: t('webhookProvisionFailed')
      })
    } else {
      set(webhookProvisionError, t('webhookProvisionFailed'))
    }
  } finally {
    if (!isPanelDisposed()) set(webhookProvisioning, false)
  }
}

async function sendReply(item: FeedItem): Promise<void> {
  const text = read(replyDraft)
  const ok = await run(
    () =>
      plugin.request('sendReply', {
        channelId: item.channelId,
        text,
        threadTs: resolveEventThreadTs(item),
        ...(item.botProfileId ? { botId: item.botProfileId } : {})
      }),
    t('sent')
  )
  if (ok) {
    set(replyDraft, '')
    set(replyTo, null)
  }
}

async function openStryl(targetUrl?: string): Promise<void> {
  const parsed = parseServerUrl(targetUrl ?? read(state)?.serverUrl ?? '')
  if (!parsed.ok) {
    set(notice, { tone: 'danger', text: t(parsed.error) })
    return
  }
  await shell.openExternal(parsed.baseUrl).catch(() => undefined)
}

async function startDeviceAuth(): Promise<void> {
  await run(async () => {
    const draft = read(serverDraft)
    if (draft !== null) {
      const saved = await plugin.request('saveServerUrl', { serverUrl: draft })
      if (!saved.ok) return saved
      set(serverDraft, null)
    }
    const started = await plugin.request('startDeviceAuth')
    if (started.ok && started.verificationUriComplete) {
      void shell.openExternal(started.verificationUriComplete).catch(() => undefined)
    }
    return started
  }, '')
}

function sameServer(a: string, b: string): boolean {
  const left = parseServerUrl(a)
  const right = parseServerUrl(b)
  return left.ok && right.ok ? left.baseUrl === right.baseUrl : a.trim() === b.trim()
}

function reusesSavedToken(current: BotState, live: boolean): boolean {
  const draft = read(serverDraft)
  const serverChanged = draft !== null && !sameServer(draft, current.serverUrl)
  return current.hasToken && !live && current.status !== 'auth_failed' && !serverChanged
}

async function linkOrConnect(current: BotState, live: boolean): Promise<void> {
  if (reusesSavedToken(current, live)) {
    set(serverDraft, null)
    await run(() => plugin.request('connect'), t('connecting'))
    return
  }
  await startDeviceAuth()
}

function Approval({ current }: { current: BotState }) {
  const auth = current.deviceAuth
  if (auth?.status === 'saving') return <Text>{t('saving')}</Text>
  if (auth?.status !== 'pending') return null
  return (
    <Stack gap="sm">
      <Heading>{auth.userCode}</Heading>
      {auth.orcaBotName ? (
        <Text size="xs" tone="accent">{t('pendingBindingBot', { bot: auth.orcaBotName })}</Text>
      ) : null}
      <Text>{t('expires')} <RelativeTime at={auth.expiresAt} /></Text>
      <Button icon="open-external" onPress={() => shell.openExternal(auth.verificationUriComplete).catch(() => undefined)}>
        {t('approve')}
      </Button>
      <Text muted size="xs">{auth.verificationUri}</Text>
      <Button
        variant="outline"
        onPress={() => {
          addBotAuthPending = false
          return run(() => plugin.request('cancelDeviceAuth'), '')
        }}
      >
        {t('cancel')}
      </Button>
    </Stack>
  )
}

function BotAvatar({ name, status }: { name: string; status: ConnectionStatus }) {
  return (
    <Box
      width={36}
      height={36}
      radius="md"
      border={avatarBorder(status)}
      background="muted"
      align="center"
      justify="center"
      shrink={false}
    >
      <Text weight="semibold" size="sm">
        {buildAvatarInitials(name)}
      </Text>
    </Box>
  )
}

async function runIdleCleanup(): Promise<void> {
  if (read(idleCleanupRunning) || isPanelDisposed()) return
  set(idleCleanupRunning, true)
  try {
    const result = await plugin.request('cleanupIdleSessions')
    if (isPanelDisposed()) return
    if (!result.ok) {
      set(notice, { tone: 'danger', text: result.error ?? t('idleCloseFailed') })
    } else {
      const removed = (result.summary?.closed ?? 0) + (result.summary?.alreadyClosed ?? 0)
      if ((result.summary?.failed ?? 0) > 0 && removed === 0) {
        set(notice, { tone: 'danger', text: t('idleCloseLastFailed', { n: result.summary!.failed }) })
      } else if (removed > 0) {
        set(notice, { tone: 'success', text: t('idleCloseCleanedNotice', { n: removed }) })
      } else {
        set(notice, { tone: 'success', text: t('idleCloseNoneNotice') })
      }
    }
    await refresh()
  } catch {
    if (!isPanelDisposed()) set(notice, { tone: 'danger', text: t('idleCloseFailed') })
  } finally {
    if (!isPanelDisposed()) set(idleCleanupRunning, false)
  }
}

function idleCloseOptionLabel(hours: IdleCloseHours): string {
  if (hours === 0) return t('off')
  if (hours === 1) return t('idleClose1h')
  if (hours === 6) return t('idleClose6hDefault')
  if (hours === 24) return t('idleClose24h')
  return t('idleClose72h')
}

function IdleSessionsCard({ current, isBusy }: { current: BotState; isBusy: boolean }) {
  const idleHours: IdleCloseHours =
    current.idleCloseHours ?? current.idleSessions?.idleCloseHours ?? DEFAULT_IDLE_CLOSE_HOURS
  const trackedCount = current.idleSessions?.trackedCount ?? 0
  const running = read(idleCleanupRunning) || current.idleSessions?.running === true
  const lastCleanup = current.idleSessions?.lastCleanup ?? null
  const removedLast = lastCleanup ? lastCleanup.closed + lastCleanup.alreadyClosed : 0

  return (
    <Card title={t('idleCloseTitle')}>
      <Stack gap="sm">
        <Select
          label={t('idleCloseLabel')}
          value={String(idleHours)}
          options={IDLE_CLOSE_HOURS_OPTIONS.map((hours) => ({
            value: String(hours),
            label: idleCloseOptionLabel(hours)
          }))}
          disabled={isBusy}
          onChange={(value) => {
            const parsed = parseIdleCloseHours(value)
            if (parsed === null) return
            return run(() => plugin.request('saveIdleCloseHours', { idleCloseHours: parsed }), t('saved'))
          }}
        />
        <Text muted size="xs">
          {idleHours === 0
            ? t('idleCloseOffHint')
            : t('idleCloseActiveHint', { n: idleHours, tracked: trackedCount })}
        </Text>
        {lastCleanup ? (
          <Text muted size="xs">
            {lastCleanup.failed > 0 && removedLast === 0
              ? t('idleCloseLastFailed', { n: lastCleanup.failed })
              : removedLast > 0
                ? t('idleCloseLastCleaned', { n: removedLast })
                : t('idleCloseLastNone')}{' '}
            <RelativeTime at={lastCleanup.at} muted />
          </Text>
        ) : null}
        <Row gap="xs" wrap>
          <Button
            size="sm"
            variant="outline"
            icon="close"
            disabled={isBusy || running || idleHours === 0}
            onPress={() => runIdleCleanup()}
          >
            {running ? t('idleCloseRunning') : t('idleCloseNowBtn')}
          </Button>
        </Row>
      </Stack>
    </Card>
  )
}

export function setup(ctx: PanelContext): void {
  panelSignal = ctx.signal
  refreshInFlight = null
  stateSeq = 0
  addBotAuthPending = false
  set(idleCleanupRunning, false)
  set(showAddBot, false)
  set(addOrcaBotName, '')
  set(addServerDraft, null)
  set(feedBotFilter, ALL_BOTS_FILTER)
  set(feedPage, 1)
  set(replyTo, null)
  ctx.subscriptions.push({
    dispose() {
      refreshInFlight = null
    }
  })
  ctx.subscriptions.push(plugin.on('stateChanged', (next) => {
    applyIncomingState(next)
  }))
  void refresh().catch(() => {
    if (!isPanelDisposed()) set(notice, { tone: 'danger', text: t('failed') })
  })
}

function resolveFeedBotName(entry: FeedItem, bots: readonly BotProfileState[] | undefined): string | null {
  if (entry.botProfileId && bots) {
    const matched = bots.find((b) => b.id === entry.botProfileId)
    if (matched) return matched.displayName
  }
  const storedName = sanitizeDisplayLabel(entry.botDisplayName, 80)
  return storedName && !isRawUserId(storedName) ? storedName : null
}

function FeedList({ feed, bots }: { feed: FeedItem[]; bots?: readonly BotProfileState[] }) {
  const activeFilter = read(feedBotFilter)
  const effectiveFilter = resolveEffectiveFeedFilter(bots, activeFilter)
  const visibleFeed = filterFeedItems(feed, bots, activeFilter)

  const filterControl = bots && bots.length > 0 ? (
    <Select
      label={t('feedBotFilter')}
      value={effectiveFilter}
      options={[
        { value: ALL_BOTS_FILTER, label: t('allBots') },
        ...bots.map((bot) => ({ value: bot.id, label: bot.displayName }))
      ]}
      onChange={(next) => {
        set(feedBotFilter, next)
        set(feedPage, 1)
        set(replyTo, null)
      }}
    />
  ) : null

  if (visibleFeed.length === 0) {
    return (
      <Stack gap="sm">
        {filterControl}
        <EmptyState
          icon="bell"
          title={t('empty')}
          description={t('emptyHint')}
        />
      </Stack>
    )
  }
  const senderLabel = (entry: FeedItem): string => {
    const cleaned = sanitizeDisplayLabel(entry.senderName, 120)
    return cleaned && !isRawUserId(cleaned) ? cleaned : t('unknownSender')
  }
  const totalPages = Math.max(1, Math.ceil(visibleFeed.length / FEED_PAGE_SIZE))
  const currentPage = clampFeedPage(read(feedPage), visibleFeed.length)
  const pageStart = (currentPage - 1) * FEED_PAGE_SIZE
  const pageItems = visibleFeed.slice(pageStart, pageStart + FEED_PAGE_SIZE)
  const selected = read(replyTo)
  const item = pageItems.find((entry) => entry.eventId === selected) ?? null
  return (
    <Stack gap="sm">
      {filterControl}
      <List label={t('feed')}>
        {pageItems.map((entry, idx) => {
          const botName = bots ? resolveFeedBotName(entry, bots) : null
          return (
            <ListItem
              key={`${entry.botProfileId ?? 'legacy'}:${entry.eventId}:${pageStart + idx}`}
              title={t(
                entry.event === 'dm'
                  ? 'dm'
                  : entry.event === 'thread_reply'
                    ? 'threadReply'
                    : entry.event === 'mindmap.trigger'
                      ? 'mindmapTrigger'
                      : 'mention',
                { name: senderLabel(entry) }
              )}
              description={entry.text.length > 140 ? `${entry.text.slice(0, 139)}…` : entry.text}
              icon={entry.event === 'dm' ? 'agent' : 'bell'}
              current={entry.eventId === selected}
              onPress={() => set(replyTo, entry.eventId === selected ? null : entry.eventId)}
            >
              {botName ? <Badge tone="neutral">{botName}</Badge> : null}
            </ListItem>
          )
        })}
      </List>
      {totalPages > 1 ? (
        <Row justify="between" align="center" gap="xs">
          <Button
            size="sm"
            variant="outline"
            disabled={currentPage <= 1}
            onPress={() => {
              set(feedPage, Math.max(1, currentPage - 1))
              set(replyTo, null)
            }}
          >
            {t('feedPrevPage')}
          </Button>
          <Text muted size="xs">
            {`${currentPage} / ${totalPages}`}
          </Text>
          <Button
            size="sm"
            variant="outline"
            disabled={currentPage >= totalPages}
            onPress={() => {
              set(feedPage, Math.min(totalPages, currentPage + 1))
              set(replyTo, null)
            }}
          >
            {t('feedNextPage')}
          </Button>
        </Row>
      ) : null}
      {item ? (
        <Stack gap="xs">
          <Textarea
            label={t('reply', { name: senderLabel(item) })}
            value={read(replyDraft)}
            rows={3}
            maxLength={4000}
            placeholder={t('write')}
            onChange={(value) => set(replyDraft, value)}
          />
          <Row gap="xs">
            <Button icon="next" disabled={read(busy) || read(replyDraft).trim() === ''} onPress={() => sendReply(item)}>
              {t('send')}
            </Button>
            <Button variant="ghost" onPress={() => set(replyTo, null)}>
              {t('cancel')}
            </Button>
          </Row>
        </Stack>
      ) : null}
    </Stack>
  )
}

function LastForward({ bridge }: { bridge: AutoForwardState }) {
  const last = bridge.last
  if (!last) {
    return (
      <Text muted size="xs">
        {t('limit', { n: bridge.ratePerMinute })}
      </Text>
    )
  }
  const status = last.status ?? (last.ok ? 'ok' : 'failed')
  return (
    <Stack gap="xs">
      {status === 'pending' ? (
        <Stack gap="xs">
          <Text tone="accent" size="sm">
            {last.target === 'orca-bot' ? t('orcaBotPending') : t('forwardPending')} <RelativeTime at={last.at} muted />
          </Text>
          {last.detail ? <Text muted size="xs">{last.detail}</Text> : null}
        </Stack>
      ) : status === 'undelivered' ? (
        <Stack gap="xs">
          <Text tone="warning" size="sm">
            {t('notDelivered')} <RelativeTime at={last.at} muted />
          </Text>
          <Callout tone="warning">
            <Text size="xs">{t('notDeliveredHint')}</Text>
            {last.detail ? <Text muted size="xs">{last.detail}</Text> : null}
          </Callout>
        </Stack>
      ) : status === 'failed' ? (
        <Stack gap="xs">
          <Text tone="danger" size="sm">
            {t('rejected')} <RelativeTime at={last.at} muted />
          </Text>
          {last.detail ? (
            <Callout tone="danger" title={t('rejected')}>
              <Text size="xs">{last.detail}</Text>
            </Callout>
          ) : null}
        </Stack>
      ) : (
        <Stack gap="xs">
          <Text tone="success" size="sm">
            {t('delivered')} <RelativeTime at={last.at} muted />
          </Text>
          {last.detail ? <Text muted size="xs">{last.detail}</Text> : null}
        </Stack>
      )}
      {bridge.dropped > 0 ? (
        <Text tone="warning" size="xs">
          {t('dropped', { n: bridge.dropped })}
        </Text>
      ) : null}
    </Stack>
  )
}

function OrcaBotSelector({
  value,
  options,
  noBotSelected,
  isBusy,
  botLoading,
  onSelectBot,
  provisionButton
}: {
  value: string
  options: { value: string; label: string }[]
  noBotSelected: string
  isBusy: boolean
  botLoading: boolean
  onSelectBot: (orcaBotName: string) => unknown
  provisionButton?: { disabled: boolean; label: string; onPress: () => unknown }
}) {
  return (
    <>
      <Select
        label={t('orcaBotLabel')}
        value={value || noBotSelected}
        options={options}
        disabled={isBusy}
        onChange={(next) => onSelectBot(next === noBotSelected ? '' : next)}
      />
      <Row gap={provisionButton ? 'xs' : undefined}>
        <Button size="sm" variant="outline" icon="refresh" disabled={isBusy || botLoading} onPress={() => loadOrcaBots(false)}>
          {t('loadOrcaBots')}
        </Button>
        {provisionButton ? (
          <Button size="sm" icon="zap" disabled={provisionButton.disabled} onPress={provisionButton.onPress}>
            {provisionButton.label}
          </Button>
        ) : null}
      </Row>
    </>
  )
}

function buildWorkspaceOptions(agentWorkspaceId: string): { focused: string; options: { value: string; label: string }[] } {
  const loaded = read(workspaces)
  const options = (loaded ?? []).map((ws) => ({
    value: ws.id,
    label: [ws.project, ws.name, ws.branch && ws.branch !== ws.name ? ws.branch : null]
      .filter(Boolean)
      .join(' · ')
      .slice(0, 200)
  }))
  if (agentWorkspaceId && !options.some((option) => option.value === agentWorkspaceId)) {
    options.unshift({ value: agentWorkspaceId, label: t('savedWorkspace') })
  }
  let focused = '__focused__'
  while (options.some((option) => option.value === focused)) focused += '_'
  options.unshift({ value: focused, label: t('focusedWorkspace') })
  return { focused, options }
}

function buildOrcaBotOptions(currentName: string): { noBotSelected: string; options: { value: string; label: string }[]; loadedBots: OrcaBotOption[] | null } {
  const loadedBots = read(orcaBots)
  const options = (loadedBots ?? []).map((bot) => {
    const meta = [bot.agent, bot.paused ? t('orcaBotPaused') : null].filter(Boolean).join(', ')
    return {
      value: bot.name,
      label: meta ? `${bot.name} (${meta})` : bot.name
    }
  })
  if (currentName && !options.some((option) => option.value === currentName)) {
    options.unshift({ value: currentName, label: currentName })
  }
  let noBotSelected = '__none__'
  while (options.some((option) => option.value === noBotSelected)) noBotSelected += '_'
  options.unshift({ value: noBotSelected, label: t('selectOrcaBot') })
  return { noBotSelected, options, loadedBots }
}

function buildOnboardingOrcaBotOptions(
  bots: readonly BotProfileState[],
  selectedName: string
): { noBotSelected: string; options: { value: string; label: string }[]; loadedBots: OrcaBotOption[] | null } {
  const loadedBots = read(orcaBots)
  const options = (loadedBots ?? []).map((bot) => {
    const linked = findLinkedProfilesForOrcaBot(bots, bot)
    const meta = [
      bot.agent,
      bot.paused ? t('orcaBotPaused') : null,
      linked.length > 0 ? t('orcaBotAlreadyLinked') : null
    ]
      .filter(Boolean)
      .join(', ')
    return {
      value: bot.name,
      label: meta ? `${bot.name} (${meta})` : bot.name
    }
  })
  if (selectedName && !options.some((option) => option.value === selectedName)) {
    options.unshift({ value: selectedName, label: selectedName })
  }
  let noBotSelected = '__none__'
  while (options.some((option) => option.value === noBotSelected)) noBotSelected += '_'
  options.unshift({ value: noBotSelected, label: t('selectOrcaBot') })
  return { noBotSelected, options, loadedBots }
}

function BridgeCard({ bridge, isBusy }: { bridge: AutoForwardState; isBusy: boolean }) {
  const webhookText = read(webhookDraft)
  const webhookCheck = webhookText.trim() ? parseWebhookUrl(webhookText) : null
  const channels = read(channelsDraft) ?? bridge.channels.join(', ')
  const channelsOk = parseChannelList(channels) !== null
  const { focused, options: workspaceOptions } = buildWorkspaceOptions(bridge.agentWorkspaceId)
  const { noBotSelected, options: botOptions, loadedBots } = buildOrcaBotOptions(bridge.orcaBotName)
  const botLoading = read(orcaBotsLoading)
  return (
    <Card
      title={t('bridge')}
      description={t('description', { off: t('off'), webhook: t('webhook') })}
    >
      <Stack gap="sm">
        <Select
          label={t('mode')}
          value={bridge.mode}
          options={(['orca-bot', 'agent', 'webhook', 'off'] as const).map((value) => ({ value, label: t(value) }))}
          disabled={isBusy}
          onChange={(value) => {
            const nextMode = value as AutoForwardMode
            set(webhookProvisionError, null)
            if ((nextMode === 'orca-bot' || nextMode === 'webhook') && read(orcaBots) === null) {
              void loadOrcaBots(true)
            }
            return run(() => plugin.request('saveAutoForward', { mode: nextMode }), t('saved'))
          }}
        />
        {bridge.mode === 'orca-bot' ? (
          <Stack gap="xs">
            <OrcaBotSelector
              value={bridge.orcaBotName}
              options={botOptions}
              noBotSelected={noBotSelected}
              isBusy={isBusy}
              botLoading={botLoading}
              onSelectBot={(orcaBotName) => run(() => plugin.request('saveAutoForward', { orcaBotName }), t('saved'))}
            />
            <Text muted size="xs">
              {loadedBots !== null && loadedBots.length === 0
                ? t('noOrcaBots')
                : bridge.orcaBotName
                  ? t('orcaBotHint', { bot: bridge.orcaBotName })
                  : t('needOrcaBot')}
            </Text>
            {(bridge.overlappingWebhooks?.length ?? 0) > 0 ? (
              <Callout tone="warning" title={t('orcaBotWebhookOverlapTitle')}>
                <Text size="xs">
                  {t('orcaBotWebhookOverlapBody', {
                    names: (bridge.overlappingWebhooks ?? []).map((hook) => hook.automationName).join(', ')
                  })}
                </Text>
                <Text muted size="xs">{t('orcaBotWebhookOverlapHint')}</Text>
              </Callout>
            ) : null}
          </Stack>
        ) : null}
        {bridge.mode === 'webhook' ? (
          <Stack gap="xs">
            <OrcaBotSelector
              value={bridge.orcaBotName}
              options={botOptions}
              noBotSelected={noBotSelected}
              isBusy={isBusy}
              botLoading={botLoading}
              onSelectBot={(orcaBotName) => {
                set(webhookProvisionError, null)
                return run(() => plugin.request('saveAutoForward', { orcaBotName }), t('saved'))
              }}
              provisionButton={{
                disabled: isBusy || read(webhookProvisioning) || !bridge.orcaBotName,
                label: read(webhookProvisioning) ? t('webhookProvisioning') : t('webhookProvisionBtn'),
                onPress: () => provisionWebhook(bridge.orcaBotName)
              }}
            />
            {loadedBots !== null && loadedBots.length === 0 ? (
              <Text muted size="xs">
                {t('noOrcaBots')} {t('webhookFallbackHint')}
              </Text>
            ) : null}
            {bridge.webhookAutomation &&
            (!bridge.orcaBotName ||
              bridge.webhookAutomation.botName.toLowerCase() === bridge.orcaBotName.toLowerCase()) ? (
              <Callout
                tone={bridge.hasWebhookUrl ? 'success' : 'accent'}
                title={t(webhookProvisionActionKey(bridge.webhookAutomation.action), {
                  name: bridge.webhookAutomation.automationName
                })}
              >
                <Text size="xs">{t('webhookCopyUrlGuide')}</Text>
              </Callout>
            ) : null}
            {read(webhookProvisionError) ? (
              <Callout tone="danger" title={t('webhookProvisionFailed')}>
                <Text size="xs">{read(webhookProvisionError)!}</Text>
                <Text muted size="xs">{t('webhookFallbackHint')}</Text>
              </Callout>
            ) : null}
            <Text muted size="xs">
              {bridge.hasWebhookUrl
                ? t('protected')
                : t('hookHttps')}
            </Text>
            <Input
              label={t('hookUrl')}
              type="password"
              value={webhookText}
              placeholder={bridge.hasWebhookUrl ? t('replace') : 'https://…'}
              invalid={webhookCheck !== null && !webhookCheck.ok}
              onChange={(value) => set(webhookDraft, value)}
              onSubmit={() => saveWebhook()}
            />
            {webhookCheck && !webhookCheck.ok ? <Text tone="danger" size="xs">{t(webhookCheck.error)}</Text> : null}
            <Row gap="xs">
              <Button size="sm" disabled={isBusy || !webhookCheck?.ok} onPress={() => saveWebhook()}>
                {t('saveHook')}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                tone="danger"
                disabled={isBusy || !bridge.hasWebhookUrl}
                onPress={() => run(() => plugin.request('clearWebhookUrl'), t('removed'))}
              >
                {t('clearHook')}
              </Button>
            </Row>
          </Stack>
        ) : null}
        {bridge.mode === 'agent' ? (
          <Stack gap="xs">
            <Select
              label={t('workspace')}
              value={bridge.agentWorkspaceId || focused}
              options={workspaceOptions}
              disabled={isBusy}
              onChange={(value) =>
                run(
                  () => plugin.request('saveAutoForward', { agentWorkspaceId: value === focused ? '' : value }),
                  t('saved')
                )
              }
            />
            <Row>
              <Button size="sm" variant="outline" icon="refresh" disabled={isBusy} onPress={loadWorkspaces}>
                {t('load')}
              </Button>
            </Row>
            <Select
              label={t('agentLabel')}
              value={bridge.agentKind}
              options={AGENT_SELECTION_KINDS.map((kind) => ({
                value: kind,
                label: kind === AUTO_AGENT ? t('agentAutoOption') : kind
              }))}
              disabled={isBusy}
              onChange={(value) =>
                run(
                  () => plugin.request('saveAutoForward', { agentKind: value as AgentSelectionKind }),
                  t('saved')
                )
              }
            />
            {bridge.agentKind === AUTO_AGENT ? (
              <Text muted size="xs">
                {t('resolvedAgentHint', { agent: bridge.resolvedAgentKind })}
              </Text>
            ) : null}
          </Stack>
        ) : null}
        {bridge.mode !== 'off' ? (
          <Stack gap="xs">
            <Collapsible
              title={t('channelsAdvanced')}
              description={
                bridge.channels.length > 0
                  ? t('channelsFiltered', { n: bridge.channels.length })
                  : t('allChannelsSummary')
              }
            >
              <Stack gap="xs">
                <Input
                  label={t('channels')}
                  value={channels}
                  placeholder={t('all')}
                  invalid={!channelsOk}
                  onChange={(value) => set(channelsDraft, value)}
                  onSubmit={() => saveChannels()}
                />
                <Row>
                  <Button size="sm" disabled={isBusy || !channelsOk || read(channelsDraft) === null} onPress={() => saveChannels()}>
                    {t('saveChannels')}
                  </Button>
                </Row>
              </Stack>
            </Collapsible>
            <LastForward bridge={bridge} />
          </Stack>
        ) : null}
      </Stack>
    </Card>
  )
}

function BotSettingsEditor({ bot, isBusy }: { bot: BotProfileState; isBusy: boolean }) {
  const bridge = bot.autoForward
  const labelText = read(labelDrafts)[bot.id] ?? bot.label
  const webhookText = read(webhookDrafts)[bot.id] ?? ''
  const webhookCheck = webhookText.trim() ? parseWebhookUrl(webhookText) : null
  const channels = read(channelsDrafts)[bot.id] ?? (bridge.channels ?? []).join(', ')
  const channelsOk = parseChannelList(channels) !== null
  const tokenText = read(tokenDrafts)[bot.id] ?? ''
  const provisionErr = read(webhookProvisionErrorsByBot)[bot.id] ?? null
  const { focused, options: workspaceOptions } = buildWorkspaceOptions(bridge.agentWorkspaceId)
  const { noBotSelected, options: botOptions, loadedBots } = buildOrcaBotOptions(bridge.orcaBotName ?? '')
  const botLoading = read(orcaBotsLoading)

  const handleSelectOrcaBot = (orcaBotName: string) => {
    set(webhookProvisionErrorsByBot, { ...read(webhookProvisionErrorsByBot), [bot.id]: null })
    const matched = (loadedBots ?? []).find((entry) => entry.name === orcaBotName)
    return run(
      () =>
        plugin.request('updateBot', {
          botId: bot.id,
          orcaBotName,
          orcaBotId: matched?.id ?? null
        }),
      t('botUpdated')
    )
  }

  return (
    <Stack gap="sm">
      <Stack gap="xs">
        <Input
          label={t('botLabel')}
          value={labelText}
          placeholder={t('botLabelPlaceholder')}
          maxLength={80}
          disabled={isBusy}
          onChange={(value) => set(labelDrafts, { ...read(labelDrafts), [bot.id]: value })}
          onSubmit={() => saveBotLabel(bot)}
        />
        <Row>
          <Button
            size="sm"
            variant="outline"
            disabled={isBusy || (read(labelDrafts)[bot.id] === undefined)}
            onPress={() => saveBotLabel(bot)}
          >
            {t('saveLabel')}
          </Button>
        </Row>
      </Stack>
      <Select
        label={t('mode')}
        value={bridge.mode}
        options={(['orca-bot', 'agent', 'webhook', 'off'] as const).map((value) => ({ value, label: t(value) }))}
        disabled={isBusy}
        onChange={(value) => {
          const nextMode = value as AutoForwardMode
          set(webhookProvisionErrorsByBot, { ...read(webhookProvisionErrorsByBot), [bot.id]: null })
          if ((nextMode === 'orca-bot' || nextMode === 'webhook') && read(orcaBots) === null) {
            void loadOrcaBots(true)
          }
          return run(
            () => plugin.request('updateBot', { botId: bot.id, autoForwardMode: nextMode }),
            t('botUpdated')
          )
        }}
      />
      {bridge.mode === 'orca-bot' ? (
        <Stack gap="xs">
          <OrcaBotSelector
            value={bridge.orcaBotName ?? ''}
            options={botOptions}
            noBotSelected={noBotSelected}
            isBusy={isBusy}
            botLoading={botLoading}
            onSelectBot={handleSelectOrcaBot}
          />
          {!bridge.orcaBotName ? <Text muted size="xs">{t('needOrcaBot')}</Text> : null}
          <Switch
            label={t('reuseThreadSession')}
            checked={bridge.reuseThreadSession !== false}
            disabled={isBusy}
            onChange={(checked) =>
              run(
                () => plugin.request('updateBot', { botId: bot.id, reuseThreadSession: checked }),
                t('botUpdated')
              )
            }
          />
          <Text muted size="xs">{t('reuseThreadSessionHint')}</Text>
          {(bridge.overlappingWebhooks?.length ?? 0) > 0 ? (
            <Callout tone="warning" title={t('orcaBotWebhookOverlapTitle')}>
              <Text size="xs">
                {t('orcaBotWebhookOverlapBody', {
                  names: (bridge.overlappingWebhooks ?? []).map((hook) => hook.automationName).join(', ')
                })}
              </Text>
              <Text muted size="xs">{t('orcaBotWebhookOverlapHint')}</Text>
            </Callout>
          ) : null}
        </Stack>
      ) : null}
      {bridge.mode === 'agent' ? (
        <Stack gap="xs">
          <Select
            label={t('workspace')}
            value={bridge.agentWorkspaceId || focused}
            options={workspaceOptions}
            disabled={isBusy}
            onChange={(value) =>
              run(
                () => plugin.request('updateBot', { botId: bot.id, agentWorkspaceId: value === focused ? '' : value }),
                t('botUpdated')
              )
            }
          />
          <Row>
            <Button size="sm" variant="outline" icon="refresh" disabled={isBusy} onPress={loadWorkspaces}>
              {t('load')}
            </Button>
          </Row>
          <Select
            label={t('agentLabel')}
            value={bridge.agentKind}
            options={AGENT_SELECTION_KINDS.map((kind) => ({
              value: kind,
              label: kind === AUTO_AGENT ? t('agentAutoOption') : kind
            }))}
            disabled={isBusy}
            onChange={(value) =>
              run(
                () => plugin.request('updateBot', { botId: bot.id, agentKind: value as AgentSelectionKind }),
                t('botUpdated')
              )
            }
          />
          {bridge.agentKind === AUTO_AGENT ? (
            <Text muted size="xs">{t('resolvedAgentHint', { agent: bridge.resolvedAgentKind })}</Text>
          ) : null}
        </Stack>
      ) : null}
      <Collapsible
        title={t('webhookSection')}
        defaultOpen={false}
        description={bridge.hasWebhookUrl ? t('protected') : undefined}
      >
        <Stack gap="xs">
          <OrcaBotSelector
            value={bridge.orcaBotName}
            options={botOptions}
            noBotSelected={noBotSelected}
            isBusy={isBusy}
            botLoading={botLoading}
            onSelectBot={handleSelectOrcaBot}
            provisionButton={{
              disabled: isBusy || read(webhookProvisioning) || !bridge.orcaBotName,
              label: read(webhookProvisioning) ? t('webhookProvisioning') : t('webhookProvisionBtn'),
              onPress: () => provisionWebhook(bridge.orcaBotName, bot.id)
            }}
          />
          {bridge.webhookAutomation &&
          (!bridge.orcaBotName ||
            bridge.webhookAutomation.botName.toLowerCase() === bridge.orcaBotName.toLowerCase()) ? (
            <Callout
              tone={bridge.hasWebhookUrl ? 'success' : 'accent'}
              title={t(webhookProvisionActionKey(bridge.webhookAutomation.action), {
                name: bridge.webhookAutomation.automationName
              })}
            >
              <Text size="xs">{t('webhookCopyUrlGuide')}</Text>
            </Callout>
          ) : null}
          {provisionErr ? (
            <Callout tone="danger" title={t('webhookProvisionFailed')}>
              <Text size="xs">{provisionErr}</Text>
              <Text muted size="xs">{t('webhookFallbackHint')}</Text>
            </Callout>
          ) : null}
          <Input
            label={t('hookUrl')}
            type="password"
            value={webhookText}
            placeholder={bridge.hasWebhookUrl ? t('replace') : 'https://…'}
            invalid={webhookCheck !== null && !webhookCheck.ok}
            onChange={(value) => set(webhookDrafts, { ...read(webhookDrafts), [bot.id]: value })}
            onSubmit={() => saveWebhook(bot.id)}
          />
          {webhookCheck && !webhookCheck.ok ? <Text tone="danger" size="xs">{t(webhookCheck.error)}</Text> : null}
          <Row gap="xs">
            <Button size="sm" disabled={isBusy || !webhookCheck?.ok} onPress={() => saveWebhook(bot.id)}>
              {t('saveHook')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              tone="danger"
              disabled={isBusy || !bridge.hasWebhookUrl}
              onPress={() => run(() => plugin.request('clearWebhookUrl', { botId: bot.id }), t('removed'))}
            >
              {t('clearHook')}
            </Button>
          </Row>
        </Stack>
      </Collapsible>
      {bridge.mode !== 'off' ? (
        <Stack gap="xs">
          <Collapsible
            title={t('channelsAdvanced')}
            description={
              bridge.channels.length > 0
                ? t('channelsFiltered', { n: bridge.channels.length })
                : t('allChannelsSummary')
            }
          >
            <Stack gap="xs">
              <Input
                label={t('channels')}
                value={channels}
                placeholder={t('all')}
                invalid={!channelsOk}
                onChange={(value) => set(channelsDrafts, { ...read(channelsDrafts), [bot.id]: value })}
                onSubmit={() => saveChannels(bot.id)}
              />
              <Row>
                <Button
                  size="sm"
                  disabled={isBusy || !channelsOk || read(channelsDrafts)[bot.id] === undefined}
                  onPress={() => saveChannels(bot.id)}
                >
                  {t('saveChannels')}
                </Button>
              </Row>
            </Stack>
          </Collapsible>
          <LastForward bridge={bridge} />
        </Stack>
      ) : null}
      <Collapsible
        title={t('manual')}
        description={bot.hasToken ? t('protected') : t('pasteToken')}
      >
        <Stack gap="xs">
          <Button size="sm" variant="outline" disabled={isBusy} onPress={() => startBotReauth(bot)}>
            {t('link')}
          </Button>
          <Input
            label={t('token')}
            type="password"
            value={tokenText}
            placeholder={bot.hasToken ? t('replace') : t('pasteToken')}
            onChange={(value) => set(tokenDrafts, { ...read(tokenDrafts), [bot.id]: value })}
            onSubmit={() => saveToken(bot.id)}
          />
          <Row gap="xs">
            <Button size="sm" disabled={isBusy || tokenText.trim() === ''} onPress={() => saveToken(bot.id)}>
              {t('saveToken')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              tone="danger"
              disabled={isBusy || !bot.hasToken}
              onPress={() => run(() => plugin.request('clearToken', { botId: bot.id }), t('removed'))}
            >
              {t('clearToken')}
            </Button>
          </Row>
        </Stack>
      </Collapsible>
    </Stack>
  )
}

function BotCard({ bot, isBusy }: { bot: BotProfileState; isBusy: boolean }) {
  const isEditing = read(editingBotId) === bot.id
  const isConfirmingDelete = read(confirmDeleteBotId) === bot.id
  const hasOverlap =
    bot.autoForward.mode === 'orca-bot' && (bot.autoForward.overlappingWebhooks?.length ?? 0) > 0
  const workspaceName = sanitizeDisplayLabel(bot.workspaceName)
  const statusTone = tones[bot.status] ?? 'neutral'
  const orcaBotName = bot.autoForward.orcaBotName ?? ''
  const modeSummary = orcaBotName
    ? `${t(bot.autoForward.mode)} · ${orcaBotName}`
    : t(bot.autoForward.mode)

  return (
    <Box border padding="sm" radius="md" background="card" gap="xs">
      <Row justify="between" align="center" gap="sm" wrap>
        <Row gap="sm" align="center">
          <BotAvatar name={bot.displayName} status={bot.status} />
          <Stack gap="none">
            <Text weight="semibold" size="sm">{bot.displayName}</Text>
            <Text muted size="xs">
              {workspaceName ? `${workspaceName} · ${modeSummary}` : modeSummary}
            </Text>
          </Stack>
        </Row>
        <Row gap="xs" wrap>
          <Badge tone={statusTone}>{t(bot.status)}</Badge>
          {hasOverlap ? <Badge tone="warning">{t('overlapBadge')}</Badge> : null}
        </Row>
      </Row>
      {bot.detail ? (
        <Text
          tone={bot.status === 'auth_failed' || bot.status === 'error' ? 'danger' : 'warning'}
          size="xs"
        >
          {bot.detail}
        </Text>
      ) : null}
      <Row gap="xs" align="center" wrap>
        <Switch
          label={t('botEnabled')}
          checked={bot.enabled}
          disabled={isBusy}
          onChange={(enabled) =>
            run(() => plugin.request('toggleBotEnabled', { botId: bot.id, enabled }), '')
          }
        />
        <Button
          size="sm"
          variant="outline"
          icon="settings"
          disabled={isBusy}
          onPress={() => {
            set(confirmDeleteBotId, null)
            if (!isEditing) set(showAddBot, false)
            set(editingBotId, isEditing ? null : bot.id)
          }}
        >
          {isEditing ? t('closeSettings') : t('editBot')}
        </Button>
        <Button
          size="sm"
          variant="outline"
          icon="refresh"
          disabled={isBusy || !bot.enabled || !bot.hasToken}
          onPress={() => run(() => plugin.request('reconnectBot', { botId: bot.id }), t('connecting'))}
        >
          {t('reconnectBot')}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          tone="danger"
          icon="delete"
          disabled={isBusy}
          onPress={() => set(confirmDeleteBotId, isConfirmingDelete ? null : bot.id)}
        >
          {t('deleteBot')}
        </Button>
      </Row>
      {isConfirmingDelete ? (
        <Callout tone="danger" title={t('deleteBotConfirmTitle', { name: bot.displayName })}>
          <Stack gap="xs">
            <Text size="xs">{t('deleteBotConfirmBody')}</Text>
            <Row gap="xs">
              <Button
                size="sm"
                tone="danger"
                disabled={isBusy}
                onPress={() => confirmDeleteBot(bot.id)}
              >
                {t('deleteBotConfirm')}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={isBusy}
                onPress={() => set(confirmDeleteBotId, null)}
              >
                {t('cancel')}
              </Button>
            </Row>
          </Stack>
        </Callout>
      ) : null}
      {isEditing ? <BotSettingsEditor bot={bot} isBusy={isBusy} /> : null}
    </Box>
  )
}

function AddBotSection({
  current,
  isBusy,
  initial
}: {
  current: BotState
  isBusy: boolean
  initial: boolean
}) {
  const bots = current.bots ?? []
  const serverText = resolveAddServerUrl(current)
  const serverCheck = serverText.trim() ? parseServerUrl(serverText) : null
  const labelText = read(addLabelDraft)
  const tokenText = read(addTokenDraft)
  const selectedOrcaBotName = read(addOrcaBotName)
  const { noBotSelected, options: botOptions, loadedBots } = buildOnboardingOrcaBotOptions(
    bots,
    selectedOrcaBotName
  )
  const botLoading = read(orcaBotsLoading)
  const matchedOrcaBot = findSelectedOrcaBot(selectedOrcaBotName)
  const linkedProfiles = selectedOrcaBotName
    ? findLinkedProfilesForOrcaBot(bots, {
        id: matchedOrcaBot?.id ?? null,
        name: selectedOrcaBotName
      })
    : []
  const auth = current.deviceAuth?.status
  const authorizing = auth === 'pending' || auth === 'saving'

  return (
    <Box border padding="sm" radius="md" background="muted" gap="sm">
      <Row justify="between" align="center">
        <Text weight="semibold" size="sm">{t('addBotTitle')}</Text>
        {!initial ? (
          <Button
            size="xs"
            variant="ghost"
            disabled={isBusy || authorizing}
            onPress={() => {
              addBotAuthPending = false
              set(addOrcaBotName, '')
              set(addServerDraft, null)
              set(showAddBot, false)
            }}
          >
            {t('cancel')}
          </Button>
        ) : null}
      </Row>
      {auth === 'denied' ? <Text tone="danger" size="xs">{t('denied')}</Text> : null}
      {auth === 'expired' ? <Text tone="warning" size="xs">{t('expired')}</Text> : null}
      {auth === 'error' ? <Text tone="danger" size="xs">{t('authError')}</Text> : null}
      {authorizing ? (
        <Approval current={current} />
      ) : (
        <Stack gap="sm">
          <Stack gap="xs">
            <Select
              label={t('onboardingOrcaBotLabel')}
              value={selectedOrcaBotName || noBotSelected}
              options={botOptions}
              disabled={isBusy}
              onChange={(next) => set(addOrcaBotName, next === noBotSelected ? '' : next)}
            />
            <Row>
              <Button
                size="sm"
                variant="outline"
                icon="refresh"
                disabled={isBusy || botLoading}
                onPress={() => loadOrcaBots(false)}
              >
                {t('loadOrcaBots')}
              </Button>
            </Row>
            {selectedOrcaBotName && linkedProfiles.length > 0 ? (
              <Callout tone="warning" title={t('orcaBotDuplicateTitle')}>
                <Text size="xs">
                  {t('orcaBotDuplicateHint', {
                    bot: selectedOrcaBotName,
                    names: linkedProfiles.map((profile) => profile.displayName).join(', ')
                  })}
                </Text>
              </Callout>
            ) : selectedOrcaBotName ? (
              <Text muted size="xs">{t('onboardingSelectedBotHint', { bot: selectedOrcaBotName })}</Text>
            ) : loadedBots !== null && loadedBots.length === 0 ? (
              <Text muted size="xs">{t('onboardingNoOrcaBotsFallback')}</Text>
            ) : (
              <Text muted size="xs">{t('onboardingPickOrcaBotHint')}</Text>
            )}
          </Stack>
          <Input
            label={t('server')}
            value={serverText}
            placeholder="https://app.stryl.dev"
            invalid={serverCheck !== null && !serverCheck.ok}
            disabled={isBusy}
            onChange={(value) => set(addServerDraft, value)}
          />
          {serverCheck && !serverCheck.ok ? <Text tone="danger" size="xs">{t(serverCheck.error)}</Text> : null}
          <Button disabled={isBusy || !serverCheck?.ok} onPress={() => startAddBotDeviceAuth(current)}>
            {t('link')}
          </Button>
          <Collapsible title={t('manual')} description={t('pasteToken')}>
            <Stack gap="xs">
              <Input
                label={t('botLabel')}
                value={labelText}
                placeholder={t('botLabelPlaceholder')}
                maxLength={80}
                disabled={isBusy}
                onChange={(value) => set(addLabelDraft, value)}
              />
              <Input
                label={t('token')}
                type="password"
                value={tokenText}
                placeholder={t('pasteToken')}
                disabled={isBusy}
                onChange={(value) => set(addTokenDraft, value)}
                onSubmit={() => addBotWithToken(current)}
              />
              <Row>
                <Button
                  size="sm"
                  disabled={isBusy || !serverCheck?.ok || tokenText.trim() === ''}
                  onPress={() => addBotWithToken(current)}
                >
                  {t('addBotWithToken')}
                </Button>
              </Row>
            </Stack>
          </Collapsible>
        </Stack>
      )}
    </Box>
  )
}

function MultiBotPanel({ current }: { current: BotState }) {
  const bots = current.bots ?? []
  const isBusy = read(busy)
  const message = read(notice)
  const enabledBots = bots.filter((b) => b.enabled)
  const onlineCount = enabledBots.filter((b) => b.status === 'connected').length
  const hasAuthFail = enabledBots.some((b) => b.status === 'auth_failed')
  const hasIssue = enabledBots.some((b) => b.status === 'error' || b.status === 'reconnecting')
  const headerTone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' =
    bots.length === 0
      ? 'warning'
      : bots.length === 1
        ? tones[bots[0].status]
        : enabledBots.length === 0
          ? 'neutral'
          : hasAuthFail
            ? 'danger'
            : onlineCount === enabledBots.length
              ? 'success'
              : onlineCount > 0 || hasIssue
                ? 'warning'
                : 'neutral'
  const headerLabel =
    bots.length === 0
      ? t('not_configured')
      : bots.length === 1
        ? t(bots[0].status)
        : t('botsSummary', { online: onlineCount, total: enabledBots.length })
  const auth = current.deviceAuth?.status
  const authorizing = auth === 'pending' || auth === 'saving'
  const addingOpen = read(showAddBot)
  const addDrawerOpen = bots.length === 0 || addingOpen

  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading>Stryl Bot</Heading>
        <Badge tone={headerTone}>{headerLabel}</Badge>
      </Row>
      <Select
        label={t('language')}
        value={current.language}
        options={[
          { value: 'auto', label: t('auto') },
          ...Object.entries(nativeNames).map(([value, label]) => ({ value, label }))
        ]}
        disabled={isBusy}
        onChange={(language) => {
          if (isLanguage(language)) return run(() => plugin.request('saveLanguage', { language }), '')
        }}
      />
      {message ? <Text tone={message.tone} size="sm">{message.text}</Text> : null}
      <Card title={t('botsTitle')}>
        <Stack gap="sm">
          <Row gap="xs" wrap>
            {bots.length > 0 ? (
              <Button
                size="sm"
                icon="add"
                disabled={isBusy}
                onPress={() => {
                  const nextOpen = !addingOpen
                  set(confirmDeleteBotId, null)
                  if (nextOpen) {
                    set(editingBotId, null)
                    set(addOrcaBotName, '')
                    set(addServerDraft, null)
                    if (read(orcaBots) === null && !read(orcaBotsLoading)) {
                      void loadOrcaBots(true)
                    }
                  }
                  set(showAddBot, nextOpen)
                }}
              >
                {t('addBot')}
              </Button>
            ) : null}
            <Button variant="ghost" size="sm" icon="open-external" disabled={!current.serverUrl} onPress={() => openStryl()}>
              {t('open')}
            </Button>
          </Row>
          {!addDrawerOpen && auth === 'denied' ? <Text tone="danger" size="xs">{t('denied')}</Text> : null}
          {!addDrawerOpen && auth === 'expired' ? <Text tone="warning" size="xs">{t('expired')}</Text> : null}
          {!addDrawerOpen && auth === 'error' ? <Text tone="danger" size="xs">{t('authError')}</Text> : null}
          {authorizing && !addDrawerOpen ? <Approval current={current} /> : null}
          {addDrawerOpen ? <AddBotSection current={current} isBusy={isBusy} initial={bots.length === 0} /> : null}
          {bots.length > 0 ? (
            <Stack gap="sm">
              {bots.map((bot) => (
                <BotCard key={bot.id} bot={bot} isBusy={isBusy} />
              ))}
            </Stack>
          ) : null}
        </Stack>
      </Card>
      <IdleSessionsCard current={current} isBusy={isBusy} />
      <Card title={t('feed')}>
        <FeedList feed={current.feed} bots={bots} />
      </Card>
    </Stack>
  )
}

export default function Panel() {
  const current = read(state)
  if (!current) {
    return <Text muted>{read(notice)?.text ?? t('loading')}</Text>
  }
  if (Array.isArray(current.bots)) {
    return <MultiBotPanel current={current} />
  }

  // Legacy single-bot view preserved for older mocked state fixtures omitting `bots`.
  const view = { tone: tones[current.status], label: t(current.status) }
  const draft = read(serverDraft) ?? current.serverUrl
  const draftCheck = draft.trim() ? parseServerUrl(draft) : null
  const isBusy = read(busy)
  const live = current.status === 'connected' || current.status === 'connecting' || current.status === 'reconnecting'
  const message = read(notice)
  const auth = current.deviceAuth?.status
  const authorizing = auth === 'pending' || auth === 'saving'
  const botDisplayName = resolveBotDisplayName(current)
  const workspaceName = sanitizeDisplayLabel(current.workspaceName)
  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading>Stryl Bot</Heading>
        <Badge tone={view.tone}>{view.label}</Badge>
      </Row>
      <Select
        label={t('language')}
        value={current.language}
        options={[
          { value: 'auto', label: t('auto') },
          ...Object.entries(nativeNames).map(([value, label]) => ({ value, label }))
        ]}
        disabled={isBusy}
        onChange={(language) => {
          if (isLanguage(language)) return run(() => plugin.request('saveLanguage', { language }), '')
        }}
      />
      {current.detail ? (
        <Callout tone={current.status === 'auth_failed' ? 'danger' : 'warning'} title={view.label}>
          {current.detail}
        </Callout>
      ) : null}
      {message ? <Text tone={message.tone} size="sm">{message.text}</Text> : null}
      <Card title={t('link')}>
        <Stack gap="sm">
          {botDisplayName && workspaceName ? (
            <Text>{`${botDisplayName} · ${workspaceName}`}</Text>
          ) : botDisplayName ? (
            <Text>{botDisplayName}</Text>
          ) : null}
          {auth === 'denied' ? <Text tone="danger">{t('denied')}</Text> : null}
          {auth === 'expired' ? <Text tone="warning">{t('expired')}</Text> : null}
          {auth === 'error' ? <Text tone="danger">{t('authError')}</Text> : null}
          {authorizing ? <Approval current={current} /> : (
            <Stack gap="xs">
              <Input
                label={t('server')}
                value={draft}
                placeholder="https://app.stryl.dev"
                invalid={draftCheck !== null && !draftCheck.ok}
                onChange={(value) => set(serverDraft, value)}
                onSubmit={saveServer}
              />
              {draftCheck && !draftCheck.ok ? <Text tone="danger" size="xs">{t(draftCheck.error)}</Text> : null}
              <Button disabled={isBusy || !draftCheck?.ok} onPress={() => linkOrConnect(current, live)}>
                {t('link')}
              </Button>
              <Button variant="ghost" size="sm" disabled={isBusy || !draftCheck?.ok} onPress={saveServer}>
                {t('saveUrl')}
              </Button>
            </Stack>
          )}
        </Stack>
      </Card>
      <Row gap="xs">
        <Button
          variant="outline"
          icon="stop"
          disabled={isBusy || !live}
          onPress={() => run(() => plugin.request('disconnect'), t('disconnected'))}
        >
          {t('disconnect')}
        </Button>
        <Button variant="ghost" icon="open-external" disabled={!current.serverUrl} onPress={() => openStryl()}>
          {t('open')}
        </Button>
      </Row>
      <Collapsible
        title={t('manual')}
        disabled={authorizing}
        description={current.hasToken ? t('protected') : t('pasteToken')}
      >
        <Stack gap="xs">
          <Input
            label={t('token')}
            type="password"
            value={read(tokenDraft)}
            placeholder={current.hasToken ? t('replace') : t('pasteToken')}
            onChange={(value) => set(tokenDraft, value)}
            onSubmit={() => saveToken()}
          />
          <Row gap="xs">
            <Button size="sm" disabled={isBusy || read(tokenDraft).trim() === ''} onPress={() => saveToken()}>
              {t('saveToken')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              tone="danger"
              disabled={isBusy || !current.hasToken}
              onPress={() => run(() => plugin.request('clearToken'), t('removed'))}
            >
              {t('clearToken')}
            </Button>
          </Row>
        </Stack>
      </Collapsible>
      <BridgeCard bridge={current.autoForward} isBusy={isBusy} />
      <IdleSessionsCard current={current} isBusy={isBusy} />
      <Card title={t('feed')}>
        <FeedList feed={current.feed} />
      </Card>
    </Stack>
  )
}
