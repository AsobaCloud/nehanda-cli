import { estimateMessagesTokens, clampMaxTokens } from '../../../lib/openaiCompat.mjs'

export function createOpenAICompatProvider(options) {
  const baseUrl = options.baseUrl
  const apiKey = options.apiKey
  const model = options.model
  const observer = { onExchange: options.onExchange }
  return {
    setObserver(callback) { observer.onExchange = callback },
    async invoke(args) {
      const messages = args.messages
      const tools = args.tools
      const toolDefs = []
      if (tools && tools.length > 0) {
        for (const t of tools) {
          toolDefs.push({ type: 'function', function: { name: t.name, description: t.description, parameters: t.schema } })
        }
      }
      // Request-boundary clamp (#66 live blocker): same conservative
      // /3 + 2048-buffer estimate as lib/openaiCompat.mjs, so
      // input + max_tokens <= context - 1024 on every v2 turn too.
      const _requested = options.maxTokens || 4096
      const _est = estimateMessagesTokens(messages, toolDefs)
      const _ctx = Number(options.contextTokens) || Number(options.num_ctx) || 32768
      const body = {
        model,
        messages,
        max_tokens: clampMaxTokens(_requested, _est, _ctx),
        temperature: typeof args.temperature === 'number' ? args.temperature : (typeof options.temperature === 'number' ? options.temperature : 0.2),
        tools: toolDefs.length > 0 ? toolDefs : undefined
      }
      if (args.toolChoice) {
        body.tool_choice = args.toolChoice.type === 'required' ? 'required' : args.toolChoice
      }
      if (observer.onExchange) await observer.onExchange({ type: 'model_request', body })
      const res = await fetch(baseUrl + '/chat/completions', {
        method: 'POST',
        signal: options.signal,
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
        body: JSON.stringify(body)
      })
      if (!res.ok) {
        const detail = typeof res.text === 'function' ? await res.text() : ''
        if (observer.onExchange) await observer.onExchange({ type: 'model_error', status: res.status, detail })
        throw new Error('HTTP ' + res.status + (detail ? ': ' + detail : ''))
      }
      const data = await res.json()
      if (observer.onExchange) await observer.onExchange({ type: 'model_response', response: data })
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
        reasoning: msg.reasoning_content || msg.reasoning || null,
        toolCalls: toolCallList,
        completion: completion,
        usage: data.usage ? data.usage : null,
        error: null
      }
    }
  }
}
