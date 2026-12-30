import { assert, test } from 'orca/testing'
import { catalogs, nativeNames, resolveLocale, translate, type MessageKey } from './i18n'

test('the Stryl Web locales have exactly the English keys and placeholders', () => {
  const expected = ["ar","de","en","es","fr","hi","id","it","ja","ko","nl","pl","pt","ru","th","tr","uk","vi","zh-CN","zh-TW"]
  assert.deepEqual(Object.keys(catalogs).sort(), expected)
  assert.deepEqual(Object.keys(nativeNames).sort(), expected)
  const keys = Object.keys(catalogs.en).sort() as MessageKey[]
  const placeholders = (text: string) => (text.match(/\{[^{}]+\}/g) ?? []).sort()
  for (const [locale, messages] of Object.entries(catalogs)) {
    assert.deepEqual(Object.keys(messages).sort(), keys, locale)
    assert.deepEqual(placeholders(messages.description), ['{off}', '{webhook}'], locale)
    const description = translate(resolveLocale(locale), 'description', { off: messages.off, webhook: messages.webhook })
    assert.ok(description.includes(messages.off) && description.includes(messages.webhook), locale)
    assert.ok(messages.focusedWorkspace !== messages.pick, locale)
    for (const key of ['agentAutoOption', 'resolvedAgentHint', 'forwardPending', 'forwardFailedAlert', 'unknownSender', 'savedWorkspace', 'channelsAdvanced', 'allChannelsSummary', 'channelsFiltered', 'orca-bot', 'orcaBot', 'orcaBotLabel', 'selectOrcaBot', 'loadOrcaBots', 'noOrcaBots', 'needOrcaBot', 'orcaBotPaused', 'orcaBotHint', 'orcaBotPending', 'orcaBotError', 'threadReply', 'webhookProvisionBtn', 'webhookProvisioning', 'webhookProvisionCreated', 'webhookProvisionReused', 'webhookProvisionUpdated', 'webhookCopyUrlGuide', 'webhookCliNotFound', 'webhookBotNotFound', 'webhookGroupRoomDenied', 'webhookProvisionFailed', 'webhookFallbackHint', 'webhookCleanupDoneTitle', 'webhookCleanupDone', 'webhookCleanupFailedTitle', 'webhookCleanupFailed', 'webhookCleanupCliNotFound', 'mindmapTrigger', 'orcaBotWebhookOverlapTitle', 'orcaBotWebhookOverlapBody', 'orcaBotWebhookOverlapHint', 'paused', 'botsTitle', 'botsSummary', 'addBot', 'addBotTitle', 'addBotWithToken', 'editBot', 'closeSettings', 'reconnectBot', 'deleteBot', 'deleteBotConfirmTitle', 'deleteBotConfirmBody', 'deleteBotConfirm', 'botDeletedSuccess', 'botEnabled', 'botPausedHint', 'botLabel', 'botLabelPlaceholder', 'saveLabel', 'reuseThreadSession', 'reuseThreadSessionHint', 'webhookSection', 'overlapBadge', 'feedBotFilter', 'allBots', 'botNotFound', 'botLimitReached', 'noBotsYet', 'noBotsHint', 'botAdded', 'botUpdated', 'unconfiguredBot', 'onboardingOrcaBotLabel', 'orcaBotAlreadyLinked', 'orcaBotDuplicateTitle', 'orcaBotDuplicateHint', 'onboardingPickOrcaBotHint', 'onboardingSelectedBotHint', 'onboardingNoOrcaBotsFallback', 'pendingBindingBot', 'idleCloseTitle', 'idleCloseLabel', 'idleClose1h', 'idleClose6hDefault', 'idleClose24h', 'idleClose72h', 'idleCloseOffHint', 'idleCloseActiveHint', 'idleCloseNowBtn', 'idleCloseRunning', 'idleCloseCleanedNotice', 'idleCloseNoneNotice', 'idleCloseFailed', 'idleCloseLastCleaned', 'idleCloseLastNone', 'idleCloseLastFailed', 'feedPrevPage', 'feedNextPage'] as const) {
      assert.ok(messages[key].trim(), `${locale}.${key}`)
    }
    assert.ok(messages.orcaBotDuplicateHint.includes('{bot}') && messages.orcaBotDuplicateHint.includes('{names}'), `${locale}.orcaBotDuplicateHint`)
    const dupText = translate(resolveLocale(locale), 'orcaBotDuplicateHint', { bot: 'CAD Bot', names: 'Alpha Bot' })
    assert.ok(dupText.includes('CAD Bot') && dupText.includes('Alpha Bot') && !dupText.includes('{bot}') && !dupText.includes('{names}'), `${locale}.orcaBotDuplicateHint.interpolate`)
    for (const key of ['onboardingSelectedBotHint', 'pendingBindingBot'] as const) {
      assert.ok(messages[key].includes('{bot}'), `${locale}.${key}`)
      const rendered = translate(resolveLocale(locale), key, { bot: 'CAD Bot' })
      assert.ok(rendered.includes('CAD Bot') && !rendered.includes('{bot}'), `${locale}.${key}.interpolate`)
    }
    assert.ok(messages.botsSummary.includes('{online}') && messages.botsSummary.includes('{total}'), `${locale}.botsSummary`)
    assert.ok(messages.deleteBotConfirmTitle.includes('{name}'), `${locale}.deleteBotConfirmTitle`)
    assert.ok(messages.botLimitReached.includes('{n}'), `${locale}.botLimitReached`)
    const summaryText = translate(resolveLocale(locale), 'botsSummary', { online: 2, total: 3 })
    assert.ok(summaryText.includes('2') && summaryText.includes('3') && !summaryText.includes('{online}'), `${locale}.botsSummary.interpolate`)
    const confirmText = translate(resolveLocale(locale), 'deleteBotConfirmTitle', { name: 'Helper' })
    assert.ok(confirmText.includes('Helper') && !confirmText.includes('{name}'), `${locale}.deleteBotConfirmTitle.interpolate`)
    const limitText = translate(resolveLocale(locale), 'botLimitReached', { n: 25 })
    assert.ok(limitText.includes('25') && !limitText.includes('{n}'), `${locale}.botLimitReached.interpolate`)
    assert.ok(messages.mindmapTrigger.includes('{name}'), `${locale}.mindmapTrigger`)
    const mmText = translate(resolveLocale(locale), 'mindmapTrigger', { name: 'Ada' })
    assert.ok(mmText.includes('Ada') && !mmText.includes('{name}'), `${locale}.mindmapTrigger.interpolate`)
    assert.ok(messages.orcaBotWebhookOverlapBody.includes('{names}'), `${locale}.orcaBotWebhookOverlapBody`)
    const ovText = translate(resolveLocale(locale), 'orcaBotWebhookOverlapBody', { names: 'Stryl Bot' })
    assert.ok(ovText.includes('Stryl Bot') && !ovText.includes('{names}'), `${locale}.orcaBotWebhookOverlapBody.interpolate`)
    for (const key of ['webhookProvisionCreated', 'webhookProvisionReused', 'webhookProvisionUpdated'] as const) {
      assert.ok(messages[key].includes('{name}'), `${locale}.${key}`)
      const rendered = translate(resolveLocale(locale), key, { name: 'Stryl Bot (Alpha)' })
      assert.ok(rendered.includes('Stryl Bot (Alpha)') && !rendered.includes('{name}'), `${locale}.${key}.interpolate`)
    }
    assert.ok(messages.webhookCleanupDone.includes('{n}'), `${locale}.webhookCleanupDone`)
    const cleanupDoneText = translate(resolveLocale(locale), 'webhookCleanupDone', { n: 2 })
    assert.ok(cleanupDoneText.includes('2') && !cleanupDoneText.includes('{n}'), `${locale}.webhookCleanupDone.interpolate`)
    assert.ok(messages.orcaBotHint.includes('{bot}'), `${locale}.orcaBotHint`)
    assert.ok(messages.threadReply.includes('{name}'), `${locale}.threadReply`)
    const hintText = translate(resolveLocale(locale), 'orcaBotHint', { bot: 'HelperBot' })
    assert.ok(hintText.includes('HelperBot') && !hintText.includes('{bot}'), `${locale}.orcaBotHint.interpolate`)
    const trText = translate(resolveLocale(locale), 'threadReply', { name: 'Ada' })
    assert.ok(trText.includes('Ada') && !trText.includes('{name}'), `${locale}.threadReply.interpolate`)
    assert.ok(messages.resolvedAgentHint.includes('{agent}'), `${locale}.resolvedAgentHint`)
    assert.ok(messages.forwardFailedAlert.includes('{agent}'), `${locale}.forwardFailedAlert`)
    assert.ok(messages.channelsFiltered.includes('{n}'), `${locale}.channelsFiltered`)
    const filteredText = translate(resolveLocale(locale), 'channelsFiltered', { n: 2 })
    assert.ok(filteredText.includes('2') && !filteredText.includes('{n}'), `${locale}.channelsFiltered.interpolate`)
    assert.ok(messages.idleCloseActiveHint.includes('{n}') && messages.idleCloseActiveHint.includes('{tracked}'), `${locale}.idleCloseActiveHint`)
    const idleActiveText = translate(resolveLocale(locale), 'idleCloseActiveHint', { n: 6, tracked: 4 })
    assert.ok(idleActiveText.includes('6') && idleActiveText.includes('4') && !idleActiveText.includes('{n}') && !idleActiveText.includes('{tracked}'), `${locale}.idleCloseActiveHint.interpolate`)
    for (const key of ['idleCloseCleanedNotice', 'idleCloseLastCleaned', 'idleCloseLastFailed'] as const) {
      assert.ok(messages[key].includes('{n}'), `${locale}.${key}`)
      const rendered = translate(resolveLocale(locale), key, { n: 3 })
      assert.ok(rendered.includes('3') && !rendered.includes('{n}'), `${locale}.${key}.interpolate`)
    }
    for (const key of ['all', 'badChannels', 'allChannelsSummary', 'channelsAdvanced', 'savedWorkspace'] as const) {
      assert.ok(!/C123|C456/.test(messages[key]), `${locale}.${key} must not expose raw channel ID examples`)
    }
    if (locale !== 'en') {
      for (const key of ['unknownSender', 'savedWorkspace', 'channelsAdvanced', 'allChannelsSummary', 'channelsFiltered', 'selectOrcaBot', 'loadOrcaBots', 'noOrcaBots', 'needOrcaBot', 'orcaBotPaused', 'orcaBotHint', 'orcaBotPending', 'orcaBotError', 'threadReply', 'webhookProvisionBtn', 'webhookProvisioning', 'webhookProvisionCreated', 'webhookProvisionReused', 'webhookProvisionUpdated', 'webhookCopyUrlGuide', 'webhookCliNotFound', 'webhookBotNotFound', 'webhookGroupRoomDenied', 'webhookProvisionFailed', 'webhookFallbackHint', 'webhookCleanupDoneTitle', 'webhookCleanupDone', 'webhookCleanupFailedTitle', 'webhookCleanupFailed', 'webhookCleanupCliNotFound', 'mindmapTrigger', 'orcaBotWebhookOverlapTitle', 'orcaBotWebhookOverlapBody', 'orcaBotWebhookOverlapHint', 'paused', 'botsTitle', 'addBot', 'addBotTitle', 'addBotWithToken', 'editBot', 'closeSettings', 'reconnectBot', 'deleteBot', 'deleteBotConfirmTitle', 'deleteBotConfirmBody', 'deleteBotConfirm', 'botDeletedSuccess', 'botEnabled', 'botPausedHint', 'botLabel', 'botLabelPlaceholder', 'saveLabel', 'reuseThreadSession', 'reuseThreadSessionHint', 'overlapBadge', 'feedBotFilter', 'allBots', 'botNotFound', 'botLimitReached', 'noBotsYet', 'noBotsHint', 'botAdded', 'botUpdated', 'unconfiguredBot', 'onboardingOrcaBotLabel', 'orcaBotAlreadyLinked', 'orcaBotDuplicateTitle', 'orcaBotDuplicateHint', 'onboardingPickOrcaBotHint', 'onboardingSelectedBotHint', 'onboardingNoOrcaBotsFallback', 'pendingBindingBot', 'idleCloseTitle', 'idleCloseLabel', 'idleClose1h', 'idleClose6hDefault', 'idleClose24h', 'idleClose72h', 'idleCloseOffHint', 'idleCloseActiveHint', 'idleCloseNowBtn', 'idleCloseRunning', 'idleCloseCleanedNotice', 'idleCloseNoneNotice', 'idleCloseFailed', 'idleCloseLastCleaned', 'idleCloseLastNone', 'idleCloseLastFailed', 'feedPrevPage', 'feedNextPage'] as const) {
        assert.notEqual(messages[key], catalogs.en[key], `${locale}.${key} should be translated`)
      }
    }
    for (const key of keys) {
      assert.ok(messages[key].trim(), `${locale}.${key}`)
      assert.deepEqual(placeholders(messages[key]), placeholders(catalogs.en[key]), `${locale}.${key}`)
    }
  }
})

test('explicit selection overrides the host, auto maps BCP-47 tags and falls back to English', () => {
  for (const [tag, locale] of Object.entries({
    'ko-KR': 'ko', 'zh-Hant': 'zh-TW', 'zh-Hant-CN': 'zh-TW', 'zh-HK': 'zh-TW',
    'zh-MO': 'zh-TW', 'zh_tw': 'zh-TW', 'zh-SG': 'zh-CN', 'zh-Hans-CN': 'zh-CN',
    'zh-CN-x-hk': 'zh-CN', 'ar-SA': 'ar', 'pt-BR': 'pt', 'pt-PT': 'pt',
    'ja-JP': 'ja', 'sv-SE': 'en', 'constructor': 'en', '': 'en'
  })) assert.equal(resolveLocale('auto', tag), locale, tag)
  assert.equal(resolveLocale('ko', 'ja-JP'), 'ko')
  assert.equal(resolveLocale('unknown', 'ja-JP'), 'en')
  assert.equal(translate('en', 'reply', { name: '$&{name}' }), 'Reply to $&{name}')
})
