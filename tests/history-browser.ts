import type { Browser } from 'playwright-core'
import type { NativeEntry, RemoteDetail, RemoteIndex } from '../shared.ts'
import type { NativeAgent } from '../server/runtime/protocol.ts'

type Target = { agent: NativeAgent; directory: string; code: string; nativeId: string }
export async function browserHistory(browser: Browser, url: string, token: string, t: Target) {
  const page = await browser.newPage({
    locale: 'zh-CN',
    viewport: { width: t.agent === 'opencode' ? 390 : 1366, height: 860 },
  })
  const { agent, directory, nativeId, code } = t
  const request = async <T>(op: string, fields: object): Promise<T> => {
    const res = await page.request.post(url + '/api/runtime', { data: { op, ...fields } })
    if (!res.ok()) throw Error(op + ' ' + res.status())
    return (await res.json()) as T
  }
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const stage = (msg: string) => console.log(agent, msg)
  const source = { id: 'local', agent, directory }
  page.setDefaultTimeout(18000)
  let bridge = false
  page.on('request', (r) => {
    if (r.url().includes('/api/bridge')) bridge = true
  })
  try {
    await page.goto(url)
    await page.getByLabel('个人访问密钥').fill(token)
    await button('登录').click()
    async function find() {
      await page.locator('.mast').waitFor()
      if ((await button('切换会话').isVisible()) && !(await button('新建会话').first().isVisible()))
        await button('切换会话').click()
      await button('新建会话').first().click()
      const dialog = page.getByRole('dialog')
      await dialog.getByLabel('工作目录').selectOption({ label: directory })
      const name = { codex: 'Codex', claude: 'Claude Code', opencode: 'OpenCode' }[agent]
      await dialog.getByRole('button', { name: new RegExp(name) }).click()
      await button('导入原生历史').click()
      await page.getByRole('searchbox', { name: '搜索原生会话' }).fill(nativeId)
      const card = dialog.locator('article').filter({ hasText: nativeId.slice(-8) })
      await card.waitFor({ state: 'visible' })
      return card
    }
    stage('搜索原生历史')
    const card = await find()
    await card.getByRole('button', { name: '导入并打开' }).click()
    await button('恢复会话').waitFor()
    const id = page.url().split('#remote/')[1]
    const detail = () => request<RemoteDetail>('detail', { id })
    const check = async () => {
      const d = await detail()
      if (
        !id ||
        d.session.nativeId !== nativeId ||
        d.session.directory !== directory ||
        d.session.agent !== agent ||
        d.messages.filter((m) => m.role === 'user' && m.text.includes(code)).length !== 1 ||
        d.messages.filter((m) => m.role === 'agent' && m.text.includes('SEED-OK')).length !== 1
      )
        throw Error('会话映射或首轮正文不一致')
      return d
    }
    const initial = await check()
    if (initial.session.active || initial.session.thinking || initial.messages.length !== 2)
      throw Error('导入状态错误')
    stage('导入后核对两条正文，检查重复导入')
    const again = await find()
    await again.getByRole('button', { name: '同步并打开' }).click()
    await page.getByRole('dialog').waitFor({ state: 'hidden' })
    const ids = await Promise.all(
      [1, 2].map(() => request<{ id: string; added: number }>('importNative', { ...source, nativeId })),
    )
    if (ids.some((r) => r.id !== id || r.added !== 0)) throw Error('重复导入未复用原会话')
    await button('恢复会话').click()
    const input = page.getByRole('textbox', { name: /发送消息/ })
    await input.fill(
      '只输出我在第一轮请你记住的代号，然后另起一行写一首 18 行的中文短诗，每行约 20 字，最后另起一行写 HISTORY-END。不要使用任何工具。',
    )
    await button('发送').click()
    stage('原线程续接并检查正文增长')
    const samples = await page.evaluate(async () => {
      const lengths: number[] = []
      const end = Date.now() + 150000
      while (Date.now() < end) {
        const el = document.querySelectorAll('.assistant').item(1)
        const text = el?.querySelector('.answer')?.textContent || ''
        if (el?.textContent?.includes('输出中') && text.length && text.length !== lengths.at(-1))
          lengths.push(text.length)
        if (text.includes('HISTORY-END') && !el?.textContent?.includes('输出中')) return lengths
        await new Promise((resolve) => setTimeout(resolve, 35))
      }
      return lengths
    })
    await button('中断任务').waitFor({ state: 'hidden' })
    await page.reload()
    await page.locator('.assistant .answer').filter({ hasText: 'HISTORY-END' }).waitFor()
    const done = await check()
    const final = done.messages.filter((m) => m.role === 'agent' && m.text.includes('HISTORY-END'))
    if (
      final.length !== 1 ||
      !final[0].text.includes(code) ||
      done.messages.some((m) => m.live) ||
      new Set(samples).size < 2
    )
      throw Error('回忆、正文增量或终稿去重失败')
    stage('浏览器正文增长 ' + samples.length + ' 次，重载和回忆通过')
    const sync = await request<{ added: number }>('syncNative', { id })
    const index = await request<RemoteIndex>('index', {})
    const rows = await request<NativeEntry[]>('nativeHistory', source)
    if (
      bridge ||
      sync.added !== 0 ||
      rows.find((r) => r.id === nativeId)?.existing?.id !== id ||
      index.sessions.filter((s) => s.nativeId === nativeId).length !== 1
    )
      throw Error('原生续接后同步未去重')
    stage('续接后同步通过，原生 ID 和 Egri ID 均未改变')
    return id
  } finally {
    await page.close()
  }
}
