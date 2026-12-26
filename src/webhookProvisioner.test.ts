// Unit tests for the idempotent `webhook.call` automation provisioner (`src/webhookProvisioner.ts`).
import { assert, test } from 'orca/testing'
import type { BridgeStorageLike, ExecWithStdinRunner } from './orcaBotBridge'
import { WEBHOOK_PROVISION_STORAGE_KEY } from './protocol'
import {
  WEBHOOK_TRIGGER_RULE,
  WebhookProvisioner,
  buildWebhookAutomationName,
  buildWebhookAutomationPrompt,
  buildWebhookProvisionMarker,
  hashWebhookPrompt
} from './webhookProvisioner'

function createMemoryStorage(initial: Record<string, unknown> = {}): BridgeStorageLike & {
  data: Record<string, unknown>
} {
  const data: Record<string, unknown> = { ...initial }
  return {
    data,
    async get(key) {
      return key in data ? data[key] : undefined
    },
    async set(key, value) {
      data[key] = value
    }
  }
}

interface FakeAutomation {
  id: string
  name: string
  prompt: string
  enabled: boolean
  bot: { botId: string }
  on: Array<{ source: string; event: string; subjectFrom?: string }>
}

interface FakeHook {
  hookId: string
  automationId: string
  automationName: string
  botId: string
  state: string
}

function createFakeOrcaCli(options: {
  bots?: Array<{ id: string; name: string; agent: string }>
  automations?: FakeAutomation[]
  hooks?: FakeHook[]
  failOn?: (args: string[]) => { code: number; stdout?: string; stderr?: string } | Error | null
} = {}) {
  const bots = options.bots ?? [
    { id: 'bot-1', name: 'Stryl Manager', agent: 'claude' },
    { id: 'bot-2', name: 'Ops Bot', agent: 'codex' }
  ]
  const automations: FakeAutomation[] = [...(options.automations ?? [])]
  const hooks: FakeHook[] = [...(options.hooks ?? [])]
  const calls: string[][] = []
  let seq = 0

  const runExec: ExecWithStdinRunner = async (_bin, args) => {
    calls.push([...args])
    const injected = options.failOn?.(args)
    if (injected instanceof Error) throw injected
    if (injected) return { code: injected.code, stdout: injected.stdout ?? '', stderr: injected.stderr ?? '' }

    if (args[0] === 'bot' && args[1] === 'list') {
      return { code: 0, stdout: JSON.stringify({ id: 'local', ok: true, result: { bots } }), stderr: '' }
    }
    if (args[0] === 'webhooks' && args[1] === 'list') {
      const botName = args[args.indexOf('--bot') + 1]
      const bot = bots.find((b) => b.name.toLowerCase() === botName?.toLowerCase())
      const filtered = bot ? hooks.filter((h) => h.botId === bot.id) : []
      return { code: 0, stdout: JSON.stringify({ id: 'local', ok: true, result: { hooks: filtered } }), stderr: '' }
    }
    if (args[0] === 'automations' && args[1] === 'list') {
      return { code: 0, stdout: JSON.stringify({ id: 'local', ok: true, result: { automations } }), stderr: '' }
    }
    if (args[0] === 'automations' && args[1] === 'show') {
      const id = args[2]
      const found = automations.find((a) => a.id === id)
      if (!found) return { code: 1, stdout: '', stderr: 'automation not found' }
      return { code: 0, stdout: JSON.stringify({ id: 'local', ok: true, result: { automation: found } }), stderr: '' }
    }
    if (args[0] === 'automations' && args[1] === 'create') {
      seq += 1
      const botName = args[args.indexOf('--bot') + 1]
      const bot = bots.find((b) => b.name.toLowerCase() === botName?.toLowerCase())
      const name = args[args.indexOf('--name') + 1]
      const prompt = args[args.indexOf('--prompt') + 1]
      const onArg = args[args.indexOf('--on') + 1]
      const subjectMatch = /subject-from=([^\s]+)/.exec(onArg)
      const auto: FakeAutomation = {
        id: `auto_${seq}`,
        name,
        prompt,
        enabled: true,
        bot: { botId: bot?.id ?? 'unknown' },
        on: [{ source: 'webhook', event: 'call', ...(subjectMatch ? { subjectFrom: subjectMatch[1] } : {}) }]
      }
      automations.push(auto)
      hooks.push({
        hookId: `hook_${seq}`,
        automationId: auto.id,
        automationName: auto.name,
        botId: auto.bot.botId,
        state: 'live'
      })
      return {
        code: 0,
        stdout: JSON.stringify({ id: 'local', ok: true, result: { automation: { id: auto.id, name: auto.name } } }),
        stderr: ''
      }
    }
    if (args[0] === 'automations' && args[1] === 'edit') {
      const id = args[2]
      const found = automations.find((a) => a.id === id)
      if (!found) return { code: 1, stdout: '', stderr: 'automation not found' }
      const nameIdx = args.indexOf('--name')
      const promptIdx = args.indexOf('--prompt')
      const onIdx = args.indexOf('--on')
      if (nameIdx >= 0) found.name = args[nameIdx + 1]
      if (promptIdx >= 0) found.prompt = args[promptIdx + 1]
      if (onIdx >= 0) {
        const subjectMatch = /subject-from=([^\s]+)/.exec(args[onIdx + 1])
        found.on = [{ source: 'webhook', event: 'call', ...(subjectMatch ? { subjectFrom: subjectMatch[1] } : {}) }]
      }
      if (args.includes('--enabled')) found.enabled = true
      return { code: 0, stdout: JSON.stringify({ id: 'local', ok: true, result: { automation: found } }), stderr: '' }
    }
    return { code: 1, stdout: '', stderr: `unexpected command: ${args.join(' ')}` }
  }

  return { runExec, calls, automations, hooks }
}

test('creates webhook.call automation with exact CLI flags, persists state without secrets, reuses, and updates on drift', async () => {
  const storage = createMemoryStorage()
  const cli = createFakeOrcaCli()
  let now = 10_000
  const provisioner = new WebhookProvisioner({
    storage,
    runExec: cli.runExec,
    now: () => now
  })

  const created = await provisioner.provision({
    botName: 'Stryl Manager',
    workspaceId: 'W1',
    botUserId: 'U_BOT',
    workspaceName: 'Alpha',
    botDisplayName: 'HelperBot'
  })
  assert.equal(created.ok, true)
  if (!created.ok) return
  assert.equal(created.action, 'created')
  assert.equal(created.automation.automationId, 'auto_1')
  assert.equal(created.automation.hookId, 'hook_1')
  assert.equal(created.automation.automationName, 'Stryl Bot (Alpha)')
  assert.equal(created.automation.hookState, 'live')

  const createCall = cli.calls.find((c) => c[0] === 'automations' && c[1] === 'create')
  assert.ok(createCall)
  assert.equal(createCall?.[createCall.indexOf('--bot') + 1], 'Stryl Manager')
  assert.equal(createCall?.[createCall.indexOf('--name') + 1], 'Stryl Bot (Alpha)')
  assert.equal(createCall?.[createCall.indexOf('--on') + 1], WEBHOOK_TRIGGER_RULE)
  assert.equal(createCall?.[createCall.indexOf('--environment') + 1], 'local')
  assert.ok(createCall?.includes('--json'))
  const promptArg = createCall?.[createCall.indexOf('--prompt') + 1] ?? ''
  assert.ok(promptArg.includes(buildWebhookProvisionMarker({ workspaceId: 'W1', botUserId: 'U_BOT' })))
  assert.ok(!promptArg.includes('\n'))
  assert.ok(!JSON.stringify(storage.data).includes('https://'))
  assert.ok(storage.data[WEBHOOK_PROVISION_STORAGE_KEY])

  // Second run with identical inputs reuses without create or edit.
  now += 500
  const reused = await provisioner.provision({
    botName: 'Stryl Manager',
    workspaceId: 'W1',
    botUserId: 'U_BOT',
    workspaceName: 'Alpha',
    botDisplayName: 'HelperBot'
  })
  assert.equal(reused.ok, true)
  if (!reused.ok) return
  assert.equal(reused.action, 'reused')
  assert.equal(reused.automation.automationId, 'auto_1')
  assert.equal(cli.calls.filter((c) => c[1] === 'create').length, 1)
  assert.equal(cli.calls.filter((c) => c[1] === 'edit').length, 0)

  // Prompt drift (e.g., workspace renamed or stored prompt changed) triggers `automations edit`.
  now += 500
  cli.automations[0].prompt = 'stale prompt'
  const updated = await provisioner.provision({
    botName: 'Stryl Manager',
    workspaceId: 'W1',
    botUserId: 'U_BOT',
    workspaceName: 'Alpha',
    botDisplayName: 'HelperBot'
  })
  assert.equal(updated.ok, true)
  if (!updated.ok) return
  assert.equal(updated.action, 'updated')
  assert.equal(updated.automation.automationId, 'auto_1')
  assert.equal(cli.calls.filter((c) => c[1] === 'create').length, 1)
  assert.equal(cli.calls.filter((c) => c[1] === 'edit').length, 1)
  assert.equal(cli.automations.length, 1)
  assert.equal(
    cli.automations[0].prompt,
    buildWebhookAutomationPrompt({ workspaceId: 'W1', botUserId: 'U_BOT', workspaceName: 'Alpha', botDisplayName: 'HelperBot' })
  )
  provisioner.dispose()
})

test('recovers matching webhook.call automation after storage loss or deleted stored id without duplicates', async () => {
  const desiredName = buildWebhookAutomationName({ workspaceName: 'Beta' })
  const desiredPrompt = buildWebhookAutomationPrompt({ workspaceId: 'W2', botUserId: 'U_B2', workspaceName: 'Beta' })
  const cli = createFakeOrcaCli({
    automations: [
      {
        id: 'auto_existing',
        name: desiredName,
        prompt: desiredPrompt,
        enabled: true,
        bot: { botId: 'bot-1' },
        on: [{ source: 'webhook', event: 'call', subjectFrom: 'body.thread_key' }]
      }
    ],
    hooks: [
      {
        hookId: 'hook_existing',
        automationId: 'auto_existing',
        automationName: desiredName,
        botId: 'bot-1',
        state: 'live'
      }
    ]
  })
  const storage = createMemoryStorage()
  const provisioner = new WebhookProvisioner({ storage, runExec: cli.runExec })

  // Empty storage discovers existing automation and reuses it.
  const recovered = await provisioner.provision({
    botName: 'Stryl Manager',
    workspaceId: 'W2',
    botUserId: 'U_B2',
    workspaceName: 'Beta'
  })
  assert.equal(recovered.ok, true)
  if (!recovered.ok) return
  assert.equal(recovered.action, 'reused')
  assert.equal(recovered.automation.automationId, 'auto_existing')
  assert.equal(recovered.automation.hookId, 'hook_existing')
  assert.equal(cli.calls.filter((c) => c[1] === 'create').length, 0)
  assert.ok(storage.data[WEBHOOK_PROVISION_STORAGE_KEY])

  // If the stored automation id is deleted externally, a fresh one is created cleanly.
  cli.automations.length = 0
  cli.hooks.length = 0
  const recreated = await provisioner.provision({
    botName: 'Stryl Manager',
    workspaceId: 'W2',
    botUserId: 'U_B2',
    workspaceName: 'Beta'
  })
  assert.equal(recreated.ok, true)
  if (!recreated.ok) return
  assert.equal(recreated.action, 'created')
  assert.equal(recreated.automation.automationId, 'auto_1')
  assert.equal(cli.automations.length, 1)

  // Stale prompt found during discovery updates in place.
  const storage2 = createMemoryStorage()
  cli.automations[0].prompt = `old instructions ${buildWebhookProvisionMarker({ workspaceId: 'W2', botUserId: 'U_B2' })}`
  const provisioner2 = new WebhookProvisioner({ storage: storage2, runExec: cli.runExec })
  const updated = await provisioner2.provision({
    botName: 'Stryl Manager',
    workspaceId: 'W2',
    botUserId: 'U_B2',
    workspaceName: 'Beta'
  })
  assert.equal(updated.ok, true)
  if (!updated.ok) return
  assert.equal(updated.action, 'updated')
  assert.equal(updated.automation.automationId, 'auto_1')
  assert.equal(cli.automations.length, 1)
  provisioner.dispose()
  provisioner2.dispose()
})

test('preserves same-name automation belonging to a different marker and recovers legacy markerless automation', async () => {
  const sharedName = buildWebhookAutomationName({ workspaceName: 'Shared' })
  const otherMarker = buildWebhookProvisionMarker({ workspaceId: 'W_OTHER', botUserId: 'U_OTHER' })
  const otherPrompt = `Keep intact for another workspace on Stryl ${otherMarker}`
  const newMarker = buildWebhookProvisionMarker({ workspaceId: 'W_NEW', botUserId: 'U_NEW' })

  const cliOther = createFakeOrcaCli({
    automations: [
      {
        id: 'auto_other',
        name: sharedName,
        prompt: otherPrompt,
        enabled: true,
        bot: { botId: 'bot-1' },
        on: [{ source: 'webhook', event: 'call', subjectFrom: 'body.thread_key' }]
      }
    ],
    hooks: [
      {
        hookId: 'hook_other',
        automationId: 'auto_other',
        automationName: sharedName,
        botId: 'bot-1',
        state: 'live'
      }
    ]
  })
  const pOther = new WebhookProvisioner({ storage: createMemoryStorage(), runExec: cliOther.runExec })
  const created = await pOther.provision({
    botName: 'Stryl Manager',
    workspaceId: 'W_NEW',
    botUserId: 'U_NEW',
    workspaceName: 'Shared'
  })
  assert.equal(created.ok, true)
  if (!created.ok) return
  assert.equal(created.action, 'created')
  assert.notEqual(created.automation.automationId, 'auto_other')
  assert.equal(cliOther.calls.filter((c) => c[1] === 'edit').length, 0)
  assert.equal(cliOther.automations.length, 2)
  assert.equal(cliOther.automations.find((a) => a.id === 'auto_other')?.prompt, otherPrompt)
  assert.ok(cliOther.automations.find((a) => a.id === created.automation.automationId)?.prompt.includes(newMarker))
  pOther.dispose()

  // Legacy automation with the same name and NO v1 marker is recovered and updated in place.
  const cliLegacy = createFakeOrcaCli({
    automations: [
      {
        id: 'auto_legacy',
        name: sharedName,
        prompt: 'Legacy Stryl webhook handler without marker',
        enabled: true,
        bot: { botId: 'bot-1' },
        on: [{ source: 'webhook', event: 'call', subjectFrom: 'body.thread_key' }]
      }
    ],
    hooks: [
      {
        hookId: 'hook_legacy',
        automationId: 'auto_legacy',
        automationName: sharedName,
        botId: 'bot-1',
        state: 'live'
      }
    ]
  })
  const pLegacy = new WebhookProvisioner({ storage: createMemoryStorage(), runExec: cliLegacy.runExec })
  const recovered = await pLegacy.provision({
    botName: 'Stryl Manager',
    workspaceId: 'W_NEW',
    botUserId: 'U_NEW',
    workspaceName: 'Shared'
  })
  assert.equal(recovered.ok, true)
  if (!recovered.ok) return
  assert.equal(recovered.action, 'updated')
  assert.equal(recovered.automation.automationId, 'auto_legacy')
  assert.equal(cliLegacy.calls.filter((c) => c[1] === 'create').length, 0)
  assert.equal(cliLegacy.automations.length, 1)
  assert.ok(cliLegacy.automations[0].prompt.includes(newMarker))
  pLegacy.dispose()
})

test('supports all local Orca bot agent kinds identically', async () => {
  const agents = ['antigravity', 'claude', 'codex', 'opencode', 'opencode2'] as const
  const bots = agents.map((agent, idx) => ({ id: `bot-${idx + 1}`, name: `Bot-${agent}`, agent }))
  const cli = createFakeOrcaCli({ bots })
  const provisioner = new WebhookProvisioner({ storage: createMemoryStorage(), runExec: cli.runExec })
  for (const agent of agents) {
    const res = await provisioner.provision({ botName: `Bot-${agent}`, workspaceId: 'W1', botUserId: 'U_BOT' })
    assert.equal(res.ok, true, agent)
  }
  assert.equal(cli.automations.length, agents.length)
  provisioner.dispose()
})

test('classifies CLI missing, bot missing, group-room denial, invalid bot name, and redacts secrets', async () => {
  const secretToken = 'bot_super_secret_token_xyz'
  const secretHook = 'https://hooks.example.com/secret?token=abc123456'

  // Invalid bot name
  const pInvalid = new WebhookProvisioner({
    storage: createMemoryStorage(),
    runExec: createFakeOrcaCli().runExec
  })
  const inv = await pInvalid.provision({ botName: '--bad-flag' })
  assert.equal(inv.ok, false)
  if (!inv.ok) assert.equal(inv.errorCode, 'invalid_bot')

  // CLI not found
  const pNoCli = new WebhookProvisioner({
    storage: createMemoryStorage(),
    runExec: createFakeOrcaCli({ failOn: () => new Error('Command not found: orca') }).runExec
  })
  const noCli = await pNoCli.provision({ botName: 'Stryl Manager' })
  assert.equal(noCli.ok, false)
  if (!noCli.ok) assert.equal(noCli.errorCode, 'cli_not_found')

  // Bot not found
  const pNoBot = new WebhookProvisioner({
    storage: createMemoryStorage(),
    runExec: createFakeOrcaCli().runExec
  })
  const noBot = await pNoBot.provision({ botName: 'Missing Bot' })
  assert.equal(noBot.ok, false)
  if (!noBot.ok) assert.equal(noBot.errorCode, 'bot_not_found')

  // Group room denied
  const pGroup = new WebhookProvisioner({
    storage: createMemoryStorage(),
    runExec: createFakeOrcaCli({
      failOn: (args) =>
        args[0] === 'automations' && args[1] === 'create'
          ? { code: 1, stderr: 'Plugins cannot create an automation that runs in a group room' }
          : null
    }).runExec
  })
  const grp = await pGroup.provision({ botName: 'Stryl Manager' })
  assert.equal(grp.ok, false)
  if (!grp.ok) assert.equal(grp.errorCode, 'group_room_denied')

  // Generic failure redacts tokens and webhook URLs
  const pFail = new WebhookProvisioner({
    storage: createMemoryStorage(),
    getSecrets: () => [secretToken, secretHook],
    runExec: createFakeOrcaCli({
      failOn: (args) =>
        args[0] === 'automations' && args[1] === 'create'
          ? { code: 1, stderr: `POST ${secretHook} failed Bearer ${secretToken}` }
          : null
    }).runExec
  })
  const failed = await pFail.provision({ botName: 'Stryl Manager' })
  assert.equal(failed.ok, false)
  if (!failed.ok) {
    assert.equal(failed.errorCode, 'cli_failed')
    assert.ok(!failed.detail.includes(secretToken))
    assert.ok(!failed.detail.includes(secretHook))
    assert.ok(!failed.detail.includes('abc123456'))
  }
})

test('serializes concurrent provision calls and ignores outer RPC envelope id', async () => {
  const cli = createFakeOrcaCli()
  const provisioner = new WebhookProvisioner({ storage: createMemoryStorage(), runExec: cli.runExec })
  const [first, second] = await Promise.all([
    provisioner.provision({ botName: 'Stryl Manager', workspaceId: 'W1', botUserId: 'U_BOT' }),
    provisioner.provision({ botName: 'Stryl Manager', workspaceId: 'W1', botUserId: 'U_BOT' })
  ])
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  assert.equal(cli.calls.filter((c) => c[1] === 'create').length, 1)
  assert.equal(cli.automations.length, 1)
  if (first.ok && second.ok) {
    assert.deepEqual([first.action, second.action].sort(), ['created', 'reused'])
  }

  // Outer RPC envelope `id: "local"` with no inner automation id must fail cleanly.
  const badEnvelope = new WebhookProvisioner({
    storage: createMemoryStorage(),
    runExec: async (_bin, args) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return { code: 0, stdout: JSON.stringify({ id: 'local', ok: true, result: { bots: [{ id: 'bot-1', name: 'Stryl Manager' }] } }), stderr: '' }
      }
      if (args[0] === 'webhooks' && args[1] === 'list') {
        return { code: 0, stdout: JSON.stringify({ id: 'local', ok: true, result: { hooks: [] } }), stderr: '' }
      }
      if (args[0] === 'automations' && args[1] === 'list') {
        return { code: 0, stdout: JSON.stringify({ id: 'local', ok: true, result: { automations: [] } }), stderr: '' }
      }
      return { code: 0, stdout: JSON.stringify({ id: 'local', ok: true, result: {} }), stderr: '' }
    }
  })
  const badRes = await badEnvelope.provision({ botName: 'Stryl Manager' })
  assert.equal(badRes.ok, false)
  if (!badRes.ok) assert.equal(badRes.errorCode, 'cli_failed')

  // Prompt hash changes if prompt or trigger rule changes.
  assert.notEqual(hashWebhookPrompt('a'), hashWebhookPrompt('b'))
  assert.notEqual(hashWebhookPrompt('a', 'rule-1'), hashWebhookPrompt('a', 'rule-2'))
  provisioner.dispose()
  badEnvelope.dispose()
})
