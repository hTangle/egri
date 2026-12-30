// Local ONNX only. No chat model, connector or production memory.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Store, secret } from '../server/store.ts'

const directory = mkdtempSync(join(tmpdir(), 'egri-vector-'))
const file = join(directory, 'test.sqlite')
const token = secret()
let store = new Store(file, token)
const scope = { bot: 'bot', owner: 'me' }
const size = 10000
const signal = AbortSignal.timeout(60000)
async function select(q: string) {
  for (let i = 0; i < 8; i++) {
    const t = performance.now()
    const result = await store.memory.index.select(scope, q, signal)
    console.log({ elapsedMs: Math.round(performance.now() - t), ...result.retrieval })
    assert.ok(result.records.length <= 6)
    if (result.retrieval?.mode === 'partial') continue
    assert.equal(result.retrieval?.mode, 'semantic', '请先执行 npm run setup:memory 并核对本地模型')
    return result.records
  }
  throw Error('本地索引未能按时完成')
}
try {
  const pet = store.memory.add('bot', 'me', 'profile', '我养了一只名叫团子的橘猫', 'auto')!
  store.memory.add('bot', 'me', 'preference', '出差时我习惯住海棠酒店', 'auto')
  store.memory.add('bot', 'me', 'preference', '周五下班后我喜欢去爬山', 'auto')
  const coffee = store.memory.add('bot', 'me', 'preference', '咖啡不加糖', 'manual')!
  store.memory.add('bot', 'other', 'profile', '我家宠物叫不该看到', 'manual')
  store.memory.add('other', 'me', 'profile', '我家宠物叫另一个智能体', 'manual')
  store.transaction(() => {
    for (let i = 4; i < size; i++)
      assert.ok(store.memory.add('bot', 'me', 'project', '档案柜 ' + i + ' 号放的是财务票据。', 'manual'))
  })
  const results = await select('我家的宠物叫什么？')
  assert.deepEqual(
    results.map((r) => r.id),
    [pet],
  )
  const records = store.memory.byIds('bot', 'me', [coffee, pet])
  store.transaction(() =>
    store.memory.reviews.queue(
      'bot',
      'me',
      records.map((row) => ({ row, text: row.id === pet ? '我养了一只名叫汤圆的橘猫' : '咖啡加一块糖' })),
    ),
  )
  const pending = store.memory.page('bot', 'me').reviews!
  assert.equal(pending.length, 2)
  store.db.close()
  store = new Store(file, token)
  assert.deepEqual(store.memory.page('bot', 'me').reviews, pending)
  assert.match((await select('我家的宠物叫什么？'))[0].text, /团子/)
  const encode = store.memory.index.encode
  let facts = 0
  store.memory.index.encode = (texts) => {
    if (!texts[1]?.startsWith('为这个句子')) facts += texts.length
    return encode(texts)
  }
  assert.match((await select('公务旅行推荐哪家酒店？'))[0]?.text ?? '', /海棠/)
  assert.match((await select('我喜欢的运动是什么？'))[0]?.text ?? '', /爬山/)
  assert.deepEqual(await select('请帮我写一首关于夏季雨水的诗'), [])
  assert.equal(facts, 0)
  for (const item of pending) {
    assert.ok(
      store.transaction(() =>
        store.memory.resolveReview('bot', 'me', item.id, item.before.includes('团子')),
      ),
    )
  }
  assert.equal(store.memory.byIds('bot', 'me', [coffee])[0].text, '咖啡不加糖')
  assert.equal(store.memory.page('bot', 'me').reviews, undefined)
  assert.equal(store.db.prepare('select count(*) n from private_memory_vectors').get()?.n, size - 1)
  const [changed] = await select('我家的宠物叫什么？')
  assert.equal(changed.id, pet)
  assert.match(changed.text, /汤圆/)
  assert.equal(facts, 1)
  assert.ok(store.memory.change('bot', 'me', pet, changed.updated))
  assert.equal(store.db.prepare('select count(*) n from private_memory_vectors').get()?.n, size - 1)
  assert.ok(!(await select('我家的宠物叫什么？')).some((r) => r.id === pet))
  const lesson = store.memory.add('bot', 'me', 'lesson', '发布前核对维护人', 'manual')!
  const relation = store.transaction(() =>
    store.memory.add('bot', 'me', 'relation', '叶宁｜负责｜岚谷项目', 'manual', true),
  )!
  const [original] = store.memory.byIds('bot', 'me', [lesson])
  const skill = { name: '岚谷核对', content: '先列日期与审核人' }
  assert.ok(
    store.transaction(() =>
      store.memory.configure('bot', 'me', lesson, original.updated, { action: 'skill', skill }),
    ),
  )
  store.db.close()
  store = new Store(file, token)
  const [match] = await select('按岚谷核对回答，岚谷项目由谁负责？')
  assert.deepEqual(match.skill, skill)
  assert.equal(store.memory.byIds('bot', 'me', [relation])[0].localOnly, true)
  assert.equal(store.db.prepare('SELECT 1 FROM private_memory_vectors WHERE id=?').get(relation), undefined)
  assert.ok(
    store.transaction(() =>
      store.memory.configure('bot', 'me', lesson, match.updated, { action: 'access', localOnly: true }),
    ),
  )
  store.db.close()
  store = new Store(file, token)
  assert.ok(
    !(await select('按岚谷核对回答，岚谷项目由谁负责？')).some((r) => r.id === lesson || r.id === relation),
  )
  console.log('万条本地语义检索、账号隔离、重启复用、更正确认、单条重建、私聊权限与技能重启持久化通过。')
} finally {
  if (store.db.isOpen) store.db.close()
  rmSync(directory, { recursive: true, force: true })
}
