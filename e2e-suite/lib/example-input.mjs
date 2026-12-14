import { isDeepStrictEqual } from 'node:util'

const typeOf = v => v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v
const pointer = key => key.replaceAll('~', '~0').replaceAll('/', '~1')

function retry(code, message, issues = []) {
  const error = new Error(message)
  error.details = { code, retryable: true, issues, recovery: { action: 'review-example', tool: 'task_get' } }
  throw error
}

// 只提示看起来像复合值或带双引号的字符串。数字文本和多行 JSONL 保留原义。
function candidate(text) {
  if (typeof text !== 'string' || !/^\s*[\[{"]/.test(text)) return
  try { return JSON.parse(text) } catch { return undefined }
}

export function checkExample({ args, expected, literalStrings = [], argTypes, expectedType, previewOnly }) {
  if (!Array.isArray(args) || expected === undefined) retry('invalid-example', '需要原生 JSON 参数数组和预期值')
  if (previewOnly !== undefined && typeof previewOnly !== 'boolean') throw Error('previewOnly 必须是布尔值')
  if (!Array.isArray(literalStrings) || literalStrings.some(p => typeof p !== 'string')) throw Error('literalStrings 应为位置数组')
  const literal = new Set(literalStrings)
  if (literal.size !== literalStrings.length) throw Error('literalStrings 位置重复')
  let encoded
  try { encoded = JSON.stringify([args, expected]) } catch { /* 统一拒绝不能序列化的数据 */ }
  if (!encoded || encoded.length > 16384 || !isDeepStrictEqual(JSON.parse(encoded), [args, expected])) {
    retry('invalid-json', '输入无法无损往返 JSON 或超过 16384 字符')
  }
  const issues = []
  function visit(value, path, depth) {
    if (depth > 64) retry('invalid-json', '输入嵌套超过 64 层')
    if (typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value)) {
      retry('invalid-json', '整数超出安全范围：' + path)
    }
    if (typeof value === 'string') {
      const decoded = candidate(value)
      if (decoded !== undefined && !literal.delete(path)) issues.push({ path, received: 'string', possibleType: typeOf(decoded) })
    } else if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) visit(child, path + '/' + pointer(key), depth + 1)
    }
  }
  visit(args, '/args', 0)
  visit(expected, '/expected', 0)
  if (literal.size) retry('invalid-literal', '未找到需确认的字符串：' + [...literal].join(', '))
  const types = args.map(typeOf)
  if (argTypes !== undefined && !isDeepStrictEqual(argTypes, types)) retry('type-mismatch', '参数类型与声明不符，实际为 ' + JSON.stringify(types))
  if (expectedType !== undefined && expectedType !== typeOf(expected)) retry('type-mismatch', '预期类型与声明不符，实际为 ' + typeOf(expected))
  if (issues.length) retry('ambiguous-json', '疑似重复编码：' + issues.map(i => i.path).join(', ') +
    '。请重发原生 JSON 值；若确为字符串，在 literalStrings 中逐项确认路径。', issues)
  return { args, expected, argTypes: types, expectedType: typeOf(expected) }
}

// 只允许从原参数推导新参数，调用方不能提供替换后的预期值或断言代码。
export function decodedExample(original, locations) {
  if (!Array.isArray(locations) || !locations.length || new Set(locations).size !== locations.length) throw Error('需要不重复的解码位置')
  const args = structuredClone(original.args)
  for (const loc of locations) {
    if (typeof loc !== 'string' || !/^\/args\/(?:0|[1-9]\d*)(?:\/(?:[^~/]|~[01])*)*$/.test(loc)) throw Error('只允许 /args 下的参数位置')
    if (locations.some(other => loc.startsWith(other + '/'))) throw Error('同一轮不能重复解码父子位置')
    let node = args
    const keys = loc.slice(6).split('/').map(k => k.replaceAll('~1', '/').replaceAll('~0', '~'))
    for (const [i, key] of keys.entries()) {
      if (!node || typeof node !== 'object' || !Object.hasOwn(node, key) || (Array.isArray(node) && !/^(?:0|[1-9]\d*)$/.test(key))) {
        throw Error('找不到参数位置：' + loc)
      }
      if (i === keys.length - 1) {
        const decoded = candidate(node[key])
        if (decoded === undefined) throw Error('没有重复编码证据：' + loc)
        node[key] = decoded
      } else node = node[key]
    }
  }
  return { args, expected: original.expected }
}
