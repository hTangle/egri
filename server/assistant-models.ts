import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assistantOptions, cliEnv } from './runner.ts'
import { discoverClaude } from './runtime/models.ts'

// Never probe the project of an unrelated development session.
export async function assistantModels(file: string, personal: boolean) {
  const directory = await mkdtemp(join(tmpdir(), 'egri-bot-models-'))
  try {
    return await discoverClaude({ agent: 'claude', directory, file }, '', {
      args: assistantOptions(personal),
      env: cliEnv(),
    })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}
