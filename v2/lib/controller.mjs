import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import * as childProcess from 'node:child_process'
import * as loop from './loop.mjs'
import { TOOLS } from './tools/index.mjs'
import { canTransition, toolAdmissionForPhase } from './workflow/machine.mjs'
import * as context from './context.mjs'
import * as jev from './memory/jev.mjs'
import * as workflow from '../../lib/workflow.mjs'
import * as testEvidence from '../../lib/testEvidence.mjs'
import * as workspaceTools from '../../lib/tools.mjs'
import * as bashguard from '../../lib/bashguard.mjs'
import * as verification from './execution/verification.mjs'
import { resolveWithinWorkspace } from './execution/sandbox.mjs'
import { canWritePath } from './execution/permissions.mjs'
import * as safetyGate from '../../lib/safety-gate.mjs'
import * as coverageCollector from '../../lib/branch-coverage-collector.mjs'
import * as github from './github.mjs'

export class Controller {
  constructor(options) {
    const provider = options.provider
    this.cancelRequested = false
    this.records = []
    this.changedFiles = []
    const onPhase = options.onPhase
    const onMessage = options.onMessage
    this.provider = provider
    this.instructions = options.instructions || ''
    this.cwd = options.cwd || process.cwd()
    this.projectRoot = options.projectRoot || this.cwd
    this.contextTokens = options.contextTokens || 32768
    this.outputTokens = options.outputTokens || 4096
    this.tools = options.tools || TOOLS
    this.db = options.db
    this.sessionId = options.sessionId || null
    this.conversationId = options.conversationId
    this.onToolStart = options.onToolStart
    this.onToolResult = options.onToolResult
    this.ask = options.ask || null
    this.github = options.github || (input => github.runGitHub(this.projectRoot, input))
    this.onPhase = onPhase
    this.onMessage = onMessage
    const saved = this.db && this.db.prepare('SELECT phase FROM conversations WHERE id = ?').get(this.conversationId)
    this.phase = saved ? saved.phase : 'idle'
    this.messages = []
    if (typeof this.provider.setObserver === 'function') this.provider.setObserver(entry => this.record(Object.assign({}, entry, { phase: this.phase })))
  }

  getState() {
    return { phase: this.phase, messages: this.messages, records: this.records }
  }

  setPhase(phase) {
    if (!canTransition(this.phase, phase)) throw new Error('Invalid phase transition: ' + this.phase + ' → ' + phase)
    if (this.db) {
      // The prerequisite read and the guarded update run in one synchronous
      // block, so no other turn can interleave between check and transition.
      const unmet = phasePrerequisite(this.db, this.conversationId, this.phase, phase)
      if (unmet) throw new Error('Phase prerequisite not met (' + phase + '): ' + unmet)
      const result = this.db.prepare('UPDATE conversations SET phase = ?, last_active = datetime(\'now\') WHERE id = ? AND phase = ?').run(phase, this.conversationId, this.phase)
      if (result.changes !== 1) throw new Error('Phase changed concurrently; reload the session before continuing.')
      this.db.prepare("INSERT INTO events (conversation_id, session_id, event_type, detail) VALUES (?, ?, 'phase', ?)").run(this.conversationId, this.sessionId, phase)
    }
    this.phase = phase
    if (this.onPhase) this.onPhase(phase)
  }

  async beginTask(task) {
    if (this.phase !== 'idle') throw new Error('An existing task is active. Resume that task before starting another.')
    const text = task == null ? '' : String(task)
    if (!text.trim()) throw new Error('A task is required to start.')
    this.changedFiles = []
    if (this.db) {
      const { rowid } = this.db.prepare('SELECT COALESCE(MAX(rowid), 0) AS rowid FROM memories').get()
      this.db.prepare("INSERT OR REPLACE INTO state (conversation_id, key, value) VALUES (?, 'task_cycle_start_memory_rowid', ?)").run(this.conversationId, String(rowid))
    }
    this.record({ type: 'task', task: text, instructions: this.instructions || '' })
    this.setPhase('explore')
    this.record({ type: 'phase', phase: 'explore' })
  }

  acknowledgeReset() {
    if (this.phase !== 'done') throw new Error('Reset is available after the task is done.')
    this.record({ type: 'reset_ack', acknowledged: true })
    if (this.db) this.db.prepare("INSERT INTO events (conversation_id, session_id, event_type, detail) VALUES (?, ?, 'reset_ack', '{}')").run(this.conversationId, this.sessionId)
    this.setPhase('idle')
    this.records = []
    this.messages = []
    this.changedFiles = []
    this.cancelRequested = false
  }

  // Execute the operator's or model's test command in Create Tests and bind the
  // actual outcome to test identity and a source snapshot. Only a genuine
  // assertion failure (runner verdict, structured artifact authoritative over
  // pipes) qualifies as RED; syntax/import/runner failures never do.
  async executeTestCommand(command) {
    if (!this.db) throw new Error('Database required to record test evidence')
    if (!command || !String(command).trim()) throw new Error('Test command required')
    if (this.phase !== 'create_tests') throw new Error('Test evidence is captured in the create_tests phase, not ' + this.phase)
    const root = this.projectRoot
    const guard = workspaceTools.createTestsBashBlock(command, root) || bashguard.validateBashCommand(command, root)
    if (!guard.ok) throw new Error('Test command denied: ' + guard.reason)
    const prepared = testEvidence.prepareTestEvidenceCommand(command)
    const before = workflow.snapshotTestInputs(this.db, this.conversationId, command, root)
    const run = verification.runRegressionTests({ command: prepared.command, cwd: root })
    const structured = testEvidence.readTestEvidence({ artifact: prepared.artifact })
    if (prepared.artifact && !structured) {
      throw new Error('The test runner did not produce its structured verdict artifact; the execution is not qualified evidence.')
    }
    const output = [run.stdout, run.stderr].filter(Boolean).join('\n')
    const execution = workflow.captureTestExecution(this.db, this.conversationId, {
      command: command,
      exit_code: run.status,
      output_digest: output,
      phase: this.phase,
      startedAt: run.startedAt,
      before: before,
      structured: structured,
      root: root,
    })
    if (!execution) throw new Error('Test execution could not be recorded: no test files resolved for the command.')
    this.record({ type: 'test_execution', executionId: execution.id, command: command, classification: execution.classification, exitCode: execution.exitCode })
    if (execution.classification === 'red') {
      this.db.prepare('INSERT INTO red_evidence (conversation_id, command, exit_code, output_digest, source, execution_json) VALUES (?, ?, ?, ?, ?, ?)')
        .run(this.conversationId, command, execution.exitCode, execution.outputDigest, 'v2_harness', JSON.stringify(execution))
      this.record({ type: 'red', executionId: execution.id, command: command })
    }
    return execution
  }

  // Planning receives a structured plan (schema-validated tool arguments), never
  // prose. It is validated, rendered exactly, hashed, and bound to an explicit
  // operator decision recorded for that hash. Missing input never approves.
  async submitPlan(input) {
    if (!this.db) throw new Error('Database required to record the plan')
    if (this.phase !== 'planning') throw new Error('Plans are submitted in the planning phase.')
    if (!input || typeof input !== 'object') throw new Error('A plan requires affected files, Given-When-Then scenarios and a test mapping.')
    const files = Array.isArray(input.files) ? input.files : []
    const scenarios = Array.isArray(input.scenarios) ? input.scenarios : []
    const testMapping = Array.isArray(input.testMapping) ? input.testMapping : []
    const functions = Array.isArray(input.functions) ? input.functions : []
    if (files.length === 0 || scenarios.length === 0 || testMapping.length === 0) {
      throw new Error('A plan requires affected files, Given-When-Then scenarios and a test mapping.')
    }
    for (const scenario of scenarios) {
      if (!scenario || !scenario.given || !scenario.when || !scenario.then) {
        throw new Error('A plan requires affected files, Given-When-Then scenarios and a test mapping.')
      }
    }
    const canonicalFiles = []
    for (const file of files) canonicalFiles.push(resolveWithinWorkspace(path.resolve(this.projectRoot, String(file)), this.projectRoot))
    const issue = latestEvent(this.db, this.conversationId, 'issue')
    const plan = {
      issueNumber: issue && issue.number,
      title: input.title ? String(input.title) : '',
      files: canonicalFiles,
      functions: functions.map(item => String(item)),
      scenarios: scenarios,
      testMapping: testMapping.map(item => String(item)),
    }
    const content = renderPlan(plan)
    const planHash = crypto.createHash('sha256').update(JSON.stringify(plan)).digest('hex')
    this.record({ type: 'plan', planHash: planHash, files: plan.files, functions: plan.functions, scenarios: plan.scenarios, testMapping: plan.testMapping, content: content })
    if (this.onMessage) this.onMessage(content)
    const approved = await this.askOperator('Approve this plan for implementation?')
    this.record({ type: 'plan_approval', planHash: planHash, approved: approved })
    if (!approved && this.onMessage) this.onMessage('Plan not approved. Planning remains open; submit a revised plan.')
    return { planHash: planHash, approved: approved }
  }

  approvedPaths() {
    if (!this.db) return []
    const plan = latestEvent(this.db, this.conversationId, 'plan')
    const approval = latestEvent(this.db, this.conversationId, 'plan_approval')
    if (!plan || !approval || approval.approved !== true || approval.planHash !== plan.planHash) return []
    return Array.isArray(plan.files) ? plan.files : []
  }

  // Dispatch-level write authorization: phase admission plus canonical path
  // policy, re-checked at execution. Denials leave the workspace unchanged.
  async applyEdit(edit) {
    if (!edit || !edit.tool) throw new Error('An edit tool and arguments are required.')
    const args = edit.args || {}
    const target = args.path || args.file_path
    if (!target) throw new Error('Edit requires a target path.')
    const allowed = canWritePath(this.phase, target, { workspace: this.projectRoot, approvedPaths: this.approvedPaths() })
    if (!allowed) throw new Error('Write denied in ' + this.phase + ': ' + target)
    const resolved = resolveWithinWorkspace(target, this.projectRoot)
    if (edit.tool === 'Write') {
      if (typeof args.content !== 'string') throw new Error('Write requires content.')
      fs.writeFileSync(resolved, args.content)
    } else if (edit.tool === 'Edit') {
      if (typeof args.old_string !== 'string' || typeof args.new_string !== 'string') throw new Error('Edit requires old_string and new_string.')
      const current = fs.readFileSync(resolved, 'utf8')
      const index = current.indexOf(args.old_string)
      if (index === -1) throw new Error('Edit old_string not found in ' + resolved)
      fs.writeFileSync(resolved, current.slice(0, index) + args.new_string + current.slice(index + args.old_string.length))
    } else {
      throw new Error('Unsupported edit tool: ' + edit.tool)
    }
    if (this.changedFiles.indexOf(resolved) === -1) this.changedFiles.push(resolved)
    this.record({ type: 'file_write', tool: edit.tool, path: resolved, phase: this.phase })
    return { path: resolved, tool: edit.tool }
  }

  completeImplementation() {
    if (!this.db) throw new Error('Database required to record the implementation')
    const changedFiles = [...new Set(taskEvents(this.db, this.conversationId, 'file_write')
      .filter(result => result.phase === 'implement').map(result => result.path))]
    this.record({ type: 'implementation', changedFiles })
  }

  // Verify executes the original recorded RED command in its recorded directory
  // against the current source. The structured runner artifact is authoritative
  // over pipes; the regression identity stays the exact original command.
  async runOriginalRegression() {
    if (!this.db) throw new Error('Database required to record verification')
    if (this.phase !== 'verify') throw new Error('Verification runs in the verify phase, not ' + this.phase)
    const red = workflow.getOriginalRedEvidence(this.db, this.conversationId)
    if (!red) throw new Error('No genuine RED regression is recorded for this task.')
    const root = red.execution && red.execution.root ? red.execution.root : this.projectRoot
    const prepared = testEvidence.prepareTestEvidenceCommand(red.command)
    const before = workflow.snapshotTestInputs(this.db, this.conversationId, red.command, root)
    const run = verification.runRegressionTests({ command: prepared.command, cwd: root })
    const structured = testEvidence.readTestEvidence({ artifact: prepared.artifact })
    if (prepared.artifact && !structured) {
      throw new Error('The test runner did not produce its structured verdict artifact; the verification is not qualified evidence.')
    }
    const output = [run.stdout, run.stderr].filter(Boolean).join('\n')
    const execution = workflow.captureTestExecution(this.db, this.conversationId, {
      command: red.command,
      exit_code: run.status,
      output_digest: output,
      phase: this.phase,
      startedAt: run.startedAt,
      before: before,
      structured: structured,
      root: root,
    })
    if (!execution) throw new Error('Verification could not be recorded for the original command.')
    this.record({ type: 'test_execution', executionId: execution.id, command: red.command, classification: execution.classification, exitCode: execution.exitCode, executedCommand: prepared.command })
    if (this.onMessage) {
      const verdict = 'Regression ' + execution.classification + ' (exit ' + execution.exitCode + ')'
      const report = output.trim()
      this.onMessage(report ? verdict + '\n' + report.slice(-4000) : verdict)
    }
    if (execution.classification !== 'green') {
      this.db.prepare('INSERT INTO events (conversation_id, session_id, event_type, detail) VALUES (?, ?, ?, ?)')
        .run(this.conversationId, this.sessionId, 'test_result', JSON.stringify({ command: red.command, passed: false, execution: execution }))
      return execution
    }
    this.db.prepare('INSERT INTO events (conversation_id, session_id, event_type, detail) VALUES (?, ?, ?, ?)')
      .run(this.conversationId, this.sessionId, 'test_result', JSON.stringify({ command: red.command, passed: true, execution: execution }))
    this.record({ type: 'green', executionId: execution.id, command: red.command })
    return execution
  }

  // Safety runs the three named checkers through lib/safety-gate.mjs (recording
  // the legacy safety_checker events that hasCurrentSafetyChecks validates) and
  // measures changed-production branch coverage from a current coverage-producing
  // re-run of the original regression (lib/branch-coverage-collector.mjs ties the
  // report to the GREEN execution, test and source identities).
  async runSafetyPhase() {
    if (!this.db) throw new Error('Database required to record safety evidence')
    if (this.phase !== 'safety') throw new Error('Safety checks run in the safety phase, not ' + this.phase)
    const root = this.projectRoot
    const rt = { cwd: root, conversationId: this.conversationId }
    const io = { println: message => { if (this.onMessage) this.onMessage(message) } }
    const checks = await safetyGate.runSafetyChecks(this.db, rt, io)
    const red = workflow.getOriginalRedEvidence(this.db, this.conversationId)
    if (!red) throw new Error('No genuine RED regression is recorded for coverage measurement.')
    let coverage
    let execution = null
    if (!workflow.getCurrentGreenEvidence(this.db, this.conversationId)) {
      // The source changed after the verify GREEN: no report can be tied to a
      // current passing run of the original regression. The legal route is
      // safety -> verify, never a fresh measurement that relabels a stale fix.
      coverage = { accepted: false, percent: 0, reason: 'GREEN evidence is stale for the current source; re-run the original regression in verify before measuring coverage' }
    } else {
      const coverageDir = path.join(root, 'coverage')
      fs.mkdirSync(coverageDir, { recursive: true })
      // findLcovCandidates (lib/explore.mjs) discovers *.lcov by name; any other
      // name is content-sniffed over the first 512 bytes only, which a large
      // first record can exceed.
      const lcovPath = path.join(coverageDir, 'branch-coverage.lcov')
      if (fs.existsSync(lcovPath)) fs.rmSync(lcovPath)
      const prepared = testEvidence.prepareTestEvidenceCommand(red.command, { coverageArtifact: lcovPath })
      const instrumented = prepared.command
      const before = workflow.snapshotTestInputs(this.db, this.conversationId, instrumented, root)
      const run = verification.runRegressionTests({ command: instrumented, cwd: root })
      const structured = testEvidence.readTestEvidence({ artifact: prepared.artifact })
      if (prepared.artifact && !structured) {
        throw new Error('The coverage test runner did not produce its structured verdict artifact; the coverage execution is not qualified evidence.')
      }
      if (prepared.coverageArtifact && !fs.existsSync(prepared.coverageArtifact)) {
        throw new Error('The coverage test runner did not produce its LCOV report; the coverage execution is not qualified evidence.')
      }
      const output = [run.stdout, run.stderr].filter(Boolean).join('\n')
      execution = workflow.captureTestExecution(this.db, this.conversationId, {
        command: instrumented,
        exit_code: run.status,
        output_digest: output,
        phase: this.phase,
        startedAt: run.startedAt,
        before: before,
        structured: structured,
        root: root,
      })
      if (!execution) throw new Error('Coverage execution could not be recorded for the original command.')
      const passed = execution.classification === 'green'
      this.db.prepare('INSERT INTO events (conversation_id, session_id, event_type, detail) VALUES (?, ?, ?, ?)')
        .run(this.conversationId, this.sessionId, 'test_result', JSON.stringify({ command: instrumented, passed: passed, execution: execution }))
      this.record({ type: 'coverage_execution', executionId: execution.id, command: instrumented, classification: execution.classification })
      if (!passed) coverage = { accepted: false, percent: 0, reason: 'the coverage execution did not pass against the current source' }
      else {
        const measured = coverageCollector.collectBranchCoverage(this.db, rt)
        const percent = measured.accepted ? Math.round(measured.ratio * 10000) / 100 : 0
        coverage = !measured.accepted
          ? { accepted: false, percent: 0, reason: measured.reason }
          : percent >= 70
            ? { accepted: true, percent: percent, reason: null }
            : { accepted: false, percent: percent, reason: 'changed-production branch coverage is below the 70% threshold' }
      }
    }
    this.record({ type: 'safety', checkersPassed: checks.passed, results: checks.results, coverage, executionId: execution && execution.id })
    return { checks: checks, execution: execution, coverage: coverage }
  }

  cancel() {
    this.cancelRequested = true
  }

  async askOperator(question) {
    // Missing input capability never authorizes work; only an explicit affirmative does.
    if (typeof this.ask !== 'function') throw new Error('Operator input is unavailable; this action is not authorized.')
    const answer = await this.ask(question)
    const text = answer == null ? '' : String(answer).trim().toLowerCase()
    return text === 'yes' || text === 'y'
  }

  async confirmFix() {
    if (this.phase !== 'confirm_fix' || !this.db) throw new Error('Fix confirmation requires the Confirm Fix phase.')
    const review = currentVerification(this.db, this.conversationId)
    if (!review) {
      this.setPhase('safety')
      throw new Error('Verification evidence is stale. Review again after current verification and safety checks.')
    }
    if (this.onMessage) this.onMessage([
      'Verified regression: ' + review.green.command,
      ...review.safety.results.map(check => check.label + ': ' + (check.passed ? 'PASS' : 'FAIL') + ' (exit ' + check.exitCode + ')'),
      'Changed-production branch coverage: ' + review.safety.coverage.percent + '%',
    ].join('\n'))
    const confirmed = await this.askOperator('Confirm the verified fix? [yes/no]')
    if (this.cancelRequested) return false
    const current = currentVerification(this.db, this.conversationId)
    if (!current || current.identity !== review.identity) {
      this.setPhase('safety')
      throw new Error('Verification evidence changed while awaiting confirmation.')
    }
    this.record({ type: 'fix_confirmation', confirmed, verification: review.identity })
    if (!confirmed) return false
    this.setPhase('done')
    this.record({ type: 'completion', verification: review.identity })
    return true
  }

  async commitVerifiedChanges() {
    if (!this.db || this.phase !== 'done') throw new Error('A commit requires a verified and confirmed fix.')
    const review = currentVerification(this.db, this.conversationId)
    const confirmation = latestEvent(this.db, this.conversationId, 'fix_confirmation')
    const issue = latestEvent(this.db, this.conversationId, 'issue')
    const implementation = latestEvent(this.db, this.conversationId, 'implementation')
    if (!review || !confirmation || confirmation.confirmed !== true || confirmation.verification !== review.identity || !issue || !issue.number || !implementation) {
      throw new Error('Commit evidence is missing or stale.')
    }
    const root = fs.realpathSync(this.projectRoot)
    const files = [...new Set([...implementation.changedFiles, ...taskEvents(this.db, this.conversationId, 'file_write').map(edit => edit.path), issue.artifactPath]
      .filter(Boolean).map(file => path.relative(root, resolveWithinWorkspace(file, root))))]
    if (!files.length) throw new Error('No verified files to commit.')
    const plan = latestEvent(this.db, this.conversationId, 'plan')
    const title = (plan && plan.title) || 'implement verified changes'
    const message = github.composeCommitMessage(issue.number, title)
    const git = args => {
      const result = childProcess.spawnSync('git', args, { cwd: root, encoding: 'utf8', timeout: 30000 })
      if (result.status !== 0) throw new Error((result.stderr || (result.error && result.error.message) || 'Git failed').trim())
      return result.stdout.trim()
    }
    const before = git(['rev-parse', 'HEAD'])
    const previous = latestEvent(this.db, this.conversationId, 'commit_attempt')
    if (latestEvent(this.db, this.conversationId, 'commit_outcome')) return false
    if (previous && previous.before !== before) {
      const [parent, title] = git(['log', '-1', '--format=%P%n%s']).split('\n')
      const committedFiles = git(['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', before]).split('\0').filter(Boolean)
      if (parent !== previous.before || title !== previous.message ||
          !committedFiles.length || committedFiles.some(file => !previous.files.includes(file))) {
        throw new Error('The previous commit attempt cannot be reconciled with the current Git HEAD.')
      }
      this.record({ type: 'commit_outcome', commit: before, issueNumber: issue.number, reconciled: true })
      if (this.onMessage) this.onMessage('Recovered commit ' + before + ' for #' + issue.number + '.')
      return true
    }
    if (!(await this.askOperator('Commit the verified changes? [yes/no]\n' + message + '\n' + files.join('\n')))) return false
    const current = currentVerification(this.db, this.conversationId)
    if (this.cancelRequested || !current || current.identity !== review.identity) {
      throw new Error('Commit authorization is no longer current.')
    }
    this.record({ type: 'commit_authorization', verification: review.identity, issueNumber: issue.number, files })
    this.record({ type: 'commit_attempt', before, message, files })
    git(['add', '--intent-to-add', '--', ...files])
    git(['commit', '--only', '-m', message, '--', ...files])
    const commit = git(['rev-parse', 'HEAD'])
    this.record({ type: 'commit_outcome', commit, issueNumber: issue.number })
    if (this.onMessage) this.onMessage('Committed ' + commit + ' for #' + issue.number + '.')
    return true
  }

  issueBody(input, marker) {
    const lines = ['## Observed Behavior', input.observed, '', '## Expected Behavior', input.expected, '', '## Evidenced Diagnosis', input.diagnosis, '', '## Evidence']
    for (const item of input.evidence) lines.push('- ' + item)
    lines.push('', '## Acceptance Criteria')
    for (const item of input.acceptance) lines.push('- ' + item)
    if (marker) lines.push('', 'Attempt-Marker: ' + marker)
    return lines.join('\n')
  }

  writeIssueArtifact(issue, input) {
    const dir = resolveWithinWorkspace(path.join(this.projectRoot, '.issues'), this.projectRoot)
    fs.mkdirSync(dir, { recursive: true })
    const file = resolveWithinWorkspace(path.join(dir, String(issue.number) + '-' + titleToSlug(input.title) + '.md'), this.projectRoot)
    const lines = ['# ' + input.title, '', 'Issue: #' + issue.number + (input.repo ? ' in ' + input.repo : ''), '', this.issueBody(input, null)]
    fs.writeFileSync(file, lines.join('\n') + '\n')
    const artifactHash = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
    return { artifactPath: file, artifactHash: artifactHash }
  }

  async createIssue(options) {
    const input = options || {}
    if (!this.db) throw new Error('Database required to record issue evidence')
    if (!input.runner) throw new Error('runner required')
    const diagnosisRecord = latestEvent(this.db, this.conversationId, 'diagnosis')
    const record = {
      title: String(input.title || ''),
      observed: String(input.observed || ''),
      expected: String(input.expected || ''),
      diagnosis: diagnosisRecord && diagnosisRecord.content ? diagnosisRecord.content : '',
      evidence: Array.isArray(input.evidence) ? input.evidence : [],
      acceptance: Array.isArray(input.acceptance) ? input.acceptance : [],
      repo: input.repo || null,
    }
    if (!record.title.trim()) throw new Error('Issue title required')
    if (!record.observed.trim() || !record.expected.trim()) throw new Error('Issue requires observed and expected behavior')
    if (input.existingNumber != null) {
      const issue = await github.getIssue({ runner: input.runner, number: input.existingNumber, repo: input.repo })
      const artifact = this.writeIssueArtifact(issue, record)
      this.record(Object.assign({ type: 'issue', number: issue.number, repo: record.repo, verified: true, existing: true }, artifact))
      return issue
    }
    if (!(await this.askOperator('Publish GitHub issue ' + JSON.stringify(record.title) + ' with the recorded observed and expected behavior?'))) {
      throw new Error('Issue publication was not approved.')
    }
    const marker = 'attempt-' + crypto.randomUUID()
    this.record({ type: 'side_effect_attempt', kind: 'issue_create', marker: marker, issue: record })
    const published = await github.createIssue({ runner: input.runner, title: record.title, body: this.issueBody(record, marker), marker: marker, repo: record.repo })
    this.record({ type: 'side_effect_outcome', kind: 'issue_create', marker: marker, issueNumber: published.issueNumber })
    const artifact = this.writeIssueArtifact({ number: published.issueNumber }, record)
    this.record(Object.assign({ type: 'issue', number: published.issueNumber, repo: record.repo, verified: true, existing: false }, artifact))
    return published
  }

  // Reconcile an interrupted publication before any retry: adopt the issue that
  // carries this attempt's unique marker, never publish a duplicate.
  async reconcileIssueAttempt(runner) {
    if (!this.db) return null
    const recorded = latestEvent(this.db, this.conversationId, 'issue')
    if (recorded && recorded.verified) return null
    const pending = taskEvents(this.db, this.conversationId, 'side_effect_attempt').findLast(attempt => attempt.kind === 'issue_create')
    if (!pending) return null
    const known = taskEvents(this.db, this.conversationId, 'side_effect_outcome').findLast(outcome => outcome.marker === pending.marker)
    const found = known
      ? await github.getIssue({ runner, number: known.issueNumber, repo: pending.issue.repo })
      : await github.findIssueByMarker({ runner, marker: pending.marker, repo: pending.issue.repo })
    if (!found) throw new Error('The previous GitHub publication has no verified outcome. Reconcile the attempt before retrying.')
    if (found.title !== pending.issue.title) throw new Error('Reconciled issue title mismatch; manual reconciliation required')
    this.record({ type: 'side_effect_outcome', kind: 'issue_create', marker: pending.marker, issueNumber: found.number, reconciled: true })
    const artifact = this.writeIssueArtifact({ number: found.number }, pending.issue)
    this.record(Object.assign({ type: 'issue', number: found.number, repo: pending.issue.repo, verified: true, existing: false, reconciled: true }, artifact))
    return found
  }

  record(entry) {
    this.records.push(entry)
    if (this.db) this.db.prepare('INSERT INTO events (conversation_id, session_id, event_type, detail) VALUES (?, ?, ?, ?)').run(this.conversationId, this.sessionId == null ? null : this.sessionId, 'v2_' + entry.type, JSON.stringify(entry))
  }

  async buildDiagnoseMessages(task, evidence, recall) {
    // UTF-8 byte length is a conservative token estimate for un-tokenized input.
    const inputByteBudget = this.contextTokens - this.outputTokens - 2048
    if (inputByteBudget < 1024) throw new Error('Model context leaves no room for diagnosis evidence.')
    try {
      return context.assembleDiagnoseRequest({ task, evidence, recall, inputByteBudget })
    } catch (error) {
      if (!error.message.includes('context budget')) throw error
    }

    // Prior recall is optional. The current task and every source observation
    // remain available through the evidence review below.
    try {
      return context.assembleDiagnoseRequest({ task, evidence, inputByteBudget })
    } catch (error) {
      if (!error.message.includes('context budget')) throw error
    }

    const fragments = context.splitEvidence(evidence, Math.max(1, Math.floor(inputByteBudget / 3)))
    let findings = []
    for (const fragment of fragments) {
      if (this.cancelRequested) {
        const error = new Error('Cancelled')
        error.name = 'AbortError'
        throw error
      }
      const messages = context.assembleDiagnoseRequest({
        task: 'Review this source for the following task. Preserve relevant findings, source attribution, and unresolved questions for a later synthesis. Task: ' + task,
        evidence: [fragment],
        inputByteBudget,
      })
      const response = await this.provider.invoke({ messages, tools: [] })
      if (!response.content || !['stop', 'end_turn'].includes(response.completion)) {
        throw new Error('Evidence review did not complete; the original observations remain available.')
      }
      const source = fragment.args.file_path || fragment.args.path || fragment.tool
      if (!context.isSubstantiveFinding(response.content, source)) continue
      findings.push({ tool: fragment.tool, args: fragment.args, sourcePart: fragment.sourcePart, result: { content: response.content } })
    }
    if (!findings.length) {
      throw new Error('No substantive source findings survived review; the original observations remain available and no answer was fabricated.')
    }

    for (;;) {
      try {
        return context.assembleDiagnoseRequest({ task, evidence: findings, inputByteBudget })
      } catch (error) {
        if (!error.message.includes('context budget')) throw error
      }
      const previousSize = Buffer.byteLength(JSON.stringify(findings))
      const reduced = []
      for (const fragment of context.splitEvidence(findings, Math.max(1, Math.floor(inputByteBudget / 3)))) {
        const messages = context.assembleDiagnoseRequest({
          task: 'Condense these source findings for the task, preserving attribution and unresolved questions. Task: ' + task,
          evidence: [fragment],
          inputByteBudget,
        })
        const response = await this.provider.invoke({ messages, tools: [] })
        if (!response.content || !['stop', 'end_turn'].includes(response.completion)) {
          throw new Error('Evidence consolidation did not complete; the original observations remain available.')
        }
        const source = fragment.args.file_path || fragment.args.path || fragment.tool
        if (!context.isSubstantiveFinding(response.content, source)) continue
        reduced.push({ tool: fragment.tool, args: fragment.args, result: { content: response.content } })
      }
      if (!reduced.length) {
        throw new Error('No substantive source findings survived consolidation; the original observations remain available and no answer was fabricated.')
      }
      if (Buffer.byteLength(JSON.stringify(reduced)) >= previousSize) {
        throw new Error('Evidence consolidation made no progress; the original observations remain available.')
      }
      findings = reduced
    }
  }

  async startRun(task) {
    await this.beginTask(task)
    return this.runDiagnosis(task)
  }

  async resumeRun() {
    if (!this.db || this.phase === 'idle') throw new Error('No active task to resume.')
    const task = latestEvent(this.db, this.conversationId, 'task')
    if (!task) throw new Error('The original task was not recorded.')
    this.instructions = task.instructions || ''
    if (this.phase === 'explore' || this.phase === 'diagnose') {
      const diagnosis = latestEvent(this.db, this.conversationId, 'diagnosis')
      if (this.phase !== 'diagnose' || !completedDiagnosis(diagnosis)) await this.runDiagnosis(task.task)
    }
    return this.continueWorkflow(task.task)
  }

  async continueWorkflow(task) {
    if (!this.db || this.cancelRequested || this.phase === 'explore') return
    if (this.phase === 'diagnose') {
      if (!completedDiagnosis(latestEvent(this.db, this.conversationId, 'diagnosis'))) return
      this.setPhase('create_issue')
    }
    while (!this.cancelRequested) {
      if (this.phase === 'verify') {
        await this.runOriginalRegression()
        if (!workflow.getCurrentGreenEvidence(this.db, this.conversationId)) {
          this.setPhase('implement')
          return
        }
        this.setPhase('safety')
      } else if (this.phase === 'safety') {
        const result = await this.runSafetyPhase()
        if (!result.checks.passed || !result.coverage.accepted) {
          if (this.onMessage) this.onMessage(result.coverage.reason || 'A mandatory safety check failed.')
          this.setPhase('verify')
          return
        }
        this.setPhase('confirm_fix')
      } else if (this.phase === 'confirm_fix') {
        if (await this.confirmFix() && this.onMessage) {
          this.onMessage('Fix confirmed. Use /commit to authorize a commit, or /done to return to idle.')
        }
        return
      } else if (this.phase === 'done') {
        if (this.onMessage) this.onMessage('Fix confirmed. Use /commit or /done.')
        return
      } else {
        const advanced = await this.runWorkPhase(task)
        if (!advanced) return
      }
    }
  }

  async runWorkPhase(task) {
    const phase = this.phase
    const diagnosis = latestEvent(this.db, this.conversationId, 'diagnosis')
    const issue = latestEvent(this.db, this.conversationId, 'issue')
    const readTools = this.tools.filter(tool => toolAdmissionForPhase(phase).includes(tool.name))
    const edits = [
      action('Write', 'Write a file within the authorized phase paths', { path: string, content: string }, args => this.applyEdit({ tool: 'Write', args })),
      action('Edit', 'Replace exact text within an authorized file', { path: string, old_string: string, new_string: string }, args => this.applyEdit({ tool: 'Edit', args })),
    ]
    let tools, instruction, next
    let stop = false
    // Evidence-based: on a prose (no-tool-call) retry, force the phase's finishing
    // tool via tool_choice (OpenAI structured-outputs / Anthropic tool-use guidance;
    // verified supported by the configured provider). create_issue accepts either
    // UseIssue or DraftIssue, so it forces "required" (any tool).
    let toolChoice = null
    if (phase === 'create_issue') {
      const reconciled = await this.reconcileIssueAttempt(this.github)
      if (reconciled || (issue && issue.verified)) {
        this.setPhase('create_tests')
        return true
      }
      const register = async input => {
        try { return await this.createIssue(Object.assign({}, input, { runner: this.github })) }
        finally { stop = true }
      }
      tools = [
        action('UseIssue', 'Record the existing issue for the actual diagnosed engineering work', { existingNumber: { type: 'integer' }, title: string, observed: string, expected: string, evidence: strings, acceptance: strings }, register),
        action('DraftIssue', 'Ask the operator to publish an issue for substantiated engineering work', { title: string, observed: string, expected: string, evidence: strings, acceptance: strings }, register),
      ]
      instruction = 'Register an issue only if the original task and diagnosis support a specific engineering change. If the task is informational or evidence is insufficient, explain the blocker and stop. Never invent a defect, issue number or source.'
      next = 'create_tests'
      toolChoice = { type: 'required' }
    } else if (phase === 'create_tests') {
      tools = [...readTools, ...edits, action('RunTests', 'Execute the behavioral test command and capture actual RED', { command: string }, async ({ command }) => {
        if (!testEvidence.prepareTestEvidenceCommand(command).runner) throw new Error('Use a supported behavioral test runner.')
        const result = await this.executeTestCommand(command)
        stop = result.classification === 'red'
        return { classification: result.classification, output: result.outputDigest }
      })]
      instruction = 'Write and execute a real behavioral regression for the recorded issue. Return genuine assertion RED before production changes.'
      next = 'planning'
      toolChoice = { type: 'function', function: { name: 'RunTests' } }
    } else if (phase === 'planning') {
      const scenarios = { type: 'array', items: { type: 'object', properties: { given: string, when: string, then: string }, required: ['given', 'when', 'then'] } }
      tools = [action('SubmitPlan', 'Present the exact implementation plan for operator approval', { title: string, files: strings, functions: strings, scenarios, testMapping: strings }, async plan => {
        try { return await this.submitPlan(plan) }
        finally { stop = true }
      })]
      instruction = 'Present the smallest issue-bound plan, including exact files, functions, Given-When-Then cases and the original regression mapping.'
      next = 'implement'
      toolChoice = { type: 'function', function: { name: 'SubmitPlan' } }
    } else if (phase === 'implement') {
      tools = [...readTools, ...edits, action('FinishImplementation', 'Record the production changes for verification', {}, () => {
        this.completeImplementation()
        stop = true
        return { recorded: true }
      })]
      instruction = 'Apply the approved plan to its authorized production files. Finish only after making the required changes.'
      next = 'verify'
      toolChoice = { type: 'function', function: { name: 'FinishImplementation' } }
    } else return false

    const red = workflow.getOriginalRedEvidence(this.db, this.conversationId)
    const initialMessages = [
      { role: 'system', content: instruction },
      { role: 'user', content: JSON.stringify({ task, diagnosis: diagnosis && diagnosis.content, issue, red: red && red.command, plan: latestEvent(this.db, this.conversationId, 'plan') }) },
    ]
    // A work phase must not give up after a single prose (no-tool-call) response:
    // the model may narrate the required fields without emitting the tool. Re-prompt
    // with a corrective turn (bounded) so the phase can advance, mirroring explore's
    // requireObservation loop. Only a genuine exhausted-retry blocker returns false.
    let outcome = null
    let messages = initialMessages
    for (let attempt = 0; attempt < 3; attempt++) {
      outcome = await loop.runAgentLoop({
        task, initialMessages: messages, permittedTools: tools, provider: this.provider, isCancelled: () => this.cancelRequested,
        shouldStop: () => stop || this.cancelRequested,
        toolChoice: attempt > 0 ? toolChoice : undefined,
        inputByteBudget: this.contextTokens - this.outputTokens - 2048,
        onObservation: result => {
          this.record(Object.assign({}, result, { type: 'phase_tool', phase }))
          if (result.result && result.result.is_error && this.onMessage) this.onMessage(result.result.content)
          if (result.tool === 'RunTests' && result.result && result.result.output && this.onMessage) this.onMessage(result.result.output)
        },
      })
      if (outcome.cancelled || stop) break
      // Reaching here with !stop means the loop returned a no-tool-call response
      // (a tool call that does not finish keeps the loop running), so re-prompt.
      messages = messages.concat(
        { role: 'assistant', content: (outcome.response && outcome.response.content) || '' },
        { role: 'user', content: 'You must complete this phase by calling the required tool (' + tools.map(t => t.name).join(', ') + '). Do not reply in prose only; emit the tool call now.' },
      )
    }
    if (outcome.cancelled) return false
    if (!stop) {
      if (this.onMessage) this.onMessage((outcome.response && outcome.response.content) || ('No qualifying result for ' + phase + '.'))
      return false
    }
    const unmet = phasePrerequisite(this.db, this.conversationId, phase, next)
    if (unmet) {
      if (this.onMessage) this.onMessage('Remaining in ' + phase + ': requires ' + unmet + '.')
      return false
    }
    this.setPhase(next)
    return true
  }

  async runDiagnosis(task) {
    const saved = this.db ? taskEvents(this.db, this.conversationId, 'tool_execution') : []
    const evidence = this.phase === 'explore' ? await this.explore(task, saved) : saved
    if (!evidence || this.cancelRequested) return null
    let recall = []
    if (this.db) {
      const retrieved = await jev.retrieveEvidence(this.db, task, { sessionId: this.sessionId, conversationId: this.conversationId, layaOpts: { timeoutMs: 3000 } })
      recall = retrieved.evidence
      this.record({ type: 'memory_retrieval', evidence: recall, stoppedReason: retrieved.stoppedReason })
    }
    const diagMessages = await this.buildDiagnoseMessages(task, evidence, recall)
    const diag = await loop.runAgentLoop({ task: 'Diagnose', permittedTools: [], provider: this.provider, initialMessages: diagMessages, maxIterations: 1, isCancelled: () => this.cancelRequested })
    const diagResp = diag.response
    if (diag.cancelled || this.cancelRequested) return null
    this.record({ type: 'inference', content: diagResp ? (diagResp.content || null) : null, toolCalls: diagResp ? (diagResp.toolCalls || []).length : 0 })
    if (diagResp && diagResp.completion === 'length') throw new Error('Diagnose response exceeded the model output limit. The evidence remains available.')
    if (diagResp && diagResp.content) {
      this.messages.push(diagResp.content)
      if (this.onMessage) this.onMessage(diagResp.content)
    }
    this.record({ type: 'diagnosis', content: diagResp ? (diagResp.content || null) : null, reasoning: diagResp ? (diagResp.reasoning || null) : null, completion: diagResp ? diagResp.completion : null })
    if (!diagResp || !diagResp.content) {
      if (this.onMessage) this.onMessage('Diagnosis did not produce a synthesis. Returning to Explore with the collected evidence retained.')
      this.setPhase('explore')
    }
    return diagResp
  }

  async explore(task, saved) {
    let priorRecall = []
    if (this.db) {
      const project = this.db.prepare('SELECT project_dir FROM conversations WHERE id = ?').get(this.conversationId)
      const recalled = await jev.retrieveEvidence(this.db, task, { layaOpts: { timeoutMs: 3000 } })
      const belongsToProject = this.db.prepare('SELECT 1 FROM memories m JOIN conversations c ON c.id = m.conversation_id WHERE m.id = ? AND c.project_dir = ?')
      priorRecall = recalled.evidence.filter(item => belongsToProject.get(item.id, project.project_dir))
      this.record({ type: 'memory_retrieval', evidence: priorRecall, stoppedReason: recalled.stoppedReason })
    }
    const permitted = this.tools.filter((t) => toolAdmissionForPhase('explore').includes(t.name))
    const observe = async observation => {
      this.record({ type: 'tool_execution', tool: observation.tool, args: observation.args, result: observation.result })
      if (this.db && !observation.result.is_error) {
        await jev.ingestObservation(this.db, {
          sessionId: this.sessionId,
          conversationId: this.conversationId,
          title: observation.args.file_path || observation.args.path || observation.tool,
          text: observation.result.content || JSON.stringify(observation.result),
          provenance: 'explore_tool',
          deduplicate: true,
          layaOpts: { timeoutMs: 3000 },
        })
      }
    }
    const seedObservations = saved.filter(observation => observation.result && !observation.result.is_error)
    const read = permitted.find(tool => tool.name === 'Read')
    if (this.db && read) {
      for (const relative of ['AGENTS.md', 'docs/MAP.md']) {
        const file = path.join(this.projectRoot, relative)
        if (!fs.existsSync(file) || seedObservations.some(observation => observation.args.file_path === file)) continue
        const args = { file_path: file, limit: 0 }
        const result = await read.execute(args)
        const observation = { tool: 'Read', args, result }
        seedObservations.push(observation)
        await observe(observation)
      }
    }
    const explore = await loop.runAgentLoop({
      task, instructions: this.instructions, cwd: this.cwd, projectRoot: this.projectRoot,
      recall: priorRecall, seedObservations,
      inputByteBudget: this.contextTokens - this.outputTokens - 2048,
      requireObservation: true, permittedTools: permitted, provider: this.provider,
      hasPriorObservations: saved.some(observation => observation.result && !observation.result.is_error),
      isCancelled: () => this.cancelRequested, onObservation: observe,
    })
    if (explore.cancelled) return null
    const evidence = explore.observations.map((o) => ({ tool: o.tool, args: o.args, result: o.result }))
    let successful = 0
    for (const observation of explore.observations) if (observation.result && !observation.result.is_error) successful++
    this.record({ type: 'explore_complete', observations: explore.observations.length, successful: successful })
    const exploreResp = explore.response
    if (exploreResp && exploreResp.completion === 'length') throw new Error('Explore response exceeded the model output limit. The evidence remains available.')
    this.record({ type: 'inference', content: exploreResp ? (exploreResp.content || null) : null, toolCalls: exploreResp ? (exploreResp.toolCalls || []).length : 0 })
    this.setPhase('diagnose')
    this.record({ type: 'phase', phase: 'diagnose' })
    return evidence
  }
}

export function createController(options) {
  return new Controller(options)
}

const string = { type: 'string' }
const strings = { type: 'array', items: string }
function action(name, description, properties, execute) {
  return { name, description, schema: { type: 'object', properties, required: Object.keys(properties) }, execute }
}

function latestEvent(db, conversationId, type) {
  return taskEvents(db, conversationId, type).at(-1) || null
}

function taskEvents(db, conversationId, type) {
  return db.prepare(`
    SELECT detail FROM events WHERE conversation_id = ? AND event_type = ?
    AND id >= (SELECT COALESCE(MAX(id), 0) FROM events WHERE conversation_id = ? AND event_type = 'v2_task')
    ORDER BY id
  `).all(conversationId, 'v2_' + type, conversationId).flatMap(row => {
    try { return [JSON.parse(row.detail)] } catch (error) { return [] }
  })
}

function currentVerification(db, conversationId) {
  const green = workflow.getCurrentGreenEvidence(db, conversationId)
  const safety = latestEvent(db, conversationId, 'safety')
  if (!green || !workflow.hasCurrentSafetyChecks(db, conversationId) || !safety || !safety.checkersPassed ||
      !safety.coverage || !safety.coverage.accepted || safety.coverage.percent < 70 || !safety.executionId) return null
  const identity = crypto.createHash('sha256').update(JSON.stringify([green.execution.id, safety])).digest('hex')
  return { green, safety, identity }
}

function completedDiagnosis(diagnosis) {
  return Boolean(diagnosis && typeof diagnosis.content === 'string' && diagnosis.content.trim()) && ['stop', 'end_turn'].includes(diagnosis.completion)
}

function renderPlan(plan) {
  const lines = ['Plan: ' + (plan.title || 'Untitled') + (plan.issueNumber ? ' (#' + plan.issueNumber + ')' : ''), '', 'Affected files:']
  for (const file of plan.files) lines.push('- ' + file)
  if (plan.functions.length) {
    lines.push('', 'Functions:')
    for (const item of plan.functions) lines.push('- ' + item)
  }
  lines.push('', 'Behavioral scenarios:')
  for (const scenario of plan.scenarios) lines.push('- Given ' + scenario.given + ', When ' + scenario.when + ', Then ' + scenario.then)
  lines.push('', 'Test mapping:')
  for (const item of plan.testMapping) lines.push('- ' + item)
  return lines.join('\n')
}

function titleToSlug(title) {  let slug = ''
  for (const ch of String(title).toLowerCase()) {
    const code = ch.charCodeAt(0)
    const alnum = (code >= 48 && code <= 57) || (code >= 97 && code <= 122)
    if (alnum) slug += ch
    else if (slug && slug[slug.length - 1] !== '-') slug += '-'
  }
  return slug || 'issue'
}

function artifactMatches(issue) {  if (!issue || !issue.artifactPath || !issue.artifactHash) return false
  let content
  try { content = fs.readFileSync(issue.artifactPath) } catch (error) { return false }
  return crypto.createHash('sha256').update(content).digest('hex') === issue.artifactHash
}

// Durable, structured prerequisites for every forward edge (docs/sdlc-architecture.md).
// Natural-language text and model prose never satisfy a prerequisite.
function phasePrerequisite(db, conversationId, from, to) {
  if (to === 'explore') {
    const task = latestEvent(db, conversationId, 'task')
    if (!task || !task.task) return 'a recorded task'
    return null
  }
  if (to === 'diagnose') {
    const complete = latestEvent(db, conversationId, 'explore_complete')
    if (!complete || !(Number(complete.successful) > 0)) return 'completed exploration with successful source observations'
    return null
  }
  if (to === 'create_issue') {
    const diagnosis = latestEvent(db, conversationId, 'diagnosis')
    if (!completedDiagnosis(diagnosis)) return 'a recorded model synthesis'
    return null
  }
  if (to === 'create_tests') {
    const issue = latestEvent(db, conversationId, 'issue')
    if (!issue || issue.verified !== true || !artifactMatches(issue)) return 'a verified issue record with its .issues artifact'
    return null
  }
  if (to === 'planning') {
    if (!workflow.getOriginalRedEvidence(db, conversationId)) return 'genuine behavioral RED evidence'
    return null
  }
  if (to === 'implement') {
    const issue = latestEvent(db, conversationId, 'issue')
    if (!issue || issue.verified !== true) return 'a verified issue record'
    if (!workflow.getOriginalRedEvidence(db, conversationId)) return 'genuine behavioral RED evidence'
    const plan = latestEvent(db, conversationId, 'plan')
    if (!plan || !plan.planHash) return 'a recorded plan'
    const approval = latestEvent(db, conversationId, 'plan_approval')
    if (!approval || approval.approved !== true || approval.planHash !== plan.planHash) return 'explicit operator approval of the current plan'
    return null
  }
  if (to === 'verify') {
    const implementation = latestEvent(db, conversationId, 'implementation')
    if (!implementation || !Array.isArray(implementation.changedFiles) || implementation.changedFiles.length === 0) return 'an implementation record'
    return null
  }
  if (to === 'safety') {
    if (!workflow.getCurrentGreenEvidence(db, conversationId)) return 'current GREEN verification of the original regression'
    return null
  }
  if (to === 'confirm_fix') {
    if (!workflow.hasCurrentSafetyChecks(db, conversationId)) return 'current JS, Shell and Python safety results'
    const safety = latestEvent(db, conversationId, 'safety')
    if (!safety || !safety.coverage || safety.coverage.accepted !== true || !(Number(safety.coverage.percent) >= 70)) return 'current changed-production branch coverage of at least 70%'
    return null
  }
  if (to === 'done') {
    const confirmation = latestEvent(db, conversationId, 'fix_confirmation')
    const review = currentVerification(db, conversationId)
    if (!confirmation || confirmation.confirmed !== true || !review || confirmation.verification !== review.identity) return 'explicit fix confirmation of current evidence'
    return null
  }
  if (to === 'idle') {
    if (from === 'done') {
      const ack = latestEvent(db, conversationId, 'reset_ack')
      if (!ack || ack.acknowledged !== true) return 'an acknowledged reset'
    }
    return null
  }
  return null
}
