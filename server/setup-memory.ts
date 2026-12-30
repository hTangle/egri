import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import {
  files,
  loadFile,
  modelDirectory,
  revision,
  verify,
  embed,
  type ModelFile,
} from './memory-encoder.ts'

await mkdir(modelDirectory, { recursive: true })
for (const name of Object.keys(files) as ModelFile[]) {
  try {
    await loadFile(name)
    continue
  } catch {
    /* Repair absent or corrupt files below. */
  }
  const path = name.endsWith('.onnx') ? 'onnx/' + name : name
  const url = 'https://huggingface.co/Xenova/bge-small-zh-v1.5/resolve/' + revision + '/' + path
  console.log('正在获取本地检索模型', name)
  const response = await fetch(url, { signal: AbortSignal.timeout(90000) })
  if (!response.ok) throw Error('模型文件下载失败 ' + response.status)
  const bytes = verify(name, new Uint8Array(await response.arrayBuffer()))
  const temp = new URL(randomUUID() + '.part', modelDirectory)
  try {
    await writeFile(temp, bytes, { flag: 'wx' })
    await rename(temp, new URL(name, modelDirectory))
  } finally {
    await rm(temp, { force: true })
  }
}
const [sample] = await embed(['本机检索验证'])
console.log('本地记忆检索模型已就绪，向量维度', sample.length)
