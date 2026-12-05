import { fitExploreMessages } from './context.mjs'

export async function runAgentLoop(options) {
  const task = options.task
  const permittedTools = options.permittedTools
  const provider = options.provider
  const initialMessages = options.initialMessages
  const maxIterations = options.maxIterations ?? Infinity
  const locations = options.cwd ? '\nWorking directory: ' + options.cwd + '\nProject root: ' + (options.projectRoot || options.cwd) + '\nStart with AGENTS.md and docs/MAP.md at the project root. Follow relevant references for the task.\n' : ''
  const messages = initialMessages
    ? [...initialMessages]
    : [{ role: 'system', content: (options.instructions ? options.instructions + '\n\n' : '') + locations + 'Explore the workspace for evidence relevant to the user’s task. Read project instructions and navigation documentation, then follow source references and inspect relevant files. Search the wider project when the task requires context beyond the current directory. Report which questions the evidence answers and which remain unresolved. Use the available tools and their actual results. Do not claim a source was inspected unless a tool returned it.' }, { role: 'user', content: task }]
  if (!initialMessages && options.seedObservations && options.seedObservations.length) {
    for (const observation of options.seedObservations) {
      messages.push({ role: 'user', content: 'Workspace evidence collected by the tools: ' + JSON.stringify(observation) })
    }
  }
  if (!initialMessages && options.recall && options.recall.length) {
    messages.push({ role: 'user', content: 'Previously saved project evidence, which may help the current task: ' + JSON.stringify(options.recall) })
  }
  const observations = options.seedObservations ? [...options.seedObservations] : []
  let agentObservations = options.hasPriorObservations ? 1 : 0
  let emptyExplorationAttempts = 0
  let consecutiveErrorTurns = 0
  let lastErrorContent = null
  for (let i = 0; i < maxIterations; i++) {
    if (typeof options.isCancelled === 'function' && options.isCancelled()) {
      return { response: null, observations: observations, cancelled: true }
    }
    const requestMessages = options.inputByteBudget ? fitExploreMessages(messages, options.inputByteBudget) : messages
    const result = await provider.invoke({ messages: requestMessages, tools: permittedTools, toolChoice: options.toolChoice })
    if (result.error) throw new Error(result.error)
    if (!result.toolCalls || result.toolCalls.length === 0) {
      if (options.requireObservation && agentObservations === 0) {
        emptyExplorationAttempts++
        if (emptyExplorationAttempts >= 3) {
          throw new Error('Explore did not inspect any sources. The task is retained for retry.')
        }
        messages.push({ role: 'assistant', content: result.content || '' })
        messages.push({ role: 'user', content: 'No workspace sources have been inspected yet. Use the available tools to investigate the task and gather evidence before concluding exploration.' })
        continue
      }
      return { response: result, observations }
    }
    messages.push({ role: 'assistant', content: result.content || null, tool_calls: result.toolCalls.map(tc => ({ id: tc.id, type: 'function', function: { name: tc.name, arguments: tc.arguments } })) })
    let turnSuccesses = 0
    for (const tc of result.toolCalls) {
      const tool = permittedTools.find((t) => t.name === tc.name)
      if (!tool) throw new Error('Tool not permitted: ' + tc.name)
      let args = {}
      try { args = JSON.parse(tc.arguments) } catch (error) {
        messages.push({ role: 'tool', tool_call_id: tc.id, content: 'Invalid tool arguments: ' + error.message })
        lastErrorContent = 'Invalid tool arguments: ' + error.message
        continue
      }
      // A failed execution is returned to the model as an error result; it is
      // never counted as a successful observation or as gathered evidence.
      let res
      try {
        res = await tool.execute(args)
      } catch (error) {
        res = { is_error: true, content: String((error && error.message) || error) }
      }
      const observation = { tool: tc.name, args: args, result: res }
      observations.push(observation)
      agentObservations++
      if (options.onObservation) await options.onObservation(observation)
      if (res && res.is_error) lastErrorContent = String(res.content)
      else turnSuccesses++
      messages.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify(res) })
      if (options.shouldStop && options.shouldStop()) return { response: result, observations }
    }
    // Cross-turn no-progress detection (an action/error sequence, not a single
    // message): corrective feedback first, then a recoverable blocker. Productive
    // work of any length resets the sequence and is never cut off by a call count.
    if (turnSuccesses === 0) {
      consecutiveErrorTurns++
      if (consecutiveErrorTurns === 2) {
        messages.push({ role: 'user', content: 'The recent tool calls failed: ' + (lastErrorContent || 'no result') + '. Change strategy: verify paths and symbols with Glob or Grep before reading, or search a different location. Do not repeat the same failing call.' })
      }
      if (consecutiveErrorTurns >= 4) {
        const blocked = new Error('Explore blocked: repeated tool failures across turns. The task and collected evidence remain available for retry.')
        blocked.name = 'ExploreBlocked'
        throw blocked
      }
    } else {
      consecutiveErrorTurns = 0
    }
  }
  throw new Error('maxIterations exceeded')
}
