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
        tools: toolDefs.length > 0 ? toolDefs : undefined,
        chat_template_kwargs: { enable_thinking: Boolean(options.enableThinking) },
        // TEMP (#66 capture): stream to dodge Cloudflare 524 ~100s cap on the
        // nehanda vLLM endpoint; accumulated below into a single completion.
        stream: true
      }
      if (args.toolChoice) {
        body.tool_choice = args.toolChoice.type === 'required' ? 'required' : args.toolChoice
      }
      if (observer.onExchange) await observer.onExchange({ type: 'model_request', body })
      // Bounded transient-failure retry at the HTTP boundary. 408/409/429 and
      // 5xx are gateway/server transients (the observed live case: Pomerium
      // 503s in front of the vLLM endpoint), and a reset connection is the
      // same class. Retry with exponential backoff, honoring Retry-After when
      // the server supplies one. A 4xx (other than 408/409/429) or the final
      // attempt still throws the hard error — the retry never masks a real
      // failure, and an aborted signal stops it immediately.
      // TEMP (#66 capture): 524 added — Cloudflare proxy timeout from transient
      // vLLM queueing; retryable in practice.
      const RETRYABLE_STATUS = new Set([408, 409, 429, 500, 502, 503, 504, 524])
      const MAX_ATTEMPTS = 4
      let data = null
      let lastError = null
      for (let attempt = 1; ; attempt++) {
        let res = null
        let networkError = null
        try {
          res = await fetch(baseUrl + '/chat/completions', {
            method: 'POST',
            signal: options.signal,
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
            body: JSON.stringify(body)
          })
        } catch (err) {
          if (options.signal && options.signal.aborted) throw err
          networkError = err
        }
        if (res && res.ok) {
          // TEMP (#66 capture): accumulate the SSE stream into a non-stream-shaped
          // completion object so the rest of invoke() is unchanged.
          const ct = (res.headers.get('content-type') || '')
          if (!ct.includes('text/event-stream')) {
            data = await res.json()
            break
          }
          const decoder = new TextDecoder()
          let buf = ''
          const acc = { content: '', reasoning: '', toolCalls: [], finish: null, usage: null }
          const reader = res.body.getReader()
          while (true) {
            const { done, value } = await reader.read()
            if (done) break
            buf += decoder.decode(value, { stream: true })
            let nl
            while ((nl = buf.indexOf('\n')) >= 0) {
              const line = buf.slice(0, nl).trim()
              buf = buf.slice(nl + 1)
              if (!line.startsWith('data:')) continue
              const payload = line.slice(5).trim()
              if (payload === '[DONE]') continue
              let chunk
              try { chunk = JSON.parse(payload) } catch { continue }
              if (chunk.usage) acc.usage = chunk.usage
              const choice = chunk.choices && chunk.choices[0]
              if (!choice) continue
              if (choice.finish_reason) acc.finish = choice.finish_reason
              const delta = choice.delta || {}
              if (delta.content) acc.content += delta.content
              if (delta.reasoning_content) acc.reasoning += delta.reasoning_content
              else if (delta.reasoning) acc.reasoning += delta.reasoning
              if (Array.isArray(delta.tool_calls)) {
                for (const tc of delta.tool_calls) {
                  const i = typeof tc.index === 'number' ? tc.index : acc.toolCalls.length
                  if (!acc.toolCalls[i]) acc.toolCalls[i] = { id: null, type: 'function', function: { name: '', arguments: '' } }
                  if (tc.id) acc.toolCalls[i].id = tc.id
                  if (tc.function && tc.function.name) acc.toolCalls[i].function.name = tc.function.name
                  if (tc.function && tc.function.arguments) acc.toolCalls[i].function.arguments += tc.function.arguments
                }
              }
            }
          }
          data = {
            choices: [{
              message: {
                content: acc.content || null,
                reasoning_content: acc.reasoning || null,
                tool_calls: acc.toolCalls.filter(Boolean).length > 0 ? acc.toolCalls.filter(Boolean) : undefined
              },
              finish_reason: acc.finish
            }],
            usage: acc.usage
          }
          break
        }
        const status = res ? res.status : null
        const detail = res
          ? (typeof res.text === 'function' ? await res.text() : '')
          : ((networkError && (networkError.message || String(networkError))) || 'network failure')
        const canRetry =
          attempt < MAX_ATTEMPTS &&
          !(options.signal && options.signal.aborted) &&
          (!res || RETRYABLE_STATUS.has(res.status))
        if (observer.onExchange) await observer.onExchange({ type: 'model_error', status: status || 'network', detail, attempt: attempt, retrying: canRetry })
        lastError = new Error((res ? 'HTTP ' + res.status : 'Network error') + (detail ? ': ' + detail : ''))
        if (!canRetry) break
        const retryAfter = res ? Number(res.headers.get('retry-after')) : NaN
        const delayMs = Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(retryAfter * 1000, 30000)
          : Math.min(500 * 2 ** (attempt - 1), 15000)
        await new Promise(resolve => setTimeout(resolve, delayMs))
      }
      if (!data) throw lastError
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
