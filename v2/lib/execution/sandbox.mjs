import fs from 'node:fs'
import path from 'node:path'

// Canonical containment including symlink targets. A target that does not exist
// yet is resolved through its deepest existing ancestor, so a not-yet-created
// test file can be authorized while a symlink escaping the workspace is denied.
export function resolveWithinWorkspace(target, workspace) {
  const ws = fs.realpathSync(path.resolve(workspace || process.cwd()))
  const absolute = path.resolve(target)
  let ancestor = absolute
  const trailing = []
  for (;;) {
    try {
      ancestor = fs.realpathSync(ancestor)
      break
    } catch (error) {
      const parent = path.dirname(ancestor)
      if (parent === ancestor) throw new Error('Path cannot be resolved: ' + target)
      trailing.unshift(path.basename(ancestor))
      ancestor = parent
    }
  }
  let resolved = ancestor
  for (const part of trailing) resolved = path.join(resolved, part)
  if (resolved !== ws && resolved.indexOf(ws + path.sep) !== 0) throw new Error('Path outside workspace: ' + target)
  return resolved
}

export function assertPathAllowed(target, workspace) {
  return resolveWithinWorkspace(target, workspace)
}
