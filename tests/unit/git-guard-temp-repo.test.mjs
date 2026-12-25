import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { guardEnvironment } from '../../e2e-suite/lib/test-safety.mjs'

test('git 守卫只保护被测仓库本身：放行测试在临时目录自建仓库，拦截改写被测仓库 git', t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-guarded-repo-'))
  const sub = path.join(repo, 'sub')
  fs.mkdirSync(sub, { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd: repo })
  execFileSync('git', ['config', 'user.email', 't@t.com'], { cwd: repo })
  execFileSync('git', ['config', 'user.name', 't'], { cwd: repo })
  fs.writeFileSync(path.join(repo, 'a.txt'), '1')
  execFileSync('git', ['add', '.'], { cwd: repo })
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: repo })
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-fixture-repo-'))
  fs.writeFileSync(path.join(outside, 'a.txt'), 'fixture')
  t.after(() => { fs.rmSync(repo, { recursive: true, force: true }); fs.rmSync(outside, { recursive: true, force: true }) })

  const env = guardEnvironment(sub, 'node-test', process.env)
  const runNode = code => execFileSync(process.execPath, ['-e', code], { cwd: sub, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

  // 1) 测试在临时目录自建 git 仓库（与 harness/commitFixture 完全一致的方式）必须放行
  const out1 = execFileSync(process.execPath, ['-e', `
    const { execFileSync } = require('node:child_process');
    const dir = process.argv[1];
    execFileSync('git', ['init', '-q'], { cwd: dir });
    execFileSync('git', ['add', '.'], { cwd: dir });
    execFileSync('git', ['-c', 'user.name=F', '-c', 'user.email=f@x', 'commit', '-qm', 'x'], { cwd: dir });
    process.stdout.write(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim());
  `, outside], { cwd: sub, env, encoding: 'utf8' }).trim()
  assert.match(out1, /^[0-9a-f]{40}$/, '临时目录自建仓库的 init/add/commit 必须成功')

  // 2) 保护被测仓库（cwd = sub 属于被保护仓库 repo 的子目录）的写命令必须仍被拦截
  assert.throws(() => runNode(`require('node:child_process').execFileSync('git', ['tag', 'must-block'])`), /Git/, 'cwd 在被测仓库内执行 git tag 必须拦截')
  assert.throws(() => runNode(`require('node:child_process').execFileSync('git', ['tag', 'must-block'], { cwd: ${JSON.stringify(repo)} })`), /Git/, 'opts.cwd 指向被测仓库根必须拦截')
  assert.throws(() => runNode(`require('node:child_process').execFileSync('git', ['-C', ${JSON.stringify(repo)}, 'tag', 'must-block'])`), /Git/, '-C 指向被测仓库必须拦截')

  // 3) Python 守卫同步验证
  const pyEnv = guardEnvironment(sub, 'pytest', process.env)
  assert.throws(() => execFileSync('python', ['-c', "import subprocess;subprocess.run(['git','tag','py-block'],cwd=" + JSON.stringify(repo) + ",check=True)"], { cwd: sub, env: pyEnv, stdio: 'pipe' }), /Git|Permission|Error/i)
  const pyOut = execFileSync('python', ['-c', "import subprocess,tempfile;d=tempfile.mkdtemp();subprocess.run(['git','init','-q'],cwd=d,check=True);print('PYOK')"], { cwd: sub, env: pyEnv, encoding: 'utf8' }).trim()
  assert.equal(pyOut, 'PYOK', 'Python 测试在临时目录 git init 必须放行')
})
