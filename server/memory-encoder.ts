import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'

export const revision = '75c43b069aac4d136ba6bc1122f995fedcfd2781'
export const modelDirectory = new URL('../data/bge-small-zh-v1.5/', import.meta.url)
export const files = {
  'tokenizer.json': '48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26',
  'tokenizer_config.json': 'e6f3b96db926a37d4039995fbf5ad17de158dfb8f6343d607e4dbaad18d75f5a',
  'model_quantized.onnx': '15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc',
}
export type ModelFile = keyof typeof files
export function verify(name: ModelFile, bytes: Uint8Array) {
  if (createHash('sha256').update(bytes).digest('hex') !== files[name])
    throw Error('本地记忆模型校验失败 ' + name)
  return bytes
}
export async function loadFile(name: ModelFile) {
  return verify(name, await readFile(new URL(name, modelDirectory)))
}
export type Embed = (texts: string[]) => Promise<Float32Array[]>

// Only the setup command downloads public weights. Inference has no network path.
async function loadEncoder(): Promise<Embed> {
  const [model, vocabulary, options] = await Promise.all([
    loadFile('model_quantized.onnx'),
    loadFile('tokenizer.json'),
    loadFile('tokenizer_config.json'),
  ])
  const [{ Tokenizer }, ort] = await Promise.all([
    import('@huggingface/tokenizers'),
    import('onnxruntime-node'),
  ])
  const json = (data: Uint8Array) => JSON.parse(new TextDecoder().decode(data))
  const tokenizer = new Tokenizer(json(vocabulary), json(options))
  const session = await ort.InferenceSession.create(model, {
    executionProviders: ['cpu'],
    intraOpNumThreads: 2,
    interOpNumThreads: 1,
  })
  return async (texts) => {
    const rows = texts.map((text) => {
      const { ids } = tokenizer.encode(text)
      return ids.length > 512 ? [...ids.slice(0, 511), ids.at(-1)!] : ids
    })
    const width = Math.max(...rows.map((r) => r.length))
    const shape = [rows.length, width]
    const ids = new BigInt64Array(rows.length * width)
    const mask = new BigInt64Array(ids.length)
    rows.forEach((row, i) => {
      ids.set(row.map(BigInt), i * width)
      mask.fill(1n, i * width, i * width + row.length)
    })
    const result = await session.run({
      input_ids: new ort.Tensor('int64', ids, shape),
      attention_mask: new ort.Tensor('int64', mask, shape),
      token_type_ids: new ort.Tensor('int64', new BigInt64Array(ids.length), shape),
    })
    const out = result.last_hidden_state
    const values = out.data
    if (!(values instanceof Float32Array) || out.dims[2] !== 512) throw Error('向量维度不匹配')
    // BGE uses the normalized first token of each sequence.
    return rows.map((_, i) => {
      const start = i * width * 512
      const vector = values.slice(start, start + 512)
      const norm = Math.hypot(...vector)
      if (!Number.isFinite(norm) || !norm) throw Error('无效向量')
      return vector.map((v) => v / norm)
    })
  }
}
let encoder: Promise<Embed> | undefined
export const embed: Embed = async (texts) => {
  encoder ??= loadEncoder()
  return (await encoder)(texts)
}
