// Stryl Bot panel: Orca components, no build step. The worker (src/main.ts) owns the socket and
// the token; this panel only hands a newly typed token over once and then forgets it.
import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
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
import { AGENT_KINDS, parseChannelList, parseServerUrl, parseWebhookUrl, type AutoForwardMode } from './config'
import type { AutoForwardState, BotState, ConnectionStatus, FeedItem, WorkspaceOption } from './protocol'

const state = atom<BotState | null>(null)
const serverDraft = atom<string | null>(null)
const tokenDraft = atom('')
const webhookDraft = atom('')
const channelsDraft = atom<string | null>(null)
const workspaces = atom<WorkspaceOption[] | null>(null)
const replyTo = atom<string | null>(null)
const replyDraft = atom('')
const notice = atom<{ tone: 'success' | 'danger'; text: string } | null>(null)
const busy = atom(false)

const MODE_OPTIONS: { value: AutoForwardMode; label: string }[] = [
  { value: 'off', label: 'Off' },
  { value: 'webhook', label: 'Webhook' },
  { value: 'agent', label: 'Orca agent' }
]

const STATUS_VIEW: Record<ConnectionStatus, { label: string; tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' }> = {
  not_configured: { label: 'Not set up', tone: 'warning' },
  disconnected: { label: 'Disconnected', tone: 'neutral' },
  connecting: { label: 'Connecting', tone: 'accent' },
  connected: { label: 'Online', tone: 'success' },
  reconnecting: { label: 'Reconnecting', tone: 'warning' },
  auth_failed: { label: 'Sign in again', tone: 'danger' },
  error: { label: 'Error', tone: 'danger' }
}

async function refresh(): Promise<void> {
  set(state, await plugin.request('getState'))
}

async function run(action: () => Promise<{ ok: boolean; error?: string }>, success: string): Promise<boolean> {
  set(busy, true)
  try {
    const result = await action()
    set(notice, result.ok ? { tone: 'success', text: success } : { tone: 'danger', text: result.error ?? 'Failed.' })
    await refresh()
    return result.ok
  } catch (error) {
    set(notice, { tone: 'danger', text: (error as Error).message || 'Failed.' })
    return false
  } finally {
    set(busy, false)
  }
}

async function saveServer(): Promise<void> {
  const draft = read(serverDraft) ?? read(state)?.serverUrl ?? ''
  const ok = await run(() => plugin.request('saveServerUrl', { serverUrl: draft }), 'Server URL saved.')
  if (ok) set(serverDraft, null)
}

async function saveToken(): Promise<void> {
  const token = read(tokenDraft)
  // Clear the field before the round trip so the token never lingers in panel state.
  set(tokenDraft, '')
  await run(() => plugin.request('saveToken', { token }), 'Token saved in Orca secrets.')
}

async function saveWebhook(): Promise<void> {
  const url = read(webhookDraft)
  // Like the token: the URL may hold a secret, so it leaves panel state before the round trip.
  set(webhookDraft, '')
  await run(() => plugin.request('saveWebhookUrl', { url }), 'Webhook URL saved in Orca secrets.')
}

async function saveChannels(): Promise<void> {
  const channels = read(channelsDraft) ?? read(state)?.autoForward.channels.join(', ') ?? ''
  const ok = await run(() => plugin.request('saveAutoForward', { channels }), 'Channel list saved.')
  if (ok) set(channelsDraft, null)
}

async function loadWorkspaces(): Promise<void> {
  set(busy, true)
  try {
    const result = await plugin.request('listWorkspaces')
    set(workspaces, result.workspaces)
    if (!result.ok) set(notice, { tone: 'danger', text: result.error ?? 'Could not list workspaces.' })
  } catch (error) {
    set(notice, { tone: 'danger', text: (error as Error).message || 'Could not list workspaces.' })
  } finally {
    set(busy, false)
  }
}

async function sendReply(item: FeedItem): Promise<void> {
  const text = read(replyDraft)
  const ok = await run(
    () => plugin.request('sendReply', { channelId: item.channelId, text, threadTs: item.threadTs ?? item.messageId }),
    'Reply sent.'
  )
  if (ok) {
    set(replyDraft, '')
    set(replyTo, null)
  }
}

async function openStryl(): Promise<void> {
  const parsed = parseServerUrl(read(state)?.serverUrl ?? '')
  if (!parsed.ok) {
    set(notice, { tone: 'danger', text: parsed.error })
    return
  }
  // Only ever from this button's press: Orca refuses openExternal without a gesture.
  await shell.openExternal(parsed.baseUrl)
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('stateChanged', (next) => set(state, next)))
  void refresh().catch((error) => set(notice, { tone: 'danger', text: (error as Error).message }))
}

function FeedList({ feed }: { feed: FeedItem[] }) {
  if (feed.length === 0) {
    return (
      <EmptyState
        icon="bell"
        title="No mentions yet"
        description="@mentions of the bot and direct messages show up here."
      />
    )
  }
  const selected = read(replyTo)
  const item = feed.find((entry) => entry.eventId === selected) ?? null
  return (
    <Stack gap="sm">
      <List label="Recent mentions and DMs">
        {feed.map((entry) => (
          <ListItem
            title={`${entry.event === 'dm' ? 'DM' : '@mention'} · ${entry.senderName}`}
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
            label={`Reply to ${item.senderName}`}
            value={read(replyDraft)}
            rows={3}
            maxLength={4000}
            placeholder="Write a reply…"
            onChange={(value) => set(replyDraft, value)}
          />
          <Row gap="xs">
            <Button icon="next" disabled={read(busy) || read(replyDraft).trim() === ''} onPress={() => sendReply(item)}>
              Send reply
            </Button>
            <Button variant="ghost" onPress={() => set(replyTo, null)}>
              Cancel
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
        Nothing forwarded yet. At most {String(bridge.ratePerMinute)} forwards a minute; more are dropped.
      </Text>
    )
  }
  return (
    <Stack gap="xs">
      <Text tone={last.ok ? 'success' : 'danger'} size="sm">
        {last.ok ? 'Last forward succeeded' : 'Last forward failed'} <RelativeTime at={last.at} muted />
      </Text>
      <Text muted size="xs">{last.detail}</Text>
      {bridge.dropped > 0 ? (
        <Text tone="warning" size="xs">
          {`${bridge.dropped} event${bridge.dropped === 1 ? '' : 's'} dropped by the rate limit.`}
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
    workspaceOptions.unshift({ value: bridge.agentWorkspaceId, label: `Saved: ${bridge.agentWorkspaceId}`.slice(0, 200) })
  }
  return (
    <Card
      title="Auto-reply bridge"
      description="Hand each new @mention or DM to a webhook or an Orca agent. The bot's own messages and repeats are never forwarded."
    >
      <Stack gap="sm">
        <Select
          label="Auto-forward mode"
          value={bridge.mode}
          options={MODE_OPTIONS}
          disabled={isBusy}
          onChange={(value) =>
            run(() => plugin.request('saveAutoForward', { mode: value as AutoForwardMode }), 'Bridge mode saved.')
          }
        />
        {bridge.mode === 'webhook' ? (
          <Stack gap="xs">
            <Text muted size="xs">
              {bridge.hasWebhookUrl
                ? 'A webhook URL is saved in Orca secrets (OS key store). It is never shown again.'
                : 'Paste the webhook URL. https:// only; http:// for localhost.'}
            </Text>
            <Input
              label="Webhook URL"
              type="password"
              value={webhookText}
              placeholder={bridge.hasWebhookUrl ? 'Saved (paste to replace)' : 'https://…'}
              invalid={webhookCheck !== null && !webhookCheck.ok}
              onChange={(value) => set(webhookDraft, value)}
              onSubmit={() => saveWebhook()}
            />
            {webhookCheck && !webhookCheck.ok ? <Text tone="danger" size="xs">{webhookCheck.error}</Text> : null}
            <Row gap="xs">
              <Button size="sm" disabled={isBusy || !webhookCheck?.ok} onPress={saveWebhook}>
                Save webhook
              </Button>
              <Button
                size="sm"
                variant="ghost"
                tone="danger"
                disabled={isBusy || !bridge.hasWebhookUrl}
                onPress={() => run(() => plugin.request('clearWebhookUrl'), 'Webhook URL removed.')}
              >
                Clear webhook
              </Button>
            </Row>
          </Stack>
        ) : null}
        {bridge.mode === 'agent' ? (
          <Stack gap="xs">
            {workspaceOptions.length > 0 ? (
              <Select
                label="Workspace"
                value={bridge.agentWorkspaceId || undefined}
                placeholder="Pick a workspace"
                options={workspaceOptions}
                disabled={isBusy}
                onChange={(value) =>
                  run(() => plugin.request('saveAutoForward', { agentWorkspaceId: value }), 'Workspace saved.')
                }
              />
            ) : (
              <Text muted size="xs">Load your workspaces, then pick the one agents start in.</Text>
            )}
            <Row>
              <Button size="sm" variant="outline" icon="refresh" disabled={isBusy} onPress={loadWorkspaces}>
                Load workspaces
              </Button>
            </Row>
            <Select
              label="Agent"
              value={bridge.agentKind}
              options={AGENT_KINDS.map((kind) => ({ value: kind, label: kind }))}
              disabled={isBusy}
              onChange={(value) =>
                run(
                  () => plugin.request('saveAutoForward', { agentKind: value as (typeof AGENT_KINDS)[number] }),
                  'Agent saved.'
                )
              }
            />
          </Stack>
        ) : null}
        {bridge.mode !== 'off' ? (
          <Stack gap="xs">
            <Input
              label="Only these channels"
              value={channels}
              placeholder="All channels (or C123, C456)"
              invalid={!channelsOk}
              onChange={(value) => set(channelsDraft, value)}
              onSubmit={() => saveChannels()}
            />
            <Row>
              <Button size="sm" disabled={isBusy || !channelsOk || read(channelsDraft) === null} onPress={saveChannels}>
                Save channels
              </Button>
            </Row>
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
    return <Text muted>Loading Stryl Bot…</Text>
  }
  const view = STATUS_VIEW[current.status]
  const draft = read(serverDraft) ?? current.serverUrl
  const draftCheck = draft.trim() ? parseServerUrl(draft) : null
  const isBusy = read(busy)
  const live = current.status === 'connected' || current.status === 'connecting' || current.status === 'reconnecting'
  const message = read(notice)
  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading>Stryl Bot</Heading>
        <Badge tone={view.tone}>{view.label}</Badge>
      </Row>
      {current.detail ? (
        <Callout tone={current.status === 'auth_failed' ? 'danger' : 'warning'} title={view.label}>
          {current.detail}
        </Callout>
      ) : null}
      {message ? <Text tone={message.tone} size="sm">{message.text}</Text> : null}
      <Row gap="xs">
        <Button
          icon="play"
          disabled={isBusy || live || !current.hasToken}
          onPress={() => run(() => plugin.request('connect'), 'Connecting…')}
        >
          Connect
        </Button>
        <Button
          variant="outline"
          icon="stop"
          disabled={isBusy || !live}
          onPress={() => run(() => plugin.request('disconnect'), 'Disconnected.')}
        >
          Disconnect
        </Button>
        <Button variant="ghost" icon="open-external" disabled={!current.serverUrl} onPress={openStryl}>
          Open Stryl
        </Button>
      </Row>
      <Card title="Server" description="Stryl cloud or your self-hosted server. https:// only; http:// for localhost.">
        <Stack gap="xs">
          <Input
            label="Server URL"
            value={draft}
            placeholder="https://app.stryl.dev"
            invalid={draftCheck !== null && !draftCheck.ok}
            onChange={(value) => set(serverDraft, value)}
            onSubmit={() => saveServer()}
          />
          {draftCheck && !draftCheck.ok ? <Text tone="danger" size="xs">{draftCheck.error}</Text> : null}
          <Row>
            <Button size="sm" disabled={isBusy || !draftCheck?.ok} onPress={saveServer}>
              Save URL
            </Button>
          </Row>
        </Stack>
      </Card>
      <Card
        title="Bot token"
        description={current.hasToken ? 'A token is saved in Orca secrets.' : 'Paste the token of a Stryl bot.'}
      >
        <Stack gap="xs">
          <Input
            label="Bot token"
            type="password"
            value={read(tokenDraft)}
            placeholder={current.hasToken ? 'Saved (paste to replace)' : 'Paste bot token'}
            onChange={(value) => set(tokenDraft, value)}
            onSubmit={() => saveToken()}
          />
          <Row gap="xs">
            <Button size="sm" disabled={isBusy || read(tokenDraft).trim() === ''} onPress={saveToken}>
              Save token
            </Button>
            <Button
              size="sm"
              variant="ghost"
              tone="danger"
              disabled={isBusy || !current.hasToken}
              onPress={() => run(() => plugin.request('clearToken'), 'Token removed.')}
            >
              Clear token
            </Button>
          </Row>
        </Stack>
      </Card>
      <BridgeCard bridge={current.autoForward} isBusy={isBusy} />
      <Card title="Mentions and DMs">
        <FeedList feed={current.feed} />
      </Card>
    </Stack>
  )
}
