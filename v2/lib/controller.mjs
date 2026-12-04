import { runAgentLoop } from './loop.mjs'
import { TOOLS } from './tools/index.mjs'
import { toolAdmissionForPhase } from './workflow/machine.mjs'
import { assembleDiagnoseRequest } from './context.mjs'
import { ingestObservation } from './memory/jev.mjs'

export class Controller {
  constructor(options) {
    const provider = options.provider
    this.cancelRequested = false
    this.records = []
    const onPhase = options.onPhase
    const onMessage = options.onMessage
    this.provider = provider
    this.tools = options.tools || TOOLS
    this.db = options.db
    this.sessionId = options.sessionId
    this.conversationId = options.conversationId
    this.onToolStart = options.onToolStart
    this.onToolResult = options.onToolResult
    this.onPhase = onPhase
    this.onMessage = onMessage
    this.phase = 'idle'
    this.messages = []
  }

  getState() {
    return { phase: this.phase, messages: this.messages, records: this.records }
  }

  setPhase(phase) {
    this.phase = phase
    if (this.onPhase) this.onPhase(phase)
  }

  cancel() {
    this.cancelRequested = true
  }

  record(entry) {
    this.records.push(entry)
    if (this.db) this.db.prepare('INSERT INTO events (conversation_id, session_id, event_type, detail) VALUES (?, ?, ?, ?)').run(this.conversationId, this.sessionId, 'v2_' + entry.type, JSON.stringify(entry))
  }

  async startRun(task) {
    this.setPhase('explore')
    this.record({ type: 'phase', phase: 'explore' })
    const permitted = this.tools.filter((t) => toolAdmissionForPhase('explore').includes(t.name))
    const explore = await runAgentLoop({ task, permittedTools: permitted, provider: this.provider, maxIterations: 40, isCancelled: () => this.cancelRequested, onObservation: async observation => {
      this.record({ type: 'tool_execution', tool: observation.tool, args: observation.args, result: observation.result })
      if (this.db && !observation.result.is_error) await ingestObservation(this.db, { sessionId: this.sessionId, conversationId: this.conversationId, title: observation.args.file_path || observation.args.path || observation.tool, text: observation.result.content || JSON.stringify(observation.result), provenance: 'explore_tool' })
    } })
    const evidence = explore.observations.map((o) => ({ tool: o.tool, args: o.args, result: o.result }))
    this.record({ type: 'phase', phase: 'diagnose' })
    const exploreResp = explore.response
    if (exploreResp && exploreResp.completion === 'length') throw new Error('Explore response exceeded the model output limit. The evidence remains available.')
    this.record({ type: 'inference', content: exploreResp ? (exploreResp.content || null) : null, toolCalls: exploreResp ? (exploreResp.toolCalls || []).length : 0 })
    this.setPhase('diagnose')
    const diagMessages = assembleDiagnoseRequest({ task: task, evidence: evidence })
    const diag = await runAgentLoop({ task: 'Diagnose', permittedTools: [], provider: this.provider, initialMessages: diagMessages, maxIterations: 1, isCancelled: () => this.cancelRequested })
    const diagResp = diag.response
    this.record({ type: 'inference', content: diagResp ? (diagResp.content || null) : null, toolCalls: diagResp ? (diagResp.toolCalls || []).length : 0 })
    if (diagResp && diagResp.completion === 'length') throw new Error('Diagnose response exceeded the model output limit. The evidence remains available.')
    if (diagResp && diagResp.content) {
      this.messages.push(diagResp.content)
      if (this.onMessage) this.onMessage(diagResp.content)
    }
    if (this.onPhase) this.onPhase('diagnose incomplete: Create Issue and the remaining SDLC phases are not implemented in v2')
    return diagResp
  }
}

export function createController(options) {
  return new Controller(options)
}
