// Retrieve nearby examples locally. These scores select material for one
// answer, never an audience, permission, tool call or delivery destination.
import type { Source } from '../shared.ts'
import { embed, type Embed } from './memory-encoder.ts'
import { credential } from './runtime/steps.ts'

const examples = {
  discussion: [
    '群里之前的讨论有什么结论和待办？',
    '我刚回来，大家最后定下来的方案是什么？',
    '帮我回顾这几天的群消息，整理一下聊天记录',
    '前几天大家聊的事情最后拍板定在什么时候了？',
    '我错过前面的消息了，能把当时的情况说说吗？',
    '上周你们在这个话题里是怎么商量的？',
    '从我进群前的消息找一下之前说好的时间',
    'What was agreed earlier in this thread?',
  ],
  help: [
    '请教大家，谁有办法解决我碰到的这个问题？',
    '麻烦有经验的同学指点一下，这个故障该从哪入手',
    '哪位同学能指点一下，登录这一步一直过不去',
    '我这里一直搞不定，有没有人能搭把手',
    '哪位懂这个的给支个招，实在找不到办法了',
    '求助，能帮忙看看是什么原因吗',
    'Could someone give me a hand with this?',
  ],
  question: ['这个应该怎么配置？', '为什么会出现这种情况？', '有更合适的解决方案吗？'],
  incident: ['线上出现异常，服务不可用', '发布卡住了，所有人都被阻塞了'],
  code: [
    '想了解这个功能在源码里的实现过程',
    '从调用方一路追到返回值，具体走了哪些方法',
    '这个接口在什么条件下会报错？',
    '从仓库里看一下这个函数到底做了什么',
    'Trace the implementation and explain its return value',
  ],
  other: [
    '你好，大家早上好',
    '我们今天聊点什么好呢',
    '把这段对话转发出去',
    '请总结用户给出的材料',
    '今晚大家吃什么？',
    '我来帮忙处理',
    '没事了，已经解决了，谢谢',
    '帮我总结下面这篇文章的要点',
    '把我给的文字改写得简洁些',
    '翻译这段话',
    '请修改代码并提交到仓库',
    '记下这个安排',
    '最近你在忙什么工作？',
  ],
}

export type Scores = Record<keyof typeof examples, number>
export type Match = { scores: Scores; vector: Float32Array }
export function similarity(a: Float32Array, b: Float32Array) {
  return a.reduce((sum, v, i) => sum + v * b[i], 0)
}

const kinds = Object.keys(examples) as (keyof Scores)[]
const labels = kinds.flatMap((kind) => examples[kind].map(() => kind))

export class AssistantRetrieval {
  private anchors?: Promise<Float32Array[]>
  private matches = new WeakMap<Source, Match>()
  private pending = 0
  get busy() {
    return this.pending > 0
  }
  readonly encode: Embed
  constructor(encode: Embed = embed) {
    this.encode = encode
  }
  get(e: Source) {
    return this.matches.get(e)
  }
  async prepare(e: Source) {
    const text = e.text.trim()
    if (
      this.get(e) ||
      text.length < 4 ||
      text.length > 4000 ||
      text.startsWith('!') ||
      e.imageKeys?.length ||
      credential.test(text)
    )
      return
    this.pending++
    try {
      this.anchors ??= this.encode(kinds.flatMap((k) => examples[k]))
      const anchors = await this.anchors
      const [vector] = await this.encode([text.slice(0, 500)])
      const scores = Object.fromEntries(kinds.map((k) => [k, 0])) as Scores
      for (const [i, kind] of labels.entries())
        scores[kind] = Math.max(scores[kind], similarity(anchors[i], vector))
      this.matches.set(e, { scores, vector })
    } catch {
      // Incomplete offline installs retain bounded lexical retrieval. No network fallback.
    } finally {
      this.pending--
    }
  }
}

// History is selected before generation. A quotation or pasted material
// cannot expand the normal window on the strength of embedded words.
export function discussionCandidate(text: string, scores?: Scores) {
  if (
    /[：:\n]\s*\S|[“「《`"]|转发|附件|这份|下文|https?:\/\//u.test(text) ||
    /(?:不要|不用|别|无需|不必).{0,6}(?:查|读|翻|看|总结|回顾|提取|引用|历史|记录|讨论)|\b(?:do not|don't|without)\b/i.test(
      text,
    ) ||
    credential.test(text)
  )
    return false
  if (
    scores &&
    scores.discussion >= 0.65 &&
    scores.discussion >
      Math.max(scores.code, scores.other, scores.help, scores.incident, scores.question) + 0.035
  )
    return true
  // Explicit, scoped requests still work on installations without vectors.
  return /(?:总结|小结|概括|梳理).{0,12}(?:讨论|聊天记录|之前的记录|群聊|群里|群消息|本群|话题)|前面说了什么|(?:入群|进群)(?:之前|前).{0,8}(?:消息|记录|讨论)|summari[sz]e.{0,12}(?:thread|chat|discussion)/i.test(
    text,
  )
}
