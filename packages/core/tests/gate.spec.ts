import { afterAll, describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'
import { decidePreExecute, extractApplyPatchPaths } from '../src/gate/preExecute'
import { reportDraftReadiness } from '../src/gate/writeDraft'
import { serializeDocument } from '../src/repo/frontmatter'
import { removeFixtureSync } from './helpers/remove-fixture'

const roots: string[] = []
function mkBook(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webnovel-gate-'))
  roots.push(dir)
  return dir
}
function put(root: string, rel: string, content: string): void {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
  fs.writeFileSync(path.join(root, rel), content, 'utf-8')
}
afterAll(() => { for (const r of roots) { try { removeFixtureSync(r) } catch { /* Windows 句柄延迟释放，%TEMP% 残留无害 */ } } })

function write(file_path: string) {
  return { name: 'write', arguments: { file_path } }
}

describe('文件门禁(不变量 4/5)', () => {
  it('允许写入草稿区/章细纲/', () => {
    const root = mkBook()
    const d = decidePreExecute(root, write(path.join(root, '草稿区/章细纲/卷01-初见.md')))
    expect(d).toEqual({ kind: 'allow' })
  })

  it('拒绝写入定稿/', () => {
    const root = mkBook()
    const d = decidePreExecute(root, write(path.join(root, '定稿/卷01/0001-初见.md')))
    expect(d.kind).toBe('deny')
    if (d.kind === 'deny') expect(d.reason).toMatch(/定稿区只读/)
  })

  it('拒绝写入构想/', () => {
    const root = mkBook()
    const d = decidePreExecute(root, write(path.join(root, '构想/构想快照.md')))
    expect(d.kind).toBe('deny')
    if (d.kind === 'deny') expect(d.reason).toMatch(/构想快照建书后只读/)
  })

  it('拒绝写入大纲/(真源,非文件工具)', () => {
    const root = mkBook()
    const d = decidePreExecute(root, write(path.join(root, '大纲/故事骨架.md')))
    expect(d.kind).toBe('deny')
    if (d.kind === 'deny') expect(d.reason).toMatch(/真源区.*文件工具不得改写.*novel_update_skeleton/)
  })

  it('路径逃逸拒绝', () => {
    const root = mkBook()
    const escaped = decidePreExecute(root, write(path.join(root, '..', '越界.md')))
    expect(escaped.kind).toBe('deny')
    if (escaped.kind === 'deny') expect(escaped.reason).toMatch(/路径逃逸书仓根/)
  })

  it('改写工具缺路径→拒绝', () => {
    const root = mkBook()
    expect(decidePreExecute(root, { name: 'write', arguments: {} }).kind).toBe('deny')
    expect(decidePreExecute(root, { name: 'edit', arguments: { path: '草稿区/x.md' } }).kind).toBe('deny')
  })

  it('内部收据路径在创建前后都受保护，Windows 别名不能绕过', () => {
    const root = mkBook()
    for (const dir of ['.archive-receipts', '.maintenance-receipts', '.author-edits']) {
      const exact = path.join(root, '草稿区', dir, 'receipt.json')
      expect(decidePreExecute(root, write(exact)).kind).toBe('deny')
      for (const alias of [dir.toUpperCase(), dir.toUpperCase() + '.', dir.toUpperCase() + ' ']) {
        const target = path.join(root, '草稿区', alias, 'receipt.json')
        expect(decidePreExecute(root, write(target)).kind).toBe(process.platform === 'win32' ? 'deny' : 'allow')
      }
      const actual = path.join(root, '草稿区', dir.toUpperCase(), 'receipt.json')
      put(root, path.relative(root, actual), 'trusted receipt')
      expect(decidePreExecute(root, write(actual)).kind).toBe(process.platform === 'win32' ? 'deny' : 'allow')
      if (process.platform === 'win32') expect(decidePreExecute(root, write(exact)).kind).toBe('deny')
      expect(fs.readFileSync(actual, 'utf8')).toBe('trusted receipt')
    }
    expect(decidePreExecute(root, write(path.join(root, '草稿区/章细纲/正常.md'))).kind).toBe('allow')
  })
})

describe('写稿门槛(R1 落码:播报不拒绝)', () => {
  it('未确认细纲:放行写入,readiness 如实播报', () => {
    const root = mkBook()
    const rel = '草稿区/草稿/卷01-初见/稿1.md'
    const d = decidePreExecute(root, write(path.join(root, rel)))
    expect(d).toEqual({ kind: 'allow' })
    const r = reportDraftReadiness(root, rel)
    expect(r?.细纲已确认).toBe(false)
    expect(r?.说明).toMatch(/细纲未确认/)
  })

  it('材料包组装中:放行写入,readiness 播报材料包状态', () => {
    const root = mkBook()
    put(root, '大纲/卷规划/卷01/章细纲/0003-初见.md', serializeDocument({ 状态: '已确认' }, '细纲'))
    put(root, '草稿区/材料包/卷01-初见/材料清单.json', JSON.stringify({ schemaVersion: 1, 状态: '组装中' }))
    const rel = '草稿区/草稿/卷01-初见/稿1.md'
    expect(decidePreExecute(root, write(path.join(root, rel)))).toEqual({ kind: 'allow' })
    const r = reportDraftReadiness(root, rel)
    expect(r?.细纲已确认).toBe(true)
    expect(r?.材料包状态).toBe('组装中')
  })

  it('草稿路径无法解析章节键→拒绝(路径形状校验保留)', () => {
    const root = mkBook()
    const d = decidePreExecute(root, write(path.join(root, '草稿区/草稿/随意路径/稿1.md')))
    expect(d.kind).toBe('deny')
    if (d.kind === 'deny') expect(d.reason).toMatch(/章节键/)
  })

  it('确认细纲+材料包可写→允许写草稿,readiness 全绿', () => {
    const root = mkBook()
    put(root, '大纲/卷规划/卷01/章细纲/0003-初见.md', serializeDocument({ 状态: '已确认' }, '细纲'))
    put(root, '草稿区/材料包/卷01-初见/材料清单.json', JSON.stringify({ schemaVersion: 1, 状态: '可写' }))
    const rel = '草稿区/草稿/卷01-初见/稿1.md'
    const d = decidePreExecute(root, write(path.join(root, rel)))
    expect(d).toEqual({ kind: 'allow' })
    const r = reportDraftReadiness(root, rel)
    expect(r?.细纲已确认).toBe(true)
    expect(r?.材料包状态).toBe('可写')
  })
})

describe('str_replace_editor 命令分流', () => {
  it('view 允许读定稿;str_replace 拒绝', () => {
    const root = mkBook()
    const dest = path.join(root, '定稿/卷01/0001-初见.md')
    const view = decidePreExecute(root, { name: 'str_replace_editor', arguments: { command: 'view', path: dest } })
    expect(view).toEqual({ kind: 'allow' })
    const edit = decidePreExecute(root, { name: 'str_replace_editor', arguments: { command: 'str_replace', path: dest } })
    expect(edit.kind).toBe('deny')
  })
})

describe('apply_patch 多文件与移动路径门禁', () => {
  it('Add/Update/Delete 命中受保护目录一律拒绝', () => {
    const root = mkBook()
    const finalFile = path.join(root, '定稿/卷01/0001-初见.md')
    const contractFile = path.join(root, '作品契约/契约.md')
    const addFinal = `*** Begin Patch\n*** Add File: ${finalFile}\n+篡改定稿\n*** End Patch`
    const deleteContract = `*** Begin Patch\n*** Delete File: ${contractFile}\n*** End Patch`
    const updateFinal = `*** Begin Patch\n*** Update File: ${finalFile}\n@@\n-旧\n+新\n*** End Patch`
    expect(decidePreExecute(root, { name: 'apply_patch', arguments: { input: addFinal } }).kind).toBe('deny')
    expect(decidePreExecute(root, { name: 'apply_patch', arguments: { input: deleteContract } }).kind).toBe('deny')
    expect(decidePreExecute(root, { name: 'apply_patch', arguments: { input: updateFinal } }).kind).toBe('deny')
  })

  it('Update + Move to 同时校验源路径和目标路径，并覆盖 EOF heredoc 包装', () => {
    const root = mkBook()
    const draftOutline = path.join(root, '草稿区/章细纲/卷01-初见.md')
    const finalFile = path.join(root, '定稿/卷01/0001-初见.md')
    const moveIntoFinal = `*** Begin Patch\n*** Update File: ${draftOutline}\n*** Move to: ${finalFile}\n@@\n-a\n+b\n*** End Patch`
    const moveOutOfFinal = `<<'EOF'\n*** Begin Patch\n*** Update File: ${finalFile}\n*** Move to: ${draftOutline}\n@@\n-a\n+b\n*** End Patch\nEOF`
    expect(decidePreExecute(root, { name: 'apply_patch', arguments: { input: moveIntoFinal } }).kind).toBe('deny')
    expect(decidePreExecute(root, { name: 'apply_patch', arguments: { input: moveOutOfFinal } }).kind).toBe('deny')
  })

  it('混合多文件补丁只要任一路径越权即整批拒绝，全部合法草稿路径则放行', () => {
    const root = mkBook()
    const allowedA = path.join(root, '草稿区/章细纲/卷01-甲.md')
    const allowedB = path.join(root, '草稿区/章细纲/卷01-乙.md')
    const forbidden = path.join(root, '世界书/人物档案/主角.md')
    const mixed = `*** Begin Patch\n*** Add File: ${allowedA}\n+允许\n*** Add File: ${forbidden}\n+禁止\n*** End Patch`
    const valid = `*** Begin Patch\n*** Add File: ${allowedA}\n+允许甲\n*** Add File: ${allowedB}\n+允许乙\n*** End Patch`
    expect(decidePreExecute(root, { name: 'apply_patch', arguments: { input: mixed } }).kind).toBe('deny')
    expect(decidePreExecute(root, { name: 'apply_patch', arguments: { input: valid } })).toEqual({ kind: 'allow' })
  })

  it('缺补丁文本、畸形头、空 @@ 块或 Environment ID 一律 fail-closed 拒绝，且路径严格保留前导空白', () => {
    const root = mkBook()
    expect(decidePreExecute(root, { name: 'apply_patch', arguments: {} }).kind).toBe('deny')
    expect(decidePreExecute(root, { name: 'apply_patch', arguments: { input: 'not a patch' } }).kind).toBe('deny')
    expect(decidePreExecute(root, { name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Environment ID: remote\n*** End Patch' } }).kind).toBe('deny')
    expect(decidePreExecute(root, { name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Add File: \n+x\n*** End Patch' } }).kind).toBe('deny')
    // 空 @@ 变更块（无上下文/增删行）须按 DSH parsePatch 规则 fail-closed 拒绝
    const allowed = path.join(root, '草稿区/章细纲/卷01-空块.md')
    expect(extractApplyPatchPaths(`*** Begin Patch\n*** Update File: ${allowed}\n@@\n*** End Patch`).ok).toBe(false)
    expect(extractApplyPatchPaths(`*** Begin Patch\n*** Update File: ${allowed}\n@@\n@@\n+x\n*** End Patch`).ok).toBe(false)
    expect(extractApplyPatchPaths(`*** Begin Patch\n*** Update File: ${allowed}\n@@\n*** End of File\n*** End Patch`).ok).toBe(false)
    // 前导空格须原样保留，不得 trim 造成门禁与 DSH 解析器差异
    const leadingSpace = extractApplyPatchPaths('*** Begin Patch\n*** Add File:  leading-space.md\n+hi\n*** End Patch')
    expect(leadingSpace).toEqual({ ok: true, paths: [' leading-space.md'] })
  })
})
