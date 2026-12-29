  function normalizeSkybridgeResult(res) {
    if (res && typeof res === 'object') {
      if ('isError' in res || 'structuredContent' in res || Array.isArray(res.content)) return res
      if (typeof res.result === 'string') {
        try {
          const parsed = JSON.parse(res.result)
          if (parsed && typeof parsed === 'object' && ('isError' in parsed || 'structuredContent' in parsed || Array.isArray(parsed.content))) return parsed
          return { content: [{ type: 'text', text: res.result }], structuredContent: parsed, isError: false }
        } catch {
          return { content: [{ type: 'text', text: res.result }], isError: false }
        }
      }
      if (res.result && typeof res.result === 'object') return normalizeSkybridgeResult(res.result)
      return { content: [{ type: 'text', text: JSON.stringify(res) }], structuredContent: res, isError: false }
    }
    if (typeof res === 'string') {
      try {
        const parsed = JSON.parse(res)
        return { content: [{ type: 'text', text: res }], structuredContent: parsed, isError: false }
      } catch {
        return { content: [{ type: 'text', text: res }], isError: false }
      }
    }
    return { content: [{ type: 'text', text: String(res ?? '') }], isError: false }
  }
  function send(message) {
    if (transportMode === 'chatgpt-skybridge') return
    window.parent.postMessage({ jsonrpc: '2.0', ...message }, '*')
  }
