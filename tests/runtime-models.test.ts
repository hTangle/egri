import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { claudeCatalog, discoverModels, ModelCatalogs } from '../server/runtime/models.ts'

function reply(request_id: string, response: object) {
  return (
    JSON.stringify({ type: 'control_response', response: { request_id, subtype: 'success', response } }) +
    '\n'
  )
}
const init = reply('models', {
  models: [
    { value: 'default', supportedEffortLevels: ['high', 'high', 'unsupported'] },
    { value: 'opus', resolvedModel: 'group/one[1m]', supportedEffortLevels: ['high', 'max'] },
    { value: 'sonnet', resolvedModel: 'group/one[1m]' },
  ],
})
const user = {
  source: 'userSettings',
  settings: {
    modelPicker: {
      options: [
        { model: 'group/one[1m]', label: 'One · 路由组', description: 'private notes' },
        { model: 'group/one[1m]', label: '重复' },
        { model: 'group/one' },
        { model: 'opus', label: '大模型' },
        { model: 'default' },
        { model: 'sk-aaaaaaaaaaaaaaaaaaaa' },
        { model: 'valid', label: 'password=redact' },
        { model: 'invalid argument' },
      ],
    },
    env: { ANTHROPIC_AUTH_TOKEN: 'private key' },
  },
}

test('Claude 从用户选择器补全模型，保留顺序、后缀、别名及强度，不透传私人字段', () => {
  const data =
    init +
    reply('settings', { sources: [user], effective: {} }) +
    reply('list', { models: JSON.parse(init).response.response.models })
  assert.deepEqual(claudeCatalog(data), {
    defaultEfforts: ['high'],
    models: [
      { id: 'group/one[1m]', label: 'One · 路由组', configured: true, efforts: [] },
      { id: 'group/one', configured: true, efforts: [] },
      {
        id: 'opus',
        configured: true,
        label: '大模型',
        efforts: ['high', 'max'],
        aliasFor: 'group/one[1m]',
      },
      { id: 'valid', configured: true, efforts: [] },
      { id: 'sonnet', aliasFor: 'group/one[1m]', efforts: [] },
    ],
  })
})
test('Claude 只信任策略和用户来源，策略完整替代用户列表，尊重替换开关和限制', () => {
  const project = {
    source: 'projectSettings',
    settings: { modelPicker: { options: [{ model: 'injected' }] } },
  }
  const policy = {
    source: 'policySettings',
    settings: { modelPicker: { replaceBuiltInOptions: true, options: [{ model: 'managed' }] } },
  }
  const ids = (sources: object[], effective = {}) =>
    claudeCatalog(init + reply('settings', { sources, effective })).models.map((m) => m.id)
  assert.deepEqual(ids([project], project.settings), ['opus', 'sonnet'])
  assert.deepEqual(ids([project, user, policy]), ['managed'])
  assert.deepEqual(ids([user], { availableModels: ['opus', 'sonnet'] }), ['opus', 'sonnet'])
  assert.deepEqual(ids([user], { deniedModels: ['group/one'] }), ['opus', 'sonnet'])
})
test('Claude 保留新版 CLI 的目录，旧版没有扩展响应时仍可选择初始化模型', () => {
  const extra = reply('list', {
    models: [{ value: 'new', resolvedModel: 'new', supportedEffortLevels: ['low'] }],
  })
  assert.deepEqual(claudeCatalog(init + extra).models, [{ id: 'new', efforts: ['low'] }])
  const failed = JSON.stringify({
    type: 'control_response',
    response: { subtype: 'error', request_id: 'settings', error: 'private' },
  })
  assert.deepEqual(
    claudeCatalog(init + failed).models.map((m) => m.id),
    ['opus', 'sonnet'],
  )
})

// Temporary protocol peers for exercising pagination, process flags and per-model caching offline.
function peer(body: string) {
  const directory = mkdtempSync(join(tmpdir(), 'egri-catalog-test-'))
  const file = join(directory, 'peer')
  writeFileSync(file, '#!' + process.execPath + '\n' + body, { mode: 0o700 })
  return { file, directory }
}
test('只用已选模型探测强度，同项目模型缓存和默认强度不被覆盖', async (t) => {
  const target = {
    agent: 'claude' as const,
    ...peer(
      'const init=' +
        JSON.stringify(init) +
        ';const settings=' +
        JSON.stringify(reply('settings', { sources: [user], effective: {} })) +
        ';' +
        `let input=''
    process.stdin.on('data',d=>input+=d)
    process.stdin.on('end',()=>{
      const args=process.argv.slice(2)
      if(!args.includes('--no-session-persistence')||input.includes('"type":"user"')) process.exit(1)
      if(!args.includes('--model')){
        if(!input.includes('get_settings')) process.exit(2)
        process.stdout.write(init+settings)
        return
      }
      const id=args[args.indexOf('--model')+1]
      const models=[{value:'default',supportedEffortLevels:['low']},{value:id,supportedEffortLevels:[id.endsWith('[1m]')?'max':'low']}]
      console.log(JSON.stringify({type:'control_response',response:{subtype:'success',request_id:'models',response:{models}}}))
    })`,
    ),
  }
  t.after(() => rmSync(target.directory, { recursive: true, force: true }))
  const catalogs = new ModelCatalogs()
  const guard = () => {}
  const base = await catalogs.get(target, guard)
  const [a, b] = await Promise.all([
    catalogs.get(target, guard, 'group/one[1m]'),
    catalogs.get(target, guard, 'group/one'),
  ])
  assert.deepEqual(base.models[0].efforts, [])
  assert.deepEqual(a.models[0].efforts, ['max'])
  assert.deepEqual(b.models[1].efforts, ['low'])
  assert.deepEqual(b.models[0].efforts, [])
  assert.deepEqual(a.defaultEfforts, ['high'])
  assert.equal(await catalogs.get(target, guard), base)
  await assert.rejects(
    catalogs.get(target, () => {
      throw Error('revoked')
    }),
    /revoked/,
  )
})
test('Codex 读取每一页的隐藏项，保留标识与强度，重复 ID 只出现一次', async (t) => {
  const target = {
    agent: 'codex' as const,
    ...peer(`
  require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
    const {id,method,params}=JSON.parse(line)
    if(!id)return
    let result={}
    if(method==='model/list'){
      if(!params.includeHidden)process.exit(1)
      result=params.cursor?
        {data:[{model:'second'},{model:'first'}]}:
        {data:[{model:'rare',hidden:true,supportedReasoningEfforts:[{reasoningEffort:'xhigh'}]},{model:'first'}],nextCursor:'two'}
    }
    console.log(JSON.stringify({id,result}))
  })`),
  }
  t.after(() => rmSync(target.directory, { recursive: true, force: true }))
  assert.deepEqual((await discoverModels(target)).models, [
    { id: 'first', efforts: [] },
    { id: 'second', efforts: [] },
    { id: 'rare', hidden: true, efforts: ['xhigh'] },
  ])
})
