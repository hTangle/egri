// Explicit, paid-provider check against the actual workbench SSE endpoint.
import { setTimeout as sleep } from 'node:timers/promises'
import type { RemoteDetail, RemoteMessage } from '../shared.ts'

async function readEvents(stream: ReadableStream<Uint8Array>, accept: (m: RemoteMessage) => void) {
  let tail = ''
  const decoder = new TextDecoder()
  for await (const chunk of stream) {
    const lines = (tail + decoder.decode(chunk, { stream: true })).split('\n')
    tail = lines.pop()!
    for (const line of lines) {
      if (line.startsWith('data: {')) accept(JSON.parse(line.slice(6)).message)
    }
  }
}

export async function verifyStream(
  id: string,
  agent: string,
  call: <T>(op: string, fields: object) => Promise<T>,
  endpoint: string,
  cookie: string,
  signal: AbortSignal,
  remember = '',
) {
  const events = new AbortController()
  const res = await fetch(endpoint + '/events?id=' + encodeURIComponent(id), {
    headers: { cookie },
    redirect: 'error',
    signal: AbortSignal.any([signal, events.signal, AbortSignal.timeout(155000)]),
  })
  if (!res.ok || !res.body) throw Error('无法订阅正文事件')
  const seen: { message: RemoteMessage; at: number }[] = []
  let closed = false
  const reading = readEvents(res.body, (message) => {
    if (message.role === 'agent') seen.push({ message, at: Date.now() })
  }).then(
    () => {
      closed = true
    },
    () => {
      closed = true
    },
  )
  try {
    await call('send', {
      id,
      text:
        (remember ? '请在下一轮记住这个代号 ' + remember + ' 。这次不要提及代号。' : '') +
        '不要调用工具或读写文件。只输出 16 行中文短句，每行 18 至 25 个字，依次描写从清晨到夜晚的光线变化。第一行以 LIGHT-START 开头，最后一行以 LIGHT-END 结尾。',
    })
    for (let i = 0; i < 145 && !signal.aborted; i++) {
      await sleep(1000)
      const d = await call<RemoteDetail>('detail', { id })
      if (closed) throw Error('实时事件流提前断开')
      if (d.approvals.length || d.messages.some((m) => m.role === 'error'))
        throw Error('遇到审批或执行错误')
      const matches = d.messages.filter(
        (m) => m.role === 'agent' && !m.live && m.text.includes('LIGHT-END'),
      )
      if (d.session.thinking || !matches.length) continue
      const [final] = matches
      if (matches.length !== 1 || !final.text.includes('LIGHT-START') || d.messages.some((m) => m.live))
        throw Error('终稿重复、不完整或有残留快照')
      const frames = seen.filter((e) => e.message.id === final.id)
      const last = frames.at(-1)
      if (!last || last.message.live || last.message.text !== final.text) throw Error('终稿与 SSE 不一致')
      const live = frames.slice(0, -1)
      if (
        live.some(
          ({ message: m }, i) =>
            !m.live ||
            !final.text.startsWith(m.text) ||
            (i > 0 && m.text.length < live[i - 1].message.text.length),
        )
      )
        throw Error('正文重复结束、倒退或出现错误前缀')
      const prefixes = new Set(live.filter((e) => e.message.text !== final.text).map((e) => e.message.text))
      if (prefixes.size < 2 || last.at - live[0].at < 80)
        throw Error('未在终稿前分时收到两次不同的正文前缀')
      console.log(
        agent,
        '通过，正文快照',
        live.length,
        '，首段领先终稿',
        last.at - live[0].at,
        'ms，终稿长度',
        final.text.length,
      )
      return
    }
    throw Error('超时或未收到完整回复')
  } finally {
    events.abort()
    await reading
  }
}
