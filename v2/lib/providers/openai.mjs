export function createOpenAICompatProvider(options) {
  const baseUrl = options.baseUrl
  const apiKey = options.apiKey
  const model = options.model
  return {
    async invoke(args) {
      const messages = args.messages
      const tools = args.tools
      const toolDefs = []
      if (tools && tools.length > 0) {
        for (const t of tools) {
          toolDefs.push({ type: 'function', function: { name: t.name, description: t.description, parameters: t.schema } })
        }
      }
      const res = await fetch(baseUrl + '/chat/completions', {
        method: 'POST',
        signal: options.signal,
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
        body: JSON.stringify({
          model: model,
          messages: messages,
          max_tokens: options.maxTokens || 4096,
          tools: toolDefs.length > 0 ? toolDefs : undefined
        })
      })
      if (!res.ok) {
        const detail = typeof res.text === 'function' ? await res.text() : ''
        throw new Error('HTTP ' + res.status + (detail ? ': ' + detail : ''))
      }
      const data = await res.json()
      let msg = {}
      if (data.choices && data.choices.length > 0 && data.choices[0].message) {
        msg = data.choices[0].message
      }
      let completion = null
      if (data.choices && data.choices.length > 0) {
        const lastChoice = data.choices[data.choices.length - 1]
        if (lastChoice && lastChoice.finish_reason) {
          completion = lastChoice.finish_reason
        }
      }
      const toolCalls = msg.tool_calls ? msg.tool_calls : []
      const toolCallList = toolCalls.map((tc) => {
        const fn = tc.function ? tc.function : {}
        return { id: tc.id, name: fn.name, arguments: fn.arguments ? fn.arguments : '{}' }
      })
      return {
        content: msg.content ? msg.content : null,
        reasoning: null,
        toolCalls: toolCallList,
        completion: completion,
        usage: data.usage ? data.usage : null,
        error: null
      }
    }
  }
}
