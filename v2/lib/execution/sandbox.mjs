import path from 'node:path'

export function resolveWithinWorkspace(target, workspace) {
  const ws = path.resolve(workspace || process.cwd())
  const resolved = path.resolve(target)
  if (resolved === ws || resolved.indexOf(ws + path.sep) === 0) return resolved
  throw new Error('Path outside workspace: ' + target)
}

export function assertPathAllowed(target, workspace) {
  return resolveWithinWorkspace(target, workspace)
}
