import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import sharp from 'sharp'
import { brand } from '../shared.ts'

test('安装名称、图标和离线页面使用同一个产品标识，旧安装仍从原入口启动', async () => {
  const html = readFileSync('index.html', 'utf8')
  const manifest = JSON.parse(readFileSync('public/manifest.webmanifest', 'utf8'))
  assert.equal(brand.name, 'Egri')
  assert.equal(manifest.name, brand.name)
  assert.equal(manifest.short_name, brand.name)
  assert.equal(manifest.start_url, '/')
  assert.equal(manifest.id ?? manifest.start_url, '/')
  assert.ok(html.includes('<title>' + manifest.name + '</title>'))
  assert.ok(html.includes('href="' + brand.icon + '"'))
  assert.ok(readFileSync('public/sw.js', 'utf8').includes('<title>' + brand.name + '</title>'))
  assert.deepEqual(
    manifest.icons.map((i: { sizes: string }) => i.sizes),
    ['192x192', '512x512'],
  )
  for (const { src, sizes } of manifest.icons) {
    const path = 'public' + new URL(src, 'http://localhost').pathname
    const png = await sharp(path).metadata()
    assert.equal(png.format, 'png')
    assert.equal(png.width + 'x' + png.height, sizes)
    if (png.width === 192) assert.ok(html.includes('href="' + src + '"'))
  }
})
