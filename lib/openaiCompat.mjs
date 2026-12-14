/** OpenAI Chat Completions–compatible streaming HTTP client (§2.1 lm_studio_local + openai_compatible). */

/**
 * Strip thinking traces emitted by reasoning-capable models (Nehanda, DeepSeek-R1, Qwen3).
 * Handles:
 *   - Tagged blocks: <think>...</think>
 *   - Prose header: "Here's a thinking process: ..."
 *   - Numbered planning list that ends before the actual answer (```code or plain prose)
 */
export function stripThinkingTraces(text) {
  // Tagged blocks
  text = text.replace(/<think>[\s\S]*?<\/think>/g, '')
  text = text.replace(/<think>[\s\S]*/g, '')

  // Prose thinking header
  text = text.replace(/^Here's a thinking process:[\s\S]*?(?=\n\n(?!\n)|\n(?=[A-Z0-9`#]))/m, '')

  // Numbered planning lists: lines starting with "1." or "1.  **" that precede a code block
  // or a clean paragraph. We detect: text starts with a numbered step AND contains a code fence.
  const hasCodeFence = text.includes('```')
  const startsWithStep = /^\s*1\.\s/.test(text)
  if (startsWithStep && hasCodeFence) {
    // Keep only from the first code block onward
    const fenceIdx = text.indexOf('```')
    text = text.slice(fenceIdx)
  }

  return text.trim()
}

/** True for DOM AbortError and Anthropic SDK APIUserAbortError. */
export function isAbortError(e) {
  if (!e) return false
  if (e.name === 'AbortError' || e.name === 'APIUserAbortError') return true
  if (e.constructor?.name === 'APIUserAbortError') return true
  const msg = String(e.message || '')
  return msg === 'Request was aborted.' || /operation was aborted/i.test(msg)
}

function extractInlineThinkChunks(chunk, state) {
  let text = (state.tagCarry || '') + String(chunk || '')
  state.tagCarry = ''
  let reasoning = ''
  let visible = ''
  while (text.length > 0) {
    if (!state.inThink) {
      const m = /<think(?:ing)?>/i.exec(text)
      if (!m) {
        const partial = text.match(/<[^>\n]{0,12}$/)
        if (partial && '<thinking>'.toLowerCase().startsWith(partial[0].toLowerCase())) {
          visible += text.slice(0, partial.index)
          state.tagCarry = partial[0]
        } else {
          visible += text
        }
        break
      }
      visible += text.slice(0, m.index)
      state.inThink = true
      text = text.slice(m.index + m[0].length)
    } else {
      const m = /<\/think(?:ing)?>/i.exec(text)
      if (!m) {
        const partial = text.match(/<\/[^>\n]{0,12}$/)
        if (partial && '</thinking>'.toLowerCase().startsWith(partial[0].toLowerCase())) {
          reasoning += text.slice(0, partial.index)
          state.tagCarry = partial[0]
        } else {
          reasoning += text
        }
        break
      }
      reasoning += text.slice(0, m.index)
      state.inThink = false
      text = text.slice(m.index + m[0].length)
    }
  }
  return { reasoning, visible }
}

// Context-window guard (#66 live blocker: 24577 input + 8192 output > 32768
// context on nehanda-rag-synthesis-27b). Every OpenAI-compat request is
// budgeted here, the single wire choke point: estimate input tokens from
// message content + tool schemas, then clamp max_tokens so input + output
// stays strictly inside the window. Estimator is CONSERVATIVE (~3
// chars/token + a flat 2048-token buffer): dense paths/JSON/markdown run
// ~3 chars/token on the 27B tokenizer, so the old /4 estimate understated
// a 24577-real-token prompt and let 8192 through. Effective input ceiling
// for clamping is therefore estimate + 2048. Context comes from the
// caller (model_config.context_tokens / num_ctx), defaulting to 32768.
export const TOKEN_ESTIMATE_BUFFER = 2048
export function estimateMessagesTokens(messages, tools) {
  let chars = 0
  const add = (v) => {
    if (v == null) return
    if (typeof v === 'string') { chars += v.length; return }
    if (Array.isArray(v)) { for (const x of v) add(x); return }
    if (typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) {
        if (k === 'text' || k === 'content' || k === 'arguments') add(x)
        else if (x && typeof x === 'object') add(x)
        else if (typeof x === 'string') chars += x.length
      }
    }
  }
  for (const m of messages || []) add(m?.content ?? m)
  if (tools?.length) chars += JSON.stringify(tools).length
  return Math.ceil(chars / 3) + 4 * (messages?.length || 0) + TOKEN_ESTIMATE_BUFFER
}

export function clampMaxTokens(requestedMaxTokens, estimatedInputTokens, contextTokens) {
  const ctx = Number(contextTokens)
  const context = Number.isFinite(ctx) && ctx > 0 ? ctx : 32768
  const requested = Number(requestedMaxTokens) || 8192
  // Buffered input: estimatedInputTokens already includes the 2048 buffer
  // when it came from estimateMessagesTokens; guard double-counts by
  // treating the raw estimate as-is here (callers pass the buffered value).
  // P-12: the 512 floor is a wire-safety net only. On tool-capable turns
  // the orchestrate fit (guaranteed convergence to <= ctx-4096-1024 with
  // the shared estimator) makes the floor unreachable, so max_tokens
  // stays >= 4096 and Write JSON never truncates mid-generation.
  const input = Math.max(0, Number(estimatedInputTokens) || 0)
  const ceiling = context - input - 1024
  return Math.max(512, Math.min(requested, ceiling))
}

export async function streamOpenAIChatCompletion({ baseUrl, apiKey, model, messages, tools, io, maxTokens = 8192, bufferOutput = true, num_ctx: numCtx, omitToolChoice: skipToolChoice = false, useStream = true, signal, think, progressLabel = 'Drafting', contextTokens } = {}) {
  const url = `${String(baseUrl).replace(/\/$/, '')}/chat/completions`
  // Budget before the wire call: never ask for input+output > context-1024
  // (buffered estimate, so real input + max_tokens <= 31744 < 32768).
  const estInputTokens = estimateMessagesTokens(messages, tools)
  const effectiveMaxTokens = clampMaxTokens(maxTokens, estInputTokens, contextTokens ?? numCtx ?? 32768)
  const body = { model, messages, stream: useStream, max_tokens: effectiveMaxTokens }
  // Suppress tool_choice:"auto" for providers that do not support it (e.g. Nehanda
  // vLLM without --enable-auto-tool-choice). When omitToolChoice is true we still
  // send the tools schema so the model can call them — we just omit the directive.
  if (tools?.length) { body.tools = tools; if (!skipToolChoice) body.tool_choice = 'auto' }
  if (numCtx) body.num_ctx = numCtx
  // #22: Ollama think:false disables chain-of-thought for models that support it
  if (think === false) body.think = false

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify(body),
    signal,
  })

  if (!res.ok) {
    const t = await res.text()
    throw new Error(`OpenAI-compat ${res.status}: ${t.slice(0, 2000)}`)
  }
  if (!res.body) throw new Error('OpenAI-compat: empty response body')

  // Non-streaming path: Lambda/proxy returns a single JSON completion object.
  // Used for providers like Nehanda whose Lambda Function URL buffers the full
  // response rather than forwarding SSE chunks.
  if (!useStream) {
    const text = await res.text()
    let json
    try { json = JSON.parse(text) } catch { throw new Error(`OpenAI-compat: non-JSON response: ${text.slice(0, 500)}`) }
    const content = json.choices?.[0]?.message?.content || ''
    const strippedText = stripThinkingTraces(content)
    if (!bufferOutput && strippedText) { if (io.spinner) io.spinner.stop(); io.write(strippedText) }
    const assistantBlocks = []
    if (strippedText) assistantBlocks.push({ type: 'text', text: strippedText })
    // P-11 native-parity salvage: some non-streaming endpoints still return
    // message.tool_calls. Map them exactly like the streaming path (bad
    // arguments -> _parseError) so alias/parse/length handling is identical
    // on both wire shapes. Absent for the current nehanda Lambda -> no-op.
    const nativeToolCalls = json.choices?.[0]?.message?.tool_calls
    if (Array.isArray(nativeToolCalls)) {
      for (const [idx, tc] of nativeToolCalls.entries()) {
        const fname = tc?.function?.name
        if (!fname) continue
        const argStr = tc.function?.arguments != null ? String(tc.function.arguments) : ''
        let input = {}
        try { input = argStr.trim() ? JSON.parse(argStr) : {} } catch { input = { _parseError: true, _raw: argStr.slice(0, 500) } }
        assistantBlocks.push({ type: 'tool_use', id: tc.id || `call_${idx}_${Date.now()}`, name: fname, input })
      }
    }
    return {
      assistantBlocks,
      finishReason: json.choices?.[0]?.finish_reason || 'stop',
      bufferedText: bufferOutput ? strippedText : null,
      // #11: preserve pre-strip content so an empty post-strip result stays
      // diagnosable instead of being indistinguishable from "no response".
      rawText: content,
      rawLength: content?.length ?? 0,
      usage: json.usage || null,
    }
  }

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = '', fullText = '', finishReason = null, firstToken = true, usage = null
  let reasoningTokenCount = 0  // #22: live reasoning token count for spinner updates
  let responseTokenCount = 0
  let toolArgTokens = 0
  const thinkState = { inThink: false, tagCarry: '' }
  const toolAcc = new Map()

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const parts = buffer.split('\n')
    buffer = parts.pop() ?? ''

    for (const line of parts) {
      const trimmed = line.trim()
      if (!trimmed.startsWith('data:')) continue
      const data = trimmed.slice(5).trim()
      if (data === '[DONE]') continue
      let json
      try { json = JSON.parse(data) } catch { continue }
      const choice = json.choices?.[0]
      const delta = choice?.delta
      if (delta?.content) {
        if (firstToken) {
          firstToken = false
          // Only stop spinner and write newline when streaming directly to output.
          // When buffering, the caller owns the spinner — don't touch it here.
          if (!bufferOutput) { if (io?.spinner) io.spinner.stop(); io.write('\n') }
        }
        fullText += delta.content
        const { reasoning: inlineReasoning, visible } = extractInlineThinkChunks(delta.content, thinkState)
        if (inlineReasoning) {
          reasoningTokenCount += inlineReasoning.split(/\s+/).filter(Boolean).length
          if (reasoningTokenCount > 0 && io?.spinner?.update) {
            io.spinner.update(`Thinking (${reasoningTokenCount} tokens)…`)
          }
        }
        if (visible) {
          if (!bufferOutput) {
            io.write(visible)
          } else {
            responseTokenCount += visible.split(/\s+/).filter(Boolean).length
            if (responseTokenCount > 0 && io?.spinner?.update) {
              io.spinner.update(`${progressLabel} (${responseTokenCount} tokens)…`)
            }
          }
        }
      }
      // #22: reasoning tokens (Ollama delta.reasoning / delta.reasoning_content) —
      // update spinner with live token count; never include in output text.
      const reasoningChunk = delta?.reasoning ?? delta?.reasoning_content
      if (reasoningChunk) {
        reasoningTokenCount += reasoningChunk.split(/\s+/).filter(Boolean).length
        if (io?.spinner?.update) {
          io.spinner.update(`Thinking (${reasoningTokenCount} tokens)…`)
        }
      }
      if (delta?.tool_calls) {
        if (firstToken) {
          firstToken = false
          // Tool calls are always handled by the caller — don't stop spinner here.
        }
        for (const tc of delta.tool_calls) {
          const idx = tc.index ?? 0
          if (!toolAcc.has(idx)) toolAcc.set(idx, { id: '', name: '', arguments: '' })
          const acc = toolAcc.get(idx)
          if (tc.id) acc.id = tc.id
          if (tc.function?.name) acc.name = tc.function.name
          if (tc.function?.arguments != null) {
            const argStr = String(tc.function.arguments)
            acc.arguments += argStr
            toolArgTokens += argStr.split(/\s+/).filter(Boolean).length || (argStr.length > 0 ? 1 : 0)
            if (io?.spinner?.update) {
              io.spinner.update(`Preparing tool call (${toolArgTokens} tokens)…`)
            }
          }
        }
      }
      if (choice?.finish_reason) finishReason = choice.finish_reason
      if (json.usage) usage = json.usage
    }
  }

  const toolCalls = [...toolAcc.keys()].sort((a, b) => a - b).map(idx => {
    const acc = toolAcc.get(idx)
    if (!acc.name) return null
    let input = {}
    try { input = acc.arguments.trim() ? JSON.parse(acc.arguments) : {} } catch { input = { _parseError: true, _raw: acc.arguments.slice(0, 500) } }
    return { id: acc.id || `call_${idx}_${Date.now()}`, name: acc.name, input }
  }).filter(Boolean)

  // Strip thinking traces before returning — applies to buffered and non-buffered paths.
  // Non-buffered (live streaming) will have printed raw tokens already; the stripped
  // version is used for the transcript and any downstream processing.
  const strippedText = stripThinkingTraces(fullText)

  const assistantBlocks = []
  if (strippedText) assistantBlocks.push({ type: 'text', text: strippedText })
  for (const tc of toolCalls) assistantBlocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.input })

  return {
    assistantBlocks,
    finishReason: finishReason || (toolCalls.length > 0 ? 'tool_calls' : 'stop'),
    bufferedText: bufferOutput ? strippedText : null,
    rawText: fullText,
    rawLength: fullText.length,
    usage,
  }
}
