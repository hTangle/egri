import { test } from 'node:test'
import assert from 'node:assert/strict'
import { machineModels, normalizeModels, sessionModels } from '../server/bridge-models.ts'
import { remoteEfforts } from '../shared.ts'

test('Claude 的会话按设备读取，默认项仅用作强度来源，不增加重复或虚假档位', async () => {
  const result = await sessionModels(
    async (path) => {
      assert.equal(path, 'machines/mac/claude-models')
      return {
        availableModels: [
          { value: 'default', effortLevels: ['low', 'high'] },
          { value: 'sonnet[1m]', effortLevels: ['low', 'low', 'high', 'bad value'] },
          { value: 'sonnet[1m]' },
          { value: 'haiku', effortLevels: [] },
          { value: 'not valid', effortLevels: ['bad'] },
        ],
      }
    },
    'sessions/s',
    'claude',
    'mac',
    '',
  )
  assert.deepEqual(result, {
    defaultEfforts: ['low', 'high'],
    models: [
      { id: 'sonnet[1m]', efforts: ['low', 'high'] },
      { id: 'haiku', efforts: [] },
    ],
  })
  assert.deepEqual(remoteEfforts('claude', result, ''), ['low', 'high'])
  assert.deepEqual(remoteEfforts('claude', result, 'haiku'), [])
})
test('Codex 模型保留设备返回的强度，支持新增档位及默认项', () => {
  const catalog = normalizeModels('codex', {
    models: [{ id: 'model-a', isDefault: true, supportedReasoningEfforts: ['high', 'persistent'] }],
  })
  assert.deepEqual(remoteEfforts('codex', catalog, ''), ['high', 'persistent'])
  assert.deepEqual(remoteEfforts('codex', catalog, 'model-a'), ['high', 'persistent'])
  assert.deepEqual(remoteEfforts('codex', catalog, 'other'), [])
})
test('OpenCode 按工作目录取模型及变体，旧 Runner 不支持变体时保留目录', async () => {
  const data = { availableModels: [{ modelId: 'p/team/m' }], currentModelId: 'p/team/m' }
  const seen: string[] = []
  const c = await machineModels(
    async (path) => {
      seen.push(path)
      return path.includes('variants') ? { variants: { 'p/team/m': ['default', 'medium'] } } : data
    },
    'mac',
    'opencode',
    '/a b',
  )
  assert.deepEqual(seen, [
    'machines/mac/opencode-models?cwd=%2Fa%20b',
    'machines/mac/opencode-model-variants?cwd=%2Fa%20b',
  ])
  assert.deepEqual(c, { models: [{ id: 'p/team/m', efforts: ['medium'] }], defaultEfforts: ['medium'] })
  const old = await machineModels(
    async (path) => {
      if (path.includes('variants')) throw Error('not supported')
      return data
    },
    'mac',
    'opencode',
    '/dir',
  )
  assert.deepEqual(old.models, [{ id: 'p/team/m', efforts: [] }])
})
test('OpenCode 切换时不复用上一模型的强度，未选择时读取运行中默认模型', async () => {
  const api = async (path: string) =>
    path.endsWith('options')
      ? { currentModelId: 'p/a', options: [{ value: 'low' }, { value: 'default' }] }
      : { availableModels: [{ modelId: 'p/a' }, { modelId: 'p/b' }], currentModelId: 'p/a' }
  const active = await sessionModels(api, 'sessions/s', 'opencode', 'device', '')
  assert.deepEqual(remoteEfforts('opencode', active, ''), ['low'])
  const switched = await sessionModels(api, 'sessions/s', 'opencode', 'device', 'p/b')
  assert.deepEqual(remoteEfforts('opencode', switched, 'p/b'), [])
})
