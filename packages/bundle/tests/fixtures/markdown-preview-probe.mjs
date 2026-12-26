/** Run only with start-study-check.mjs's isolated default workspace. */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'

const runtimePath = path.resolve(process.argv[2])
const runtime = JSON.parse(fs.readFileSync(runtimePath, 'utf8').replace(/^\uFEFF/, ''))
const evidence = path.dirname(runtimePath)
assert.ok(path.basename(runtime.root).startsWith('webnovel-browser-'))
assert.equal(path.resolve(runtime.workspace), path.join(runtime.root, 'workspace'))
const url = fs.readFileSync(path.join(runtime.root, 'stdout.log'), 'utf8').match(/dsh web: (http\S+)/)?.[1]
assert.ok(url, 'Acceptance host is not ready')
const { chromium } = await import(pathToFileURL(path.join(process.env.WEBNOVEL_PLAYWRIGHT, 'index.mjs')).href)
const browser = await chromium.launch({ headless: true, executablePath: process.env.WEBNOVEL_CHROMIUM })
const page = await browser.newPage({ viewport: { width: 1440, height: 960 }, permissions: ['clipboard-read', 'clipboard-write'] })
page.setDefaultTimeout(15000)
const checks = [], errors = [], writes = [], temporary = []
page.on('pageerror', error => errors.push(error.message))
page.on('request', request => {
  const route = new URL(request.url()).pathname
  if (/\/api\/webnovel\/study\/(save|notify|retry-commit|ask)$/.test(route)) writes.push(route)
})
const prose = '初潮漫上堤岸。'
const unsaved = '未保存的第二句。'
const yaml = '位置: 渡口\n起航: 5'
const fence = String.fromCharCode(96).repeat(3)
const original = ['---', '版本: 1', '场景: 黎明', '---', '# 启程', '', prose, '', fence + 'yaml', yaml, fence, ''].join('\n')
const suffix = Date.now() + '.md'
const button = name => page.getByRole('button', { name, exact: true })
const files = page.locator('[data-files-body]:visible').first()
const entry = name => files.getByRole('button', { name, exact: true })
const editor = page.getByRole('textbox', { name: '文档正文', exact: true })
const markdown = page.locator('[data-document-markdown]:visible')
const screenshot = name => page.screenshot({ path: path.join(evidence, 'markdown-' + name + '.png') })
const viewer = page.locator('[data-document-viewer-menu]:visible')
const tabId = () => viewer.evaluate(element => element.closest('[data-dockkit-content]')?.getAttribute('data-dockkit-content'))
async function selectViewer(name) {
  await viewer.click()
  const item = page.getByRole('menuitem', { name, exact: true })
  await item.waitFor()
  if (name === 'Markdown') {
    await page.getByRole('menuitem', { name: '编辑模式', exact: true }).waitFor()
    assert.equal(await page.getByRole('menuitem', { name: '原生预览', exact: true }).count(), 0)
    await screenshot('menu')
  }
  await item.click()
  await viewer.filter({ hasText: name }).waitFor()
}
function put(relative) {
  const target = path.join(runtime.workspace, relative)
  fs.writeFileSync(target, original, { flag: 'wx' })
  temporary.push(target)
  return path.basename(target)
}
async function openFiles() {
  if (await files.isVisible()) return
  await page.keyboard.press('Control+Alt+p')
  if (!await files.waitFor({ timeout: 4000 }).then(() => true, () => false)) {
    const expand = button('打开右侧边栏')
    if (await expand.isVisible()) await expand.click()
    const guide = page.getByText('工作区文件', { exact: true }).first()
    if (!await guide.isVisible()) await button('新标签页').first().click()
    await guide.click()
    await files.waitFor()
  }
}
try {
  const book = put('验收作品甲/大纲/预览验收-' + suffix)
  const ordinary = put('普通文档-' + suffix)
  await page.goto(url)
  const welcome = page.getByRole('button', { name: '继续', exact: true })
  await page.addLocatorHandler(welcome, () => welcome.click(), { times: 1 })
  await page.getByRole('tab', { name: '书房', exact: true }).waitFor({ timeout: 30000 })
  await page.getByRole('tab', { name: '工作区', exact: true }).click()
  const group = page.locator('[role="treeitem"][aria-expanded]').filter({ has: page.getByText('S5 临时验收书房', { exact: true }) })
  if (await group.getAttribute('aria-expanded') !== 'true') await group.click()
  await page.getByText(/^(S5 书房验收|S6 后台索引验收)$/).first().click()
  await page.getByRole('tab', { name: '书房', exact: true }).click()
  await page.locator('.nw-book').filter({ hasText: '验收作品甲' }).waitFor()
  await openFiles()
  for (const name of ['验收作品甲', '大纲']) {
    const directory = entry(name)
    if (await directory.getAttribute('aria-expanded') !== 'true') await directory.click()
  }
  await entry(book).click()
  await editor.filter({ hasText: prose }).waitFor()
  assert.equal(await viewer.innerText(), '编辑模式')
  assert.ok(!(await editor.innerText()).includes('黎明'))
  const originalTab = await tabId()
  assert.ok(originalTab)
  checks.push('workspace files open the managed manuscript in editing mode by default')

  await selectViewer('代码')
  await page.locator('[data-textpreview-body]:visible').filter({ hasText: '黎明' }).waitFor()
  assert.equal(await markdown.count(), 0)
  assert.equal(await editor.count(), 0)
  assert.equal(await tabId(), originalTab)
  await screenshot('code')
  await selectViewer('纯文本')
  const plain = page.locator('[data-textpreview-plain]:visible')
  await plain.filter({ hasText: '黎明' }).waitFor()
  assert.equal((await plain.textContent()).trimEnd(), original.trimEnd())
  assert.equal(await editor.count(), 0)
  assert.equal(await markdown.count(), 0)
  assert.equal(await tabId(), originalTab)
  await screenshot('text')
  await selectViewer('编辑模式')
  await editor.filter({ hasText: prose }).waitFor()
  assert.equal(await tabId(), originalTab)
  checks.push('native Code and Plain text show saved source, including the YAML header and fences')
  await editor.click()
  await page.keyboard.press('Control+End')
  await page.keyboard.insertText(unsaved)
  await editor.filter({ hasText: unsaved }).waitFor()
  assert.equal(await button('预览').count(), 0)
  await selectViewer('Markdown')
  await markdown.locator('[data-document-frontmatter] dd').filter({ hasText: '黎明' }).waitFor()
  assert.equal(await tabId(), originalTab)
  assert.equal(await editor.count(), 0)
  assert.equal(await button('返回书房').count(), 0)
  assert.ok((await markdown.innerText()).includes(prose))
  assert.ok(!(await markdown.innerText()).includes(unsaved))
  const code = markdown.locator('.md-code-block')
  await code.locator('[data-code-block-banner]').getByText('yaml', { exact: true }).waitFor()
  await code.scrollIntoViewIfNeeded()
  await code.locator('[data-code-block-content] .shiki .line span').first().waitFor()
  await code.getByRole('button', { name: '复制', exact: true }).click()
  await page.waitForFunction(async expected => (await navigator.clipboard.readText()).replaceAll('\r\n', '\n').trim() === expected, yaml)
  await screenshot('preview')
  checks.push('native frontmatter fields, YAML label, highlighted spans, copy button and saved content')

  await selectViewer('编辑模式')
  await editor.filter({ hasText: unsaved }).waitFor()
  assert.equal(await tabId(), originalTab)
  checks.push('native viewer menu switches the same tab to preview and back without extra buttons')
  await editor.click()
  await page.keyboard.press('Control+z')
  await editor.filter({ hasText: unsaved }).waitFor({ state: 'hidden' })
  await editor.filter({ hasText: prose }).waitFor()
  await screenshot('editor')
  checks.push('editor buffer and undo history survive preview')

  await openFiles()
  await entry(ordinary).click()
  await markdown.locator('[data-document-frontmatter] dd').filter({ hasText: '黎明' }).waitFor()
  await page.getByRole('tab', { name: new RegExp(ordinary) }).first().waitFor()
  assert.equal(await viewer.innerText(), 'Markdown')
  assert.equal(await editor.count(), 0)
  await screenshot('ordinary')
  checks.push('identical file outside study retains the native viewer')
  for (const target of temporary) assert.equal(fs.readFileSync(target, 'utf8'), original)
  assert.deepEqual(writes, [])
  assert.deepEqual(errors, [])
  checks.push('no write, followup or page error')
  console.log(JSON.stringify({ checks, errors, writes }))
} catch (error) {
  await screenshot('failure').catch(() => {})
  console.error(JSON.stringify({ checks, errors, writes }))
  throw error
} finally {
  await browser.close()
  for (const target of temporary) fs.unlinkSync(target)
}
