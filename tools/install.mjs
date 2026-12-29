#!/usr/bin/env node
// install.mjs — 本仓库 → 本机 ZCode 运行时（维护者部署用；普通用户走插件市场安装）
//
// 数据去向（2026-10-18 改版：旧 dev-default-plugins 市场已删除，指向它的部署路径已不存在）：
//   1) 门禁 3 技能 + 全部技能 + lib/hooks/mcp → e2e-suite 已安装插件缓存（版本门控，见下）
//   2) 可选：家族技能额外复制到 ~/.zcode/skills/（默认不做，见 --legacy-skills）
// 插件的正式发布路径是市场安装（zcode plugins update），install 只做维护者本机热调。
//
// 为什么默认不再复制到 ~/.zcode/skills/：
//   插件整包已自带全部 22 个技能，再复制一份到用户级目录会让同一技能存在两个副本——
//   家族发现先命中插件根、再命中用户根，两份不同步时（用户根是旧的）会出现"看到的成员
//   是新版还是旧版取决于谁先被读到"。需要兼容旧宿主时才显式加 --legacy-skills。
//
// 版本门控：缓存目录按发布版本号固化（cache/e2e-suite/e2e-suite/<ver>/）。
// 只有当仓库 package.json 版本与已安装版本一致时才推——把仓库的新实现混进旧版本
// 目录会造出"清单 1.2.3、内容 1.2.4"的缝合怪，下次发布更新还会整体盖掉。
// 仓库版本领先已安装 = 该发版了：先 bump/提交/推送，再客户端 plugins update。
//
// 幂等：内容相同跳过；不同则覆盖（运行时改动请先用 sync.mjs 回仓库）。
// 用法：node tools/install.mjs [--dry] [--legacy-skills] [--antigravity] [--codex] [--all] [--force]
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ZCODE = path.join(os.homedir(), '.zcode');
const DRY = process.argv.includes('--dry');
const LEGACY = process.argv.includes('--legacy-skills');
const FORCE = process.argv.includes('--force');
const DEPLOY_ALL = process.argv.includes('--all');
const DEPLOY_CODEX = DEPLOY_ALL || process.argv.includes('--codex');
const DEPLOY_AG = DEPLOY_ALL || process.argv.includes('--antigravity');
const DEPLOY_ZCODE = DEPLOY_ALL || (!process.argv.includes('--antigravity') && !process.argv.includes('--codex'));
const AG_DIR = process.env.ANTIGRAVITY_PLUGIN_DIR || path.join(os.homedir(), '.gemini', 'config', 'plugins', 'e2e-suite');

const PKG = path.join(REPO, 'e2e-suite');
const SKILLS_DST = path.join(ZCODE, 'skills');
const FAMILY_SKILLS = [
  'api-contract-diff', 'blackbox-e2e-test', 'canary-bootstrap', 'canary-calibration',
  'e2e-env-setup', 'frontend-backend-e2e', 'harness-scaffold', 'negative-path-test',
  'perf-probe', 'persistence-boundary-test', 'report-render', 'streaming-channel-test',
  'test-case-design', 'test-namespace', 'tool-config-guide', 'ux-acceptance-test',
  'visual-design-review', 'visual-regression', 'whitebox-suite',
];
// 门禁自带技能（住在插件缓存里，不在 ~/.zcode/skills）
const GATE_SKILLS = ['gate-guide', 'gate-preflight', 'tdd-loop'];

function pruneOrphans(src, dst) {
  if (!fs.existsSync(dst)) return 0;
  let n = 0;
  for (const e of fs.readdirSync(dst, { withFileTypes: true })) {
    const s = path.join(src, e.name), d = path.join(dst, e.name);
    if (!fs.existsSync(s)) {
      if (!DRY) fs.rmSync(d, { recursive: true, force: true });
      n++;
    } else if (e.isDirectory() && fs.statSync(s).isDirectory()) {
      n += pruneOrphans(s, d);
    }
  }
  return n;
}

function copyTree(src, dst, opts = {}) {
  let n = 0;
  if (!DRY) fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name), d = path.join(dst, e.name);
    if (e.isDirectory()) n += copyTree(s, d, opts);
    else {
      const need = !fs.existsSync(d) || fs.readFileSync(s).compare(fs.readFileSync(d)) !== 0;
      if (need) { if (!DRY) fs.copyFileSync(s, d); n++; }
    }
  }
  if (opts.prune) n += pruneOrphans(src, dst);
  return n;
}

// 已安装插件：installed_plugins.json 的 installPath 权威，版本目录动态跟随
function installedPlugin() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(ZCODE, 'cli/plugins/installed_plugins.json'), 'utf8'));
    const e = (j.plugins || []).find(p => p.id === 'e2e-suite@e2e-suite');
    if (e && e.installPath && fs.existsSync(e.installPath)) return { dir: e.installPath, version: e.version };
  } catch {}
  return null;
}

function copyFile(src, dst) {
  if (!fs.existsSync(src)) return 0;
  const need = !fs.existsSync(dst) || fs.readFileSync(src).compare(fs.readFileSync(dst)) !== 0;
  if (need && !DRY) {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
  return need ? 1 : 0;
}

let changed = 0;
let agChanged = 0;
let codexChanged = 0;
const repoVersion = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')).version;

function pruneObsoleteDirs(srcDir, dstDir) {
  let removed = 0;
  if (!fs.existsSync(srcDir) || !fs.existsSync(dstDir)) return 0;
  const keep = new Set(fs.readdirSync(srcDir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name));
  const migrated = new Set(fs.readdirSync(path.join(PKG, 'catalog', 'skills'), { withFileTypes: true })
    .filter(e => e.isDirectory()).map(e => e.name));
  for (const e of fs.readdirSync(dstDir, { withFileTypes: true })) {
    if (!e.isDirectory() || keep.has(e.name) || !migrated.has(e.name)) continue;
    if (!DRY) fs.rmSync(path.join(dstDir, e.name), { recursive: true, force: true });
    removed++;
  }
  return removed;
}

if (DEPLOY_ZCODE) {
  if (LEGACY) {
    console.log('（--legacy-skills：额外复制家族技能到 ~/.zcode/skills/，仅旧宿主兼容需要）');
    for (const s of FAMILY_SKILLS) {
      const top = path.join(PKG, 'skills', s);
      const cat = path.join(PKG, 'catalog', 'skills', s);
      const src = fs.existsSync(top) ? top : fs.existsSync(cat) ? cat : null;
      if (!src) { console.log(`SKIP  skills/${s}（仓库缺）`); continue; }
      const n = copyTree(src, path.join(SKILLS_DST, s));
      if (n) { console.log(`INSTALL  ~/.zcode/skills/${s}（${n}）`); changed += n; }
    }
  } else {
    console.log('（跳过 ~/.zcode/skills/：插件整包已自带全部技能，不再复制第二份；需要时加 --legacy-skills）');
  }

  const inst = installedPlugin();
  if (!inst) {
    console.log('SKIP  门禁部分（本机未安装 e2e-suite 插件；市场安装：plugins marketplace add wang110-book/e2e-suite && plugins install e2e-suite@e2e-suite）');
  } else if (inst.version !== repoVersion && !FORCE) {
    console.log(`SKIP  门禁部分（版本不一致：仓库 ${repoVersion} ≠ 已安装 ${inst.version}）`);
    console.log('      → 走正式发布：提交推送后客户端跑 zcode plugins update e2e-suite@e2e-suite');
  } else {
    console.log(`（门禁部署目标：${inst.dir}）`);
    for (const sub of ['assets', 'lib', 'hooks', 'mcp', 'rules', 'skills', 'catalog', '.codex-plugin']) {
      const src = path.join(PKG, sub);
      if (!fs.existsSync(src)) continue;
      const n = copyTree(src, path.join(inst.dir, sub), { prune: ['lib', 'mcp', 'hooks', 'rules', 'catalog'].includes(sub) });
      if (n) { console.log(`INSTALL  ${path.relative(ZCODE, path.join(inst.dir, sub))}（${n}）`); changed += n; }
    }
    const prunedZcode = pruneObsoleteDirs(path.join(PKG, 'skills'), path.join(inst.dir, 'skills'));
    if (prunedZcode) { console.log(`PRUNE    ${path.relative(ZCODE, path.join(inst.dir, 'skills'))}（移除 ${prunedZcode} 个已迁入 catalog/skills 的旧顶层目录）`); changed += prunedZcode; }
    for (const [srcRel, dstRel] of [
      ['.mcp.json', '.mcp.json'],
      ['.zcode-plugin/plugin.json', '.zcode-plugin/plugin.json'],
    ]) {
      const n = copyFile(path.join(PKG, srcRel), path.join(inst.dir, dstRel));
      if (n) { console.log(`INSTALL  ${path.relative(ZCODE, path.join(inst.dir, dstRel))}（1）`); changed += n; }
    }
  }
}

if (DEPLOY_AG) {
  let installedVer = null;
  const agManifest = path.join(AG_DIR, 'plugin.json');
  try { installedVer = JSON.parse(fs.readFileSync(agManifest, 'utf8')).version || null; } catch {}
  if (installedVer && installedVer !== repoVersion && !FORCE) {
    console.log(`SKIP  Antigravity 插件（版本不一致：仓库 ${repoVersion} ≠ 已安装 ${installedVer}；确认覆盖请加 --force）`);
  } else {
    console.log(`（Antigravity 部署目标：${AG_DIR}）`);
    for (const sub of ['assets', 'lib', 'mcp', 'rules', 'skills', 'catalog']) {
      const src = path.join(PKG, sub);
      if (!fs.existsSync(src)) continue;
      const n = copyTree(src, path.join(AG_DIR, sub), { prune: ['lib', 'mcp', 'rules', 'catalog'].includes(sub) });
      if (n) { console.log(`INSTALL  antigravity:${sub}（${n}）`); agChanged += n; }
    }
    const pruned = pruneObsoleteDirs(path.join(PKG, 'skills'), path.join(AG_DIR, 'skills'));
    if (pruned) { console.log(`PRUNE    antigravity:skills（移除 ${pruned} 个已迁入 catalog/skills 的旧顶层目录）`); agChanged += pruned; }
    for (const hookFile of ['antigravity.mjs', 'gate-hook.mjs']) {
      const n = copyFile(path.join(PKG, 'hooks', hookFile), path.join(AG_DIR, 'hooks', hookFile));
      if (n) { console.log(`INSTALL  antigravity:hooks/${hookFile}（1）`); agChanged += n; }
    }
    const rootFiles = [
      ['hooks.json', 'hooks.json'],
      ['mcp_config.json', 'mcp_config.json'],
      ['.antigravity-plugin/plugin.json', 'plugin.json'],
    ];
    for (const [srcRel, dstRel] of rootFiles) {
      const n = copyFile(path.join(PKG, srcRel), path.join(AG_DIR, dstRel));
      if (n) { console.log(`INSTALL  antigravity:${dstRel}（1）`); agChanged += n; }
    }
  }
}

if (DEPLOY_CODEX) {
  const bundledCodex = path.join(
    os.homedir(),
    '.codex',
    'plugins',
    '.plugin-appserver',
    process.platform === 'win32' ? 'codex.exe' : 'codex'
  );
  const codexBin = process.env.CODEX_CLI_BIN || (fs.existsSync(bundledCodex) ? bundledCodex : 'codex');
  console.log(`（Codex 部署命令：${codexBin}）`);
  if (DRY) {
    console.log(`DRY      ${codexBin} plugin marketplace add ${REPO}`);
    console.log(`DRY      ${codexBin} plugin add e2e-suite@e2e-suite`);
    codexChanged = 1;
  } else {
    const runCodex = (args, ignoreError = false) => {
      try {
        return execFileSync(codexBin, args, { encoding: 'utf8', windowsHide: true, stdio: 'pipe' });
      } catch (err) {
        if (ignoreError) return '';
        const detail = [err.stderr, err.stdout, err.message].filter(Boolean).join('\n').trim();
        throw Error(`Codex 命令失败（${args.join(' ')}）：${detail}`);
      }
    };
    const mktOut = runCodex(['plugin', 'marketplace', 'add', REPO], true);
    if (mktOut.trim()) console.log(`CODEX    marketplace: ${mktOut.trim().split('\n')[0]}`);
    if (FORCE) {
      runCodex(['plugin', 'remove', 'e2e-suite@e2e-suite'], true);
    }
    const addOut = runCodex(['plugin', 'add', 'e2e-suite@e2e-suite']);
    if (addOut.trim()) console.log(`CODEX    install: ${addOut.trim().split('\n')[0]}`);
    codexChanged = 1;
  }
}

const totalChanged = changed + agChanged + codexChanged;
if (DRY && totalChanged) {
  console.log(`dry-run：${totalChanged} 项变更将写入运行时`);
} else if (totalChanged) {
  if (changed) console.log(`完成：${changed} 个文件已部署。重启 ZCode 宿主生效。`);
  if (agChanged) console.log(`完成：${agChanged} 个文件已部署到 Antigravity。重启宿主或重载插件生效。`);
  if (codexChanged) console.log('完成：e2e-suite 已安装/更新到 Codex。重启 Codex 宿主或新开会话生效。');
} else {
  console.log('运行时与仓库一致，无需部署');
}
