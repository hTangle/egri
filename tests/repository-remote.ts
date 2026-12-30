import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { once } from 'node:events'
import { join } from 'node:path'
import { codeProject } from './code-project.ts'

// A real, read-only Git dumb HTTP endpoint serving a disposable project only.
export async function remoteProject(local: ReturnType<typeof codeProject>) {
  const remote = codeProject()
  let requests = 0
  const server = createServer(async (req, res) => {
    requests++
    const path = req.url!.split('?')[0]
    if (/^\/(?:HEAD|info\/refs|objects\/[0-9a-f]{2}\/[0-9a-f]{38}|objects\/info\/packs)$/.test(path)) {
      try {
        const body = await readFile(join(remote.directory, '.git', path))
        res.setHeader('Content-Type', 'text/plain')
        res.end(body)
        return
      } catch {
        /* Optional Git files can be absent. */
      }
    }
    res.writeHead(404).end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('no local port')
  const url = 'http://127.0.0.1:' + address.port + '/'
  local.git('remote', 'add', 'origin', url)
  const publish = (sha: string) => {
    remote.git('branch', '-f', 'release/stable', sha)
    remote.git('update-server-info')
  }
  publish(remote.sha)
  return {
    remote,
    publish,
    url,
    requests: () => requests,
    dispose: async () => {
      server.close()
      server.closeAllConnections()
      await once(server, 'close')
      remote.dispose()
    },
  }
}
