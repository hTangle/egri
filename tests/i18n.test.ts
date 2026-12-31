import test from 'node:test'
import assert from 'node:assert/strict'
import { assetState } from '../team.ts'
import { phaseLabels, nextStep } from '../server/work-progress.ts'
import { pluginCapabilities } from '../server/runtime/plugins.ts'
import {
  formatMessage,
  timingLabel,
  scheduleStates,
  botRights,
  memoryKinds,
  roles,
  replyNames,
  remoteRights,
  nativePermissions,
  activityNames,
  replyPolicies,
  participationModes,
  effortNames,
  permissions,
  cadences,
} from '../shared.ts'
import { isLocale, locales, lookup, resolveLanguage } from '../src/locales/index.ts'
import { tr } from '../src/i18n.ts'

test('automatic language matches browser preferences in order, including regional variants', () => {
  for (const locale of ['zh', 'zh-Hans-CN', 'zh-Hant', 'zh-TW', 'ZH-hk']) {
    assert.equal(resolveLanguage('auto', locale), 'zh')
    assert.equal(resolveLanguage('en', locale), 'en')
  }
  for (const locale of ['en', 'en-GB', '']) {
    assert.equal(resolveLanguage('auto', locale), 'en')
    assert.equal(resolveLanguage('zh', locale), 'zh')
  }
  assert.equal(resolveLanguage('auto', ['invalid!', 'qaa', 'zh-HK', 'en-US']), 'zh')
  assert.equal(resolveLanguage('auto', ['en-GB', 'zh-CN']), 'en')
  assert.equal(resolveLanguage('auto', ['qaa']), 'en')
  assert.equal(resolveLanguage('auto', []), 'en')
  for (const id of ['auto', 'constructor', 'toString', '__proto__', null]) assert.equal(isLocale(id), false)
})

test('all registered languages have valid tags, stable IDs and matching placeholders', () => {
  const slots = (label: string) => label.match(/\{\d+\}/g)?.sort() ?? []
  for (const [id, { name, tag, messages }] of Object.entries(locales)) {
    assert.ok(name.trim())
    assert.equal(new Intl.Locale(id).baseName, id)
    assert.equal(new Intl.Locale(tag).baseName, tag)
    assert.equal(resolveLanguage('auto', tag), id)
    if (!messages) continue
    for (const [source, translation] of Object.entries(messages)) {
      assert.ok(translation.trim(), source)
      assert.ok(Object.hasOwn(locales.en.messages, source), source)
      assert.deepEqual(slots(translation), slots(source), source)
    }
  }
})

test('English covers system labels supplied by runtime data and shared enums', () => {
  const en = locales.en.messages
  for (const translation of Object.values(en))
    assert.doesNotMatch(translation, /[\p{Script=Han}，。：？！、；（）「」]/u)
  const enums = [
    scheduleStates,
    botRights,
    memoryKinds,
    roles,
    replyNames,
    remoteRights,
    ...Object.values(nativePermissions),
    activityNames,
    replyPolicies,
    participationModes,
    effortNames,
    ...Object.values(permissions),
    cadences,
    assetState,
    phaseLabels,
    nextStep,
  ]
  const labels = enums.flatMap((items) => Object.values(items!))
  for (const profile of [undefined, 'pi'] as const) {
    const { rows } = pluginCapabilities({ name: 'Fixture', revision: '1', profile })
    labels.push(...Object.keys(rows), ...Object.values(rows))
  }
  for (const label of labels) assert.doesNotMatch(lookup(en, label), /\p{Script=Han}/u, label)
})

test('an incomplete language pack uses English for missing entries while preserving source text and spacing', () => {
  const sample = { 登录: 'Connexion' }
  assert.equal(lookup(sample, ' 登录 '), ' Connexion ')
  assert.equal(lookup(sample, '新建会话'), 'New session')
  assert.equal(lookup(sample, 'unknown id'), 'unknown id')
  assert.equal(lookup(sample, 'constructor'), 'constructor')
  assert.equal(lookup(null, '新建会话'), '新建会话')
  assert.equal(formatMessage('{1}, {0} {1}', 'B', '$&{0}'), '$&{0}, B $&{0}')
  assert.equal(tr('在 {0} 中开始编程', '$&-设置'), '在 $&-设置 中开始编程')
})

test('schedule presentation uses the selected language without changing shared default labels', () => {
  const translate = (source: string, ...values: (string | number)[]) =>
    formatMessage(lookup(locales.en.messages, source), ...values)
  const timing = { cadence: 'cron', expression: '15 9 * * 1#2', zone: 'UTC', from: '2026-01-01' } as const
  assert.equal(timingLabel(timing), '每月第二个周一 09:15 · 2026-01-01 起')
  assert.equal(timingLabel(timing, translate), 'Second Mon of each month at 09:15 · From 2026-01-01')
  assert.equal(
    timingLabel({ ...timing, expression: '15 9 * * 1,4' }, translate),
    'Every Mon, Thu at 09:15 · From 2026-01-01',
  )
  assert.equal(
    timingLabel({ cadence: 'weekly', zone: 'UTC', weekday: 4, time: '11:15' }, translate),
    'Every Thu at 11:15',
  )
})
