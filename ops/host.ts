import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, basename } from 'node:path'
import { busy, directory, restore, snapshot, validName, verifySnapshot } from './snapshot.ts'
import { activate, current, log, prepare, verify } from './install.ts'
import { pid, ready, type Site } from './service.ts'
import { drill } from './drill.ts'

const { action, name, commit, host } = JSON.parse(readFileSync('command.json', 'utf8'))
const app = 'egri'
const site: Site = {
  root: directory(join(homedir(), '.local/opt', app)),
  home: directory(join(homedir(), '.local/state', app)),
  unit: app + '.service',
  port: 43278,
  publicOrigin: 'http://' + host + ':43277',
}
const { root, home } = site
const bundle = join(process.cwd(), 'bundle')
process.stdout.on('error', (err) => {
  if (err.code !== 'EPIPE') throw err
})
async function run() {
  const original = current(root)
  switch (action) {
    case 'status': {
      const version = verify(original)
      console.log({
        current: version.id,
        commit: version.commit,
        previous: version.parent,
        pid: pid(site),
        blocking: busy(home),
      })
      await ready(site, original)
      console.log('服务与入口正常，发布清单一致')
      break
    }
    case 'drill':
      await drill(original, bundle, commit)
      break
    case 'stage': {
      const candidate = await prepare(site, bundle, commit)
      console.log('候选版本已准备，未切换服务', verify(candidate).id)
      break
    }
    case 'activate': {
      if (!/^[0-9a-f]{40}$/.test(commit)) throw Error('无效版本')
      const candidate = directory(join(root, 'releases', 'egri-' + commit.slice(0, 12)))
      if (verify(candidate).commit !== commit) throw Error('候选版本提交不匹配')
      await activate(site, candidate, 'deploy')
      break
    }
    case 'deploy':
      await activate(site, await prepare(site, bundle, commit), 'deploy')
      break
    case 'rollback':
      await activate(site, directory(join(root, 'releases', validName(name))), 'rollback')
      break
    case 'backup': {
      const from = verify(original).id
      log(site, 'backup', { from, backup: await snapshot(root, home, from) })
      break
    }
    case 'verify':
      console.log('备份校验通过', name, (await verifySnapshot(root, name)).release)
      break
    case 'restore':
      log(site, 'restore-isolated', { backup: name, folder: basename(await restore(root, name)) })
      break
    default:
      throw Error('未知发布指令')
  }
}
try {
  await run()
} catch (e) {
  console.error(e instanceof Error ? e.message.split('\n')[0] : '发布失败')
  process.exitCode = 1
}
