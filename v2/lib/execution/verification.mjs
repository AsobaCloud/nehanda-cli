import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import path from 'node:path'

export const MIN_BRANCH_COVERAGE = 70

export function findCoverageRunner() {
  try {
    const require = createRequire(import.meta.url)
    return require.resolve('c8/bin/c8')
  } catch (e) {
    return null
  }
}

export function runSafetyCheckers(options) {
  const opts = options || {}
  const root = opts.root ? path.resolve(opts.root) : fileURLToPath(new URL('../../../', import.meta.url))
  const commands = [
    { name: 'js', command: 'node', args: [root + '/lib/scripts/js-safety-checker.cjs', root] },
    { name: 'shell', command: 'bash', args: [root + '/lib/scripts/shell-safety-checker.sh', root] },
    { name: 'python', command: 'python3', args: [root + '/lib/scripts/python-safety-checker.py', root] }
  ]
  const results = []
  for (const cmd of commands) {
    const result = spawnSync(cmd.command, cmd.args, { cwd: root, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 })
    results.push({ name: cmd.name, command: cmd.command + ' ' + cmd.args.join(' '), status: Number.isInteger(result.status) ? result.status : 1, stdout: result.stdout || '', stderr: result.stderr || '' })
  }
  return results
}

// Execute the exact recorded command in its recorded directory. The caller owns
// classification and provenance (lib/workflow.mjs:captureTestExecution).
export function runRegressionTests(options) {
  const opts = options || {}
  if (!opts.command) throw new Error('command required')
  const cwd = opts.cwd ? path.resolve(opts.cwd) : fileURLToPath(new URL('../../../', import.meta.url))
  const startedAt = Date.now()
  // A parent test runner (node --test) exports NODE_TEST_CONTEXT; an inner runner
  // inheriting it exits silently with status 0. Isolate the child environment so
  // the recorded exit code is the test run's own.
  const env = Object.assign({}, process.env)
  delete env.NODE_TEST_CONTEXT
  // The command runs in the harness's inherited environment (like the Bash tool):
  // a login shell re-derives PATH from the profile and can resolve a different
  // runtime than the one the operator launched the harness with.
  const result = spawnSync('bash', ['-c', opts.command], { cwd, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024, env: env })
  return {
    command: opts.command,
    cwd: cwd,
    status: Number.isInteger(result.status) ? result.status : 1,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    startedAt: startedAt,
    finishedAt: Date.now(),
  }
}
