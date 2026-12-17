import path from 'node:path'
import fs from 'node:fs'
import { toolAdmissionForPhase } from '../workflow/machine.mjs'
import { resolveWithinWorkspace } from './sandbox.mjs'

export function allowedToolsForPhase(phase) {
  return toolAdmissionForPhase(phase)
}

export function canUseTool(toolName, phase) {
  return allowedToolsForPhase(phase).indexOf(toolName) !== -1
}

// Established test roots (docs/sdlc-architecture.md): root tests/, v2/tests/ and
// services/<service>/tests/. Segments are compared structurally, not by pattern.
export function isTestPath(workspace, filePath) {
  const ws = resolveWithinWorkspace(workspace, workspace)
  const relative = path.relative(ws, resolveWithinWorkspace(filePath, workspace))
  const segments = relative.split(path.sep)
  if (segments.length >= 1 && segments[0] === 'tests') return true
  if (segments.length >= 2 && segments[0] === 'v2' && segments[1] === 'tests') return true
  if (segments.length >= 3 && segments[0] === 'services' && segments[2] === 'tests') return true
  return false
}

// Path-level authorization at dispatch. Symlink escapes throw from canonical
// resolution before any write; production writes in Create Tests and test-path
// writes in Implement are denied. Implement writes require an approved plan path.
export function canWritePath(phase, filePath, options) {
  const opts = options || {}
  if (!canUseTool('Write', phase) && !canUseTool('Edit', phase) && !canUseTool('NotebookEdit', phase)) return false
  const workspace = opts.workspace
  if (!workspace) throw new Error('workspace required for write authorization')
  // Workspace-relative targets resolve against the workspace (not CWD) so
  // they reach the phase policy below; absolute targets and symlink escapes
  // still throw from canonical resolution (WG-02).
  let target = filePath
  if (!path.isAbsolute(target)) {
    try { fs.realpathSync(target) } catch (e) { target = path.join(workspace, target) }
  }
  const resolved = resolveWithinWorkspace(target, workspace)
  if (phase === 'create_tests') return isTestPath(workspace, resolved)
  if (phase === 'implement') {
    if (isTestPath(workspace, resolved)) return false
    const approved = opts.approvedPaths || []
    for (const item of approved) {
      if (resolveWithinWorkspace(item, workspace) === resolved) return true
    }
    return false
  }
  return false
}
