export const host = 'git.example.invalid'
export async function readDiff({ repo, number }, signal, summaryOnly) {
  signal.throwIfAborted()
  if (repo === 'demo/shop' && number === 7 && summaryOnly) return { files: [] }
  throw Error('private provider diagnostics')
}
