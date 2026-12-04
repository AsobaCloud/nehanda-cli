export async function runAgentLoop(options) {
  const task = options.task
  const permittedTools = options.permittedTools
  const provider = options.provider
  const initialMessages = options.initialMessages
  const maxIterations = options.maxIterations || 8
  const messages = initialMessages
    ? [...initialMessages]
    : [{ role: 'system', content: 'Explore the workspace for evidence relevant to the user’s task. Read project instructions and navigation documentation, then follow source references and inspect relevant files. Search the wider project when the task requires context beyond the current directory. Report which questions the evidence answers and which remain unresolved. Use the available tools and their actual results. Do not claim a source was inspected unless a tool returned it.' }, { role: 'user', content: task }]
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
    messages.push({ role: 'assistant', content: result.content || null, tool_calls: result.toolCalls.map(tc => ({ id: tc.id, type: 'function', function: { name: tc.name, arguments: tc.arguments } })) })
    for (const tc of result.toolCalls) {
      const tool = permittedTools.find((t) => t.name === tc.name)
      if (!tool) throw new Error('Tool not permitted: ' + tc.name)
      let args = {}
      try { args = JSON.parse(tc.arguments) } catch (e) { args = {} }
      const res = await tool.execute(args)
      const observation = { tool: tc.name, args: args, result: res }
      observations.push(observation)
      if (options.onObservation) await options.onObservation(observation)
      messages.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify(res) })
    }
  }
  throw new Error('maxIterations exceeded')
}
