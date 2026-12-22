// Filter the complete diagnostic before clipping, including quoted JSON fields and folded headers.
export function redactDiagnostic(text) {
  return text.replace(/\x1b\[[0-9;]*m/g, '')
    .replace(/(?:authorization|api[_-]?key|password|token|secret|cookie)["']?[ \t]*[:=][ \t]*(?:\r?\n[ \t]*)?[^\r\n]*/gi,'[redacted]')
    .replace(/\b(?:Bearer\s+\S+|sk-[\w-]{8,})/gi,'[redacted]')
}
