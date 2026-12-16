// 独立工程样本。需要 Python、pytest、Node 20+。--desktop 另外要求 Tk 和图形会话。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {execFileSync} from 'node:child_process'
import {createProjectService} from '../e2e-suite/mcp/project.mjs'

const desktop = process.argv.includes('--desktop')
const home = fs.mkdtempSync(path.join(os.tmpdir(),'suite-storage-'))
const root = path.join(home,'project')
process.env.E2E_SUITE_HOME = path.join(home,'state')
const put = (file,content)=>fs.writeFileSync(path.join(root,file),content)
const git = (...args)=>execFileSync('git',args,{cwd:root,stdio:'pipe',windowsHide:true})
const store = `import sqlite3, contextlib

def save(db, qty):
    with contextlib.closing(sqlite3.connect(db)) as conn:
        with conn:
            conn.execute("CREATE TABLE IF NOT EXISTS item(q INTEGER)")
            conn.execute("INSERT INTO item VALUES (?)", (qty,))

def read(db):
    with contextlib.closing(sqlite3.connect(db)) as conn:
        return conn.execute("SELECT q FROM item ORDER BY rowid").fetchall()
`
try {
  fs.mkdirSync(path.join(root,'tests'),{recursive:true})
  put('pytest.ini','[pytest]\ntestpaths=tests\n')
  put('storage.py',store)
  put('client.mjs',`const r = await fetch(process.argv[2], {method:"POST", body:JSON.stringify({qty:7})})
if (!r.ok) throw Error(String(r.status))
console.log((await r.json()).saved)
`)
  put('tests/test_api.py',`import json, threading, subprocess
from http.server import BaseHTTPRequestHandler, HTTPServer
from storage import save, read

def test_api(tmp_path):
    db = tmp_path / 'items.db'
    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            data = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            save(db, data['qty'])
            self.send_response(200)
            self.end_headers()
            self.wfile.write(json.dumps({'saved': read(db)[0][0]}).encode())
    with HTTPServer(('127.0.0.1', 0), Handler) as server:
        server.timeout = 10
        worker = threading.Thread(target=server.handle_request, daemon=True)
        worker.start()
        try:
            resp = subprocess.check_output(['node','client.mjs', 'http://127.0.0.1:%s/'%server.server_port], timeout=15)
        finally:
            worker.join(11)
    assert resp.strip()==b'7'
    assert read(db)==[(7,)]
`)
  if (desktop) put('tests/test_window.py',`import tkinter as tk
from storage import save, read

def test_window(tmp_path):
    db=tmp_path/'items.db'
    window=tk.Tk()
    window.withdraw()
    try:
        entry=tk.Entry(window)
        entry.insert(0,'12')
        button=tk.Button(window, text='Save', command=lambda: save(db, int(entry.get())))
        button.invoke()
        window.update_idletasks()
        assert read(db)==[(12,)]
    finally:
        window.destroy()
`)
  git('init','-q')
  git('add','.')
  git('-c','user.name=Fixture','-c','user.email=test@example.invalid','-c','commit.gpgsign=false','commit','-qm','start')
  const svc = createProjectService('storage')
  svc.bind([root])
  const {binding} = svc.call('project_overview').project
  const task = svc.call('task_start',{binding,title:'保存数量后重新读取',files:['storage.py'],
    checks:[{test:'tests/test_api.py::test_api',behavior:'经 HTTP 存储 7 件'}]})
  assert.equal(task.protectedCases.length,desktop?2:1)
  put('storage.py',store.replace('(qty,)', '(qty + 1,)'))
  const broken = svc.call('task_verify',{binding,id:task.id,revision:task.revision})
  assert.deepEqual(broken.assessment.regressions.slice().sort(),task.protectedCases.slice().sort())
  put('storage.py',store)
  const restored = svc.call('task_verify',{binding,id:task.id,revision:broken.revision})
  assert.equal(restored.state,'verified')
  console.log(JSON.stringify({desktop,protected:task.protectedCases,detected:broken.assessment,restored:restored.assessment}))
} finally {
  fs.rmSync(home,{recursive:true,force:true})
}
