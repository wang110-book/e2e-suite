import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { tmpProject, cleanup, commitFixture } from '../harness/project.mjs'
import { guidance, projectHints } from '../../e2e-suite/lib/task-guidance.mjs'
import { inventory } from '../../e2e-suite/lib/task-assets.mjs'

function fixture(t, files, runner, names) {
  const root = tmpProject(files)
  t.after(() => cleanup(root))
  commitFixture(root)
  const assets = inventory(root)
  const task = { runner, frozen: {}, checks: names.map(test => ({test})), added: [],
    methods: assets.methods.map(m => ({...m, sideEffects:false})), protectedCases:[], existing:[] }
  return {root, assets, task, read: () => guidance(root, task, assets)}
}

test('中文、大小写和同名路径冲突时提供稳定的不同目标，不创建文件', t => {
  const {read,root} = fixture(t, {'lib.mjs':'export function total(){}','tests/unit/before.test.mjs':''},
    'node-test', ['满减','取整','BULK','bulk','CON'])
  const result = read()
  assert.deepEqual(result,read())
  assert.equal(result.recommendations.length,5)
  const files = result.recommendations.map(r=>r.file.toLowerCase())
  assert.equal(new Set(files).size,5)
  for (const file of files) {
    assert.match(file,/^tests\/unit\/(case-[a-f0-9]+|bulk(-2)?)\.test\.mjs$/)
    assert.equal(fs.existsSync(path.join(root,file)),false)
  }
})

test('pytest 只推荐可实际创建的完整 ID，已有文件、跨目录和同文件冲突不自动改名', t => {
  const {read,root,assets} = fixture(t, {'price.py':'def total(): pass','tests/unit/test_old.py':'def test_old(): pass'},
    'pytest',['tests/unit/test_old.py::test_new','tests/unit/test_new.py::bad','tests/unit/test_new.py::test_ok',
      'tests/unit/test_new.py::test_other','../test_x.py::test_out','tests/../test_x.py::test_out'])
  assert.equal(projectHints(root,assets,'pytest').recommendedTestFile,'tests/unit/test_example.py')
  assert.deepEqual(read().recommendations,[{file:'tests/unit/test_new.py',test:'tests/unit/test_new.py::test_ok'}])
})

test('忽略全部候选目录时只返回保护信息，不产生不可用路径', t => {
  const {read,root,assets} = fixture(t, {'lib.mjs':'export function total(){}','.gitignore':'tests/\n'},
    'node-test',['bulk'])
  assert.equal(projectHints(root,assets,'node-test').recommendedTestFile,null)
  assert.equal(read().reason,'no-target')
  assert.deepEqual(read().eligibleChecks,[])
})

test('索引不可用时仍可读取冻结范围，不依赖目录或测试资产', () => {
  const task = { frozen: { 'tests/original.test.mjs': 'digest' }, runner: 'node-test' }
  assert.deepEqual(guidance(null, task, null, 'guidance-unavailable'), {
    protectedFiles:['tests/original.test.mjs'], methodIds:[], eligibleChecks:[],
    recommendations:[], canBackfill:false, reason:'guidance-unavailable'
  })
})
