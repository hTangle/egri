import test from 'node:test'
import assert from 'node:assert/strict'
import { english } from '../src/en.ts'
import { resolveLanguage, tr } from '../src/i18n.ts'

test('automatic language follows Chinese browser variants and otherwise uses English', () => {
  for (const locale of ['zh', 'zh-Hans-CN', 'zh-Hant', 'zh-TW', 'ZH-hk']) {
    assert.equal(resolveLanguage('auto', locale), 'zh')
    assert.equal(resolveLanguage('en', locale), 'en')
  }
  for (const locale of ['en', 'en-GB', 'fr', 'ja-JP', '']) {
    assert.equal(resolveLanguage('auto', locale), 'en')
    assert.equal(resolveLanguage('zh', locale), 'zh')
  }
})

test('translations preserve placeholders and do not reinterpret replacement characters', () => {
  for (const [source, translation] of Object.entries(english)) {
    assert.ok(translation.trim(), source)
    const slots = (label: string) => label.match(/\{\d+\}/g)?.sort() ?? []
    assert.deepEqual(slots(translation), slots(source), source)
  }
  assert.equal(tr('在 {0} 中开始编程', '$&-设置'), '在 $&-设置 中开始编程')
})
