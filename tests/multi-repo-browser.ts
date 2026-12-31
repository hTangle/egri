// Exercise the same native runtime used by the workbench, with no model or messaging service.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { appFor } from '../server/app.ts'
import { Hub } from '../server/hub.ts'
import { Store, secret } from '../server/store.ts'
import { Runtime } from '../server/runtime/manager.ts'

const directory = realpathSync(mkdtempSync(join(tmpdir(), 'egri-multi-')))
const token = secret()
const store = new Store(':memory:', token)
const runtime = new Runtime(store, {
  roots: [directory],
  files: { claude: 'stub' },
  run: async () => {
    throw Error('unexpected model call')
  },
})
const app = appFor(new Hub(store), { runtime })
let browser
try {
  mkdirSync(join(directory, '.git'))
  for (let i = 0; i < 28; i++) {
    const name = i === 0 ? 'api' : i === 1 ? 'web' : 'lib-' + i
    const cwd = join(directory, name)
    if (i === 1) {
      const main = join(directory, 'api')
      const git = (...args: string[]) =>
        execFileSync(
          'git',
          [
            '-c',
            'user.name=Test',
            '-c',
            'user.email=dev@example.invalid',
            '-c',
            'core.hooksPath=/dev/null',
            '-c',
            'commit.gpgsign=false',
            ...args,
          ],
          { cwd: main },
        )
      git('commit', '--allow-empty', '--only', '-qm', 'initial')
      git('worktree', 'add', '-q', '-b', 'branch-web', cwd)
    } else {
      mkdirSync(cwd)
      execFileSync('git', ['init', '-q'], { cwd })
      execFileSync('git', ['symbolic-ref', 'HEAD', 'refs/heads/branch-' + name], { cwd })
    }
    if (i > 1) continue
    const path = join(cwd, 'same.ts')
    writeFileSync(path, name + ' staged\n')
    execFileSync('git', ['add', 'same.ts'], { cwd })
    writeFileSync(path, name + ' working\n')
  }
  const { id } = runtime.request({ op: 'spawn', id: 'local', agent: 'claude', directory }) as { id: string }
  const url = await app.listen({ host: '127.0.0.1', port: 0 })
  browser = await chromium.launch({ channel: existsSync(chromium.executablePath()) ? undefined : 'chrome' })
  for (const width of [1440, 390]) {
    const page = await browser.newPage({ locale: 'en-US', viewport: { width, height: 880 } })
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.message))
    page.on('response', (r) => {
      if (r.status() === 409) errors.push('409')
    })
    page.setDefaultTimeout(10000)
    await page.context().addCookies([{ url, name: 'egri_native', value: store.ticket('admin') }])
    await page.goto(url + '/#remote/' + id)
    await page.locator('.composer textarea').waitFor()
    const view = page.getByRole('button', { name: 'View Git' })
    if (!(await view.isVisible())) await page.getByTitle('Session details', { exact: true }).click()
    await page.getByText('28 repositories · 2 changed', { exact: true }).waitFor()
    await view.click()
    const rows = page.locator('.repo-changes')
    await rows.first().waitFor()
    assert.equal(await rows.count(), 28)
    await page.getByRole('checkbox', { name: 'Changes only' }).check()
    assert.equal(await rows.count(), 2)
    await page.getByRole('searchbox', { name: 'Filter repositories' }).fill('web')
    assert.equal(await rows.count(), 1)
    await rows.getByText('branch-web').waitFor()
    await rows.locator('.tool-file').last().click()
    const diff = page.locator('.tool-code')
    await diff.waitFor()
    assert.match(await diff.innerText(), /\+web working/)
    assert.doesNotMatch(await diff.innerText(), /api working/)
    await page.getByTitle('Go up').click()
    await page.getByRole('searchbox', { name: 'Filter repositories' }).fill('api')
    await rows.locator('.tool-file').first().click()
    await diff.waitFor()
    assert.match(await diff.innerText(), /\+api staged/)
    assert.doesNotMatch(await diff.innerText(), /web staged/)
    assert.deepEqual(errors, [])
    await page.close()
    console.log('Verified Git workspace, 28 repositories, staged and working diffs at width', width)
  }
} finally {
  await browser?.close()
  await app.close()
  store.db.close()
  rmSync(directory, { recursive: true, force: true })
}
