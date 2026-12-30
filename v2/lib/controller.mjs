import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import * as childProcess from 'node:child_process'
import Database from 'better-sqlite3'
import { validateBatchSpec as validateBatchSpecImpl } from './batch/spec.mjs'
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
import * as laya from './memory/laya.mjs'
import { THETA_SUFF, THETA_CONT } from '../../lib/jev_read.mjs'
import { editNotebook, executeNotebook } from './notebook.mjs'


function relativizePath(text, rootPath) {
  let out = String(text || '')
  if (rootPath) {
    const root = String(rootPath).split('\\').join('/')
    const prefix = root + '/'
    let at = out.indexOf(prefix)
    while (at !== -1) {
      out = out.slice(0, at) + out.slice(at + root.length + 1)
      at = out.indexOf(prefix)
    }
  }
  return out
}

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
    this.temperature = typeof options.temperature === 'number' ? options.temperature : 0.2
    this.exploreMaxIterations = options.exploreMaxIterations || undefined
    this.tools = options.tools || TOOLS
    this.db = options.db
    if (!this.db && options.dbPath) {
      this.db = new Database(options.dbPath)
      const schemaPath = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../schema.sql')
      if (fs.existsSync(schemaPath)) this.db.exec(fs.readFileSync(schemaPath, 'utf8'))
    }
    this.sessionId = options.sessionId || null
    this.conversationId = options.conversationId || ('conv-' + crypto.randomUUID())
    this.onToolStart = options.onToolStart
    this.onToolResult = options.onToolResult
    this.ask = options.ask || options.askOperator || null
    this.github = options.github || (input => github.runGitHub(this.projectRoot, input))
    this.onPhase = onPhase
    this.onMessage = onMessage
    this.layaOpts = options.layaOpts && typeof options.layaOpts === 'object' ? options.layaOpts : {}
    const saved = this.db && this.db.prepare('SELECT phase FROM conversations WHERE id = ?').get(this.conversationId)
    this.phase = saved ? saved.phase : 'idle'
    // M-PL6.4: packaged diagnose evidence is persisted at dispatch
    // (buildDiagnoseMessages) so it survives resume; hydrate the latest.
    this.diagnosePackagedEvidence = undefined
    if (this.db) {
      try {
        const row = this.db.prepare("SELECT detail FROM events WHERE conversation_id = ? AND event_type = 'v2_diagnose_packaged' ORDER BY id DESC LIMIT 1").get(this.conversationId)
        if (row) {
          const parsed = JSON.parse(row.detail)
          if (parsed && Object.prototype.hasOwnProperty.call(parsed, 'evidence')) this.diagnosePackagedEvidence = parsed.evidence
        }
      } catch (e) { /* legacy/absent rows: keep undefined (fresh-run behaviour) */ }
    }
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

  // ── Judge packing + exploration gate (#66) ─────────────────────────────
  // Complete-state packing (AC-14 amended): the judge state is header +
  // whole Task + total count + EVERY distinct successful observation whole
  // in collection order, each rendered
  // `- [kind] relpath (range): <cleaned whole content>` with whitespace
  // collapsed; in grounding mode the whole Candidate rides in the head.
  // Envelope/line-prefix stripping, path relativisation, empty/error
  // exclusion and dedupe are retained (EXPLORE-13). The earlier
  // last-eight/180/400/80/1200 cuts and consultative-only authority are
  // superseded: they starved the semantic judge of the decisive facts
  // (live Prompt 1) while a deterministic gate decided completion alone.
  // Acceptance now requires the deterministic floor AND the System-1
  // conjunction over this complete state (see _judgeSufficiency /
  // _judgeGrounding, AC-14 amended).
  _packJudgeState(task, items, candidate) {
    const header = candidate ? 'Diagnosis Grounding Assessment' : 'Exploration Sufficiency Assessment'
    const stripLine = (line) => {
      const t = line.trim()
      let i = 0
      while (i < t.length && t[i] >= '0' && t[i] <= '9') i++
      if (i > 0 && i < t.length && (t[i] === '-' || t[i] === ':' || t[i] === '\t')) {
        i++
        while (i < t.length && (t[i] === ' ' || t[i] === '\t')) i++
        return t.slice(i)
      }
      return t
    }
    const relativize = (text) => {
      let out = String(text || '')
      if (this.projectRoot) {
        const root = String(this.projectRoot).split('\\').join('/')
        let at = out.indexOf(root + '/')
        while (at !== -1) {
          out = out.slice(0, at) + out.slice(at + root.length + 1)
          at = out.indexOf(root + '/')
        }
      }
      return out
    }
    const collapseWs = (text) => String(text || '').split(/\s+/).join(' ').trim()
    // M-5a.2: strip tool-result JSON envelopes per line. A line unwraps only
    // when it parses whole to an object whose keys are exclusively envelope
    // vocabulary (content/is_error/structuredContent/...) with a string
    // content payload; genuine JSON source (payload keys beyond the
    // allowlist) stays whole.
    const ENVELOPE_KEYS = new Set(['content', 'is_error', 'structuredContent', 'wrapped', 'exploreCached', 'exploreDuplicate'])
    const unwrapEnvelopeLine = (line) => {
      let cur = line
      for (let depth = 0; depth < 3; depth++) {
        const t = cur.trim()
        if (!t.startsWith('{') || !t.endsWith('}')) return cur
        let obj
        try { obj = JSON.parse(t) } catch (e) { return cur }
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return cur
        if (typeof obj.content !== 'string') return cur
        const keys = Object.keys(obj)
        if (keys.length < 2 || !keys.every((k) => ENVELOPE_KEYS.has(k))) return cur
        cur = obj.content
      }
      return cur
    }
    const cleanBasis = (raw, source) => {
      const lines = []
      for (const rawLine of String(raw || '').split('\n')) {
        const line = unwrapEnvelopeLine(stripLine(relativize(rawLine)))
        if (!line || line === '---') continue
        let digitOnly = true
        for (const ch of line) if (ch < '0' || ch > '9') { digitOnly = false; break }
        if (digitOnly) continue
        if (line.startsWith('Read ') && line.includes(source) && line.endsWith('lines.') && line.includes(':')) continue
        lines.push(line)
      }
      return collapseWs(lines.join(' '))
    }
    const collect = (list) => {
      const out = []
      const seenBasis = new Set()
      for (const item of list || []) {
        const raw = item && item.result && typeof item.result.content === 'string' ? item.result.content : ''
        if (!raw || item.result.is_error) continue
        // Retain negative search results as valid absence evidence for Laya.
        const args = (item && item.args) || {}
        const kind = String((item && item.tool) || 'evidence').toLowerCase()
        let source = args.file_path || args.path || args.pattern || (item && item.tool) || 'evidence'
        source = relativize(String(source))
        const basis = cleanBasis(raw, source)
        if (!basis) continue
        const range = args.offset != null || args.limit != null
          ? String(args.offset || 0) + ':' + String(args.limit || 0)
          : 'full'
        const key = kind + '|' + source + '|' + range + '|' + basis
        if (seenBasis.has(key)) continue
        seenBasis.add(key)
        out.push({ kind, source, range, basis })
      }
      return out
    }
    const collected = collect(items)
    const head = [header, 'Task: ' + String(task || '')]
    if (candidate) head.push('Candidate: ' + String(candidate))
    head.push('Evidence items (' + (items || []).length + '):')
    const renderItem = (entry) => '- [' + entry.kind + '] ' + entry.source + ' (' + entry.range + '): ' + entry.basis
    let state = head.concat(collected.map(renderItem)).join('\n')
    // #66 (AC-3): budget the packed state so the Laya worker takes the
    // single-window path (<= 8,192 tokens), removing the noul MAX-over-windows
    // drift (agent.py:1601-1623). B = 20,000 chars per the T0.4 token probe
    // (6,476 tokens; 20.3% headroom under the 8,140-token state room).
    const JUDGE_STATE_BUDGET = 20000
    if (state.length > JUDGE_STATE_BUDGET) {
      const headStr = head.join('\n')
      const lines = collected.map(renderItem)
      const omitLine = (n) => n + ' evidence items omitted for judge state budget'
      // Drop oldest first (front of `collected`): the newest items are the
      // decision-relevant set (task-named file coverage, negative results,
      // most recent findings). The omit line is reserved at its max length
      // (N = total items) so the final state is guaranteed <= B.
      let start = 0
      let sum = 0
      const omitMaxLen = omitLine(lines.length).length
      for (let i = lines.length - 1; i >= 0; i--) {
        sum += lines[i].length + 1
        if (headStr.length + 1 + sum + omitMaxLen > JUDGE_STATE_BUDGET) { start = i + 1; break }
        start = i
      }
      if (start > lines.length - 1) start = lines.length - 1
      const omitted = start
      const keptLines = lines.slice(start)
      // If a single (newest) item's basis exceeds the remainder, truncate it
      // with an ellipsis — the state is real, never empty or stubbed.
      if (keptLines.length === 1) {
        const entry = collected[start]
        const prefix = '- [' + entry.kind + '] ' + entry.source + ' (' + entry.range + '): '
        const tail = omitted > 0 ? 1 + omitLine(omitted).length : 0
        const fitsWhole = headStr.length + 1 + prefix.length + entry.basis.length + tail <= JUDGE_STATE_BUDGET
        if (!fitsWhole) {
          const kMax = JUDGE_STATE_BUDGET - headStr.length - prefix.length - tail - 3
          keptLines[0] = prefix + entry.basis.slice(0, Math.max(1, kMax)) + '…'
        }
      }
      state = head.concat(keptLines, omitted > 0 ? [omitLine(omitted)] : []).join('\n')
    }
    return state
  }

  // Deterministic exploration floor (prior art:
  // lib/sdlc-evidence.mjs:232-321 assessExplorationSufficiency). v2 keeps the
  // same pre-gates over its observation-shaped evidence: non-empty
  // successful set; every existing directed task-named file covered (with
  // the all-named fallback when no clause directs a read); relevance by
  // task identifiers in the evidence blob OR a non-MAP source under a code
  // root. MAP-only/unrelated-only evidence fails relevance. This floor is
  // necessary, not sufficient: the flip also requires the System-1
  // conjunction in _judgeSufficiency (AC-14 amended).
  _deterministicSufficiency(task, evidence) {
    const list = (evidence || []).filter(o => o && o.result && !o.result.is_error && String(o.result.content || '').trim())
    if (!list.length) return { ok: false, reason: 'no-evidence', missingTargets: [] }
    const sourceOf = (o) => {
      const a = (o && o.args) || {}
      const raw = String(a.file_path || a.path || (o && o.tool) || '')
      return this.projectRoot ? relativizePath(raw, this.projectRoot) : raw
    }
    const covered = new Set(list.map(sourceOf))
    const text = String(task || '')
    const explicit = []
    const seenExplicit = new Set()
    for (const m of text.matchAll(/(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]+|\b[A-Za-z0-9_.-]+\.(?:mjs|cjs|js|ts|py|sh|json|md|sql)\b/g)) {
      if (!seenExplicit.has(m[0])) { seenExplicit.add(m[0]); explicit.push(m[0]) }
    }
    // G2 refinement (#66, issue66-diagnose.behavioral.mjs directed/subject
    // test): a path named only as the subject of a question ("what does
    // v2/bin/cli.mjs do?") is not a read target; a path in a directed
    // clause ("Read package.json and find ... in docs/MAP.md", "in
    // v2/README.md", "Compare first.mjs and second.mjs") is. Clause split on
    // sentence/numbered-question boundaries keeps the rule deterministic.
    const directed = new Set()
    for (const clause of text.split(/(?:\n|(?<=[.!?])\s+|\b\d+\.\s+|:\s+(?=\d+\.\s)|;\s*|\band find\b|\bfind the\b)/)) {
      const c = clause.toLowerCase()
      const isQuestion = c.includes('?') || /^\s*(what|which|how|where|when|who)\b/.test(c.trim())
      if (isQuestion) continue
      if (/(^|\b)(read|inspect|compare|find|check|review|examine|open|investigate)\b/.test(c) || /(^|\s)in\s+\S+\.(?:mjs|cjs|js|ts|py|sh|json|md|sql)\b/.test(c)) {
        for (const rel of explicit) if (clause.includes(rel)) directed.add(rel)
      }
    }
    const readTargets = explicit.filter(rel => directed.has(rel))
    // Coverage gate: every existing DIRECTED target must be read. Subject
    // paths are excluded by construction. When no clause directs any read
    // (bare "What does a.mjs establish?"), all existing named files remain
    // targets — the prior-art behaviour for subject-only short tasks.
    const coverageTargets = readTargets.length ? readTargets : explicit
    const missingTargets = []
    for (const rel of coverageTargets) {
      let isFile = false
      try { const st = fs.statSync(path.resolve(this.projectRoot || this.cwd || '.', rel), { throwIfNoEntry: false }); isFile = !!st && st.isFile() } catch (statErr) { isFile = false }
      if (!isFile) continue
      let hit = covered.has(rel)
      if (!hit) for (const cp of covered) if (cp === rel || cp.endsWith('/' + rel)) { hit = true; break }
      if (!hit) missingTargets.push(rel)
    }
    if (missingTargets.length) return { ok: false, reason: 'missing-target', missingTargets }
    const blob = list.map(o => sourceOf(o) + '\n' + String(o.result.content || '')).join('\n')
    const identifiers = []
    const seenId = new Set()
    const idStop = new Set(['this', 'that', 'with', 'from', 'when', 'then', 'should', 'would', 'could', 'there', 'their', 'about', 'after', 'before', 'into', 'which', 'where', 'have', 'been', 'only', 'admit', 'admits', 'reject', 'rejects', 'function', 'boundary', 'check', 'value', 'values', 'inclusive', 'explore', 'fix'])
    for (const m of text.matchAll(/\b[a-z][a-zA-Z0-9_]{3,}\b|\b[A-Z][A-Z0-9_]{2,}\b/g)) {
      if (idStop.has(m[0].toLowerCase()) || seenId.has(m[0])) continue
      seenId.add(m[0]); identifiers.push(m[0])
    }
    const isMap = (src) => /(?:^|\/)MAP\.md$/i.test(src)
    const hasCodeRoot = list.some(o => {
      const src = sourceOf(o)
      return /(?:src|lib|bin|app|scripts|tests)\//.test(src)
    })
    // Prior-art disjunct (lib/sdlc-evidence.mjs:262-267): existingPaths.length
    // > 0 satisfies relevance — coverage above already proved those named
    // files were read, so a root-level target (a.mjs) needs no identifier
    // overlap or code-root path. Here: directed targets covered (or, with no
    // directed clause, all named existing files covered).
    const relevant = coverageTargets.length > 0 && missingTargets.length === 0 || identifiers.some(id => blob.includes(id)) || hasCodeRoot
    if (!relevant && list.some(o => !isMap(sourceOf(o)))) return { ok: false, reason: 'no-relevant-match', missingTargets: [] }
    if (!relevant && list.every(o => isMap(sourceOf(o)))) return { ok: false, reason: 'map-only', missingTargets: [] }
    return { ok: true, reason: 'deterministic-covered', missingTargets: [] }
  }

  // System-1 sufficiency + deterministic floor (AC-14 amended): both must
  // pass to flip (`gateOk && ok`). `ok` is the probability conjunction
  // (degraded → false with nulls); usage/routing (windows, dropped tokens,
  // checkpoint) are recorded when the SDK reports them (AC-12/WG-11).
  // Sentence-boundary cap for synthesis routed to the judge.
  // The 0.8B checkpoint (asoba/nehanda-decision-v2) was trained on OpenResearcher
  // web-search QA where context passages median ~700 chars. Long synthesis
  // inputs (~2400-3600 chars) map to the 'insufficient' bucket regardless of
  // content quality (see .issues/0079-explore-sufficiency-synthesis-judge.md).
  // The explore prompt now instructs a single plain-prose paragraph under 750
  // chars framed as a settled factual determination, so in practice the
  // synthesis will be well under this cap. The cap here is a safety net that
  // never cuts mid-word or mid-sentence: it finds the last sentence boundary
  // (period/space) at or before SYNTHESIS_MAX_CHARS and ends cleanly on that
  // boundary (no ellipsis appended — a truncation marker would corrupt the
  // 0.8B judge's in-distribution factual-conclusion framing).
  static SYNTHESIS_MAX_CHARS = 800

  // Sentence-boundary truncation: never cut mid-word or mid-sentence.
  // Finds the last period+space (or double newline) at or before maxChars and
  // ends cleanly on that boundary. If no sentence boundary exists within
  // maxChars, falls back to the last whitespace before maxChars. Trailing
  // whitespace is trimmed so the state ends on a complete sentence boundary
  // with NO ellipsis (the judge rejects truncation markers).
  static _truncateAtSentenceBoundary(text, maxChars) {
    if (text.length <= maxChars) return text
    const slice = text.slice(0, maxChars)
    // Prefer the last sentence boundary (". " or "!\n" or "?\n") within the slice.
    let cut = -1
    const periodSpace = slice.lastIndexOf('. ')
    const periodNewline = slice.lastIndexOf('.\n')
    const exclamNewline = slice.lastIndexOf('!\n')
    const questNewline = slice.lastIndexOf('?\n')
    cut = Math.max(periodSpace, periodNewline, exclamNewline, questNewline)
    if (cut < 0) {
      // No sentence boundary: fall back to the last whitespace before maxChars.
      const lastSpace = slice.lastIndexOf(' ')
      const lastNewline = slice.lastIndexOf('\n')
      cut = Math.max(lastSpace, lastNewline)
    }
    if (cut < 0) {
      // No whitespace at all: hard-cut at maxChars (should not happen for prose).
      return slice
    }
    // cut points at the last boundary char (period or space). Advance past it.
    let end = cut + 1
    if (end < slice.length && slice[end] === ' ') end++
    // End cleanly on the boundary with no ellipsis marker.
    return slice.slice(0, end).replace(/\s+$/, '')
  }

  async _judgeSufficiency(task, evidence, synthesis) {
    // The System-1 judge is a small pointer-head model (asoba/
    // nehanda-decision-v2 fine-tune): it scores the explore agent's factual-
    // conclusion SYNTHESIS verbatim. It is trained on short factual-conclusion
    // narratives, so the judge must receive ONLY the synthesis itself — never
    // the "Task: ..." framing and never the _packJudgeState bullet dump, both of
    // which corrupt the verdict (the model rejects "Task:" prefixes, trailing
    // ellipses, and raw observation scaffolding). When a substantive synthesis
    // is present we hand it to the judge sentence-boundary capped to
    // SYNTHESIS_MAX_CHARS as a safety net (capped cleanly, no ellipsis). When
    // there is no synthesis we fall back to the existing _packJudgeState bullet
    // dump (no regression). The deterministic coverage/relevance floor
    // (_deterministicSufficiency) still gates independently, so the judge
    // verdict is never the sole signal.
    const summary = (typeof synthesis === 'string' ? synthesis : '').trim()
    if (summary && summary.length >= 40) {
      const capped = Controller._truncateAtSentenceBoundary(summary, Controller.SYNTHESIS_MAX_CHARS)
      const state = capped
      const r = await laya.assessEvidence(state, Object.assign({}, this.layaOpts))
      console.log('[LAYA_SUFF]', JSON.stringify({
        degraded: !!r.degraded,
        error: r.error || null,
        sufficient: r.sufficient,
        missing_required: r.missing_required,
        contradiction: r.contradiction,
        further_utility: r.further_utility,
        stateChars: state.length,
        stateWindows: r.usage && r.usage.windows,
        stateTokensDropped: r.usage && r.usage.state_tokens_dropped,
        elapsedMs: r.elapsedMs,
        synthesisOriginalLen: summary.length,
        synthesisCapped: summary.length > Controller.SYNTHESIS_MAX_CHARS
      }))
      if (r.degraded) {
        this.record({ type: 'sufficiency', ok: false, degraded: true, error: r.error || 'Laya sidecar degraded', elapsedMs: r.elapsedMs != null ? r.elapsedMs : null, stateChars: state.length })
        const err = new Error('Laya sufficiency check failed (system error): ' + (r.error || 'sidecar degraded'))
        err.name = 'LayaUnavailableError'
        throw err
      }
      const ok = r.sufficient >= THETA_SUFF && r.missing_required < THETA_CONT && r.contradiction < THETA_CONT
      this.record({ type: 'sufficiency', ok, sufficient: r.sufficient, missing_required: r.missing_required, contradiction: r.contradiction, further_utility: r.further_utility, degraded: false, error: null, elapsedMs: r.elapsedMs != null ? r.elapsedMs : null, stateChars: state.length, stateWindows: r.usage && r.usage.windows != null ? r.usage.windows : null, stateTokensDropped: r.usage && r.usage.state_tokens_dropped != null ? r.usage.state_tokens_dropped : null, checkpoint: r.routing && r.routing.model ? r.routing.model : null, max_len: r.usage && r.usage.windows != null && r.usage.windows <= 1 ? 8192 : null, answers: r.answers || null })
      return { ok, verdict: r }
    }
    const state = this._packJudgeState(task, evidence, null)
    const r = await laya.assessEvidence(state, Object.assign({}, this.layaOpts))
    console.log('[LAYA_SUFF]', JSON.stringify({
      degraded: !!r.degraded,
      error: r.error || null,
      sufficient: r.sufficient,
      missing_required: r.missing_required,
      contradiction: r.contradiction,
      further_utility: r.further_utility,
      stateChars: state.length,
      stateWindows: r.usage && r.usage.windows,
      stateTokensDropped: r.usage && r.usage.state_tokens_dropped,
      elapsedMs: r.elapsedMs
    }))
    if (r.degraded) {
      this.record({ type: 'sufficiency', ok: false, degraded: true, error: r.error || 'Laya sidecar degraded', elapsedMs: r.elapsedMs != null ? r.elapsedMs : null, stateChars: state.length })
      const err = new Error('Laya sufficiency check failed (system error): ' + (r.error || 'sidecar degraded'))
      err.name = 'LayaUnavailableError'
      throw err
    }
    const ok = r.sufficient >= THETA_SUFF && r.missing_required < THETA_CONT && r.contradiction < THETA_CONT
    this.record({ type: 'sufficiency', ok, sufficient: r.sufficient, missing_required: r.missing_required, contradiction: r.contradiction, further_utility: r.further_utility, degraded: false, error: null, elapsedMs: r.elapsedMs != null ? r.elapsedMs : null, stateChars: state.length, stateWindows: r.usage && r.usage.windows != null ? r.usage.windows : null, stateTokensDropped: r.usage && r.usage.state_tokens_dropped != null ? r.usage.state_tokens_dropped : null, checkpoint: r.routing && r.routing.model ? r.routing.model : null, max_len: r.usage && r.usage.windows != null && r.usage.windows <= 1 ? 8192 : null, answers: r.answers || null })
    return { ok, verdict: r }
  }

  // Deterministic grounding gate (prior art:
  // lib/sdlc-evidence.mjs:532-596 validateDiagnosisReport). The RAW
  // collected evidence (never the fitted diagnose excerpt) is the
  // containment basis: a fitted excerpt may omit a line the candidate
  // legitimately carries, and must never invent one it does not.
  _deterministicGrounding(candidate, rawEvidence) {
    return context.deterministicGrounding(candidate, rawEvidence, this.projectRoot)
  }

  // System-1 grounding + deterministic floor (AC-14 amended): both must
  // pass to accept (`gateOk && ok`), mirroring _judgeSufficiency. `ok` is
  // the probability conjunction (degraded → false with nulls); usage/
  // routing ride into the structured record when reported (AC-12/WG-11).
  async _judgeGrounding(task, candidate, rawEvidence) {
    const state = this._packJudgeState(task, rawEvidence, candidate)
    const r = await laya.judgeGrounding(state, Object.assign({}, this.layaOpts))
    if (r.degraded) {
      this.record({ type: 'grounding', ok: false, degraded: true, error: r.error || 'Laya sidecar degraded', elapsedMs: r.elapsedMs != null ? r.elapsedMs : null, stateChars: state.length })
      const err = new Error('Laya grounding check failed (system error): ' + (r.error || 'sidecar degraded'))
      err.name = 'LayaUnavailableError'
      throw err
    }
    const ok = r.supported >= THETA_SUFF && r.unsupported_claim < THETA_CONT && r.contradicts < THETA_CONT
    this.record({ type: 'grounding', ok, supported: r.supported, unsupported_claim: r.unsupported_claim, contradicts: r.contradicts, degraded: false, error: null, elapsedMs: r.elapsedMs != null ? r.elapsedMs : null, stateChars: state.length, stateWindows: r.usage && r.usage.windows != null ? r.usage.windows : null, stateTokensDropped: r.usage && r.usage.state_tokens_dropped != null ? r.usage.state_tokens_dropped : null, checkpoint: r.routing && r.routing.model ? r.routing.model : null, max_len: r.usage && r.usage.windows != null && r.usage.windows <= 1 ? 8192 : null, answers: r.answers || null })
    return { ok, verdict: r }
  }

  // Verbatim raw-evidence lines for the invisible repair prompt (#66):
  // deterministic line selection (no semantic judgment) over the RAW
  // collected evidence so the corrected synthesis can copy identifiers
  // exactly. Whose lines is a mechanical question; faithfulness is decided
  // by _deterministicGrounding on the corrected candidate.
  _repairEvidenceLines(rawEvidence) {
    const lines = []
    const stripLine = (line) => {
      const t = line.trim()
      let i = 0
      while (i < t.length && t[i] >= '0' && t[i] <= '9') i++
      if (i > 0 && i < t.length && (t[i] === '-' || t[i] === ':' || t[i] === '\t')) {
        i++
        while (i < t.length && (t[i] === ' ' || t[i] === '\t')) i++
        return t.slice(i)
      }
      return t
    }
    for (const item of rawEvidence || []) {
      const content = item && item.result && item.result.content
      if (typeof content !== 'string') continue
      let source = (item.args && (item.args.file_path || item.args.path)) || item.tool || 'evidence'
      source = String(source)
      if (this.projectRoot && source.indexOf(String(this.projectRoot)) === 0) {
        source = source.slice(String(this.projectRoot).length).split('/').filter(Boolean).join('/') || source
      }
      for (const rawLine of content.split('\n')) {
        let trimmed = stripLine(rawLine)
        if (!trimmed || trimmed === '---') continue
        if (trimmed.startsWith('Read ') && trimmed.includes(source) && trimmed.endsWith('lines.') && trimmed.includes(':')) continue
        if (this.projectRoot) {
          const root = String(this.projectRoot).split('\\').join('/')
          let at = trimmed.indexOf(root + '/')
          while (at !== -1) {
            trimmed = trimmed.slice(0, at) + trimmed.slice(at + root.length + 1)
            at = trimmed.indexOf(root + '/')
          }
        }
        lines.push('- [' + source + '] ' + trimmed)
        if (lines.length >= 6) return lines
      }
    }
    return lines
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
    // D6 (#66): the actual combined runner output rides alongside the
    // execution record so the model tool message and the TUI receive the
    // real text, not only the digest. The persisted execution object is
    // NOT mutated (its JSON is the stored identity checked by
    // isCurrentTestExecution); callers read .output from the wrapper.
    const executionOut = Object.assign({}, execution, { output: String(output).slice(-4000) })
    this.record({ type: 'test_execution', executionId: execution.id, command: command, classification: execution.classification, exitCode: execution.exitCode })
    if (execution.classification === 'red') {
      this.db.prepare('INSERT INTO red_evidence (conversation_id, command, exit_code, output_digest, source, execution_json) VALUES (?, ?, ?, ?, ?, ?)')
        .run(this.conversationId, command, execution.exitCode, execution.outputDigest, 'v2_harness', JSON.stringify(execution))
      this.record({ type: 'red', executionId: execution.id, command: command })
    }
    return executionOut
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
    } else if (edit.tool === 'NotebookEdit') {
      const nbRes = editNotebook(resolved, args)
      if (nbRes.is_error) throw new Error(nbRes.content)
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

  // Next consecutive local issue number, scanned from .issues/ artifact
  // filenames (#66 Step 6 fallback, cf. lib/issues.mjs:getNextIssueNumber).
  _nextLocalIssueNumber() {
    const dir = resolveWithinWorkspace(path.join(this.projectRoot, '.issues'), this.projectRoot)
    fs.mkdirSync(dir, { recursive: true })
    let max = 0
    for (const name of fs.readdirSync(dir)) {
      let n = 0
      while (n < name.length && name[n] >= '0' && name[n] <= '9') n++
      if (n > 0) { const num = Number(name.slice(0, n)); if (num > max) max = num }
    }
    return max + 1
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

  // Display the created issue text to the operator (UX Step 6, #66): title,
  // observed/expected, acceptance criteria, and where it lives (URL and/or
  // artifact path). The structured record stays authoritative (WG-11); this
  // is the human-readable rendering of it.
  _announceIssue(record, where) {
    if (!this.onMessage) return
    const lines = ['Issue #' + (where.number !== undefined ? where.number : where.issueNumber) + ': ' + record.title, '', 'Observed: ' + record.observed, 'Expected: ' + record.expected, '', 'Acceptance Criteria:']
    for (const item of record.acceptance || []) lines.push('- ' + item)
    if (where.url) lines.push('', 'GitHub: ' + where.url)
    if (where.artifactPath) lines.push('Artifact: ' + where.artifactPath)
    this.onMessage(lines.join('\n'))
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
      this._announceIssue(record, Object.assign({}, issue, artifact))
      return issue
    }
    if (!(await this.askOperator('Publish GitHub issue ' + JSON.stringify(record.title) + ' with the recorded observed and expected behavior?'))) {
      throw new Error('Issue publication was not approved.')
    }
    const marker = 'attempt-' + crypto.randomUUID()
    this.record({ type: 'side_effect_attempt', kind: 'issue_create', marker: marker, issue: record })
    let published
    try {
      published = await github.createIssue({ runner: input.runner, title: record.title, body: this.issueBody(record, marker), marker: marker, repo: record.repo })
    } catch (error) {
      // UX-6.2: a verification-identity failure (published but reread does
      // not verify) is NOT a transport failure — surface it with zero
      // verified issue records rather than falling back locally.
      const errorText = String((error && error.message) || error || '')
      if (errorText.includes('title mismatch') || errorText.includes('does not contain the attempt marker') || errorText.includes('Issue identity mismatch')) throw error
      // Step 6 fallback (#66): GitHub unreachable/unavailable (gh missing,
      // unauthenticated) must not strand the run — record a verified LOCAL
      // issue artifact and proceed. Before any fallback, reconcile via the
      // attempt marker: an ambiguous failure (published but unverifiable)
      // adopts the issue the publication created, never duplicating
      // (reconcileIssueAttempt, which itself records the verified issue).
      let reconciled = null
      try { reconciled = this.db ? await this.reconcileIssueAttempt(input.runner) : null } catch (reconError) {
        // Marker search unreachable == GitHub unreachable -> local fallback.
        // A reconcile *mismatch* (title differs) is a real conflict: surface it.
        if (String(reconError.message || '').includes('title mismatch')) throw reconError
        reconciled = null
      }
      if (reconciled && reconciled.number != null) {
        const artifactRow = latestEvent(this.db, this.conversationId, 'issue')
        this._announceIssue(record, Object.assign({}, reconciled, artifactRow ? { artifactPath: artifactRow.artifactPath } : {}))
        return reconciled
      }
      const localNumber = this._nextLocalIssueNumber()
      const artifact = this.writeIssueArtifact({ number: localNumber }, record)
      this.record({ type: 'side_effect_outcome', kind: 'issue_create_local', marker: marker, issueNumber: localNumber, localOnly: true })
      this.record(Object.assign({ type: 'issue', number: localNumber, repo: record.repo, verified: true, existing: false, localOnly: true }, artifact))
      this._announceIssue(record, Object.assign({ number: localNumber }, artifact))
      return { number: localNumber, localOnly: true, artifactPath: artifact.artifactPath }
    }
    this.record({ type: 'side_effect_outcome', kind: 'issue_create', marker: marker, issueNumber: published.issueNumber })
    const artifact = this.writeIssueArtifact({ number: published.issueNumber }, record)
    this.record(Object.assign({ type: 'issue', number: published.issueNumber, repo: record.repo, verified: true, existing: false }, artifact))
    this._announceIssue(record, Object.assign({}, published, artifact))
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
    this._announceIssue(pending.issue, Object.assign({}, found, artifact))
    return found
  }

  record(entry) {
    this.records.push(entry)
    if (this.db) {
      this.db.prepare('INSERT INTO events (conversation_id, session_id, event_type, detail) VALUES (?, ?, ?, ?)').run(this.conversationId, this.sessionId == null ? null : this.sessionId, 'v2_' + entry.type, JSON.stringify(entry))
      // #66 (AC-7): workflow records for the explore-convergence contract —
      // rowid order = record() call order; a write failure throws (no silent catch).
      this.db.prepare('INSERT INTO records (conversation_id, type, phase, detail, created_at) VALUES (?, ?, ?, ?, ?)').run(this.conversationId, entry.type, this.phase, JSON.stringify(entry), new Date().toISOString())
    }
  }

  async buildDiagnoseMessages(task, evidence, recall) {
    // Byte budget stays deliberately conservative: evidence is often CJK-heavy,
    // and a byte can undercount tokens for that content. Reserve half the
    // remaining window for synthesis so the diagnose call cannot overflow.
    const inputByteBudget = Math.floor((this.contextTokens - this.outputTokens - 2048) / 2)
    if (inputByteBudget < 1024) throw new Error('Model context leaves no room for diagnosis evidence.')
    try {
      const full = context.assembleDiagnoseRequest({ task, evidence, recall, inputByteBudget })
      this.diagnosePackagedEvidence = evidence
      this.record({ type: 'diagnose_packaged', evidence: evidence })
      return full
    } catch (error) {
      if (!error.message.includes('context budget')) throw error
    }

    // Prior recall is optional. If the evidence alone still exceeds the
    // budget, fit it DETERMINISTICALLY (verbatim task-relevant excerpts, see
    // context.fitDiagnoseEvidence) and proceed straight to diagnosis. The old
    // model-mediated fragment review stranded successful explorations here:
    // a fragment review hitting finish_reason=length threw and no synthesis
    // was ever produced (#66 live failure). Fitting makes zero model calls.
    try {
      const evidenceOnly = context.assembleDiagnoseRequest({ task, evidence, inputByteBudget })
      this.diagnosePackagedEvidence = evidence
      this.record({ type: 'diagnose_packaged', evidence: evidence })
      return evidenceOnly
    } catch (error) {
      if (!error.message.includes('context budget')) throw error
    }

    if (this.cancelRequested) {
      const error = new Error('Cancelled')
      error.name = 'AbortError'
      throw error
    }
    const fitted = context.fitDiagnoseEvidence(task, evidence, inputByteBudget)
    if (this.onMessage) this.onMessage('Diagnosis: the collected evidence is larger than this model can take in one pass, so I excerpted the parts relevant to your task to fit it. The full evidence saved and the diagnosis continues with the excerpts.')
    this.diagnosePackagedEvidence = fitted
    this.record({ type: 'diagnose_packaged', evidence: fitted })
    return context.assembleDiagnoseRequest({ task, evidence: fitted, inputByteBudget })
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
    const hasNb = this.tools.some(t => t.name === 'NotebookRead')
    const readTools = this.tools.filter(tool => toolAdmissionForPhase(phase, { notebook: hasNb }).includes(tool.name))
    const edits = [
      action('Write', 'Write a file within the authorized phase paths', { path: string, content: string }, args => this.applyEdit({ tool: 'Write', args })),
      action('Edit', 'Replace exact text within an authorized file', { path: string, old_string: string, new_string: string }, args => this.applyEdit({ tool: 'Edit', args })),
      action('NotebookEdit', 'Insert, replace, delete, or move a cell in a Jupyter notebook', { path: string, operation: string, cell_id: string, index: { type: 'integer' }, cell_type: string, new_source: string }, args => this.applyEdit({ tool: 'NotebookEdit', args })),
    ]
    const notebookExec = action('NotebookExecute', 'Execute a notebook cell, code snippet, or verify_clean run in a session kernel', { path: string, mode: string, cell_id: string, index: { type: 'integer' }, code: string, timeout_ms: { type: 'integer' } }, async (args) => {
      const resolvedPath = args.path ? resolveWithinWorkspace(args.path, this.projectRoot) : undefined
      return executeNotebook(Object.assign({}, args, { path: resolvedPath, session_id: this.conversationId }))
    })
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
      tools = [...readTools, ...edits, notebookExec, action('RunTests', 'Execute the behavioral test command and capture actual RED', { command: string }, async ({ command }) => {
        if (!testEvidence.prepareTestEvidenceCommand(command).runner) throw new Error('Test command denied: not a supported behavioral test runner (use node --test or pytest).')
        const result = await this.executeTestCommand(command)
        stop = result.classification === 'red'
        // D6 (#66): actual runner output (tail-capped consistently) reaches
        // both the model tool message and the TUI onMessage display.
        return { classification: result.classification, output: result.output }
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
      tools = [...readTools, ...edits, notebookExec, action('FinishImplementation', 'Record the production changes for verification', {}, () => {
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
        onToolStart: this.onToolStart ? (name, args) => this.onToolStart(name, args) : undefined,
        onToolResult: this.onToolResult ? (name, result) => this.onToolResult(name, result) : undefined,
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
        { role: 'assistant', content: (outcome.response && outcome.response.content) || (outcome.response && outcome.response.reasoning) || '' },
        { role: 'user', content: 'You must complete this phase by calling the required tool (' + tools.map(t => t.name).join(', ') + '). Do not reply in prose only; emit the tool call now.' },
      )
    }
    if (outcome.cancelled) return false
    if (!stop) {
      if (this.onMessage) this.onMessage((outcome.response && outcome.response.content) || (outcome.response && outcome.response.reasoning) || ('No qualifying result for ' + phase + '.'))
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
    // explore() already ran the deterministic sufficiency gate and stayed
    // in explore on fail; never synthesize from an uncovered evidence set.
    if (this.phase === 'explore') return null
    let recall = []
    if (this.db) {
      const retrieved = await jev.retrieveEvidence(this.db, task, { sessionId: this.sessionId, conversationId: this.conversationId, layaOpts: { timeoutMs: Number(process.env.LAYA_TIMEOUT_MS) || 3000 } })
      recall = retrieved.evidence
      this.record({ type: 'memory_retrieval', evidence: recall, stoppedReason: retrieved.stoppedReason })
    }
    const diagMessages = await this.buildDiagnoseMessages(task, evidence, recall)
    // Grounding containment basis is the RAW collected evidence (AC-14
    // corrected): the fitted diagnose excerpt is what the model saw, not
    // what the evidence establishes.
    const rawEvidence = evidence
    let diagResp = null
    let candidateAnswer = null
    let judged = false
    let repairUsed = false
    // Bounded synthesis with floor+System-1 grounding (AC-14 amended): a
    // candidate failing the deterministic floor OR System-1 grounding gets
    // ONE invisible repair resend quoting raw-evidence lines back — the
    // operator never sees the draft, the verdict, or the retry. Degenerate
    // misses (length / filler-only) resend the same messages once. Break
    // only on an extractable answer floor+System-1 both accept.
    for (let attempt = 0; attempt < 2; attempt++) {
      // D4 (#66): the diagnose inference wait is visible on the existing
      // tool-callback surface as an Analyzing-class spinner (tool name
      // 'Diagnose', verb-mapped in lib/ui.mjs). Start-only: there is no
      // tool execution to card, and a result fire would paint the draft
      // synthesis as a card (E-3 invisibility). No draft/verdict text is
      // emitted on either surface.
      if (this.onToolStart) await this.onToolStart('Diagnose', { task: task })
      const diag = await loop.runAgentLoop({ task: 'Diagnose', permittedTools: [], provider: this.provider, initialMessages: diagMessages, maxIterations: 1, temperature: this.temperature, isCancelled: () => this.cancelRequested })
      diagResp = diag.response
      if (diag.cancelled || this.cancelRequested) return null
      this.record({ type: 'inference', content: diagResp ? (diagResp.content || null) : null, temperature: this.temperature, toolCalls: diagResp ? (diagResp.toolCalls || []).length : 0 })
      candidateAnswer = context.extractDiagnosisAnswer(diagResp && diagResp.content)
      if (diagResp && diagResp.completion !== 'length' && candidateAnswer) {
        const verdict = await this._judgeGrounding(task, candidateAnswer, rawEvidence)
        judged = verdict.ok
        if (verdict.ok) break
        if (repairUsed) break
        repairUsed = true
        const lines = this._repairEvidenceLines(rawEvidence)
        const correction = 'Your previous answer was not faithful to the evidence. Please correct it: answer only from the evidence below, copying names, paths, versions and commands exactly as stated, and do not paraphrase.\n' + lines.join('\n')
        diagMessages.push({ role: 'user', content: correction })
        continue
      }
      // Retry once on ANY degenerate miss (length-truncated or filler-only):
      // the same fitted evidence resend; only the degenerate sampling varies.
      if (attempt === 0) continue
      break
    }
    // Models of this family sometimes wrap the answer in phase-style filler.
    // Only an extracted answer floor+System-1 both accepted may be shown or
    // recorded as a completed diagnosis; anything else records a null
    // (struct verdict events carry both judgments) and silently returns to
    // explore with the evidence retained — no draft, no blocker wording
    // reaches the operator.
    let answer = diagResp && diagResp.completion !== 'length' && judged ? candidateAnswer : null
    if (!answer) {
      this.record({ type: 'diagnosis', content: null, reasoning: diagResp ? (diagResp.reasoning || null) : null, completion: null })
      if (this.phase === 'diagnose') this.setPhase('explore')
      return diagResp
    }
    this.messages.push(answer)
    if (this.onMessage) this.onMessage(answer)
    this.record({ type: 'diagnosis', content: answer, reasoning: diagResp.reasoning || null, completion: diagResp.completion })
    return diagResp
  }

  async explore(task, saved) {
    let priorRecall = []
    if (this.db) {
      const project = this.db.prepare('SELECT project_dir FROM conversations WHERE id = ?').get(this.conversationId)
      const recalled = await jev.retrieveEvidence(this.db, task, { layaOpts: { timeoutMs: Number(process.env.LAYA_TIMEOUT_MS) || 3000 } })
      const belongsToProject = this.db.prepare('SELECT 1 FROM memories m JOIN conversations c ON c.id = m.conversation_id WHERE m.id = ? AND c.project_dir = ?')
      priorRecall = recalled.evidence.filter(item => belongsToProject.get(item.id, project.project_dir))
      this.record({ type: 'memory_retrieval', evidence: priorRecall, stoppedReason: recalled.stoppedReason })
    }
    const hasNb = this.tools.some(t => t.name === 'NotebookRead')
    const basePermitted = this.tools.filter((t) => toolAdmissionForPhase('explore', { notebook: hasNb }).includes(t.name))
    // AC-16 (#66 amendment 2026-12-11): duplicate Reads are served by their
    // existing owner lib/tools.mjs:toolRead (version-keyed cache serving the
    // actual content), active in v2 because v2ManagesMemory bypasses ingest
    // only. No controller-level wrapper: the owner already keys by absolute
    // path + offset:limit range + file version and invalidates on change.
    const permitted = basePermitted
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
          layaOpts: { timeoutMs: Number(process.env.LAYA_TIMEOUT_MS) || 3000 },
        })
      }
    }
    const seedObservations = saved.filter(observation => observation.result && !observation.result.is_error)
    const read = permitted.find(tool => tool.name === 'Read')
    if (this.db && read) {
      for (const relative of ['docs/MAP.md']) {
        const file = path.join(this.projectRoot, relative)
        if (!fs.existsSync(file) || seedObservations.some(observation => observation.args.file_path === file)) continue
        const args = { file_path: file, limit: 0 }
        const result = await read.execute(args)
        const observation = { tool: 'Read', args, result }
        seedObservations.push(observation)
        await observe(observation)
      }
    }
    // #66 (EXPLORE-07, Flow Steps 4+5): gathering continues until System-1
    // passes or a round makes no progress. A prose conclusion with an
    // insufficient set re-enters the loop with the collected evidence
    // retained (prior rounds become seeds); the judge's probabilities stay
    // in structured records only — nothing narrated to the operator
    // (invisibility rule). Termination is progress-based, not a call count:
    // a round that adds no new successful observation after the first
    // re-entry, or a degraded judge (no verdict was possible), ends the
    // turn with a thrown ExploreBlocked — phase stays explore, evidence
    // already recorded/ingested, recoverable via resume; the bin catch
    // renders it with a /retry hint. Never a silent death. EXPLORE-06/12
    // pin both blocker paths; EXPLORE-15 pins many productive reads.
    let evidence = [...seedObservations]
    let roundSeeds = [...seedObservations]
    const distinctKey = (o) => {
      const a = (o && o.args) || {}
      const src = a.file_path || a.path || a.pattern || (o && o.tool) || ''
      const pat = a.pattern ? '|' + String(a.pattern) : ''
      const content = o && o.result ? String(o.result.content || '') : ''
      return String(o && o.tool || '') + '|' + String(src) + pat + '|' + (a.offset || 0) + ':' + (a.limit || 0) + '|' + content.slice(0, 200) + '|' + content.length
    }
    const knownDistinct = new Set()
    for (const o of seedObservations) if (o.result && !o.result.is_error) knownDistinct.add(distinctKey(o))
    let priorDistinct = knownDistinct.size
    let priorSuccessful = seedObservations.filter(o => o.result && !o.result.is_error).length
    let feedback = null
    let firstReentry = true
    let exploreResp = null
    // One thrower for both explore terminations (degraded judge, second
    // no-progress round): same ExploreBlocked shape loop.mjs raises for
    // repeated tool failures. Callers (bin catch) render err.message with
    // a /retry hint; phase never flipped, evidence retained in Jev.
    const exploreBlocked = (reason) => {
      const blocked = new Error('Explore blocked: ' + reason + '. The task and collected evidence remain available for retry.')
      blocked.name = 'ExploreBlocked'
      return blocked
    }
    for (;;) {
      const explore = await loop.runAgentLoop({
        task, instructions: this.instructions, cwd: this.cwd, projectRoot: this.projectRoot,
        recall: priorRecall, seedObservations: roundSeeds,
        extraMessages: feedback ? [feedback] : undefined,
        inputByteBudget: this.contextTokens - this.outputTokens - 2048,
        maxIterations: this.exploreMaxIterations,
        requireObservation: true, permittedTools: permitted, provider: this.provider, temperature: this.temperature,
        hasPriorObservations: roundSeeds.some(observation => observation.result && !observation.result.is_error),
        isCancelled: () => this.cancelRequested, onObservation: observe,
        // D3 (#66): explore tools are wrapped (bin/harness execute fires
        // io.onToolStart/onToolResult itself), so forwarding the same
        // handlers through the loop double-painted every spinner/card.
        // Exactly one fire per execution comes from the wrapped execute;
        // work-phase tools keep their loop-only forwarding (runWorkPhase).
      })
      if (explore.cancelled) return null
      exploreResp = explore.response
      evidence = explore.observations.map((o) => ({ tool: o.tool, args: o.args, result: o.result }))
      let successful = 0
      for (const observation of explore.observations) if (observation.result && !observation.result.is_error) successful++
      this.record({ type: 'explore_complete', observations: explore.observations.length, successful: successful })
      if (exploreResp && exploreResp.completion === 'length') {
        const hasEvidence = explore.observations.length > 0
        const hasToolCalls = exploreResp.toolCalls && exploreResp.toolCalls.length > 0
        if (!hasEvidence || hasToolCalls) {
          throw new Error('Explore response exceeded the model output limit. The evidence remains available.')
        }
        this.record({ type: 'explore_summary_truncated', observations: explore.observations.length })
      }
      this.record({ type: 'inference', content: exploreResp ? (exploreResp.content || null) : null, toolCalls: exploreResp ? (exploreResp.toolCalls || []).length : 0 })
      // Exploration gate (#66, AC-14 amended): the deterministic floor
      // (coverage + relevance over the FULL collected set: saved + seeds +
      // this round) AND System-1 sufficiency must both pass before the flip
      // to diagnose. Floor-pass with System-1 fail/degraded falls through
      // to the AC-15 continuation/blocker path below with verdicts recorded.
      const sufficiency = await this._judgeSufficiency(task, evidence, exploreResp ? (exploreResp.content || '') : '')
      if (sufficiency.ok) {
        this.setPhase('diagnose')
        this.record({ type: 'phase', phase: 'diagnose' })
        return evidence
      }
      // AC-15: progress = distinct new successful observations this round
      // (served duplicates do not count). Continue while progress was made
      // or on the first re-entry; otherwise end the turn with a recoverable
      // blocker (never silent death — the operator must see an outcome).
      let distinctNow = knownDistinct.size
      for (const o of evidence) if (o.result && !o.result.is_error) knownDistinct.add(distinctKey(o))
      distinctNow = knownDistinct.size
      const madeProgress = distinctNow > priorDistinct
      if (!madeProgress && !firstReentry) throw exploreBlocked('no new distinct evidence after continued targeted retrieval')
      priorDistinct = distinctNow
      priorSuccessful = successful
      firstReentry = false
      feedback = { role: 'user', content: 'Exploration incomplete: insufficient evidence. Continue targeted retrieval using Read, Grep, or Glob before declaring exploration complete.' }
      roundSeeds = evidence
    }
  }

  validateBatchSpec(raw, options = {}) {
    return validateBatchSpecImpl(raw, { cwd: this.cwd, ...options })
  }

  findConfirmedPlans() {
    if (!this.db) return []
    const rows = this.db.prepare(`
      SELECT c.id AS conversationId, c.phase, c.project_dir AS projectDir, c.last_active AS lastActive, e.detail
      FROM conversations c
      JOIN events e ON e.conversation_id = c.id AND e.event_type = 'plan_approval'
      WHERE c.phase != 'done'
        AND (c.id = ? OR c.project_dir IN (?, ?))
      ORDER BY CASE WHEN c.id = ? THEN 0 ELSE 1 END, c.last_active DESC, e.id DESC
    `).all(this.conversationId, this.projectRoot, this.cwd, this.conversationId)

    const seen = new Set()
    const results = []
    for (const row of rows) {
      if (seen.has(row.conversationId)) continue
      let approval
      try { approval = JSON.parse(row.detail) } catch { continue }
      if (!approval || approval.approved !== true || !approval.planHash) continue
      const planRow = this.db.prepare(`
        SELECT detail FROM events
        WHERE conversation_id = ? AND event_type = 'plan'
        ORDER BY id DESC LIMIT 1
      `).get(row.conversationId)
      if (!planRow) continue
      let plan
      try { plan = JSON.parse(planRow.detail) } catch { continue }
      if (!plan || plan.planHash !== approval.planHash) continue
      seen.add(row.conversationId)
      results.push({
        conversationId: row.conversationId,
        phase: row.phase,
        active: row.conversationId === this.conversationId,
        planHash: plan.planHash,
        title: plan.title || 'Untitled plan',
        files: Array.isArray(plan.files) ? plan.files : [],
        functions: Array.isArray(plan.functions) ? plan.functions : [],
        scenarios: Array.isArray(plan.scenarios) ? plan.scenarios : [],
        testMapping: Array.isArray(plan.testMapping) ? plan.testMapping : [],
      })
    }
    return results
  }

  startBatchCampaign(specOrRaw, options = {}) {
    if (!this.db) throw new Error('Database required to start a batch campaign')
    const spec = typeof specOrRaw === 'string'
      ? this.validateBatchSpec(specOrRaw, options)
      : this.validateBatchSpec(specOrRaw, options)

    const blockedEarlyPhases = new Set(['explore', 'diagnose', 'create_issue', 'create_tests'])
    if (blockedEarlyPhases.has(this.phase) && !options.external) {
      const hasApproval = this.findConfirmedPlans().some(p => p.active)
      if (!hasApproval) {
        throw new Error(`Batch mode requires an approved plan. Finish create_tests (RED) and planning approval before leaving ${this.phase}.`)
      }
    }

    const id = 'batch-' + crypto.randomUUID().slice(0, 8)
    const pinnedProvider = spec.pin?.provider || this.provider?.name || null
    const pinnedModel = spec.pin?.model || this.provider?.model || null

    this.db.prepare(
      "INSERT OR IGNORE INTO conversations (id, project_dir, phase) VALUES (?, ?, ?)"
    ).run(this.conversationId, this.projectRoot, this.phase)

    this.db.prepare(`
      INSERT INTO batch_campaigns (
        id, conversation_id, project_dir, title, mode, issue_ref,
        pinned_provider, pinned_model, allowed_paths_json, spec_json, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running')
    `).run(
      id,
      this.conversationId,
      this.projectRoot,
      spec.title,
      spec.mode,
      spec.issue || null,
      pinnedProvider,
      pinnedModel,
      JSON.stringify(spec.allowed_paths),
      JSON.stringify(spec)
    )

    const insertTask = this.db.prepare(`
      INSERT INTO batch_tasks (
        id, campaign_id, ordinal, action, tools_json, pass_cmd,
        negative_control_cmd, depends_on_json, gate, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'todo')
    `)
    spec.tasks.forEach((t, idx) => {
      insertTask.run(
        t.id,
        id,
        idx,
        t.action,
        JSON.stringify(t.tools),
        t.pass_cmd,
        t.negative_control_cmd || null,
        JSON.stringify(t.depends_on || []),
        t.gate ? 1 : 0
      )
    })

    return { id, title: spec.title, mode: spec.mode, status: 'running', tasks: spec.tasks }
  }

  async runBatchStep(campaignId) {
    if (!this.db) throw new Error('Database required for batch execution')
    const campaign = this.db.prepare('SELECT * FROM batch_campaigns WHERE id = ?').get(campaignId)
    if (!campaign) throw new Error('Unknown batch campaign: ' + campaignId)
    if (campaign.status === 'blocked') return { status: 'blocked', campaignId }
    if (campaign.status === 'completed') return { status: 'completed', campaignId }

    const tasks = this.db.prepare('SELECT * FROM batch_tasks WHERE campaign_id = ? ORDER BY ordinal ASC').all(campaignId)
    const doneIds = new Set(tasks.filter(t => t.status === 'done').map(t => t.id))

    const nextTask = tasks.find(t => {
      if (t.status !== 'todo' && t.status !== 'gate') return false
      const deps = JSON.parse(t.depends_on_json || '[]')
      return deps.every(d => doneIds.has(d))
    })

    if (!nextTask) {
      this.db.prepare("UPDATE batch_campaigns SET status = 'completed', updated_at = datetime('now') WHERE id = ?").run(campaignId)
      if (campaign.mode === 'governed' && this.phase === 'implement') {
        this.setPhase('verify')
      }
      return { status: 'completed', campaignId }
    }

    if (nextTask.gate === 1) {
      const approved = await this.askOperator(`⛔GATE before task ${nextTask.id}: ${nextTask.action}. Proceed? [y/N]`)
      if (!approved) {
        this.db.prepare("UPDATE batch_tasks SET status = 'gate', updated_at = datetime('now') WHERE campaign_id = ? AND id = ?").run(campaignId, nextTask.id)
        this.db.prepare("UPDATE batch_campaigns SET status = 'gate', updated_at = datetime('now') WHERE id = ?").run(campaignId)
        return { taskId: nextTask.id, status: 'gate' }
      }
    }

    const campaignDir = path.join(os.tmpdir(), 'nehanda-batch-' + campaignId)
    fs.mkdirSync(campaignDir, { recursive: true })
    const proofPath = path.join(campaignDir, `${nextTask.id}-proof.log`)

    const response = await this.provider.complete({
      messages: [
        { role: 'system', content: `Execute ONLY Task ${nextTask.id}. Do not bundle other tasks.` },
        { role: 'user', content: JSON.stringify({ id: nextTask.id, action: nextTask.action, allowed_paths: JSON.parse(campaign.allowed_paths_json), proof_path: proofPath }) },
      ],
      tools: [],
      temperature: this.temperature,
    })

    fs.writeFileSync(proofPath, String(response?.content || `Executed ${nextTask.id}\n`), 'utf8')

    // Post-turn deterministic verifier (outside model loop)
    const passRes = childProcess.spawnSync('sh', ['-c', nextTask.pass_cmd], { cwd: this.cwd, encoding: 'utf8' })
    let negFailed = false
    let negOutput = ''
    if (passRes.status === 0 && nextTask.negative_control_cmd) {
      const negRes = childProcess.spawnSync('sh', ['-c', nextTask.negative_control_cmd], { cwd: this.cwd, encoding: 'utf8' })
      if (negRes.status !== 0) {
        negFailed = true
        negOutput = (negRes.stdout || '') + (negRes.stderr || '')
      }
    }

    if (passRes.status !== 0 || negFailed || !fs.existsSync(proofPath)) {
      const errorPath = path.join(campaignDir, `${nextTask.id}-error.log`)
      const errText = negFailed
        ? `Negative control failed:\n${negOutput}`
        : `pass_cmd exited ${passRes.status}:\n${passRes.stdout || ''}${passRes.stderr || ''}`
      fs.writeFileSync(errorPath, errText, 'utf8')
      this.db.prepare("UPDATE batch_tasks SET status = 'blocked', error_path = ?, updated_at = datetime('now') WHERE campaign_id = ? AND id = ?").run(errorPath, campaignId, nextTask.id)
      this.db.prepare("UPDATE batch_campaigns SET status = 'blocked', updated_at = datetime('now') WHERE id = ?").run(campaignId)
      const fixId = `${nextTask.id}-fix`
      const existsFix = this.db.prepare('SELECT 1 FROM batch_tasks WHERE campaign_id = ? AND id = ?').get(campaignId, fixId)
      if (!existsFix) {
        this.db.prepare(`
          INSERT INTO batch_tasks (id, campaign_id, ordinal, action, tools_json, pass_cmd, depends_on_json, gate, status)
          VALUES (?, ?, ?, ?, ?, ?, '[]', 1, 'todo')
        `).run(fixId, campaignId, nextTask.ordinal, `Fix blocked task ${nextTask.id}`, nextTask.tools_json, nextTask.pass_cmd)
      }
      return { taskId: nextTask.id, status: 'blocked', errorPath }
    }

    this.db.prepare("UPDATE batch_tasks SET status = 'done', proof_path = ?, updated_at = datetime('now') WHERE campaign_id = ? AND id = ?").run(proofPath, campaignId, nextTask.id)
    const remaining = this.db.prepare("SELECT COUNT(*) AS n FROM batch_tasks WHERE campaign_id = ? AND status != 'done'").get(campaignId).n
    if (remaining === 0) {
      this.db.prepare("UPDATE batch_campaigns SET status = 'completed', updated_at = datetime('now') WHERE id = ?").run(campaignId)
      if (campaign.mode === 'governed' && this.phase === 'implement') {
        this.setPhase('verify')
      }
    } else {
      this.db.prepare("UPDATE batch_campaigns SET status = 'running', updated_at = datetime('now') WHERE id = ?").run(campaignId)
    }

    return { taskId: nextTask.id, status: 'done', proofPath }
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
    const sufficiency = latestEvent(db, conversationId, 'sufficiency')
    if (!sufficiency || sufficiency.ok !== true) return 'System-1 (Laya) exploration sufficiency'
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
