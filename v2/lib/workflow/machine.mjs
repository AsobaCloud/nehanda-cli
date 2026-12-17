export const PHASES = ['idle','explore','diagnose','create_issue','create_tests','planning','implement','verify','safety','confirm_fix','done']

// Forward edges come from docs/sdlc-architecture.md (canonical states and evidence).
const FORWARD_TRANSITIONS = {
  idle: ['explore'],
  explore: ['diagnose'],
  diagnose: ['create_issue'],
  create_issue: ['create_tests'],
  create_tests: ['planning'],
  planning: ['implement'],
  implement: ['verify'],
  verify: ['safety'],
  safety: ['confirm_fix'],
  confirm_fix: ['done'],
  done: []
}

// Retry edges from docs/sdlc-architecture.md: a failed phase returns to the phase
// that owns the missing or invalid evidence. Rejection at an approval prompt
// stays in the current phase.
const RETRY_TRANSITIONS = {
  explore: ['idle'],
  diagnose: ['explore'],
  create_issue: ['diagnose'],
  create_tests: ['create_issue'],
  planning: ['create_tests', 'planning'],
  implement: ['planning'],
  verify: ['implement'],
  safety: ['verify'],
  confirm_fix: ['safety']
}

// Reset returns a completed run to idle and requires an acknowledged reset record
// (enforced by the controller prerequisite, not by transition legality alone).
const RESET_TRANSITIONS = { done: ['idle'] }

export const PHASE_TRANSITIONS = {}
for (const phase of PHASES) {
  PHASE_TRANSITIONS[phase] = []
  .concat(FORWARD_TRANSITIONS[phase] || [])
  .concat(RETRY_TRANSITIONS[phase] || [])
  .concat(RESET_TRANSITIONS[phase] || [])
}

export function canTransition(from, to) {
  return (PHASE_TRANSITIONS[from] || []).includes(to)
}

// Class-level workspace tool admission. Path-level authorization (approved plan
// paths, test-directory containment, symlink resolution) is enforced at dispatch
// by execution/permissions.mjs, which also re-checks this admission.
export function toolAdmissionForPhase(phase, options) {
  const withNb = Boolean(options && options.notebook)
  if (phase === 'explore') return withNb ? ['Read', 'Glob', 'Grep', 'NotebookRead'] : ['Read', 'Glob', 'Grep']
  if (phase === 'create_tests') return ['Read', 'Glob', 'Grep', 'Write', 'Edit', 'Bash', 'NotebookRead', 'NotebookEdit', 'NotebookExecute']
  if (phase === 'implement') return ['Read', 'Glob', 'Grep', 'Write', 'Edit', 'NotebookRead', 'NotebookEdit', 'NotebookExecute']
  return []
}

export function planningRequiresApproval() { return true }
export function confirmFixPending(phase) { return phase === 'confirm_fix' }
