#!/usr/bin/env node
// tools/build-ui.mjs — Zero-dependency builder for e2e-suite/mcp/project.html
// Concatenates modular sources under ui/ (styles, markup, scripts) into the
// single self-contained MCP Apps resource file with contract guardrails.
// Usage:
//   node tools/build-ui.mjs          # build and write e2e-suite/mcp/project.html
//   node tools/build-ui.mjs --check  # verify output matches disk without writing
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const UI_DIR = path.join(REPO, 'ui')
const OUT_FILE = path.join(REPO, 'e2e-suite', 'mcp', 'project.html')
const CHECK_ONLY = process.argv.includes('--check')

const CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'"

function readSortedDir(dir, ext) {
  const entries = fs.readdirSync(dir, { withFileTypes: true })
    .filter(e => e.isFile() && e.name.endsWith(ext))
    .map(e => e.name)
    .sort((a, b) => a.localeCompare(b))
  return entries.map(name => ({
    name,
    content: fs.readFileSync(path.join(dir, name), 'utf8').replace(/\r\n/g, '\n').trimEnd(),
  }))
}

function build() {
  const styles = readSortedDir(path.join(UI_DIR, 'styles'), '.css')
  const scripts = readSortedDir(path.join(UI_DIR, 'scripts'), '.js')
  const body = fs.readFileSync(path.join(UI_DIR, 'markup', 'body.html'), 'utf8').replace(/\r\n/g, '\n').trimEnd()

  if (!styles.length) throw new Error('ui/styles contains no .css files')
  if (!scripts.length) throw new Error('ui/scripts contains no .js files')

  const css = styles.map(s => s.content).join('\n\n')
  const js = scripts.map(s => s.content).join('\n')

  // Guardrails matching repository contract tests
  new Function(js) // throws SyntaxError on invalid JS
  if (js.includes('innerHTML') || body.includes('innerHTML')) {
    throw new Error('Guardrail failed: innerHTML is forbidden in project.html')
  }
  const html = [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="color-scheme" content="light dark">',
    `<meta http-equiv="Content-Security-Policy" content="${CSP}">`,
    '<title>测试门禁</title>',
    '<style>',
    css,
    '</style>',
    body,
    '<script>',
    js,
    '</script>',
    '</html>',
    '',
  ].join('\n')

  const visibleMsLines = html.split('\n')
    .filter(l => /['"`]\s*ms\b|\+\s*['"`]\s*ms\b|毫秒|（ms）/.test(l) && !/animation-duration|transition-duration/.test(l))
  if (visibleMsLines.length) {
    throw new Error('Guardrail failed: unexpected visible ms string:\n' + visibleMsLines.join('\n'))
  }
  const headerMatch = css.match(/header\s*\{([^}]+)\}/)
  if (!headerMatch || !/background:\s*var\(--paper\)/.test(headerMatch[1]) || /backdrop-filter/.test(headerMatch[1])) {
    throw new Error('Guardrail failed: sticky header must use solid background: var(--paper) without backdrop-filter')
  }
  if (!/pre\s*\{[\s\S]*?max-height:\s*260px[\s\S]*?white-space:\s*pre-wrap[\s\S]*?overflow:\s*auto/.test(css)) {
    throw new Error('Guardrail failed: pre rule must include max-height:260px, white-space:pre-wrap, overflow:auto')
  }

  return { html, stylesCount: styles.length, scriptsCount: scripts.length }
}

const { html, stylesCount, scriptsCount } = build()
const disk = fs.existsSync(OUT_FILE) ? fs.readFileSync(OUT_FILE, 'utf8').replace(/\r\n/g, '\n') : null

if (CHECK_ONLY) {
  if (disk !== html) {
    console.error('FAIL  e2e-suite/mcp/project.html is out of date with ui/. Run: node tools/build-ui.mjs')
    process.exit(1)
  }
  console.log(`✔ project.html matches ui/ (${stylesCount} css, ${scriptsCount} js, ${Buffer.byteLength(html)} bytes)`)
} else {
  fs.writeFileSync(OUT_FILE, html, 'utf8')
  console.log(`✔ Built e2e-suite/mcp/project.html (${stylesCount} css, ${scriptsCount} js, ${Buffer.byteLength(html)} bytes)`)
}
