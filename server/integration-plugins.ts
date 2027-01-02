import { projectToolNames } from './project-tools.ts'
import { lstatSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { createRequire } from 'node:module'
import { z } from 'zod'
import type { ReadDiff } from './code/merge-request.ts'

// Server operators can opt into trusted code. Never discover executable
// plugins from a project, a browser request, or a workspace's saved data.
const load = createRequire(import.meta.url)
function plugin<T>(key: string, parse: (module: unknown) => T): T | undefined {
  const file = process.env[key]
  if (!file) return
  try {
    if (!isAbsolute(file) || !file.endsWith('.mjs')) throw Error()
    const stat = lstatSync(file)
    if (
      !stat.isFile() ||
      (process.platform !== 'win32' &&
        (stat.mode & 0o022 || (stat.uid !== 0 && stat.uid !== process.getuid?.())))
    )
      throw Error()
    return Object.freeze(parse(load(file)))
  } catch {
    throw Error('Invalid or unavailable server plugin for ' + key)
  }
}

export const reviewPlugin = plugin('EGRI_REVIEW_PLUGIN', (value) =>
  z
    .object({
      host: z
        .string()
        .max(253)
        .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/),
      readDiff: z.custom<ReadDiff>((fn) => typeof fn === 'function'),
    })
    .parse(value),
)

type Resolve = (id: string, signal: AbortSignal, request: typeof fetch) => Promise<unknown>
export const environmentPlugin = plugin('EGRI_ENVIRONMENT_PLUGIN', (value) =>
  z
    .object({
      skill: z
        .string()
        .regex(/^[a-z][a-z0-9_-]{0,95}$/)
        .refine(
          (name) =>
            ![
              ...projectToolNames,
              'readonly_bash',
              'egri_schedule',
              'egri_dispatch',
              'environment_status',
              'group_environment',
            ].includes(name),
        ),
      script: z.string().regex(/^[a-zA-Z0-9_-]{1,96}\.sh$/),
      allowNative: z.boolean().default(false),
      label: z
        .string()
        .regex(/^[a-z][a-z0-9_-]{1,31}$/)
        .optional(),
      permissionAlias: z
        .string()
        .regex(/^[a-z][a-z0-9_]{0,40}$/)
        .refine(
          (key) => !['bash', 'skills', 'dispatch', 'schedules', 'environment', 'constructor'].includes(key),
        )
        .optional(),
      transport: z.enum(['skill', 'legacy']).default('legacy'),
      groupDiagnostics: z
        .record(
          z.string().regex(/^[a-z][a-z0-9_-]{0,30}$/),
          z
            .array(z.enum(['checks', 'probe', 'placement', 'events', 'logs']))
            .min(1)
            .max(5)
            .refine((steps) => new Set(steps).size === steps.length),
        )
        .refine((items) => Object.keys(items).length <= 8)
        .optional(),
      groupProbePaths: z
        .array(
          z
            .string()
            .max(128)
            .regex(/^\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/),
        )
        .min(1)
        .max(24)
        .optional(),
      scratchRoot: z.string().refine(isAbsolute).optional(),
      resolveTarget: z.custom<Resolve>((fn) => typeof fn === 'function').optional(),
    })
    .refine((p) => (p.transport === 'skill' ? p.allowNative : !!p.resolveTarget))
    .parse(value),
)

// A site can preserve its existing CLI provider names and persisted routing
// fields. No plugin may select an arbitrary gateway URL or change a model.
export const gatewayPlugin = plugin('EGRI_GATEWAY_PLUGIN', (value) =>
  z
    .object({
      provider: z
        .string()
        .regex(/^[a-z][a-z0-9_]{0,40}$/)
        .refine((id) => id !== 'constructor'),
      sessionAlias: z
        .string()
        .regex(/^codex[A-Z][A-Za-z0-9]{0,39}Model$/)
        .refine((key) => key !== 'codexGatewayModel')
        .optional(),
      modelSetting: z
        .string()
        .regex(/^EGRI_PRIVATE_[A-Z0-9_]+_MODEL$/)
        .optional(),
      usage: z
        .object({
          enabledSetting: z.string().regex(/^EGRI_[A-Z0-9_]+_USAGE$/),
          file: z.string().refine(isAbsolute),
        })
        .optional(),
    })
    .parse(value),
)
export const gatewayProvider = gatewayPlugin?.provider ?? 'gateway'
export const codexProvider = 'egri_' + gatewayProvider

export function gatewaySettings(settings: NodeJS.ProcessEnv) {
  const usage = gatewayPlugin?.usage
  const model = gatewayPlugin?.modelSetting
  return {
    privateGatewayModel: (settings.EGRI_PRIVATE_GATEWAY_MODEL ?? (model && settings[model])) || undefined,
    gatewayUsage:
      (settings.EGRI_GATEWAY_USAGE_FILE ??
        (usage && settings[usage.enabledSetting] === '1' ? usage.file : undefined)) ||
      undefined,
  }
}
