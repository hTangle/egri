import './fixtures/test-plugins.ts'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { skillFixture } from './group-skills-fixture.ts'
import { groupSkillTurn } from '../server/group-skill-grants.ts'
import { groupRule } from '../server/group-assistant.ts'
import { discuss } from '../server/group-topics.ts'
import type { Source } from '../shared.ts'

export const envName = 'example-env-query'
export const envId = '1a'.repeat(12)
export const request = '环境 ID ' + envId + '，请查询 demo-api 的 Pod 当前在哪个节点？只回复节点名。'

export function environmentFixture() {
  const f = skillFixture()
  const root = f.create(envName, 'DO_NOT_SHARE_DOCUMENTATION')
  const dir = join(root, 'scripts'),
    config = join(f.home, '.config', 'egri')
  const script = join(dir, 'lookup.sh')
  mkdirSync(dir, { recursive: true })
  mkdirSync(config, { recursive: true })
  function install(body = 'exit 91 # DO_NOT_SHARE_SCRIPT', approved = true) {
    writeFileSync(script, body)
    if (approved)
      writeFileSync(join(config, envName + '.sha256'), createHash('sha256').update(body).digest('hex'), {
        mode: 0o600,
      })
  }
  install()
  const change = async (mode: 'grant' | 'exclude' | 'revoke', excluded?: string[], code = 200) => {
    const { revision, skills } = await f.catalog()
    const digest = skills.find((s) => s.name === envName)?.digest
    const result = await f.post({
      action: 'groupSkills',
      environment: true,
      revision,
      mode,
      items: [{ name: envName, digest }],
      excluded,
    })
    assert.equal(result.statusCode, code, result.body)
  }
  const turn = (chat = 'oc_blue', text = request, more?: Partial<Source>) =>
    groupSkillTurn(f.store, f.home, f.bot, chat, () => true, f.event(chat, text, more))
  function query(chat: string, signal: AbortSignal, text = request) {
    const bot = f.store.bots.get(f.bot)!
    return discuss({
      hub: f.hub,
      bot,
      rule: groupRule(bot, chat)!,
      e: f.event(chat, text),
      signal,
      valid: () => !signal.aborted,
    })
  }
  return { ...f, change, turn, install, query }
}
