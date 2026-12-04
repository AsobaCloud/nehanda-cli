function parseIssueNumber(stdout) {
  const text = String(stdout)
  const idx = text.lastIndexOf('/')
  if (idx === -1) return null
  return text.slice(idx + 1)
}

export function composeCommitMessage(issueNumber, description) {
  return 'fix: ' + description + ' (#' + issueNumber + ')'
}

export async function createIssue(options) {
  if (!options || !options.runner) throw new Error('runner required')
  const result = await options.runner({ title: options.title, body: options.body })
  return { issueNumber: parseIssueNumber(result.stdout) }
}

export async function getIssue(options) {
  if (!options || !options.runner) throw new Error('runner required')
  const result = await options.runner({ number: options.number })
  const data = JSON.parse(result.stdout)
  return { number: data.number, title: data.title, body: data.body }
}
