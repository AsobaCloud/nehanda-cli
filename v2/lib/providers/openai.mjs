export function createOpenAICompatProvider(options) {
  const baseUrl = options.baseUrl
  const apiKey = options.apiKey
  const model = options.model
  return {
    async invoke(args) {
      const messages = args.messages
      const tools = args.tools
      const res = await fetch(baseUrl + '/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
        body: JSON.stringify({
          model: model,
          messages: messages,
          tools: tools ? tools.map((t) => ({ type: 'function', function: t })) : undefined
        })
      })
      if (!res.ok) throw new Error('HTTP ' + res.status)
      const data = await res.json()
      let msg = {}
      if (data.choices && data.choices.length > 0 && data.choices[0].message) {
        msg = data.choices[0].message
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
        completion: msg.finish_reason ? msg.finish_reason : null,
        usage: data.usage ? data.usage : null,
        error: null
      }
    }
  }
}
