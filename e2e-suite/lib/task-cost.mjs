// 仅跟踪同步任务，不将源码、目录或命令参数写入统计。
let current
export function profile(counters, invoke) {
  const parent = current
  current = counters
  try { return invoke() } finally { current = parent }
}

export function count(key, amount = 1) {
  if (current) current[key] = (current[key] || 0) + amount
}

export function measure(key, invoke) {
  if (!current) return invoke()
  const start = performance.now()
  try { return invoke() } finally { count(key, Math.round(performance.now() - start)) }
}
