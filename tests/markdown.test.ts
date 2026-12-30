import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import Markdown from 'react-markdown'
import { markdownPlugins } from '../src/markdown.ts'

const render = (children: string) =>
  renderToStaticMarkup(createElement(Markdown, { remarkPlugins: markdownPlugins, children }))

test('中文标点紧邻加粗标记和下一句时，只加粗指定的内容', () => {
  assert.equal(
    render('应该说：**单元测试通过，完整闭环没通过。**不应该忽略失败。'),
    '<p>应该说：<strong>单元测试通过，完整闭环没通过。</strong>不应该忽略失败。</p>',
  )
  assert.equal(
    render('这是**“示例”**，然后**下一步。**继续'),
    '<p>这是<strong>“示例”</strong>，然后<strong>下一步。</strong>继续</p>',
  )
  assert.equal(
    render('**结论：**需要*复核！*现在~~暂停。~~继续'),
    '<p><strong>结论：</strong>需要<em>复核！</em>现在<del>暂停。</del>继续</p>',
  )
})

test('强调内的行内代码、链接和表格仍按 Markdown 解析', () => {
  assert.equal(
    render('前文**（见 `x_y` 和 [文档](docs/a.md)）**后文'),
    '<p>前文<strong>（见 <code>x_y</code> 和 <a href="docs/a.md">文档</a>）</strong>后文</p>',
  )
  assert.match(render('|说明|\n|---|\n|**状态：**完成|'), /<td><strong>状态：<\/strong>完成<\/td>/)
})

test('流式未闭合标记、转义、代码、通配符和 URL 不被改写', () => {
  assert.equal(render('结果：**通过。'), '<p>结果：**通过。</p>')
  assert.equal(render('\\*\\*通过。\\*\\*后文'), '<p>**通过。**后文</p>')
  assert.equal(render('`**通过。**后文`'), '<p><code>**通过。**后文</code></p>')
  assert.equal(render('```\n**通过。**后文\n```'), '<pre><code>**通过。**后文\n</code></pre>')
  assert.equal(render('src/**/*.ts file_name.go'), '<p>src/**/*.ts file_name.go</p>')
  assert.equal(render('[路径](docs/**/a.md)'), '<p><a href="docs/**/a.md">路径</a></p>')
})
