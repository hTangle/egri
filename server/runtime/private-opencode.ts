import { gatewayProvider } from '../integration-plugins.ts'
import { execFile } from 'node:child_process'
import { mkdir, readFile, writeFile, copyFile, lstat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import { deviceModelId, gatewayURL } from '../model-id.ts'

const run = promisify(execFile)
const rule = z.strictObject({
  action: z.string().min(1),
  resource: z.string(),
  effect: z.enum(['allow', 'ask', 'deny']),
})
const reviewRules: z.infer<typeof rule>[] = [
  { action: '*', resource: '*', effect: 'deny' },
  ...['read', 'grep', 'glob', 'list'].map((action) => ({
    action,
    resource: '*',
    effect: 'allow' as const,
  })),
]
const layers = z.array(
  z.discriminatedUnion('type', [
    z.object({ type: z.literal('directory') }),
    z.object({
      type: z.literal('document'),
      info: z.object({
        permissions: z.array(rule).optional(),
        permission: z.never().optional(),
        agents: z
          .record(
            z.string(),
            z.object({
              permissions: z.array(rule).optional(),
              permission: z.never().optional(),
            }),
          )
          .optional(),
        providers: z
          .object({
            [gatewayProvider]: z
              .object({
                settings: z.object({ baseURL: z.string() }),
              })
              .optional(),
          })
          .optional(),
      }),
    }),
  ]),
)

// OpenCode v2 normalizes legacy bash rules to shell. A final ask rule alone
// would also weaken project denies, so append the original restrictions last.
export function privateOpenCodeConfig(
  data: unknown,
  model?: string,
  review = false,
  device = false,
  continuation = false,
) {
  if (device && (!deviceModelId || review || model !== gatewayProvider + '/' + deviceModelId))
    throw Error('unexpected device model')
  const gateway = model?.startsWith(gatewayProvider + '/')
  const permissions: z.infer<typeof rule>[] = ['shell', 'edit', 'execute'].map((action) => ({
    action,
    resource: '*',
    effect: 'ask',
  }))
  // Keep the usual explicit denies last. Restored sessions also need a new
  // decision for tools supplied by local plugins or custom agents.
  if (continuation) permissions.unshift({ action: '*', resource: '*', effect: 'ask' })
  let confirmed = false
  for (const layer of layers.parse(data)) {
    if (layer.type !== 'document') continue
    const config = layer.info
    const provider = config.providers?.[gatewayProvider]
    if (gateway && provider) {
      if (provider.settings.baseURL.replace(/\/$/, '') !== gatewayURL) throw Error('unexpected gateway')
      confirmed = true
    }
    for (const agent of Object.values(config.agents ?? {})) {
      if (agent.permissions?.length) throw Error('agent overrides')
    }
    for (const entry of config.permissions ?? []) {
      if (entry.effect === 'deny') permissions.push(entry)
    }
  }
  if (gateway && !confirmed && !device) throw Error('missing gateway')
  // Device dispatch pins both the local provider and its model. OpenCode needs an
  // explicit catalog entry before ACP can select a model with a slash in its ID.
  const providers = device
    ? {
        [gatewayProvider]: {
          package: 'aisdk:@ai-sdk/openai-compatible',
          name: 'Egri Gateway',
          settings: { baseURL: gatewayURL },
          models: { [deviceModelId]: {} },
        },
      }
    : undefined
  // ACP changes the conversation model only. The native title agent can otherwise
  // send the request to a different provider, even though Egri already has a title.
  const content = JSON.stringify({
    providers,
    permissions: review ? reviewRules : permissions,
    model,
    agents: { title: { disabled: true, model } },
  })
  if (/\{(?:file|env):/i.test(content)) throw Error('dynamic permission')
  return content
}

// Review runs in a disposable directory. Reuse the chosen provider without
// loading global plugins, MCP servers or custom agents into the review process.
// Keep credentials out of argv, inline overrides, the work tree and logs.
export async function reviewEnv(cwd: string, env: NodeJS.ProcessEnv, model?: string) {
  const config = join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'opencode', 'opencode.json')
  const source = JSON.parse(await readFile(config, 'utf8'))
  const target = model ?? source.model
  if (typeof target !== 'string' || !/^[\w.-]+\/.+/.test(target)) throw Error('no review model')
  const provider = target.split('/')[0]
  const selected = source.providers?.[provider]
  if (provider === gatewayProvider && selected?.settings?.baseURL?.replace(/\/$/, '') !== gatewayURL)
    throw Error('unexpected gateway')
  const configHome = join(dirname(cwd), 'config')
  await mkdir(configHome, { mode: 0o700 })
  // A cold OpenCode cache initiates a provider-catalog download even for
  // "debug config". Seed just the public model catalog, not login/session data.
  const catalog = join(env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'opencode', 'models.json')
  const info = await lstat(catalog).catch(() => undefined)
  if (info?.isFile() && info.size <= 32 * 1024 * 1024) {
    const dir = join(configHome, 'cache', 'opencode')
    await mkdir(dir, { recursive: true })
    await copyFile(catalog, join(dir, 'models.json'))
  }
  const path = join(configHome, 'review.json')
  // The normal installation can discover extra IDs through plugins. Keep
  // those plugins out of the review process and register only the exact
  // server-selected Gateway ID. ACP must still confirm it before prompting.
  const id = target.slice(provider.length + 1)
  const providerConfig =
    provider === gatewayProvider ? { ...selected, models: { [id]: selected.models?.[id] ?? {} } } : selected
  const minimal = { model: target, providers: providerConfig ? { [provider]: providerConfig } : {} }
  await writeFile(path, JSON.stringify(minimal), { mode: 0o600, flag: 'wx' })
  const isolated: NodeJS.ProcessEnv = { ...env }
  for (const name of Object.keys(isolated)) if (name.startsWith('OPENCODE_CONFIG')) delete isolated[name]
  return {
    ...isolated,
    XDG_CONFIG_HOME: configHome,
    XDG_DATA_HOME: join(configHome, 'data'),
    XDG_CACHE_HOME: join(configHome, 'cache'),
    XDG_STATE_HOME: join(configHome, 'state'),
    OPENCODE_CONFIG: path,
    OPENCODE_DISABLE_PROJECT_CONFIG: '1',
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_DISABLE_DEFAULT_PLUGINS: '1',
  }
}

export async function privateOpenCodeEnv(
  file: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  model: string | undefined,
  signal: AbortSignal,
  review = false,
  device = false,
  continuation = false,
) {
  // Inline settings do not appear in debug config and cannot be merged safely.
  if (env.OPENCODE_CONFIG_CONTENT) throw Error('inline config')
  if (review) env = await reviewEnv(cwd, env, model)
  const { stdout } = await run(
    file,
    review || device ? ['debug', 'config', '--standalone'] : ['debug', 'config'],
    {
      cwd,
      env,
      signal,
      timeout: 12000,
      maxBuffer: 4 * 1024 * 1024,
    },
  )
  const content = privateOpenCodeConfig(JSON.parse(stdout), model, review, device, continuation)
  const next = { ...env, OPENCODE_CONFIG_CONTENT: content }
  if (review) {
    const raw = await run(file, ['debug', 'config', '--standalone'], {
      cwd,
      env: next,
      signal,
      timeout: 12000,
      maxBuffer: 4 * 1024 * 1024,
    })
    const configs = JSON.parse(raw.stdout)
    const active = layers.parse(configs).at(-1)
    for (const { info } of configs)
      if (info && (Object.keys(info.mcp ?? {}).length || Object.keys(info.plugins ?? {}).length))
        throw Error('unexpected review tools')
    const rules = active?.type === 'document' ? active.info.permissions : undefined
    if (JSON.stringify(rules?.slice(-reviewRules.length)) !== JSON.stringify(reviewRules))
      throw Error('no read-only policy')
  }
  return next
}
