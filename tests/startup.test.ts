import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { adminKey, loginToken, serverAddress, teamModel } from '../server/startup.ts'

test('启动配置拒绝无法通过登录接口的管理员密钥，报错中不含密钥', () => {
  const key = 'k'.repeat(32)
  for (const value of [undefined, key.slice(1), ' ' + key, key + '\n', 'k'.repeat(301)]) {
    assert.throws(
      () => adminKey(value, '.env'),
      (e: Error) => {
        assert.match(e.message, /ADMIN_KEY/)
        assert.doesNotMatch(e.message, /kkkk/)
        return true
      },
    )
  }
  for (const value of [key, 'k'.repeat(300)]) {
    assert.equal(adminKey(value, '.env'), loginToken.parse(value))
  }
})

test('演示服务只在本机监听，中心服务遵循 HOST，拒绝无效端口', () => {
  const env = { HOST: '0.0.0.0', PORT: '8081' }
  assert.deepEqual(serverAddress(env, true), { host: '127.0.0.1', port: 8081 })
  assert.deepEqual(serverAddress(env, false), { host: env.HOST, port: 8081 })
  assert.deepEqual(serverAddress({}, false), { host: '127.0.0.1', port: 3000 })
  for (const PORT of ['bad', '-1', '65536', '1.5'])
    assert.throws(() => serverAddress({ PORT }, false), /PORT/)
})

test('团队模型允许无密钥的服务，缺少必要配置时仅提示字段名', (t) => {
  const warn = t.mock.method(console, 'warn', () => {})
  assert.equal(teamModel({}), undefined)
  assert.deepEqual(teamModel({ MODEL_URL: 'http://localhost/v1', MODEL_NAME: 'test' }), {
    url: 'http://localhost/v1',
    name: 'test',
    token: '',
  })
  assert.equal(warn.mock.callCount(), 0)
  assert.equal(teamModel({ MODEL_KEY: 'private-value', MODEL_NAME: 'test' }), undefined)
  assert.equal(warn.mock.callCount(), 1)
  const message = String(warn.mock.calls[0].arguments)
  assert.match(message, /MODEL_URL/)
  assert.doesNotMatch(message, /private-value/)
})

test('本机入口在生产环境补齐构建依赖，并原样传递项目路径', { skip: process.platform === 'win32' }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'egri-launch-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  copyFileSync('start-egri.command', join(dir, 'start-egri.command'))
  symlinkSync(process.execPath, join(dir, 'node'))
  writeFileSync(join(dir, 'npm'), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o700 })
  writeFileSync(join(dir, 'package.json'), '{"dependencies":{"example":"1.0.0"}}')
  mkdirSync(join(dir, 'node_modules/.bin'), { recursive: true })
  symlinkSync(process.execPath, join(dir, 'node_modules/.bin/vite'))
  const run = () =>
    execFileSync('/bin/bash', ['start-egri.command', '/a project'], {
      cwd: dir,
      env: { PATH: dir + ':/usr/bin:/bin', NODE_ENV: 'production' },
      encoding: 'utf8',
    })
  assert.match(run(), /^ci\n--include=dev\n/)
  symlinkSync(process.execPath, join(dir, 'node_modules/.bin/tsc'))
  assert.match(run(), /^ci\n--include=dev\n/)
  mkdirSync(join(dir, 'node_modules/example'))
  writeFileSync(join(dir, 'node_modules/example/package.json'), '{}')
  assert.equal(run(), 'run\negri\n--\n/a project\n')
})
