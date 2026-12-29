import {test} from 'node:test'
import assert from 'node:assert/strict'
import {combinations,mergeHistory} from '../../e2e-suite/lib/behavior-plan.mjs'
import {requirementRange} from '../../e2e-suite/lib/behavior.mjs'

const stock={method:'a.mjs#due',domains:[[0,255],[0,255]],perCallUs:80,expect:['max',0,['sub','$0','$1']]}

test('小预算优先真实故障、端点和声明历史，超出预算与越界的记录分开处理',()=>{
  const points=Array.from({length:80},(_,n)=>[n+1,25])
  const batch=combinations(stock,64,64,points,{faultInputs:[...points,[999,4]]})
  assert.equal(batch.faultReused+batch.missingFaults,80)
  assert.equal(batch.reused,undefined)
  assert.ok(batch.examples.some(([[x,y]])=>x===255&&y===255))
  assert.deepEqual(mergeHistory([[[1],[2],[3]],[[1],[4],[5]]],4),[[1],[3],[5],[2]])
})

test('分段重构和回归迁移仅在完整规则下自动补测',()=>{
  const method='route.mjs#freight'
  const req='新增回归测试，保留旧文件。实现 freight(k)，整数 0 至 80，0 至 20 公里收费 2 元，21 至 80 公里 4 元。覆盖全部分段。'
  assert.deepEqual(requirementRange(req,method)?.bands,[[0,2],[21,4]])
  const refactor='重构运费 freight(n) 的计费实现，0 到 5 件收 1 元，6 到 30 件收 2 元。保留旧测试。'
  assert.equal(requirementRange(refactor,method)?.max,30)
  for (const bad of [req.replace('21','22'),req.replace('收费','会员收费'),req.replace('freight','other'),
    req.replace('4 元','4 分'),req.replace('整数 0','整数 1'),req.replace('20 公里','20 件'),
    req.replace('旧文件','旧优惠'),req+'节假日免费。',refactor.replace('保留旧测试','保留会员折扣')]) {
    assert.equal(requirementRange(bad,method),undefined,bad)
  }
})
