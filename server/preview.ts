import { previewBridge } from './bridge-preview.ts'
import type { Change, Agent, Bot } from '../shared.ts'
import type { Hub } from './hub.ts'
import { fallback } from '../shared.ts'
import { runInfo } from './store.ts'

const sample: Change[] = [
  {
    path: 'src/utils/validation.ts',
    added: 6,
    removed: 2,
    patch: `@@ -8,4 +8,8 @@
 export function validatePassword(value: string) {
-  if (value.length < 6) return '密码至少 6 位'
-  return true
+  if (value.length < 8) return '密码至少 8 位'
+  if (!/[a-zA-Z]/.test(value) || !/\\d/.test(value)) {
+    return '密码需同时包含字母和数字'
+  }
+
+  return ''
 }`,
  },
  {
    path: 'src/pages/Login.tsx',
    added: 7,
    removed: 3,
    patch: `@@ -24,4 +24,8 @@
-  const submit = () => {
-    login(form)
-  }
+  function submit() {
+    const error = validatePassword(form.password)
+    setPasswordError(error)
+    if (!error) {
+      login(form)
+    }
+  }
   return (`,
  },
  {
    path: 'src/utils/validation.test.ts',
    added: 8,
    removed: 0,
    patch: `@@ -0,0 +1,8 @@
+import { validatePassword } from './validation'
+
+test('密码长度与复杂度', () => {
+  expect(validatePassword('abc1')).toBeTruthy()
+  expect(validatePassword('abcdefgh')).toBeTruthy()
+  expect(validatePassword('12345678')).toBeTruthy()
+  expect(validatePassword('abcd1234')).toBe('')
+})`,
  },
]
const projects = [
  { name: 'web-console', branch: 'main' },
  { name: 'api-service', branch: 'develop' },
  { name: 'docs', branch: 'main' },
]
export function preview(hub: Hub) {
  previewBridge(hub, sample)
  const store = hub.store
  const owner = store.accounts.put({
    ...store.accounts.get('admin')!,
    name: '林舟',
    ids: { feishu: 'ou_egri' },
  })
  const bot: Bot = {
    id: 'guide',
    name: '团队小助手',
    enabled: true,
    backend: 'faq',
    users: [],
    prompt: '简洁、友好地回答团队成员的问题。',
    skills: [
      {
        name: '登录|账号',
        content: '在登录页输入管理员分配的个人访问密钥。密钥遗失时，请联系管理员重新生成。',
      },
      {
        name: '平台|同步|飞书',
        content:
          '在办公平台私聊发送 !id，将账号 ID 交给管理员绑定。然后用 !list 选择会话，发送 !use 加上会话 ID 即可同步。',
      },
      {
        name: '部署|启动',
        content:
          '安装 Node.js 24，配置 .env 后执行 npm ci、npm run build 和 npm start。开发执行端需要另外启动 npm run worker。',
      },
    ],
    rules: [{ platform: 'feishu', chat: 'demo-team', activity: 'mention', reply: 'thread' }],
  }
  store.bots.put(bot)
  const presence = {
    projects,
    agents: ['codex', 'claude'] as Agent[],
    host: 'dev-server',
    models: fallback,
  }
  hub.claim('dev', presence)
  hub.platforms.feishu = 'online'
  void hub.dispatch({
    platform: 'feishu',
    sender: owner.ids.feishu!,
    chat: 'private-feishu',
    group: false,
    mention: false,
    id: 'demo-link',
    text: '!bridge web-console',
  })
  hub.send = async () => {}
  const now = Date.now()
  const consult = hub.create(owner, { bot: bot.id, title: '如何绑定办公账号？' })
  consult.updated = now - 45 * 60000
  store.sessions.put(consult)
  store.add(consult.id, { role: 'user', body: '如何绑定办公账号？', time: consult.updated - 60000 })
  store.add(consult.id, { role: 'assistant', body: bot.skills[1].content, time: consult.updated })
  function seed(
    title: string,
    agent: Agent,
    project: string,
    minutes: number,
    q: string,
    a: string,
    changes: Change[] = [],
  ) {
    const s = hub.create(owner, {
      title,
      agent,
      project,
      settings:
        agent === 'codex' ? { model: 'gpt-5.4', effort: 'medium' } : { model: 'sonnet', effort: 'high' },
    })
    s.updated = now - minutes * 60000
    s.changes = changes
    store.sessions.put(s)
    store.add(s.id, { role: 'user', source: 'web', body: q, time: s.updated - 60000 })
    store.add(s.id, {
      role: 'assistant',
      run: runInfo(s.settings),
      body: a,
      after: changes.length ? '新增的 4 项校验用例已全部通过。' : undefined,
      changes,
      time: s.updated,
      steps: changes.length
        ? ['读取登录表单和现有校验逻辑', '更新校验函数与表单提示', '运行 validation.test.ts，4 项断言通过']
        : [],
    })
  }
  seed(
    '调整表单错误提示',
    'codex',
    'web-console',
    2,
    '帮我优化登录页的密码校验，至少 8 位，必须包含字母和数字，并补充单元测试。',
    '已更新登录页的密码校验规则，并在表单中加入了对应的错误提示。核心改动如下。',
    sample,
  )
  seed(
    '重构 API 请求模块',
    'claude',
    'api-service',
    120,
    '帮我梳理请求模块的重构方案。',
    '建议先统一错误响应格式，再抽取公共请求封装，并为超时、取消和重试补充测试。',
  )
  seed(
    '添加暗色模式支持',
    'codex',
    'web-console',
    210,
    '如何添加暗色模式？',
    '可以用 CSS 变量定义前景、背景和边框颜色。默认跟随系统，允许用户在设置中切换。',
  )
  seed(
    '修复移动端导航栏',
    'claude',
    'web-console',
    1460,
    '小屏上的导航为什么溢出？',
    '检查导航容器的最小宽度，窄屏可以把次要入口折叠到菜单中。',
  )
  seed(
    '更新项目文档',
    'codex',
    'docs',
    1650,
    'README 还可以补充哪些内容？',
    '建议补充环境要求、配置示例、开发命令和常见问题。',
  )
  seed(
    '数据库查询性能分析',
    'claude',
    'api-service',
    3000,
    '如何定位慢查询？',
    '从耗时高且调用频繁的查询入手，检查执行计划和索引使用情况。',
  )
  setInterval(() => {
    const job = hub.claim('dev', presence)
    if (!job) return
    const s = store.sessions.get(job.session)!
    const step = (label: string) => hub.pulse('dev', s.id, job.id, label)
    step('读取示例项目')
    setTimeout(() => step('分析示例变更'), 500)
    setTimeout(() => {
      const login = /登录|校验|表单|密码/.test(job.prompt)
      const answer =
        job.settings?.mode === 'review' && login
          ? '示例分析建议检查密码长度、字母与数字组合，并补齐边界测试。本次仅提供建议。'
          : login
            ? '示例项目使用长度与字符类型两条规则校验密码。输入 `abcd1234` 可以通过，纯数字或纯字母会触发错误提示。'
            : /变更|修改|文件|diff/i.test(job.prompt) && s.changes.length
              ? '这份示例包含以下文件变更：\n\n' +
                s.changes.map((c) => ' - ' + c.path + ' (+' + c.added + ' / −' + c.removed + ')').join('\n')
              : /测试|test/i.test(job.prompt)
                ? '示例测试覆盖四种输入：长度不足、纯字母、纯数字、有效密码。演示环境不会执行真实命令。'
                : '这里是隔离的演示环境，未调用真实的编程助手。可以发送「查看登录校验」体验代码差异，或在「平台接入」里模拟跨端对话。\n\n实际编程需要在自托管服务上配置执行端。'
      hub.finish(s.id, job.id, {
        answer,
        changes: login && job.settings?.mode !== 'review' ? sample : undefined,
      })
    }, 1200)
  }, 400).unref()
}
