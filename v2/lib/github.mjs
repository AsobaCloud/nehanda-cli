function parseIssueNumber(stdout) {
  const text = String(stdout).trim()
  const idx = text.lastIndexOf('/')
  if (idx === -1) return null
  const tail = text.slice(idx + 1)
  if (!tail) return null
  for (let i = 0; i < tail.length; i++) {
    if (tail.charCodeAt(i) < 48 || tail.charCodeAt(i) > 57) return null
  }
  return tail
}

export function composeCommitMessage(issueNumber, description) {
  return 'fix: ' + description + ' (#' + issueNumber + ')'
}

function parseJson(stdout, context) {
  try {
    return JSON.parse(String(stdout))
  } catch (error) {
    throw new Error('GitHub ' + context + ' did not return JSON: ' + String(stdout).slice(0, 200))
  }
}

// Verify identity, not just transport success: the fetched number must equal the
// requested number. Title and body are returned for caller-side verification.
export async function getIssue(options) {
  if (!options || !options.runner) throw new Error('runner required')
  const result = await options.runner({ number: options.number, repo: options.repo })
  const data = parseJson(result.stdout, 'issue lookup')
  if (Number(data.number) !== Number(options.number)) {
    throw new Error('Issue identity mismatch: requested #' + options.number + ' but GitHub returned #' + data.number)
  }
  return { number: Number(data.number), title: data.title, body: data.body, url: data.url || null }
}

// Publish once, then verify by re-reading the issue. The attempt marker inside the
// body identifies an interrupted publication on resume before any retry.
export async function createIssue(options) {
  if (!options || !options.runner) throw new Error('runner required')
  if (!options.title || !String(options.title).trim()) throw new Error('Issue title required')
  const result = await options.runner({ title: options.title, body: options.body, repo: options.repo })
  const issueNumber = parseIssueNumber(result.stdout)
  if (!issueNumber) throw new Error('Issue publication returned no issue URL: ' + String(result.stdout).slice(0, 200))
  const verification = await getIssue({ runner: options.runner, number: issueNumber, repo: options.repo })
  if (verification.title !== options.title) {
    throw new Error('Published issue title mismatch: requested ' + JSON.stringify(options.title) + ' but GitHub returned ' + JSON.stringify(verification.title))
  }
  if (options.marker && !String(verification.body).includes(options.marker)) {
    throw new Error('Published issue body does not contain the attempt marker; identity is unverified')
  }
  return { issueNumber: Number(issueNumber), url: String(result.stdout).trim(), verified: true, title: verification.title, body: verification.body }
}

// Reconcile an ambiguous publication: find the issue carrying this attempt's
// marker. Exactly one match adopts it; none or several remain unreconciled.
export async function findIssueByMarker(options) {
  if (!options || !options.runner) throw new Error('runner required')
  if (!options.marker) throw new Error('marker required')
  const result = await options.runner({ findMarker: options.marker, repo: options.repo })
  const list = parseJson(result.stdout, 'marker search')
  if (!Array.isArray(list)) throw new Error('Marker search did not return a list')
  const matches = []
  for (const item of list) if (item && String(item.body).includes(options.marker)) matches.push(item)
  if (matches.length > 1) throw new Error('Marker search matched more than one issue; manual reconciliation required')
  if (matches.length === 1) return { number: Number(matches[0].number), title: matches[0].title, body: matches[0].body, url: matches[0].url || null }
  return null
}
import { spawnSync } from 'node:child_process'

export function runGitHub(cwd, input) {
  let args
  if (input.number != null) args = ['issue', 'view', String(input.number), '--json', 'number,title,body,url,projectItems']
  else if (input.findMarker) args = ['issue', 'list', '--state', 'all', '--search', input.findMarker + ' in:body', '--json', 'number,title,body,url']
  else args = ['issue', 'create', '--title', input.title, '--body', input.body, '--project', 'Ona Roadmap']
  if (input.repo) args.push('--repo', input.repo)
  const result = spawnSync('gh', args, { cwd, encoding: 'utf8', timeout: 30000 })
  if (result.status !== 0) throw new Error((result.stderr || result.error?.message || 'GitHub command failed').trim())
  if (input.number != null) {
    const issue = parseJson(result.stdout, 'issue lookup')
    if (!issue.body?.trim() || !issue.projectItems?.some(item => item.title === 'Ona Roadmap')) {
      throw new Error('GitHub issue must have a body and belong to Project #4 (Ona Roadmap).')
    }
  }
  return result
}
