export function assembleDiagnoseRequest(options) {
  const systemMessage = {
    role: 'system',
    content: 'Synthesize the collected evidence to answer the original task. Review each relevant artifact and identify its source. Distinguish established facts from inferences and unresolved questions. State when the evidence does not establish a requested conclusion. Use source paths exactly as given. Give the user a substantive answer, with the applicable observed state, expected state, cause, and supporting evidence when those concepts fit the task.'
  }
  const payload = {
    task: options.task,
    evidence: options.evidence || [],
    recall: options.recall || []
  }
  const userMessage = { role: 'user', content: JSON.stringify(payload) }
  const messages = [systemMessage, userMessage]
  if (options.inputByteBudget && Buffer.byteLength(JSON.stringify(messages)) > options.inputByteBudget) {
    throw new Error('Diagnosis evidence exceeds the context budget; source evidence is retained.')
  }
  return messages
}

export function countEvidence(options) {
  return (options.evidence || []).length
}

// Substance/attribution gate for promoted diagnosis findings. A finding must make
// a concrete claim AND cite its source artifact before it may enter synthesis.
// Non-substantive structural filler (phase labels, premise/tokenizing markers)
// is rejected so degenerate worker output never becomes synthesis evidence.
export function isSubstantiveFinding(content, source) {
  if (typeof content !== 'string' || !content.trim()) return false
  const markers = ['[phase', 'prompt instruction:', 'premise check:', 'tokenizing:', 'match verification', 'final check:', 'anchor references:']
  const kept = content.split('\n').filter(line => {
    const lower = line.toLowerCase()
    return !markers.some(marker => lower.includes(marker))
  }).join(' ').trim()
  if (kept.length < 40) return false
  if (typeof source !== 'string' || !source) return false
  const base = source.split('/').pop()
  const attributed = content.includes(source) || (base.length > 0 && content.includes(base))
  return attributed
}


export function splitEvidence(evidence, maxContentBytes) {
  if (!Number.isSafeInteger(maxContentBytes) || maxContentBytes < 1) {
    throw new Error('Evidence fragment size must be a positive integer.')
  }
  const fragments = []
  for (const item of evidence) {
    const content = item && item.result && item.result.content
    if (typeof content !== 'string' || Buffer.byteLength(content) <= maxContentBytes) {
      fragments.push(item)
      continue
    }
    const parts = []
    let part = ''
    let size = 0
    for (const character of content) {
      const bytes = Buffer.byteLength(character)
      if (bytes > maxContentBytes) throw new Error('Evidence fragment size cannot hold a character.')
      if (size && size + bytes > maxContentBytes) {
        parts.push(part)
        part = ''
        size = 0
      }
      part += character
      size += bytes
    }
    if (part) parts.push(part)
    for (let i = 0; i < parts.length; i++) {
      fragments.push({
        ...item,
        result: { ...item.result, content: parts[i] },
        sourcePart: { index: i + 1, total: parts.length },
      })
    }
  }
  return fragments
}


export function fitExploreMessages(messages, inputByteBudget) {
  if (Buffer.byteLength(JSON.stringify(messages)) <= inputByteBudget) return messages
  if (messages.length < 3) throw new Error('The task and instructions exceed the model context budget.')
  const prefix = messages.slice(0, 2)
  const history = messages.slice(2)
  const latestToolCall = history.findLast(message => message.role === 'assistant' && message.tool_calls)
  const notice = {
    role: 'user',
    content: 'Earlier tool results are stored in Jev-Mem. Some prior messages were removed from the active context to fit the model window. Re-read relevant sources if needed.',
  }
  for (;;) {
    const candidate = [...prefix, notice, ...history]
    if (Buffer.byteLength(JSON.stringify(candidate)) <= inputByteBudget) return candidate
    if (!history.length) break
    if (latestToolCall && history[0] === latestToolCall) {
      return fitLatestToolExchange([...prefix, notice], history, inputByteBudget)
    }
    const first = history.shift()
    if (first.role === 'assistant' && first.tool_calls) {
      while (history.length && history[0].role === 'tool') history.shift()
    }
  }
  throw new Error('The task and instructions exceed the model context budget.')
}

function fitLatestToolExchange(prefix, exchange, budget) {
  const results = exchange.filter(message => message.role === 'tool')
  let minimum = 0
  let maximum = Math.max(0, ...results.map(message => message.content.length))
  let fitted
  while (minimum <= maximum) {
    const limit = Math.floor((minimum + maximum) / 2)
    const candidate = [...prefix, ...exchange.map(message => {
      if (message.role !== 'tool' || message.content.length <= limit) return message
      let result
      try { result = JSON.parse(message.content) } catch (error) { result = null }
      const content = result && typeof result.content === 'string' ? result.content : message.content
      return {
        ...message,
        content: JSON.stringify({
          ...(result && typeof result === 'object' ? result : {}),
          content: content.slice(0, limit).toWellFormed(),
          context_truncated: true,
        }),
      }
    })]
    if (Buffer.byteLength(JSON.stringify(candidate)) <= budget) {
      fitted = candidate
      minimum = limit + 1
    } else maximum = limit - 1
  }
  if (fitted) return fitted
  throw new Error('Recent tool calls exceed the model context budget. Source observations are retained for narrower reads on retry.')
}
