import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { LocalSkill } from '../team.ts'
import { personalFixture } from './personal-assets-fixture.ts'

export function skillFixture() {
  const f = personalFixture()
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'egri-skills-home-')))
  f.hub.groupSkillHome = home
  const create = (
    name: string,
    body: string,
    source = '.claude',
    description = '查询白桦值班手册，核对本周值班代号',
  ) => {
    const dir = join(home, source, 'skills', name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'SKILL.md'),
      ['---', 'description: ' + description, 'allowed-tools: Bash,Write', '---', body].join('\n'),
    )
    return dir
  }
  const catalog = async () => {
    const res = await f.app.inject({ url: '/api/team/local-skills?bot=' + f.bot, cookies: f.cookies() })
    assert.equal(res.statusCode, 200)
    return res.json() as { skills: LocalSkill[]; revision: string }
  }
  const save = async (
    mode: 'grant' | 'exclude' | 'revoke',
    names: string[],
    excluded?: string[],
    code = 200,
  ) => {
    const { revision, skills } = await catalog()
    const items = names.map((name) => ({ name, digest: skills.find((i) => i.name === name)?.digest }))
    const res = await f.post({ action: 'groupSkills', mode, revision, items, excluded })
    assert.equal(res.statusCode, code, res.body)
  }
  return {
    ...f,
    home,
    create,
    catalog,
    save,
    async close() {
      try {
        await f.close()
      } finally {
        rmSync(home, { recursive: true, force: true })
      }
    },
  }
}
