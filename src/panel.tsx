// Stryl Bot panel: Orca components, no build step. The worker (src/main.ts) owns the socket and
// the token; this panel only hands a newly typed token over once and then forgets it.
import {
  atom,
  env,
  Badge,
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
  Text,
  Textarea,
  type PanelContext
} from 'orca'
import {
  AGENT_SELECTION_KINDS,
  AUTO_AGENT,
  isRawUserId,
  parseChannelList,
  parseServerUrl,
  parseWebhookUrl,
  resolveBotDisplayName,
  resolveEventThreadTs,
  sanitizeDisplayLabel,
  type AgentSelectionKind,
  type AutoForwardMode
} from './config'
import { isLanguage, nativeNames, resolveLocale, translate, type MessageKey } from './i18n'
import type { AutoForwardState, BotState, ConnectionStatus, FeedItem, OrcaBotOption, WorkspaceOption } from './protocol'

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
const replyTo = atom<string | null>(null)
const replyDraft = atom('')
const notice = atom<{ tone: 'success' | 'danger'; text: string } | null>(null)
const busy = atom(false)

function t(key: MessageKey, args?: Record<string, string | number>): string {
  return translate(resolveLocale(read(state)?.language, env.locale), key, args)
}

const tones: Record<ConnectionStatus, 'neutral' | 'accent' | 'success' | 'warning' | 'danger'> = {
  not_configured: 'warning',
  disconnected: 'neutral',
  connecting: 'accent',
  connected: 'success',
  reconnecting: 'warning',
  auth_failed: 'danger',
  error: 'danger'
}

async function refresh(): Promise<void> {
  const next = await plugin.request('getState', { hostLocale: env.locale })
  set(state, next)
  if ((next.autoForward.mode === 'orca-bot' || next.autoForward.mode === 'webhook') && read(orcaBots) === null) {
    void loadOrcaBots(true)
  }
}

async function run(action: () => Promise<{ ok: boolean; error?: string }>, success: string): Promise<boolean> {
  set(busy, true)
  try {
    const result = await action()
    set(notice, result.ok ? (success ? { tone: 'success', text: success } : null) : { tone: 'danger', text: result.error ?? t('failed') })
    await refresh()
    return result.ok
  } catch {
    set(notice, { tone: 'danger', text: t('failed') })
    return false
  } finally {
    set(busy, false)
  }
}

async function saveServer(): Promise<void> {
  const draft = read(serverDraft) ?? read(state)?.serverUrl ?? ''
  const ok = await run(() => plugin.request('saveServerUrl', { serverUrl: draft }), t('saved'))
  if (ok) set(serverDraft, null)
}

async function saveToken(): Promise<void> {
  const token = read(tokenDraft)
  // Clear the field before the round trip so the token never lingers in panel state.
  set(tokenDraft, '')
  await run(() => plugin.request('saveToken', { token }), t('saved'))
}

async function saveWebhook(): Promise<void> {
  const url = read(webhookDraft)
  // Like the token: the URL may hold a secret, so it leaves panel state before the round trip.
  set(webhookDraft, '')
  await run(() => plugin.request('saveWebhookUrl', { url }), t('saved'))
}

async function saveChannels(): Promise<void> {
  const channels = read(channelsDraft) ?? read(state)?.autoForward.channels.join(', ') ?? ''
  const ok = await run(() => plugin.request('saveAutoForward', { channels }), t('saved'))
  if (ok) set(channelsDraft, null)
}

async function loadWorkspaces(): Promise<void> {
  set(busy, true)
  try {
    const result = await plugin.request('listWorkspaces')
    set(workspaces, result.workspaces)
    if (!result.ok) set(notice, { tone: 'danger', text: result.error ?? t('failed') })
  } catch {
    set(notice, { tone: 'danger', text: t('failed') })
  } finally {
    set(busy, false)
  }
}

async function loadOrcaBots(quiet = false): Promise<void> {
  if (read(orcaBotsLoading)) return
  set(orcaBotsLoading, true)
  try {
    const result = await plugin.request('listOrcaBots')
    set(orcaBots, result.bots)
    if (!result.ok && !quiet) set(notice, { tone: 'danger', text: result.error ?? t('failed') })
    if (!quiet && read(state)?.autoForward.mode === 'orca-bot') {
      await refresh()
    }
  } catch {
    set(orcaBots, [])
    if (!quiet) set(notice, { tone: 'danger', text: t('failed') })
  } finally {
    set(orcaBotsLoading, false)
  }
}

async function provisionWebhook(botName: string): Promise<void> {
  if (!botName || read(webhookProvisioning)) return
  set(webhookProvisioning, true)
  set(webhookProvisionError, null)
  try {
    const result = await plugin.request('provisionWebhookAutomation', { botName })
    if (result.ok && result.automation) {
      const key: MessageKey =
        result.action === 'reused'
          ? 'webhookProvisionReused'
          : result.action === 'updated'
            ? 'webhookProvisionUpdated'
            : 'webhookProvisionCreated'
      set(notice, { tone: 'success', text: t(key, { name: result.automation.automationName }) })
    } else {
      set(webhookProvisionError, result.error ?? t('webhookProvisionFailed'))
    }
    await refresh()
  } catch {
    set(webhookProvisionError, t('webhookProvisionFailed'))
  } finally {
    set(webhookProvisioning, false)
  }
}

async function sendReply(item: FeedItem): Promise<void> {
  const text = read(replyDraft)
  const ok = await run(
    () => plugin.request('sendReply', { channelId: item.channelId, text, threadTs: resolveEventThreadTs(item) }),
    t('sent')
  )
  if (ok) {
    set(replyDraft, '')
    set(replyTo, null)
  }
}

async function openStryl(): Promise<void> {
  const parsed = parseServerUrl(read(state)?.serverUrl ?? '')
  if (!parsed.ok) {
    set(notice, { tone: 'danger', text: t(parsed.error) })
    return
  }
  // Only ever from this button's press: Orca refuses openExternal without a gesture.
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
    // Same press as "Connect with Stryl": open the approval page from the link the worker just
    // returned, before any state refresh, so it stays inside Orca's press window. If Orca refuses
    // (window passed, consent cancelled), "Open Stryl approval page" stays as the fallback.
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

// One primary action: a saved token that has not been rejected reconnects directly, anything
// else (no token, revoked token, a new server URL, or relinking while online) starts approval.
function reusesSavedToken(current: BotState, live: boolean): boolean {
  const draft = read(serverDraft)
  const serverChanged = draft !== null && !sameServer(draft, current.serverUrl)
  return current.hasToken && !live && current.status !== 'auth_failed' && !serverChanged
}

async function linkOrConnect(current: BotState, live: boolean): Promise<void> {
  if (reusesSavedToken(current, live)) {
    // An equivalent edit (say a trailing slash) changes nothing worth saving.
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
      <Text>{t('expires')} <RelativeTime at={auth.expiresAt} /></Text>
      <Button icon="open-external" onPress={() => shell.openExternal(auth.verificationUriComplete).catch(() => undefined)}>
        {t('approve')}
      </Button>
      <Text muted size="xs">{auth.verificationUri}</Text>
      <Button variant="outline" onPress={() => run(() => plugin.request('cancelDeviceAuth'), '')}>
        {t('cancel')}
      </Button>
    </Stack>
  )
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('stateChanged', (next) => {
    if (next.language !== read(state)?.language) set(notice, null)
    set(state, next)
  }))
  void refresh().catch(() => set(notice, { tone: 'danger', text: t('failed') }))
}

function FeedList({ feed }: { feed: FeedItem[] }) {
  if (feed.length === 0) {
    return (
      <EmptyState
        icon="bell"
        title={t('empty')}
        description={t('emptyHint')}
      />
    )
  }
  const senderLabel = (entry: FeedItem): string => {
    const cleaned = sanitizeDisplayLabel(entry.senderName, 120)
    return cleaned && !isRawUserId(cleaned) ? cleaned : t('unknownSender')
  }
  const selected = read(replyTo)
  const item = feed.find((entry) => entry.eventId === selected) ?? null
  return (
    <Stack gap="sm">
      <List label={t('feed')}>
        {feed.map((entry) => (
          <ListItem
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
          />
        ))}
      </List>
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

function BridgeCard({ bridge, isBusy }: { bridge: AutoForwardState; isBusy: boolean }) {
  const webhookText = read(webhookDraft)
  const webhookCheck = webhookText.trim() ? parseWebhookUrl(webhookText) : null
  const channels = read(channelsDraft) ?? bridge.channels.join(', ')
  const channelsOk = parseChannelList(channels) !== null
  const loaded = read(workspaces)
  const workspaceOptions = (loaded ?? []).map((ws) => ({
    value: ws.id,
    label: [ws.project, ws.name, ws.branch && ws.branch !== ws.name ? ws.branch : null]
      .filter(Boolean)
      .join(' · ')
      .slice(0, 200)
  }))
  if (bridge.agentWorkspaceId && !workspaceOptions.some((option) => option.value === bridge.agentWorkspaceId)) {
    workspaceOptions.unshift({ value: bridge.agentWorkspaceId, label: t('savedWorkspace') })
  }
  // Keep the panel-only value distinct even if a host workspace has the same ID.
  let focused = '__focused__'
  while (workspaceOptions.some((option) => option.value === focused)) focused += '_'
  workspaceOptions.unshift({ value: focused, label: t('focusedWorkspace') })
  const loadedBots = read(orcaBots)
  const botLoading = read(orcaBotsLoading)
  const botOptions = (loadedBots ?? []).map((bot) => {
    const meta = [bot.agent, bot.paused ? t('orcaBotPaused') : null].filter(Boolean).join(', ')
    return {
      value: bot.name,
      label: meta ? `${bot.name} (${meta})` : bot.name
    }
  })
  if (bridge.orcaBotName && !botOptions.some((option) => option.value === bridge.orcaBotName)) {
    botOptions.unshift({ value: bridge.orcaBotName, label: bridge.orcaBotName })
  }
  let noBotSelected = '__none__'
  while (botOptions.some((option) => option.value === noBotSelected)) noBotSelected += '_'
  botOptions.unshift({ value: noBotSelected, label: t('selectOrcaBot') })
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
            <Select
              label={t('orcaBotLabel')}
              value={bridge.orcaBotName || noBotSelected}
              options={botOptions}
              disabled={isBusy}
              onChange={(value) =>
                run(
                  () => plugin.request('saveAutoForward', { orcaBotName: value === noBotSelected ? '' : value }),
                  t('saved')
                )
              }
            />
            <Row>
              <Button size="sm" variant="outline" icon="refresh" disabled={isBusy || botLoading} onPress={() => loadOrcaBots(false)}>
                {t('loadOrcaBots')}
              </Button>
            </Row>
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
            <Select
              label={t('orcaBotLabel')}
              value={bridge.orcaBotName || noBotSelected}
              options={botOptions}
              disabled={isBusy}
              onChange={(value) => {
                set(webhookProvisionError, null)
                return run(
                  () => plugin.request('saveAutoForward', { orcaBotName: value === noBotSelected ? '' : value }),
                  t('saved')
                )
              }}
            />
            <Row gap="xs">
              <Button size="sm" variant="outline" icon="refresh" disabled={isBusy || botLoading} onPress={() => loadOrcaBots(false)}>
                {t('loadOrcaBots')}
              </Button>
              <Button
                size="sm"
                icon="zap"
                disabled={isBusy || read(webhookProvisioning) || !bridge.orcaBotName}
                onPress={() => provisionWebhook(bridge.orcaBotName)}
              >
                {read(webhookProvisioning) ? t('webhookProvisioning') : t('webhookProvisionBtn')}
              </Button>
            </Row>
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
                title={t(
                  bridge.webhookAutomation.action === 'reused'
                    ? 'webhookProvisionReused'
                    : bridge.webhookAutomation.action === 'updated'
                      ? 'webhookProvisionUpdated'
                      : 'webhookProvisionCreated',
                  { name: bridge.webhookAutomation.automationName }
                )}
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
              <Button size="sm" disabled={isBusy || !webhookCheck?.ok} onPress={saveWebhook}>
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
                  <Button size="sm" disabled={isBusy || !channelsOk || read(channelsDraft) === null} onPress={saveChannels}>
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

export default function Panel() {
  const current = read(state)
  if (!current) {
    return <Text muted>{read(notice)?.text ?? t('loading')}</Text>
  }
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
        <Button variant="ghost" icon="open-external" disabled={!current.serverUrl} onPress={openStryl}>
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
            <Button size="sm" disabled={isBusy || read(tokenDraft).trim() === ''} onPress={saveToken}>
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
      <Card title={t('feed')}>
        <FeedList feed={current.feed} />
      </Card>
    </Stack>
  )
}
