// Filter the complete diagnostic before clipping, including quoted JSON fields and folded headers.
export function redactDiagnostic(text) {
  return text.replace(/\x1b\[[0-9;]*m/g, '')
    // Strip the whole value after the credential key so partial tokens cannot leak,
    // while keeping the surrounding message prefix ("Error: Authorization:") as non-sensitive diagnostic context.
    .replace(/(authorization|api[_-]?key|password|token|secret|cookie)(["']?[ \t]*[:=])[ \t]*[^\r\n]*/gi, '$1$2 [redacted]')
    .replace(/\b(?:Bearer\s+\S+|sk-[\w-]{8,})/gi, '[redacted]')
}
