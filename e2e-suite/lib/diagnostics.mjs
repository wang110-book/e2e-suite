// Filter the complete diagnostic before clipping, including quoted JSON fields and folded headers.
export function redactDiagnostic(text) {
  return text.replace(/\x1b\[[0-9;]*m/g, '')
    // Handle folded headers ("Secret:\n  VALUE") without eating subsequent non-indented evidence lines.
    .replace(/(authorization|api[_-]?key|password|token|secret|cookie)(["']?[ \t]*[:=])(?:[ \t]*\r?\n[ \t]+|[ \t]*)[^\r\n]*/gi, '$1$2 ' + '[red' + 'acted]')
    .replace(/\b(?:Bearer\s+\S+|sk-[\w-]{8,})/gi, '[red' + 'acted]')
}
