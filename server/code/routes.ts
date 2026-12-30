import { z } from 'zod'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { codeLimits } from '../../shared.ts'
import type { CodeEvidence, CodeScope, Member } from '../../shared.ts'
import { ensure } from '../hub.ts'
import type { Hub } from '../hub.ts'
import { key } from '../store.ts'
import type { Conversation } from '../store.ts'
import { nativeOwner } from '../runtime/http.ts'
import type { Runtime } from '../runtime/manager.ts'
import { catalog, documents } from './collection.ts'
import { passages, excerpt } from './search.ts'
import { checkSharedProject, shareInfo } from './projects.ts'
import { remoteHeads, remoteSpec } from './branches.ts'
import { CodeSharing } from './sharing.ts'

const id = z.string().min(1).max(64)
const version = z.string().max(64)
const directory = z.string().min(1).max(4096)
const commitId = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)
const filePath = z.string().min(1).max(320)
const selection = { directory, commit: commitId, paths: z.array(filePath).min(1).max(codeLimits.files) }
const discovery = { action: z.literal('catalog'), directory }
const preview = { action: z.literal('preview'), directory, commit: commitId, path: filePath }
const request = z.union([
  z.strictObject({ action: z.literal('shareInfo'), directory }),
  z.strictObject({ action: z.literal('remoteHeads'), directory, remote: remoteSpec }),
  z.strictObject({ id, ...discovery }),
  z.strictObject({ id, ...preview }),
  z.strictObject({ bot: id, ...discovery }),
  z.strictObject({ bot: id, ...preview }),
  z.strictObject({ bot: id, action: z.literal('start'), ...selection }),
  z.strictObject({ id, action: z.literal('assign'), version, ...selection }),
  z.strictObject({ id, action: z.literal('remove'), version }),
  z.strictObject({ id, action: z.literal('excerpt'), message: id, index: z.int().min(0).max(4) }),
])

export type Lookup = (s: Conversation, query: string) => Promise<{ input: string; evidence: CodeEvidence }>

export function registerCode(
  app: FastifyInstance,
  hub: Hub,
  runtime: Runtime,
  account: (req: FastifyRequest) => Member,
) {
  hub.sharing = new CodeSharing(hub, runtime)
  function current(user: Member, sid: string) {
    ensure(nativeOwner(user), '仅本机所有者可使用项目代码', 403)
    const s = hub.get(user, sid)
    ensure(
      s.bot && !s.inbox && hub.store.bots.get(s.bot)?.backend === 'personal' && !s.links.length,
      '仅限未关联平台的个人助手会话',
      403,
    )
    return s
  }
  hub.lookup = async (s, query) => {
    const scope = s.code
    ensure(scope && s.codeVersion && s.job, '请先确认授权', 409)
    const verify = () => {
      const owner = hub.store.accounts.get(s.owner)
      ensure(owner, '账号不可用', 403)
      const next = current(owner, s.id)
      ensure(
        next.job === s.job && next.codeVersion === s.codeVersion && !next.archived,
        '授权已更改，请重新提问',
        409,
      )
      runtime.checkProject(scope.directory)
    }
    verify()
    const files = await documents(scope)
    verify()
    const parts = passages(files, query)
    ensure(parts.length, '选中的文件缺少可读正文', 409)
    return {
      input: JSON.stringify({ commit: scope.commit, passages: parts }),
      evidence: {
        commit: scope.commit,
        ranges: parts.map(({ path, start, end }) => ({ path, start, end })),
      },
    }
  }

  async function validateSelection({ directory, commit, paths }: CodeScope) {
    const code = { directory, commit, paths }
    runtime.checkProject(directory)
    await documents(code, true)
    runtime.checkProject(directory)
    return code
  }

  app.post('/api/code', async (req) => {
    const a = request.parse(req.body)
    if (a.action === 'shareInfo' || a.action === 'remoteHeads') {
      const verify = () => {
        ensure(nativeOwner(account(req)), '仅工作台所有者可配置代码问答', 403)
        return checkSharedProject(runtime, a.directory)
      }
      const scope = verify()
      if (a.action === 'remoteHeads') {
        const heads = await remoteHeads(a.directory, a.remote)
        verify()
        return heads
      }
      const info = await shareInfo(a.directory, scope)
      ensure(verify() === scope, '项目已改变，请刷新', 409)
      return info
    }
    function assistant(botId: string) {
      const owner = account(req)
      const bot = hub.store.bots.get(botId)
      ensure(
        nativeOwner(owner) && bot?.enabled && bot.backend === 'personal' && hub.personal,
        '请选择可用的本机个人助手',
        403,
      )
      return owner
    }
    if (a.action === 'catalog' || a.action === 'preview') {
      const check = () => {
        if ('bot' in a) assistant(a.bot)
        else current(account(req), a.id)
        runtime.checkProject(a.directory)
      }
      check()
      const result =
        a.action === 'catalog'
          ? await catalog(a.directory)
          : {
              text: (
                await documents({ directory: a.directory, commit: a.commit, paths: [a.path] }, true)
              )[0].lines.join('\n'),
            }
      check()
      return result
    }
    if (a.action === 'start') {
      assistant(a.bot)
      const code = await validateSelection(a)
      const owner = assistant(a.bot)
      // Keep the new session and its first authorization in one transaction.
      return hub.store.transaction(() => {
        const s = hub.create(owner, { bot: a.bot })
        hub.store.sessions.put({ ...s, code, codeVersion: key() })
        return { id: s.id }
      })
    }
    const read = () => current(account(req), a.id)
    const s = read()
    if (a.action === 'excerpt') {
      const scope = s.code
      ensure(scope && s.codeVersion, '授权已撤销', 409)
      const m = hub.store.history(s.id).find((m) => m.id === a.message)
      const range = m?.evidence?.ranges[a.index]
      ensure(
        m &&
          range &&
          m.codeVersion === s.codeVersion &&
          m.evidence?.commit === scope.commit &&
          scope.paths.includes(range.path),
        '该资料已失效或已更换版本',
        409,
      )
      runtime.checkProject(scope.directory)
      const [file] = await documents({ ...scope, paths: [range.path] })
      ensure(read().codeVersion === s.codeVersion, '授权已更改', 409)
      runtime.checkProject(scope.directory)
      return { text: excerpt(file, range) }
    }
    const editable = () => {
      const live = read()
      ensure((live.codeVersion ?? '') === a.version, '授权范围已更新，请重新打开', 409)
      if (a.action === 'assign') ensure(!live.archived && !live.job, '请在会话空闲时授权', 409)
      return live
    }
    let code: CodeScope | undefined
    editable()
    if (a.action === 'assign') {
      code = await validateSelection(a)
    } else {
      ensure(s.code, '尚未授权项目', 409)
      if (s.job) hub.stop(s)
    }
    const live = editable()
    // Keep a new epoch even on removal so that older code-based answers cannot
    // enter an unscoped model prompt or be replayed into a channel.
    hub.store.sessions.put({ ...live, code, codeVersion: key(), updated: Date.now() })
    hub.changed()
    return { ok: true }
  })
}
