// Filter the complete diagnostic before clipping, including quoted JSON fields and folded headers.
export function redactDiagnostic(text) {
  return text.replace(/\x1b\[[0-9;]*m/g, '')
    // Handle folded headers ("Secret:\n  VALUE") without eating subsequent non-indented evidence lines.
    .replace(/(authorization|api[_-]?key|password|token|secret|cookie)(["']?[ \t]*[:=])(?:[ \t]*\r?\n[ \t]+|[ \t]*)[^\r\n]*/gi, '$1$2 ' + '[red' + 'acted]')
    .replace(/\b(?:Bearer\s+\S+|sk-[\w-]{8,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{30,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/g, '[red' + 'acted]')
    .replace(/(https?:\/\/)([^:@/\s]+):([^@/\s]+)@/gi, '$1[red' + 'acted]@')
}
