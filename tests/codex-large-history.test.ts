import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, realpathSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { codexHistory } from '../server/runtime/history/codex.ts'

test('Codex 原生分页与旧版历史忽略超大图片回显，保留正文及非图片上限', async (t) => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'egri-history-')))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  for (const mode of ['page', 'legacy', 'text']) {
    const file = join(directory, mode)
    const id = randomUUID()
    writeFileSync(
      file,
      `#!/usr/bin/env node
 const rl=require('node:readline').createInterface({input:process.stdin})
 rl.on('line',line=>{
 const {method,id,params}=JSON.parse(line)
 if(!id)return
 const mode='${mode}'
 const thread={id:'${id}',cwd:process.cwd(),source:'cli',updatedAt:2}
 if(method==='thread/turns/list' && mode==='legacy')return console.log(JSON.stringify({id,error:{code:-32601}}))
 const result=method==='thread/read'?{thread}:{}
 if(params.includeTurns||method==='thread/turns/list'){
 const data='A'.repeat(840*1024)
 const img=mode==='text'?{type:'text',text:data}:{type:'image',url:'data:image/png;base64,'+data}
 const turns=[1,2].map(n=>({id:n,items:[{type:'userMessage',content:[...Array(20).fill(img),{type:'text',text:'第'+n+'轮'}]},{type:'agentMessage',text:'完成'}]}))
 if(params.includeTurns)thread.turns=turns
 else result.data=turns
 }
 console.log(JSON.stringify({id,result}))
 })
`,
      { mode: 0o700 },
    )
    const read = codexHistory.read({ agent: 'codex', directory, file }, id)
    if (mode === 'text') await assert.rejects(read, { statusCode: 413 })
    else
      assert.deepEqual(
        (await read).lines.map((x) => x.text),
        ['第1轮', '完成', '第2轮', '完成'],
      )
  }
})
