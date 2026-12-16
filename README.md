# Stryl Bot for Orca

An Orca plugin (manifest v2, `trusted-worker`) that connects Orca to a Stryl workspace as a bot:

- a live feed of `@mentions` and DMs in the **Stryl Bot** sidebar panel, with quick threaded replies;
- desktop notifications for new mentions and DMs (setting `notifyMentions`);
- a status bar item (`Stryl: online`, `reconnecting`, `sign in again`, …) that runs
  **Stryl Bot: Show Status**;
- the `stryl` MCP server (`https://app.stryl.dev/mcp`) offered to the agents Orca launches
  (`contributes.mcpServers`);
- an opt-in **auto-reply bridge** that hands each new mention or DM to a webhook, or to an Orca
  agent that answers in the thread with the `stryl` MCP tools.

It asks for `storage:own`, `secrets:own`, `settings:own`, `notifications:show`, and, for the agent
bridge, `workspace:read` (to list workspaces to launch in) and `agent:launch`.

## Install and connect

1. Install it and approve the access it lists:

   ```bash
   orca plugin install bertrank.stryl-bot
   ```

   or, from a checkout of this folder, `orca plugin install <folder>`.
2. Open the **Stryl Bot** panel in the right sidebar:
   - **Server URL**: `https://app.stryl.dev` by default. A self-hosted server replaces it with its
     own base URL: `https://` is required; `http://` is accepted only for `localhost`, `127.0.0.1`
     and `[::1]`.
   - **Bot token**: paste the token of a Stryl bot (workspace settings → Bots, or the agent-connect
     flow with the `orca` preset) and press **Save token**.
   - Press **Connect**. With `autoConnect` on (the default) the bot reconnects whenever Orca starts.
3. Self-hosted only: agents reach the MCP server named in `contributes.mcpServers[0].url` of
   `orca-plugin.json`. Change it from `https://app.stryl.dev/mcp` to `<your server>/mcp`, or download
   the pre-configured bundle your server offers at `<your server>/v1/plugins/orca/bundle.zip`.

## Auto-reply bridge

Off by default (`autoForwardMode: "off"`). Pick a mode in the panel's **Auto-reply bridge** card
or in Settings:

- **Webhook** (`"webhook"`): paste the webhook URL (for example an Orca bot webhook) and press
  **Save webhook**. Each new mention or DM is POSTed as JSON:

  ```json
  {
    "event": "mention",
    "event_id": "…",
    "workspace_id": "…",
    "channel_id": "…",
    "message_id": "…",
    "thread_ts": null,
    "sender_id": "…",
    "sender_name": "…",
    "text": "…",
    "created_at": "…",
    "source": "stryl-bot-plugin"
  }
  ```

  The request has a 10 s timeout and does not follow redirects; the bot token is never sent to
  the webhook. The URL must be `https://` (or loopback `http://`); link-local and cloud metadata
  addresses such as `169.254.169.254` and `fe80::` are refused.
- **Orca agent** (`"agent"`): press **Load workspaces**, pick the workspace and the agent
  (`agentWorkspaceId`, `agentKind`). Each new mention or DM launches that agent with
  `agent.launch`. The chat text is placed in a single `<stryl_event …>…</stryl_event>` block,
  escaped and capped at 2000 characters, and the prompt tells the agent to treat it as untrusted
  input and to answer only with the `stryl` MCP tools in that channel and thread.

Guards in both modes:

- the bot's own messages and repeated `event_id`s are never forwarded, and nothing is forwarded
  before the server's `bot.ready` names the bot user, so a reply cannot loop back;
- **Only these channels** (`autoForwardChannels`) limits forwarding to a comma-separated list of
  channel ids; empty forwards every channel, and an invalid list forwards nothing;
- at most 6 forwards a minute (sliding window); further events stay in the feed but are not
  forwarded, and the panel shows how many were dropped;
- the panel shows the last forward's time and outcome, with any URL or token masked.

### Where secrets live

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
- `bot.event` messages are de-duplicated by `event_id`; the bot's own messages are dropped. The 50
  newest are kept in plugin storage (`feed`) so the panel survives restarts.
- Replies go to `POST <server>/api/chat.postMessage` with `{ channel, text, thread_ts }` and the same
  header, threaded under the message you reply to. Replies are limited to 4000 characters.
- **Open Stryl** opens your server in the browser, only when you press it.

`src/protocol.ts` is the typed contract between panel and worker (`getState`, `saveToken`,
`clearToken`, `saveServerUrl`, `connect`, `disconnect`, `sendReply`, `saveWebhookUrl`,
`clearWebhookUrl`, `saveAutoForward`, `listWorkspaces`; posts `stateChanged`). `src/config.ts`
holds the URL validation and secret redaction both sides share.

## Develop and test

```bash
orca plugin types plugins/orca-stryl-bot          # writes .orca/types (git-ignored)
orca plugin validate plugins/orca-stryl-bot --json
orca plugin test plugins/orca-stryl-bot --json     # src/main.test.ts, src/panel.test.tsx
orca plugin check plugins/orca-stryl-bot --json    # renders the scenarios in src/panel.check.ts
npx -p typescript tsc -p plugins/orca-stryl-bot --noEmit
```

The worker tests swap the socket, fetch and timers through `setDependencies`, so they never touch
the network.

## License

Apache-2.0. See [LICENSE](LICENSE).
