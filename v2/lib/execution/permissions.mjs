import { toolAdmissionForPhase } from '../workflow/machine.mjs'

export function allowedToolsForPhase(phase) {
  return toolAdmissionForPhase(phase)
}

export function canUseTool(toolName, phase) {
  return allowedToolsForPhase(phase).indexOf(toolName) !== -1
}
