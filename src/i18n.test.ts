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
    for (const key of ['agentAutoOption', 'resolvedAgentHint', 'forwardPending', 'forwardFailedAlert'] as const) {
      assert.ok(messages[key].trim(), `${locale}.${key}`)
    }
    assert.ok(messages.resolvedAgentHint.includes('{agent}'), `${locale}.resolvedAgentHint`)
    assert.ok(messages.forwardFailedAlert.includes('{agent}'), `${locale}.forwardFailedAlert`)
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
