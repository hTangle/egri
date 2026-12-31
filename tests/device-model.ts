import { isolatedCli, type DeviceAgent } from './device-cli.ts'
import { randomBytes } from 'node:crypto'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { secret } from '../server/store.ts'

// Fail closed even if the CLI tries to use a different helper model. No real API key reaches the project.
export async function deviceModel(
  dir: string,
  agent: DeviceAgent,
  maxCalls = 14,
  timeoutMs = 50000,
  inspect?: (body: string) => void | Promise<void>,
) {
  assert.equal(process.env.EGRI_R15_LIVE, 'deepseek-1214')
  const base = 'http://127.0.0.1:3425'
  const config =
    agent === 'claude'
      ? JSON.parse(readFileSync(join(homedir(), '.claude/settings.json'), 'utf8')).env
      : undefined
  if (agent === 'claude')
    assert.ok(config.ANTHROPIC_BASE_URL.replace(/\/$/, '') === base && config.ANTHROPIC_AUTH_TOKEN)
  const prefix = agent === 'claude' ? '' : '/' + randomBytes(20).toString('hex')
  const endpoint = { claude: '/v1/messages', codex: '/v1/responses', opencode: '/v1/chat/completions' }[
    agent
  ]
  const model = 'auto/deepseek-v4.1-flash-1214'
  const token = secret()
  let calls = 0,
    invalid = 0
  let firstPolicyCall: number | undefined
  const gateway = createServer(async (req, res) => {
    try {
      if (
        (agent === 'claude' && req.headers.authorization !== 'Bearer ' + token) ||
        req.url?.split('?')[0] !== prefix + endpoint ||
        req.method !== 'POST'
      ) {
        res.writeHead(403).end()
        return
      }
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = Buffer.concat(chunks).toString()
      const request = JSON.parse(body)
      if (request.model !== model && !(agent === 'claude' && request.model === model + '[1m]')) {
        invalid++
        res.writeHead(403).end()
        return
      }
      if (++calls > maxCalls) {
        res.writeHead(429).end()
        return
      }
      const n = calls
      await inspect?.(body)
      if (body.includes('SETTLE-POLICY-V1')) firstPolicyCall ??= n
      const start = Date.now()
      const r = await fetch(base + (agent === 'claude' ? req.url : endpoint), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(config
            ? { 'anthropic-version': '2023-06-01', authorization: 'Bearer ' + config.ANTHROPIC_AUTH_TOKEN }
            : {}),
        },
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      })
      res.writeHead(r.status, { 'content-type': r.headers.get('content-type') || 'application/json' })
      if (r.body) for await (const b of r.body) res.write(b)
      res.end()
      console.log(
        agent,
        'model call',
        n,
        endpoint,
        'stream',
        !!request.stream,
        'status',
        r.status,
        'ms',
        Date.now() - start,
        'schema',
        JSON.stringify(request.tools ?? []).length,
        'policy',
        body.includes('SETTLE-POLICY-V1'),
      )
    } catch {
      res.destroy()
    }
  })
  const cli = join(dir, 'cli')
  const home = join(dir, 'isolated')
  assert.ok(![home, homedir()].some((v) => v.includes("'")))
  mkdirSync(home)
  gateway.listen(0, '127.0.0.1')
  await once(gateway, 'listening')
  try {
    const address = gateway.address()
    assert.ok(address && typeof address !== 'string')
    if (agent !== 'claude') isolatedCli(dir, home, agent, 'http://127.0.0.1:' + address.port + prefix)
    else {
      const env = {
        ANTHROPIC_AUTH_TOKEN: token,
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + address.port,
        CLAUDE_CONFIG_DIR: join(home, '.claude'),
        ANTHROPIC_MODEL: model,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
        ANTHROPIC_DEFAULT_SONNET_MODEL: model,
        ANTHROPIC_DEFAULT_OPUS_MODEL: model,
        ANTHROPIC_SMALL_FAST_MODEL: model,
        CLAUDE_CODE_SUBAGENT_MODEL: model,
        DISABLE_AUTOUPDATER: '1',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      }
      writeFileSync(
        cli,
        "#!/bin/bash\nexec /usr/bin/env -i HOME='" +
          home +
          "' PATH=/usr/bin:/bin TMPDIR='" +
          home +
          "/' /bin/bash '" +
          dir +
          '/start.sh\' "$@"\n',
        { mode: 0o700 },
      )
      writeFileSync(
        join(dir, 'start.sh'),
        Object.entries(env)
          .map(([k, v]) => 'export ' + k + "='" + v + "'")
          .join('\n') +
          "\nexec '" +
          homedir() +
          '/.local/bin/claude\' "$@"\n',
        { mode: 0o700 },
      )
    }
    return {
      cli,
      endpoint: 'http://127.0.0.1:' + address.port + prefix,
      testToken: token,
      assertPolicyLoadedOnDemand() {
        // First request dispatches, second initializes the development agent.
        assert.ok(firstPolicyCall && firstPolicyCall > 2)
      },
      assertUsed(expected?: number) {
        assert.ok(calls > 0 && calls <= maxCalls && invalid === 0, '真实任务必须经过限定模型的隔离网关')
        if (expected !== undefined) assert.equal(calls, expected)
      },
      close: async () => {
        const done = once(gateway, 'close')
        gateway.close()
        gateway.closeAllConnections()
        await done
        console.log('DeepSeek 1214 calls', calls, 'blocked models', invalid)
        assert.equal(invalid, 0)
      },
    }
  } catch (e) {
    gateway.close()
    throw e
  }
}
