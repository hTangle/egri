import { environmentPlugin, gatewayPlugin } from './integration-plugins.ts'

// Keep the disk format chosen by the site so a rollback can read new records.
// Only these two named properties are mapped. Never rewrite messages or prompts.
export function providerStorage(table: string) {
  const bot = table === 'bots'
  const alias = bot
    ? environmentPlugin?.permissionAlias
    : table === 'runtime_sessions'
      ? gatewayPlugin?.sessionAlias
      : undefined
  if (!alias) return
  const field = bot ? 'environment' : 'codexGatewayModel'
  return (record: Record<string, unknown>, writing: boolean) => {
    const data = bot ? record.assistantTools : record
    if (!data || typeof data !== 'object') return record
    const source = writing ? field : alias
    const target = writing ? alias : field
    if (!Object.hasOwn(data, source)) return record
    const result: Record<string, unknown> = { ...data }
    const value = result[source]
    if (Object.hasOwn(result, target) && result[target] !== value)
      throw Error('Conflicting stored provider fields')
    if (bot ? typeof value !== 'boolean' : value !== undefined && typeof value !== 'string')
      throw Error('Invalid stored provider field')
    delete result[source]
    result[target] = value
    return bot ? { ...record, assistantTools: result } : result
  }
}
