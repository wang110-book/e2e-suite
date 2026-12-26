#!/usr/bin/env node
/**
 * sign-manifest.mjs — 零依赖 Ed25519 更新清单签名工具（双公钥槽位：primary + backup）
 *
 * 用法：
 *   node tools/sign-manifest.mjs --keygen --out-dir <仓库外目录>
 *   node tools/sign-manifest.mjs --sign [--key <private.pem>] [--key-id primary|backup]
 *   node tools/sign-manifest.mjs --verify [--pub <public.pem>] [--sig <update-manifest.sig>]
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { OFFICIAL_PUBLIC_KEYS, signManifestBytes, verifyManifestSignature } from '../e2e-suite/lib/plugin-update.mjs'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const MANIFEST_PATH = path.join(REPO, 'update-manifest.json')
const DEFAULT_SIG_PATH = path.join(REPO, 'update-manifest.sig')

function argVal(args, name) {
  const idx = args.indexOf(name)
  if (idx >= 0 && args[idx + 1] !== undefined) return args[idx + 1]
  const pref = name + '='
  const eq = args.find(a => a.startsWith(pref))
  return eq ? eq.slice(pref.length) : undefined
}

function isInside(parent, target) {
  const p = path.resolve(parent)
  const t = path.resolve(target)
  const rel = path.relative(p, t)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function generateSlot(outDir, id) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519')
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' })
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' })
  const pubPath = path.join(outDir, `${id}.public.pem`)
  const privPath = path.join(outDir, `${id}.private.pem`)
  fs.writeFileSync(privPath, privPem, { mode: 0o600 })
  fs.writeFileSync(pubPath, pubPem, { mode: 0o644 })
  return { id, spkiPem: pubPem, pubPath, privPath }
}

const args = process.argv.slice(2)
if (args.includes('--keygen')) {
  const outDir = argVal(args, '--out-dir')
  if (!outDir) {
    console.error('用法：node tools/sign-manifest.mjs --keygen --out-dir <仓库外目录>')
    process.exit(1)
  }
  const absOut = path.resolve(outDir)
  if (isInside(REPO, absOut)) {
    console.error('拒绝写入：私钥输出目录不能位于当前 Git 仓库内！请选择仓库外的安全位置。')
    process.exit(1)
  }
  fs.mkdirSync(absOut, { recursive: true, mode: 0o700 })
  const primary = generateSlot(absOut, 'primary')
  const backup = generateSlot(absOut, 'backup')
  console.log(`✔ 已生成双槽位 Ed25519 密钥对到：${absOut}`)
  console.log(`  主私钥（离线保管，勿提交）：${primary.privPath}`)
  console.log(`  备私钥（离线冷备，勿提交）：${backup.privPath}`)
  console.log('\n将以下公钥数组填入 e2e-suite/lib/plugin-update.mjs 的 OFFICIAL_PUBLIC_KEYS：')
  console.log(JSON.stringify([
    { id: 'primary', spkiPem: primary.spkiPem },
    { id: 'backup', spkiPem: backup.spkiPem },
  ], null, 2))
  process.exit(0)
}

if (args.includes('--sign')) {
  const keyPath = argVal(args, '--key')
  const keyId = argVal(args, '--key-id') || 'primary'
  const outPath = path.resolve(argVal(args, '--sig') || DEFAULT_SIG_PATH)
  const privatePem = keyPath ? fs.readFileSync(path.resolve(keyPath), 'utf8') : (process.env.E2E_SUITE_SIGNING_KEY || '')
  if (!privatePem.trim()) {
    console.error('缺少私钥：请传入 --key <private.pem> 或设置环境变量 E2E_SUITE_SIGNING_KEY')
    process.exit(1)
  }
  const rawBytes = fs.readFileSync(MANIFEST_PATH)
  const sigText = signManifestBytes(rawBytes, privatePem, keyId)
  fs.writeFileSync(outPath, sigText, 'utf8')
  console.log(`✔ 已使用槽位 "${keyId}" 签发：${outPath}`)
  process.exit(0)
}

if (args.includes('--verify')) {
  const pubPath = argVal(args, '--pub')
  const sigPath = path.resolve(argVal(args, '--sig') || DEFAULT_SIG_PATH)
  if (!fs.existsSync(sigPath)) {
    console.error(`✖ 找不到签名文件：${sigPath}`)
    process.exit(1)
  }
  const keys = pubPath
    ? [{ id: 'cli', spkiPem: fs.readFileSync(path.resolve(pubPath), 'utf8') }]
    : OFFICIAL_PUBLIC_KEYS
  if (!keys.length) {
    console.error('✖ 未配置公钥：请传入 --pub <public.pem> 或先配置 OFFICIAL_PUBLIC_KEYS')
    process.exit(1)
  }
  const rawBytes = fs.readFileSync(MANIFEST_PATH)
  const sigText = fs.readFileSync(sigPath, 'utf8')
  const res = verifyManifestSignature(rawBytes, sigText, keys)
  if (!res.ok) {
    console.error('✖ 签名校验失败：update-manifest.json 与 update-manifest.sig 不匹配')
    process.exit(1)
  }
  console.log(`✔ 签名校验通过（keyId=${res.keyId}）`)
  process.exit(0)
}

console.log([
  'sign-manifest.mjs — Ed25519 更新清单签名工具（零依赖）',
  '  --keygen --out-dir <dir>              生成双槽位密钥对（拒绝仓库内路径）',
  '  --sign [--key <pem>] [--key-id <id>]  对 update-manifest.json 生成 update-manifest.sig',
  '  --verify [--pub <pem>] [--sig <path>] 校验签名',
].join('\n'))
