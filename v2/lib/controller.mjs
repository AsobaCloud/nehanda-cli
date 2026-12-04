import { runAgentLoop } from './loop.mjs'
import { TOOLS } from './tools/index.mjs'
import { toolAdmissionForPhase } from './workflow/machine.mjs'
import { assembleDiagnoseRequest } from './context.mjs'

export class Controller {
  constructor(options) {
    const provider = options.provider
    this.cancelRequested = false
    this.records = []
    const onPhase = options.onPhase
    const onMessage = options.onMessage
    this.provider = provider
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
  }

  async startRun(task) {
    this.setPhase('explore')
    this.record({ type: 'phase', phase: 'explore' })
    const permitted = TOOLS.filter((t) => toolAdmissionForPhase('explore').includes(t.name))
    const explore = await runAgentLoop({ task, permittedTools: permitted, provider: this.provider, maxIterations: 8, isCancelled: () => this.cancelRequested })
    const evidence = explore.observations.map((o) => ({ tool: o.tool, args: o.args, result: o.result }))
    this.record({ type: 'phase', phase: 'diagnose' })
    const exploreResp = explore.response
    this.record({ type: 'inference', content: exploreResp ? (exploreResp.content || null) : null, toolCalls: exploreResp ? (exploreResp.toolCalls || []).length : 0 })
    for (const o of explore.observations) {
      this.record({ type: 'tool_execution', tool: o.tool, args: o.args, result: o.result })
    }
    this.setPhase('diagnose')
    const diagMessages = assembleDiagnoseRequest({ task: task, evidence: evidence })
    const diag = await runAgentLoop({ task: 'Diagnose', permittedTools: [], provider: this.provider, initialMessages: diagMessages, maxIterations: 1, isCancelled: () => this.cancelRequested })
    const diagResp = diag.response
    this.record({ type: 'inference', content: diagResp ? (diagResp.content || null) : null, toolCalls: diagResp ? (diagResp.toolCalls || []).length : 0 })
    if (diagResp && diagResp.content) {
      this.messages.push(diagResp.content)
      if (this.onMessage) this.onMessage(diagResp.content)
    }
    return diagResp
  }
}
