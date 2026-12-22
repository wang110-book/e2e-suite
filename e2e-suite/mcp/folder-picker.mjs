import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import path from 'node:path'
import fs from 'node:fs'

// Only a native dialog can supply an external path. No tool arguments enter the command.
const title = 'e2e-suite — 选择要授权测试的项目文件夹'
const windows = `
  $ErrorActionPreference = 'Stop'
  [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
  Add-Type -AssemblyName System.Windows.Forms
  [Windows.Forms.Application]::EnableVisualStyles()
  $dialog = [Windows.Forms.FolderBrowserDialog]::new()
  $dialog.Description = '${title}'
  $dialog.ShowNewFolderButton = $false
  try {
    if ($dialog.ShowDialog() -eq 'OK') { [Console]::Write($dialog.SelectedPath) }
  } finally { $dialog.Dispose() }
`

export async function pickFolder(run = promisify(execFile), platform = process.platform) {
  const [program,...args] = platform === 'win32'
    ? [path.join(process.env.SystemRoot || 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe'),
      '-NoProfile','-STA','-NonInteractive','-Command',windows]
    : platform === 'darwin'
      ? ['/usr/bin/osascript','-e',`POSIX path of (choose folder with prompt "${title}")`]
      : ['/usr/bin/zenity','--file-selection','--directory','--title='+title]
  let result
  try {
    result = await run(program,args,{ encoding:'utf8', windowsHide:true, timeout:105000 })
  } catch (err) {
    if ((platform === 'darwin' && err.stderr?.includes('(-128)')) ||
        (platform === 'linux' && err.code === 1 && !err.stderr)) return null
    throw Error('无法打开文件夹选择器。请在客户端打开项目后重新连接。')
  }
  const selected = result.stdout.replace(/\r?\n$/, '')
  if (!selected) return null
  if (!path.isAbsolute(selected)) throw Error('请选择有效的本地文件夹')
  try {
    if (!fs.statSync(selected).isDirectory()) throw Error('请选择有效的本地文件夹')
    return fs.realpathSync.native(selected)
  } catch {
    throw Error('请选择有效的本地文件夹')
  }
}
