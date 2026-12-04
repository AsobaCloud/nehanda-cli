import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

export const MIN_BRANCH_COVERAGE = 70

export function findCoverageRunner() {
  try {
    const require = createRequire(import.meta.url)
    return require.resolve('c8/bin/c8')
  } catch (e) {
    return null
  }
}

export function runSafetyCheckers() {
  const root = fileURLToPath(new URL('../../../', import.meta.url))
  const commands = [
    { name: 'js', args: ['node', root + '/lib/scripts/js-safety-checker.cjs'] },
    { name: 'shell', args: ['bash', root + '/lib/scripts/shell-safety-checker.sh'] },
    { name: 'python', args: ['python3', root + '/lib/scripts/python-safety-checker.py'] }
  ]
  const results = []
  for (const cmd of commands) {
    const result = spawnSync(cmd.args[0], cmd.args.slice(1), { cwd: root, encoding: 'utf8' })
    results.push({ name: cmd.name, status: result.status, stdout: result.stdout, stderr: result.stderr })
  }
  return results
}

export function runRegressionTests() {
  const root = fileURLToPath(new URL('../../../', import.meta.url))
  const result = spawnSync(process.execPath, ['--test', 'tests/'], { cwd: root, encoding: 'utf8' })
  return { status: result.status, stdout: result.stdout }
}
