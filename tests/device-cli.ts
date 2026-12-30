// Isolate credentials, session databases and caches. Only replace the loopback transport,
// keeping the app-server / ACP protocol and the runtime's actual permission flags intact.
import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { homedir } from 'node:os'
import { selectCodex } from '../server/local-codex.ts'

export type DeviceAgent = 'codex' | 'opencode' | 'claude'
export function isolatedCli(
  dir: string,
  home: string,
  agent: Exclude<DeviceAgent, 'claude'>,
  proxy: string,
) {
  const path = process.env.PATH || ''
  const file =
    agent === 'codex'
      ? selectCodex(path, process.env.EGRI_CODEX_BIN).file
      : path
          .split(delimiter)
          .map((v) => join(v, 'opencode'))
          .find((v) => existsSync(v))
  assert.ok(file && file.startsWith('/') && !file.includes("'"))
  assert.match(proxy, /^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]+$/)
  const configDir = join(home, 'config')
  const cache = join(home, 'cache')
  const codex = join(home, 'codex')
  const env = {
    HOME: home,
    TMPDIR: home + '/',
    SHELL: '/bin/bash',
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    LANG: 'en_US.UTF-8',
    XDG_CONFIG_HOME: configDir,
    XDG_CACHE_HOME: cache,
    XDG_DATA_HOME: join(home, 'data'),
    XDG_STATE_HOME: join(home, 'state'),
    CODEX_HOME: codex,
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_DISABLE_DEFAULT_PLUGINS: '1',
    OPENCODE_DISABLE_PROJECT_CONFIG: '1',
  }
  mkdirSync(codex)
  if (agent === 'opencode') {
    mkdirSync(join(cache, 'opencode'), { recursive: true })
    const src = join(homedir(), '.cache/opencode/models.json')
    if (existsSync(src)) copyFileSync(src, join(cache, 'opencode/models.json'))
  }
  // env -i deliberately drops even the user's CLI credentials and global overrides.
  const vars = Object.entries(env)
    .map(([k, v]) => k + "='" + v + "'")
    .join(' ')
  const cli = join(dir, 'cli')
  const loopback = 'http://127.0.0.1:3425/v1'
  const cmd =
    agent === 'codex'
      ? [
          '[[ "$1" == app-server ]] || exit 3',
          'old=\'model_providers.egri_gateway.base_url="' + loopback + '"\'',
          'new=\'model_providers.egri_gateway.base_url="' + proxy + '/v1"\'',
          'args=(); found=0',
          'for arg in "$@"; do if [[ "$arg" == "$old" ]]; then args+=("$new"); found=1; else args+=("$arg"); fi; done',
          '[[ "$found" == 1 ]] || exit 4',
          'exec /usr/bin/env -i ' + vars + " '" + file + '\' "${args[@]}"',
        ]
      : [
          'content=${OPENCODE_CONFIG_CONTENT-}',
          "old='" + loopback + "'",
          "new='" + proxy + "/v1'",
          'if [[ "$1" == acp ]]; then [[ "$content" == *"$old"* ]] || exit 4; elif [[ "$*" != "debug config --standalone" ]]; then exit 3; fi',
          'content=${content//"$old"/"$new"}',
          'exec /usr/bin/env -i ' + vars + ' OPENCODE_CONFIG_CONTENT="$content" \'' + file + '\' "$@"',
        ]
  writeFileSync(cli, ['#!/bin/bash', 'set -eu', ...cmd, ''].join('\n'), { mode: 0o700 })
  return cli
}
