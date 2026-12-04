export const PHASES = ['idle','explore','diagnose','create_issue','create_tests','planning','implement','verify','safety','confirm_fix','done']

export const PHASE_TRANSITIONS = {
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

export function canTransition(from, to) {
  return (PHASE_TRANSITIONS[from] || []).includes(to)
}

export function toolAdmissionForPhase(phase) {
  if (phase === 'explore') return ['Read', 'Glob', 'Grep']
  return []
}

export function planningRequiresApproval() { return true }
export function confirmFixPending(phase) { return phase === 'confirm_fix' }
