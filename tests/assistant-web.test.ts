import { test } from 'node:test'
import assert from 'node:assert/strict'
import { assistantOptions } from '../server/runner.ts'
import { publicPage } from '../server/assistant-web.ts'
import { networkBridge } from '../server/assistant-mcp.ts'

test('local WebFetch requires a public hostname and only public addresses', async () => {
  const records =
    (...addresses: string[]) =>
    async () =>
      addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }))
  const page = 'https://example.com/path'
  assert.equal(await publicPage(page, records('93.184.216.34', '2606:4700:4700::1111')), true)
  for (const host of [
    'localhost',
    'localhost.local',
    'service.internal',
    'host.lan',
    '127.1',
    '[::1]',
    'local@remote.example.net',
    'example.com:8443',
    '0x7f000001',
  ]) {
    assert.equal(await publicPage('https://' + host + '/', records('93.184.216.34')), false, host)
  }
  for (const address of [
    '127.0.0.1',
    '169.254.169.254',
    '::1',
    '::ffff:7f00:1',
    'fe80::1',
    'fc00::1',
    '64:ff9b::1',
    '0.0.0.0',
    '100.64.0.1',
    '2001:db8::1',
  ]) {
    assert.equal(await publicPage(page, records('93.184.216.34', address)), false, address)
  }
  assert.equal(await publicPage(page, records()), false)
  assert.equal(
    await publicPage(page, async () => {
      throw Error()
    }),
    false,
  )
  assert.equal(await publicPage('file:///tmp/test', records('93.184.216.34')), false)
})
test('local preflight is explicit, scoped to WebFetch, and cannot grant another tool', async (t) => {
  const key = 'EGRI_WEBFETCH_PREFLIGHT'
  const prev = process.env[key]
  t.after(() => {
    if (prev === undefined) delete process.env[key]
    else process.env[key] = prev
  })
  const setting = (web: string[]) => {
    const args = assistantOptions(true, true, web)
    return JSON.parse(args[args.indexOf('--settings') + 1]).skipWebFetchPreflight
  }
  delete process.env[key]
  assert.equal(setting(['WebFetch']), undefined)
  process.env[key] = 'public'
  assert.equal(setting(['WebFetch']), true)
  assert.equal(setting(['WebSearch']), undefined)
  assert.equal(setting([]), undefined)
  const bridge = networkBridge(
    { search: false, fetch: true, servers: [] },
    { scope: 'owner', valid: () => true, log() {} },
    new AbortController().signal,
    1000,
  )
  assert.equal((await bridge.permission('WebFetch', { url: 'https://127.0.0.1' }))?.behavior, 'deny')
  assert.equal((await bridge.permission('WebFetch', {}))?.behavior, 'deny')
  assert.equal(await bridge.permission('WebSearch', {}), undefined)
  await bridge.close()
})
