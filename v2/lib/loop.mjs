import { fitExploreMessages } from './context.mjs'

// Novelty key for the stagnation detector. A Read of an already-inspected
// file at the same offset (any limit) is the same evidence, not new: the
// model re-reading a file head with a varying limit (or the macOS
// /var <-> /private/var alias) must not reset the no-progress sequence.
// A new offset (genuinely new range) or any new Grep/Glob search still
// counts as novel.
function normalizeEvidencePath(p) {
  if (typeof p !== 'string') return String(p || '')
  return p.startsWith('/private/') ? p.slice('/private'.length) : p
}
function noveltyKey(name, args) {
  if (name === 'Read') {
    return 'Read:' + normalizeEvidencePath(args.file_path) + '#' + (args.offset || 0)
  }
  return name + ':' + JSON.stringify(args)
}

export async function runAgentLoop(options) {
  const task = options.task
  const permittedTools = options.permittedTools
  const provider = options.provider
  const initialMessages = options.initialMessages
  const maxIterations = options.maxIterations ?? 40
  const locations = options.cwd ? '\nWorking directory: ' + options.cwd + '\nProject root: ' + (options.projectRoot || options.cwd) + '\nStart with docs/MAP.md at the project root. Follow relevant references for the task.\n' : ''
  const messages = initialMessages
    ? [...initialMessages]
    : [{ role: 'system', content: (options.instructions ? options.instructions + '\n\n' : '') + locations + 'Explore the workspace for evidence relevant to the user’s task. Read project instructions and navigation documentation, then follow source references and inspect relevant files. Search the wider project when the task requires context beyond the current directory. Use the available tools and their actual results. Do not claim a source was inspected unless a tool returned it.\n\nWhen you conclude, write a single plain-prose paragraph of at most 750 characters that states as a settled factual determination what the evidence establishes about the task, beginning with the phrase "Determination complete." For each relevant finding, state a single concrete declarative sentence that grounds that finding in the specific source you inspected, using the verb "confirms" to tie each fact to its evidence (for example: "the package.json read confirms the module layout and the unit-test runner" / "the lib/ grep confirms an existing human-readable formatting precedent"). Close the paragraph with a single settled line that states explicitly whether the facts required for the task are present ("nothing required for this task is missing") or absent (name the specific required evidence that is still missing). Do not write repeated negations or empty status text such as "does not exist", "no such file", or "returned 0 matches"; instead state the concrete established facts the tools confirmed. Never paste raw tool output into the synthesis: no bullet lists, no headers, no "Task:" prefix, no "Conclusion:" label, no "- [glob]/[grep]/[read] <path>" observation lines, and no "unresolved questions" section. The paragraph is the only output that follows your last tool call; do not add any text after it.' }, { role: 'user', content: task }]
  if (!initialMessages && options.seedObservations && options.seedObservations.length) {
    for (const observation of options.seedObservations) {
      messages.push({ role: 'user', content: 'Workspace evidence collected by the tools: ' + JSON.stringify(observation) })
    }
  }
  if (!initialMessages && options.extraMessages && options.extraMessages.length) {
    for (const m of options.extraMessages) messages.push(m)
  }
  if (!initialMessages && options.recall && options.recall.length) {
    messages.push({ role: 'user', content: 'Previously saved project evidence, which may help the current task: ' + JSON.stringify(options.recall) })
  }
  const observations = options.seedObservations ? [...options.seedObservations] : []
  let agentObservations = options.hasPriorObservations ? 1 : 0
  let emptyExplorationAttempts = 0
  let consecutiveErrorTurns = 0
  let stagnationTurns = 0
  const seenCalls = new Set()
  let lastErrorContent = null
  let disallowedToolStreak = 0
  for (let i = 0; i < maxIterations; i++) {
    if (typeof options.isCancelled === 'function' && options.isCancelled()) {
      return { response: null, observations: observations, cancelled: true }
    }
    const requestMessages = options.inputByteBudget ? fitExploreMessages(messages, options.inputByteBudget) : messages
    const result = await provider.invoke({ messages: requestMessages, tools: permittedTools, toolChoice: options.toolChoice, temperature: options.temperature })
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
    let novelSuccesses = 0
    for (const tc of result.toolCalls) {
      const tool = permittedTools.find((t) => t.name === tc.name)
      if (!tool) {
        // Disallowed-tool recovery (#66 live blocker): a model emitting e.g.
        // Write during explore used to abort the whole turn. Feed a
        // structured per-call error back so the model can correct course;
        // only a model that keeps violating (3 consecutive error turns,
        // same bound as the no-progress path below) is blocked with the
        // original throw, preserving the pinned M-2.4 contract.
        disallowedToolStreak = (disallowedToolStreak || 0) + 1
        const errorContent = 'Error: Tool "' + tc.name + '" is not permitted in the current phase (allowed: ' + permittedTools.map((t) => t.name).join(', ') + '). Do not call ' + tc.name + ' yet; conclude your current phase response so the workflow can advance.'
        lastErrorContent = errorContent
        messages.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify({ is_error: true, content: errorContent }) })
        if (options.onToolResult) await options.onToolResult(tc.name, { is_error: true, content: errorContent })
        if (disallowedToolStreak >= 3) throw new Error('Tool not permitted: ' + tc.name)
        continue
      }
      disallowedToolStreak = 0
      let args = {}
      try { args = JSON.parse(tc.arguments) } catch (error) {
        messages.push({ role: 'tool', tool_call_id: tc.id, content: 'Invalid tool arguments: ' + error.message })
        lastErrorContent = 'Invalid tool arguments: ' + error.message
        continue
      }
      // Operator visibility (UX Step 3, #66): the runner spinner/cards are
      // driven from here for EVERY tool — explore reads and work-phase
      // tools alike (the wrapped Read/Glob/Grep path in bin/nehanda-ui.mjs
      // fires its own callbacks; tolerate the duplicate by keying on tool
      // name upstream).
      if (options.onToolStart) await options.onToolStart(tc.name, args)
      // A failed execution is returned to the model as an error result; it is
      // never counted as a successful observation or as gathered evidence.
      let res
      try {
        res = await tool.execute(args)
      } catch (error) {
        res = { is_error: true, content: String((error && error.message) || error) }
      }
      // D5 (#66): re-check cancellation after the awaited execution — an Esc
      // that lands mid-tool must not paint a card or record an observation;
      // the loop-top check returns the cancelled outcome.
      if (typeof options.isCancelled === 'function' && options.isCancelled()) {
        return { response: null, observations: observations, cancelled: true }
      }
      if (options.onToolResult) await options.onToolResult(tc.name, res)
      const observation = { tool: tc.name, args: args, result: res }
      observations.push(observation)
      agentObservations++
      if (options.onObservation) await options.onObservation(observation)
      const callKey = noveltyKey(tc.name, args)
      const isNovel = !seenCalls.has(callKey) && !(res && res.exploreCached)
      seenCalls.add(callKey)
      if (res && res.is_error) lastErrorContent = String(res.content)
      else {
        turnSuccesses++
        if (isNovel) novelSuccesses++
      }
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
    if (novelSuccesses === 0) {
      stagnationTurns++
      if (stagnationTurns === 1) {
        messages.push({ role: 'user', content: 'All tool calls in this turn repeated already-inspected paths or searches with no new evidence. Do not repeat them; conclude exploration with what you established (including negative search results) and what remains unresolved.' })
      }
      // Two consecutive turns without new evidence end the round with a
      // forced summary: the sufficiency judge (Controller.explore) decides
      // whether the collected set is enough, so a model that keeps
      // re-inspecting the same sources must not consume the whole
      // iteration budget before the judge ever runs.
      if (stagnationTurns >= 2) {
        messages.push({ role: 'user', content: 'Exploration budget reached with no new evidence. In under 250 words, concisely summarize: (1) established facts and key paths (do not list every file), (2) negative search results, and (3) unresolved questions.' })
        const reqMsgs = options.inputByteBudget ? fitExploreMessages(messages, options.inputByteBudget) : messages
        const synth = await provider.invoke({ messages: reqMsgs, tools: [], temperature: options.temperature })
        if (synth.error) throw new Error(synth.error)
        return { response: synth, observations }
      }
    } else {
      stagnationTurns = 0
    }
  }
  throw new Error('maxIterations exceeded')
}
