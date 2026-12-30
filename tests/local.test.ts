import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readdirSync } from 'node:fs'
import { join, delimiter } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { compatibleCodex, runnerCodex } from '../server/local-codex.ts'

test('共享会话按实际 CLI 版本判断兼容性', () => {
  assert.ok(compatibleCodex('codex-cli 0.154.0'))
  assert.ok(compatibleCodex('codex-cli 0.178.0-alpha.5'))
  assert.ok(compatibleCodex('codex-cli 1.0.0'))
  assert.ok(!compatibleCodex('codex-cli 0.137.0'))
  assert.ok(!compatibleCodex('unknown'))
})

test(
  '仅为 Runner 选择兼容 Codex，保留默认命令和其他 CLI，退出移除临时链接',
  { skip: process.platform === 'win32' },
  (t) => {
    const root = mkdtempSync(join(tmpdir(), 'egri-codex-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const cli = (version: string) => {
      const dir = join(root, version)
      mkdirSync(dir)
      writeFileSync(join(dir, 'codex'), '#!/bin/sh\necho codex-cli ' + version + '\n', { mode: 0o700 })
      return dir
    }
    const old = cli('0.137.0')
    const newer = cli('0.154.0')
    const bin = join(newer, 'codex')
    const path = process.env.PATH
    const selection = runnerCodex(root, old, undefined, [bin])
    assert.equal(selection.file, bin)
    assert.equal(selection.path.split(delimiter)[1], old)
    assert.equal(
      execFileSync('codex', ['--version'], { env: { PATH: selection.path }, encoding: 'utf8' }).trim(),
      'codex-cli 0.154.0',
    )
    assert.equal(process.env.PATH, path)
    selection.close?.()
    assert.deepEqual(readdirSync(root).sort(), ['0.137.0', '0.154.0'])
    assert.equal(runnerCodex(root, old, undefined, []).path, old)
    assert.equal(runnerCodex(root, newer, undefined, []).path, newer)
    assert.throws(() => runnerCodex(root, old, join(old, 'codex')), /0.154/)
    assert.throws(() => runnerCodex(root, old, 'codex'), /绝对路径/)
  },
)
