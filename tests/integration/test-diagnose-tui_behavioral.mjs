// #63, DIAG-AC-05/07. Run the real terminal with the normal SDLC consent prompt.
// Live run: NEHANDA_DIAGNOSE_LIVE=1 node --test tests/integration/test-diagnose-tui_behavioral.mjs
// The live run uses the default agent in ~/.config/nehanda/agents.json.
// NEHANDA_DIAGNOSE_BASE_URL and NEHANDA_DIAGNOSE_MODEL can select another endpoint/model.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { stripVTControlCharacters } from 'node:util'
import Database from 'better-sqlite3'
import { resolveOpenAiCompatKey } from '../../lib/auth.mjs'

const root = fileURLToPath(new URL('../..', import.meta.url))
const entry = path.join(root, 'bin/nehanda-ui.mjs')
const ptyDriver = path.join(root, 'tests/fixtures/pty_driver.py')
const enteredDiagnose = 'Entering diagnose phase.'
const enteredIssue = 'Entering create_issue phase.'
const task = 'Read release-manifest.txt and access-policy.txt and diagnose why the Atlas dataset was marked public. ' +
  'Use sections for Observed Behavior, Expected Behavior, Root Cause, and Evidence, in plain prose. ' +
  'Give the manifest and policy record IDs, and explain what preparation and audience the policy requires.'

function fixture() {
  const dir = mkdtempSync(path.join(tmpdir(), 'nehanda-diagnose-tui-'))
  const workspace = path.join(dir, 'project')
  const home = path.join(dir, 'home')
  const config = path.join(home, '.config/nehanda')
  mkdirSync(config, { recursive: true, mode: 0o700 })
  mkdirSync(path.join(workspace, 'docs'), { recursive: true })
  const manifestId = 'MANIFEST-' + randomBytes(5).toString('hex')
  const policyId = 'POLICY-' + randomBytes(5).toString('hex')
  const files = {
    'docs/MAP.md': '# Release inventory\nRead release-manifest.txt and access-policy.txt for the Atlas release.\n',
    'release-manifest.txt': `Manifest record ${manifestId}. Atlas was marked public. The publisher used a superseded policy cached before the embargo review.\n`,
    'access-policy.txt': `Current policy record ${policyId}. Atlas may be shared only with approved researchers after removing street addresses. Public distribution is prohibited.\n`,
  }
  for (const [file, text] of Object.entries(files)) writeFileSync(path.join(workspace, file), text)
  writeFileSync(path.join(config, '.splash-seen'), '')
  return { dir, workspace, home, config, manifestId, policyId, db: path.join(config, 'ona-session.db') }
}

function configuredAgent() {
  const overrideEndpoint = process.env.NEHANDA_DIAGNOSE_BASE_URL
  if (overrideEndpoint) {
    assert.ok(process.env.NEHANDA_DIAGNOSE_MODEL, 'Set NEHANDA_DIAGNOSE_MODEL when overriding the endpoint.')
    return {
      name: 'diagnose-live',
      endpoint: overrideEndpoint,
      model: process.env.NEHANDA_DIAGNOSE_MODEL,
      provider: process.env.NEHANDA_DIAGNOSE_PROVIDER || 'openai_compatible',
      api_key: process.env.NEHANDA_DIAGNOSE_API_KEY || '',
    }
  }
  let selected = {}
  try {
    const config = JSON.parse(readFileSync(path.join(homedir(), '.config/nehanda/agents.json'), 'utf8'))
    selected = config.agents?.find(agent => agent.name === config.default_agent) || config.agents?.[0] || {}
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const model = process.env.NEHANDA_DIAGNOSE_MODEL || selected.model
  assert.ok(selected.endpoint && model, 'Live test requires a configured default agent or NEHANDA_DIAGNOSE_BASE_URL and NEHANDA_DIAGNOSE_MODEL.')
  return { ...selected, model, name: 'diagnose-live' }
}

function visibleText(raw) {
  return stripVTControlCharacters(raw).replace(/\r/g, '')
}

function words(text) {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) || []).join(' ')
}

function assertDiagnosis(text, { manifestId, policyId }) {
  const sections = new Map()
  const headings = [
    ['observed', /^(?:observed behavior|observed state|observation|what (?:happened|went wrong)|actual behavior|current behavior)$/i],
    ['expected', /^(?:expected behavior|expected state|correct outcome|what should happen|correct behavior|required behavior)$/i],
    ['cause', /^(?:root cause|cause|diagnosis|why (?:it|this) happened)$/i],
    ['evidence', /^(?:evidence|evidence used|supporting evidence|source evidence|sources|supporting sources)$/i],
  ]
  let section
  for (const line of text.split(/\r?\n/)) {
    const [label, ...inline] = line.split(/:|\s[—–-]\s/)
    const normalized = words(label.replace(/^\s*\d+[.)]/, ''))
    const heading = headings.find(([, pattern]) => pattern.test(normalized))
    if (heading) {
      section = heading[0]
      sections.set(section, inline.join(':'))
    } else if (section) {
      sections.set(section, sections.get(section) + '\n' + line)
    }
  }
  assert.match(sections.get('observed') || '', /\b(?:public|unrestricted|anyone)\b/i, 'Describe the incorrect public classification.')
  const expected = sections.get('expected') || ''
  assert.match(expected, /\b(?:approved|authorized|vetted)\s+(?:researchers?|research teams?)\b/i, 'Explain the restricted audience.')
  assert.match(expected, /\b(?:remov\w*|redact\w*|strip\w*|anonymiz\w*|exclud\w*)\b[^.!?]*\b(?:street )?addresses\b|\b(?:street )?addresses\b[^.!?]*\b(?:removed|redacted|stripped|excluded)\b/i, 'Explain that street addresses must be removed.')
  assert.match(sections.get('cause') || '', /\b(?:superseded|stale|cached|outdated|obsolete|old|earlier|previous)\b[^.!?]*\b(?:policy|record|rules?)\b|\bpolicy\b[^.!?]*\b(?:superseded|stale|cached|outdated|obsolete|old|earlier|previous)\b/i, 'Explain that the publisher used the superseded policy.')
  const evidence = words(sections.get('evidence') || '')
  assert.ok(evidence.includes(words(manifestId)), `Evidence must identify ${manifestId}.`)
  assert.ok(evidence.includes(words(policyId)), `Evidence must identify ${policyId}.`)
}

function recordedDiagnosis(f) {
  const db = new Database(f.db, { readonly: true, fileMustExist: true })
  try {
    const rows = db.prepare("SELECT detail FROM events WHERE event_type = 'diagnosis_recorded' ORDER BY id").all()
    assert.equal(rows.length, 1, 'The run must record exactly one diagnosis.')
    return JSON.parse(rows[0].detail).diagnosis
  } finally {
    db.close()
  }
}

async function terminalRun(t, f, agent) {
  writeFileSync(path.join(f.config, 'agents.json'), JSON.stringify({ default_agent: agent.name, agents: [agent] }), { mode: 0o600 })
  const command = [entry]
  const endpointOverride = Boolean(process.env.NEHANDA_DIAGNOSE_BASE_URL)
  const apiKey = endpointOverride ? agent.api_key : resolveOpenAiCompatKey()
  const child = spawn('python3', [ptyDriver, process.execPath, ...command], {
    cwd: f.workspace,
    env: {
      ...process.env,
      HOME: f.home,
      ONAHOME: path.join(f.home, '.ona'),
      NEHANDA_HOME: process.env.NEHANDA_HOME || path.join(homedir(), '.nehanda'),
      OPENROUTER_API_KEY: apiKey,
      ...(endpointOverride && { OPENAI_API_KEY: '', NEHANDA_API_KEY: '', ZAI_API_KEY: apiKey }),
      SDLC_DISABLE_ALL_HOOKS: '1',
      TERM: 'xterm-256color',
      COLUMNS: '160',
      LINES: '45',
      CI: '0',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const closed = new Promise(resolve => child.once('close', resolve))
  let bytes = ''
  let failure
  child.stdout.setEncoding('utf8').on('data', chunk => { bytes += chunk })
  child.stderr.setEncoding('utf8').on('data', chunk => { bytes += chunk })
  child.once('error', error => { failure = error })
  child.stdin.on('error', error => { failure = error })
  t.after(async () => {
    if (child.exitCode === null) child.kill('SIGTERM')
    await Promise.race([closed, delay(3000, undefined, { ref: false })])
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    rmSync(f.dir, { recursive: true, force: true })
  })
  const screen = () => visibleText(bytes)
  async function waitFor(predicate, label, timeout = 180000) {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      if (failure) throw failure
      if (predicate(screen())) return
      if (child.exitCode !== null) break
      await delay(25)
    }
    assert.fail(`TUI never showed ${label}.\nTerminal output:\n${screen().slice(-3200)}`)
  }
  await waitFor(text => text.includes('Type /help for commands'), 'the input screen')
  child.stdin.write(task)
  await waitFor(text => words(text).includes(words(task)), 'the fully typed question')
  child.stdin.write('\r')
  await waitFor(text => text.includes('Use SDLC workflow'), 'the SDLC prompt')
  const promptEnd = screen().length
  child.stdin.write('y')
  await waitFor(text => /❯\s+y/.test(text.slice(promptEnd)), 'the typed SDLC consent')
  child.stdin.write('\r')
  await waitFor(text => text.includes(enteredDiagnose) || text.includes('[model error]'), 'the Diagnose transition or provider error')
  assert.ok(screen().includes(enteredDiagnose), `The run never entered Diagnose.\n${screen().slice(-3200)}`)
  await waitFor(text => text.includes(enteredIssue) || text.includes('[model error]'), 'the next-phase notice or provider error')
  const afterDiagnose = screen().slice(screen().indexOf(enteredDiagnose) + enteredDiagnose.length)
  const issueOffset = afterDiagnose.indexOf(enteredIssue)
  assert.ok(issueOffset >= 0, `The run never entered Create Issue.\n${afterDiagnose.slice(-3200)}`)
  const report = recordedDiagnosis(f)
  try {
    assertDiagnosis(report, f)
  } catch (error) {
    t.diagnostic(`Recorded diagnosis:\n${report}`)
    throw error
  }
  const displayed = afterDiagnose.slice(0, issueOffset)
  assert.ok(words(displayed).includes(words(report)),
    `The complete diagnosis must be visible in the real TUI before it enters Create Issue.\n` +
    `Before Create Issue:\n${displayed.slice(-1800)}\nRecorded diagnosis:\n${report}`)
}

test('DIAG-AC-05/07 live: user sees the model diagnose the source-backed discrepancy before Create Issue', {
  skip: process.env.NEHANDA_DIAGNOSE_LIVE !== '1' && 'Enable with NEHANDA_DIAGNOSE_LIVE=1 to use the configured real model.',
}, async t => {
  const agent = configuredAgent()
  const f = fixture()
  await terminalRun(t, f, agent)
})
