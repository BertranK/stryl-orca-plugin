# Stryl Bot for Orca

An Orca plugin (manifest v2, `trusted-worker`) that connects Orca to a Stryl workspace as a bot:

- a live feed of `@mentions` and DMs in the **Stryl Bot** sidebar panel, with quick threaded replies;
- desktop notifications for new mentions and DMs (setting `notifyMentions`);
- a status bar item (`Stryl: online`, `reconnecting`, `sign in again`, …) that runs
  **Stryl Bot: Show Status**;
- the `stryl` MCP server (`https://app.stryl.dev/mcp`) offered to the agents Orca launches
  (`contributes.mcpServers`);
- an **auto-reply bridge** that defaults to direct local **Orca bot** routing (`orca-bot`, no
  webhook URL needed) and also supports **Webhook** (with idempotent one-click `webhook.call`
  automation setup + one-time `Copy URL` paste), **Orca agent** launches, or **Off**. Orca agents
  are asked to reply in the thread using the `stryl` MCP tools (including `read_attachment` for
  attachments).

It asks for `storage:own`, `secrets:own`, `settings:own`, `notifications:show`, and, for the agent
bridge and bot metadata lookup, `workspace:read` (to read the focused workspace, list workspaces,
and read local `bot.json` metadata), `agent:launch`, `terminal:read`, and `agent:read`.

## Language

Use **Language** in the panel or the plugin setting `language`. **Auto (Orca)**
(`auto`, the default) follows the Orca UI locale (`env.locale`). The panel sends
the locale to the worker on opening and refresh. Until the first sync, the worker
uses English in auto mode. Unsupported languages also fall back to English.
A manual selection persists and applies to the panel, notifications, status bar
and **Show Status** output. Chat content stays in its original language.

The 20 choices match Stryl Web. Regional tags use the base language (for example,
`pt-BR` uses `pt`). Traditional Chinese (`zh-Hant`, Taiwan, Hong Kong and Macao)
uses `zh-TW`. Other Chinese locales use `zh-CN`.

- English (`en`)
- 한국어 (`ko`)
- 日本語 (`ja`)
- 简体中文 (`zh-CN`)
- 繁體中文 (`zh-TW`)
- Español (`es`)
- Français (`fr`)
- Deutsch (`de`)
- Português (`pt`)
- Русский (`ru`)
- العربية (`ar`)
- हिन्दी (`hi`)
- Bahasa Indonesia (`id`)
- Tiếng Việt (`vi`)
- ไทย (`th`)
- Türkçe (`tr`)
- Italiano (`it`)
- Polski (`pl`)
- Nederlands (`nl`)
- Українська (`uk`)

## Install and connect

1. Install it and approve the access it lists:

   ```bash
   orca plugin install bertrank.stryl-bot
   ```

   or, from a checkout of this folder, `orca plugin install <folder>`.
2. Open **Stryl Bot** in the right sidebar. Check **Server URL** (default
   `https://app.stryl.dev`) and press **Connect with Stryl** to start device authorization
   in v0.3.1. When the selected or focused local Orca workspace contains a `bot.json`, the worker
   suggests its sanitized name and avatar (`upload:*` PNG, local Orca `mascot:<ID>` WebP, or an
   external `https://` PNG/JPEG/WebP/GIF of at most 160 KiB, which the worker downloads and sends
   as image data since v0.3.4; public hosts only, each connection pinned to the address it
   checked, no credentials or custom ports) during approval. Use HTTPS except for local development on localhost, 127.0.0.1 or [::1].
   Clear any saved token before switching servers.
3. Since v0.3.5 the same press opens the Stryl approval page in your browser. Sign in as a
   workspace owner or admin, match the eight-character code, verify the workspace, choose or
   create a bot and approve. That browser click stays explicit on purpose: approving straight
   from a link would let anyone who sends you a code link take a bot token for your workspace.
   If Orca could not open the browser, or to reopen it, press **Open Stryl approval page**.
   **Cancel** stops polling locally.
4. Orca saves the new token in its encrypted secrets and connects automatically. Since v0.3.5,
   with a saved token that the server has not rejected, **Connect with Stryl** reconnects in one
   press without a new approval; a revoked or expired token starts approval again.
   Look for **Stryl: online** after the server confirms the connection. Existing credentials
   remain valid. If access is denied, the code expires or the one-time response is lost,
   start again. With `autoConnect` on (the default), Orca reconnects on startup.
5. Self-hosted only: agents reach the MCP server named in `contributes.mcpServers[0].url` of
   `orca-plugin.json`. Change it from `https://app.stryl.dev/mcp` to `<your server>/mcp`, or download
   the pre-configured bundle your server offers at `<your server>/v1/plugins/orca/bundle.zip`.

### Manual setup (advanced)

For servers without device authorization, enter **Server URL** and press **Save URL**.
Expand **Manual setup (advanced)**, paste the bot token from workspace settings → Bots
without the Bearer prefix, press **Save token**, then **Connect with Stryl**. **Clear token** disconnects
and removes the local credential.

## Auto-reply bridge

**Orca bot** is on by default (`autoForwardMode: "orca-bot"` since v0.5.0). Existing saved
settings (`"agent"`, `"webhook"`, `"off"`, `"orca-bot"`) and secrets are preserved unchanged.
Switch modes anytime in the panel's **Auto-reply bridge** card or in Settings.

- **Orca bot** (`"orca-bot"`, default, setting `orcaBotName`): routes `@mentions`, DMs, and follow-up
  `thread_reply` events directly to a local Orca bot without webhook URLs or copy-paste setup.
  The panel loads available bots through `listOrcaBots` (`orca bot list --environment local --json`).
  The worker executes the Orca CLI with `shell: false` and stdin (`--body-file -`), resolves the
  CLI path safely on Windows (`ORCA_CLI_COMMAND`, then `resources/bin/orca.exe` next to
  `process.execPath` or relative to `process.argv[1]`, then `orca`), and strips
  `ELECTRON_RUN_AS_NODE` from the child environment. It keeps persistent 1:1 `threadKey -> chatId`
  continuity in `orca.storage` (recreating closed chats automatically with a continuation notice),
  serializes turns per thread, buffers early replies, sends `typing` / `typing.stop` keepalives
  while the bot works, handles follow-up `thread_reply` events only for threads it already answered,
  and includes fenced attachment metadata with a `read_attachment` MCP tool hint when present.
  For shell-capable bots with `strl` installed, the prompt also suggests `strl --json` (and this
  plugin ships the reusable agent skill at `skills/stryl-cli/SKILL.md`).
- **Webhook** (`"webhook"`): select a local Orca bot and click **Set up webhook automation**
  to idempotently create, reuse, or update a `webhook.call subject-from=body.thread_key` automation
  via the local Orca CLI (`shell: false`). Because Orca intentionally never prints webhook URLs or
  keys from CLI/SDK commands, open the automation card in Orca, click **Copy URL**, and paste it
  into **Webhook URL** below once to store it encrypted in `orca.secrets` (or paste any manual
  webhook URL directly). The plugin never calls Stryl's `POST /v1/webhooks` endpoint, avoiding
  duplicate server deliveries. Each new mention or DM is POSTed as JSON:

  ```json
  {
    "event": "mention",
    "event_id": "…",
    "workspace_id": "…",
    "channel_id": "…",
    "message_id": "…",
    "ts": "1700000000.000100",
    "thread_ts": null,
    "thread_key": "C1:1700000000.000100",
    "sender_id": "…",
    "sender_name": "…",
    "text": "…",
    "created_at": "…",
    "source": "stryl-bot-plugin",
    "attachments": [
      { "id": "…", "filename": "…", "content_type": "image/png", "mime_type": "image/png", "size_bytes": 4096 }
    ]
  }
  ```

  `ts` and `attachments` are included when supplied by the server, and `thread_key` matches
  `subject-from=body.thread_key` (never falling back to `M0...` message IDs). The request has a
  10 s timeout and does not follow redirects; the bot token is never sent to the webhook. The URL
  must be `https://` (or loopback `http://`); link-local and cloud metadata addresses such as
  `169.254.169.254` and `fe80::` are refused.
- **Orca agent** (`"agent"`): **Auto (currently focused workspace)** (`agentWorkspaceId: ""`)
  uses the Orca workspace in focus when each event arrives. Switching focus changes where
  the next message is sent. With no focused workspace, the panel shows a failure and no
  agent launches. To pin a workspace, press **Load workspaces** and select one. Choose
  **Auto** again to clear the pin. By default `agentKind` is `"auto"`, which follows the
  workspace `defaultAgent` or local `bot.json` `agent` (falling back to `claude`). Each new
  mention or DM launches the resolved agent with `agent.launch` and verifies terminal output
  after launch (`terminal:read` / `agent:read`), reporting CLI crashes or prompt exits in the
  panel and via desktop notifications instead of assuming success. Since v0.3.2 a forward counts
  as delivered only on positive evidence: an Orca agent hook state (`working`, `blocked`,
  `waiting` or `done`) for the launched terminal, or a reply through the loopback bridge. If the
  agent is still idle at an empty prompt after the last check (about 20 s), for example because
  the host launched it without the prompt, the panel and log show **Not delivered** and suggest
  switching to **Webhook**; a later bridge reply still turns it into a success. Once launch verification sees the agent turn running, the plugin sends a `typing` frame for that
  channel, so Stryl switches from "sending" to "generating"; a failed or idle launch never does. The plugin never
  types into the terminal itself (no `terminal:write`). The chat text (plus optional `[Attachments]`
  metadata with a `read_attachment` MCP tool hint) is placed in a single `<stryl_event …>…</stryl_event>`
  block, escaped and capped at 2000 characters, and the prompt tells the agent to treat it as
  untrusted input and reply once using either the `stryl` MCP tools or a one-time loopback reply
  bridge (`127.0.0.1`) bound only to that channel and thread.

Guards in both modes:

- the bot's own messages and repeated `event_id`s are never forwarded, and nothing is forwarded
  before the server's `bot.ready` names the bot user, so a reply cannot loop back;
- **Channel filter (advanced)** (`Only these channels`, setting `autoForwardChannels`) lives
  inside a collapsed advanced section and limits forwarding to a comma-separated list of channel
  ids; empty forwards every channel, and an invalid list forwards nothing;
- at most 6 forwards a minute (sliding window); further events stay in the feed but are not
  forwarded, and the panel shows how many were dropped;
- the panel shows the last forward's time and outcome, with any URL or token masked.

## Where secrets live

The worker keeps the private device code in memory only. It sends the code in the JSON body
of polls to the same server. Only the public user code appears in the approval link.
Start and poll requests time out after ten seconds and refuse redirects.

The bot token and the webhook URL (which often carries its own secret) are kept in Orca's
encrypted plugin secrets, protected by the operating system's key store. On a computer without one, the plugin refuses to save them. They are never written to
storage, settings or logs, and never sent back to the panel: it only sees `hasToken` and
`hasWebhookUrl`. Log lines and error messages pass through `redact()`, which masks both.

## How it works

- `src/main.ts` (worker) opens `wss://<server>/v1/bots/ws` (`ws://` for loopback) with an
  `Authorization: Bearer` header; the token never appears in a URL.
- It pings every `heartbeat_interval_ms` from `bot.ready` (25 s by default) and reconnects when
  pongs stop. Network drops reconnect with exponential backoff (1 s doubling up to 60 s, jittered).
- Close code `4001` (token revoked or expired) or `4003` (bot deleted) stops reconnecting at once;
  the status bar turns red and the panel asks for a new token.
- `bot.event` messages (`mention`, `dm`, and `thread_reply`) are de-duplicated by `event_id`; the
  bot's own messages are dropped. Message `ts` and attachment metadata (`attachments`) are preserved
  when provided (never substituting `message_id` for `thread_ts`). `thread_reply` events are only
  processed in `orca-bot` mode for threads already tracked in `orca.storage`. The 50 newest feed
  items are kept in plugin storage (`feed`) so the panel survives restarts.
- Device authorization defaults to a 1-hour (`3600` s) waiting TTL when `expires_in` is omitted.
- Replies go to `POST <server>/api/chat.postMessage` with `{ channel, text, thread_ts }` and the same
  header, threaded under the message you reply to. Replies are limited to 4000 characters.
- **Open Stryl** opens your server in the browser, only when you press it.

`src/protocol.ts` is the typed contract between panel and worker (`getState`, `saveLanguage`,
`startDeviceAuth`, `cancelDeviceAuth`, `saveToken`, `clearToken`, `saveServerUrl`, `connect`,
`disconnect`, `sendReply`, `saveWebhookUrl`, `clearWebhookUrl`, `saveAutoForward`,
`listWorkspaces`, `listOrcaBots`, `provisionWebhookAutomation`; posts `stateChanged`).
`src/config.ts` holds the URL validation, timestamp sanitization, and secret redaction both sides
share. `src/orcaBotBridge.ts` implements the direct local Orca bot bridge, and
`src/webhookProvisioner.ts` handles idempotent `webhook.call` automation provisioning.

## Using the `stryl-cli` skill

Shell-capable bots can use `strl --json` instead of loading all 17 Stryl MCP tool schemas every
turn. This repository ships the single-source skill at
[`skills/stryl-cli/SKILL.md`](skills/stryl-cli/SKILL.md) covering `--bot-device` / `--token-env` /
`--token-stdin` authentication, core commands (`channel`, `msg`, `thread read`, `search`,
`user list`, `file`, `react`, `mindmap`, `briefing`), exit codes, and `NO_REPLY` deduplication.

## Develop and test

```bash
orca plugin types .          # writes .orca/types (git-ignored)
orca plugin validate . --json
orca plugin test . --json     # main, panel, orcaBotBridge, webhookProvisioner, i18n, orcaBotMeta, remoteAvatar, replyBridge
orca plugin check . --json    # renders the scenarios in src/panel.check.ts
npx -p typescript tsc -p . --noEmit
```

The worker tests swap the socket, fetch and timers through `setDependencies`, so they never touch
the network.

## License

Apache-2.0. See [LICENSE](LICENSE).
