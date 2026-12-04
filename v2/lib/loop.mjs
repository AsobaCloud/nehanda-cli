export async function runAgentLoop(options) {
  const task = options.task
  const permittedTools = options.permittedTools
  const provider = options.provider
  const initialMessages = options.initialMessages
  const maxIterations = options.maxIterations || 8
  const messages = initialMessages
    ? [...initialMessages]
    : [{ role: 'system', content: 'You are an agent.' }, { role: 'user', content: task }]
  const observations = []
  for (let i = 0; i < maxIterations; i++) {
    if (typeof options.isCancelled === 'function' && options.isCancelled()) {
      return { response: null, observations: observations, cancelled: true }
    }
    const result = await provider.invoke({ messages: messages, tools: permittedTools })
    if (result.error) throw new Error(result.error)
    if (!result.toolCalls || result.toolCalls.length === 0) {
      return { response: result, observations }
    }
    for (const tc of result.toolCalls) {
      const tool = permittedTools.find((t) => t.name === tc.name)
      if (!tool) throw new Error('Tool not permitted: ' + tc.name)
      let args = {}
      try { args = JSON.parse(tc.arguments) } catch (e) { args = {} }
      const res = await tool.execute(args)
      observations.push({ tool: tc.name, args: args, result: res })
      messages.push({ role: 'assistant', content: result.content || '', tool_calls: [tc] })
      messages.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify(res) })
    }
  }
  throw new Error('maxIterations exceeded')
}
