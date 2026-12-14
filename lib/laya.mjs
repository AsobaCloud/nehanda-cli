import { layaRequest, LAYA_DEFAULT_TIMEOUT_MS, ensureLayaReady } from './laya_sidecar.mjs'

/** Max characters of state passed to Laya (~300 tokens). */
export const LAYA_STATE_CHAR_BUDGET = 1200

export const TASK_STATUS_CRITERIA = {
  investigating: 'reading code, searching, diagnosing, exploring',
  modifying_code: 'editing, writing, applying patches, implementing',
  awaiting_user: 'needs user input, clarification, or approval',
  verifying: 'running tests, checking builds, validating behavior',
  blocked: 'stuck on errors, failures, missing deps, permission denied',
  idle: 'greeting, done, no active engineering task',
}

export const TYPE_QUESTIONS = {
  episodic: {
    type: 'noul',
    instructions: 'Is this a concrete interaction event or turn-specific observation?',
    criteria: { true: 'specific interaction event, turn, or observation from this session', false: 'general lasting knowledge, a standing fact, or a preference rather than a session event' },
    labels: { true: 'event', false: 'knowledge' },
  },
  semantic: {
    type: 'noul',
    instructions: 'Does this encode lasting factual knowledge about the codebase or domain?',
    criteria: { true: 'lasting factual knowledge about the codebase or domain that stays true beyond this session', false: 'session-specific event, preference, or how-to instruction rather than durable factual knowledge' },
    labels: { true: 'fact', false: 'event' },
  },
  procedural: {
    type: 'noul',
    instructions: 'Does this describe how to do something (steps, commands, workflows)?',
    criteria: { true: 'describes how to do something: steps, commands, or a workflow', false: 'does not describe steps, commands, or a workflow' },
    labels: { true: 'procedure', false: 'statement' },
  },
  preference: {
    type: 'noul',
    instructions: 'Does this capture a user preference or standing instruction?',
    criteria: { true: 'captures a user preference or standing instruction', false: 'does not capture a user preference or standing instruction' },
    labels: { true: 'preference', false: 'observation' },
  },
}

export const RELATION_QUESTIONS = {
  semantic_related: {
    type: 'noul',
    instructions: 'Are these two memories semantically related?',
    criteria: { true: 'the two memories are about the same topic or meaningfully related in content', false: 'the two memories are about unrelated topics' },
    labels: { true: 'related', false: 'unrelated' },
  },
  causal_influence: {
    type: 'noul',
    instructions: 'Does the first memory causally influence or explain the second?',
    criteria: { true: 'the first memory causally influences or explains the second', false: 'the first memory neither influences nor explains the second' },
    labels: { true: 'causes', false: 'independent' },
  },
  same_episode: {
    type: 'noul',
    instructions: 'Do these memories belong to the same task episode?',
    criteria: { true: 'both memories belong to the same task episode', false: 'the memories belong to different task episodes' },
    labels: { true: 'same-episode', false: 'separate' },
  },
  entity_equivalent: {
    type: 'noul',
    instructions: 'Do these memories refer to the same entity (file, symbol, service)?',
    criteria: { true: 'both memories refer to the same entity such as a file, symbol, or service', false: 'the memories refer to different entities' },
    labels: { true: 'same-entity', false: 'different-entity' },
  },
}

export const ROUTE_QUESTIONS = {
  need_semantic: {
    type: 'noul',
    instructions: 'Should semantic relations be searched for this query?',
    criteria: { true: 'the query needs semantic relations searched', false: 'the query does not need semantic relations searched' },
    labels: { true: 'need-semantic', false: 'no-semantic' },
  },
  need_temporal: {
    type: 'noul',
    instructions: 'Should temporal relations be searched for this query?',
    criteria: { true: 'the query needs temporal relations searched', false: 'the query does not need temporal relations searched' },
    labels: { true: 'need-temporal', false: 'no-temporal' },
  },
  need_causal: {
    type: 'noul',
    instructions: 'Should causal relations be searched for this query?',
    criteria: { true: 'the query needs causal relations searched', false: 'the query does not need causal relations searched' },
    labels: { true: 'need-causal', false: 'no-causal' },
  },
  need_entity: {
    type: 'noul',
    instructions: 'Should entity relations be searched for this query?',
    criteria: { true: 'the query names entities whose relations should be searched', false: 'the query does not need entity relations searched' },
    labels: { true: 'need-entity', false: 'no-entity' },
  },
  multi_hop: {
    type: 'noul',
    instructions: 'Does answering require multi-hop graph traversal?',
    criteria: { true: 'answering requires traversing more than one graph hop', false: 'answering needs at most one hop or no traversal' },
    labels: { true: 'multi-hop', false: 'direct' },
  },
  recency_important: {
    type: 'noul',
    instructions: 'Is recent information especially important?',
    criteria: { true: 'recent information is especially important for this query', false: 'recency is not especially important for this query' },
    labels: { true: 'recent', false: 'any-age' },
  },
}

export const EVIDENCE_QUESTIONS = {
  sufficient: {
    type: 'noul',
    instructions: 'Is the current evidence set sufficient to answer?',
    criteria: { true: 'the evidence set contains everything needed to answer the task', false: 'required evidence is still missing to answer the task' },
    labels: { true: 'sufficient', false: 'insufficient' },
  },
  further_utility: {
    type: 'noul',
    instructions: 'Would further retrieval likely improve the answer?',
    criteria: { true: 'further retrieval would likely improve the answer', false: 'the evidence is complete enough that further retrieval would not improve the answer' },
    labels: { true: 'useful', false: 'not-useful' },
  },
  missing_required: {
    type: 'noul',
    instructions: 'Is required evidence still missing?',
    criteria: { true: 'evidence required to answer the task is still missing', false: 'no required evidence is missing' },
    labels: { true: 'missing', false: 'complete' },
  },
  contradiction: {
    type: 'noul',
    instructions: 'Is there an unresolved contradiction in the evidence?',
    criteria: { true: 'the evidence contains an unresolved contradiction', false: 'the evidence contains no unresolved contradiction' },
    labels: { true: 'contradictory', false: 'consistent' },
  },
}

export const CANDIDATE_QUESTIONS = {
  relevance: {
    type: 'noul',
    instructions: 'Is this candidate relevant to the query?',
    criteria: { true: 'the candidate is relevant to the query', false: 'the candidate is not relevant to the query' },
    labels: { true: 'relevant', false: 'irrelevant' },
  },
  relation_useful: {
    type: 'noul',
    instructions: 'Is the relation that reached this candidate useful?',
    criteria: { true: 'the relation that reached this candidate is useful', false: 'the relation that reached this candidate is not useful' },
    labels: { true: 'useful-relation', false: 'useless-relation' },
  },
  novelty: {
    type: 'noul',
    instructions: 'Does this candidate add new information beyond current evidence?',
    criteria: { true: 'the candidate adds information not already in the evidence', false: 'the candidate adds nothing new beyond current evidence' },
    labels: { true: 'novel', false: 'duplicate' },
  },
  supports_evidence: {
    type: 'noul',
    instructions: 'Does this candidate support or clarify current evidence?',
    criteria: { true: 'the candidate supports or clarifies the current evidence', false: 'the candidate neither supports nor clarifies the current evidence' },
    labels: { true: 'supporting', false: 'unrelated-candidate' },
  },
}

export const SESSION_STATE_QUESTIONS = {
  task_status: {
    type: 'choice',
    instructions: 'What is the agent currently doing?',
    criteria: TASK_STATUS_CRITERIA,
  },
  escalation_risk: {
    type: 'noul',
    instructions: 'Is the agent blocked, failing repeatedly, or needing escalation?',
    criteria: { true: 'the agent is blocked, failing repeatedly, or needs escalation', false: 'the work is progressing without repeated failure or blockage' },
    labels: { true: 'at-risk', false: 'on-track' },
  },
}

export const INTENT_QUESTIONS = {
  task_domain: {
    type: 'choice',
    instructions: 'What is the primary domain of this task?',
    criteria: {
      code_edit:         'writing, modifying, or refactoring source code files',
      code_review:       'reading, explaining, or understanding existing code',
      energy_data:       'ODSE telemetry, inverter, BESS, SCADA, or grid data',
      infrastructure:    'deployment, CI/CD, environment config, Docker, AWS',
      notebook_research: 'Jupyter notebook authoring, data analysis, or kernel execution',
      research:          'factual lookup, concept explanation, documentation',
      test_debug:        'fixing a failing test, diagnosing an error or stack trace',
    },
  },
  task_scope: {
    type: 'choice',
    instructions: 'How many files or components does this task likely affect?',
    criteria: {
      single_file:   'change confined to one file or function',
      multi_file:    'change spans two to five files',
      architectural: 'change affects interfaces, schemas, or multiple subsystems',
    },
  },
  requires_domain_context: {
    type: 'noul',
    instructions: 'Does this task require energy domain knowledge (ODSE schema, OEM telemetry, asset specs)?',
    criteria: { true: 'the task requires energy domain knowledge such as ODSE schema, OEM telemetry, or asset specs', false: 'the task does not require energy domain knowledge' },
    labels: { true: 'domain-needed', false: 'general' },
  },
}

/** Truncate from the end (most recent) to fit Laya's state budget. */
export function truncateForLaya(text, budget = LAYA_STATE_CHAR_BUDGET) {
  if (!text) return ''
  const s = String(text)
  if (s.length <= budget) return s
  return s.slice(s.length - budget)
}

/**
 * @typedef {{ predict?: Function, timeoutMs?: number }} LayaOpts
 */

/** Optional injectible predictor for tests; defaults to sidecar. */
let _predictOverride = null

export function setLayaPredictOverride(fn) {
  _predictOverride = fn
}

export function clearLayaPredictOverride() {
  _predictOverride = null
}

let _layaWarmAttempted = false

/**
 * Lazy warm-up for callers that bypass the entry-point `ensureLayaReady()` startup
 * warm (e.g. runUserTurn-driven flows, MCP subagent turns). Idempotent — entry points
 * that already warmed return immediately via the sidecar provision cache — and skipped
 * when a test predict override is installed.
 */
async function warmLayaIfNeeded() {
  if (_layaWarmAttempted) return
  _layaWarmAttempted = true
  if (_predictOverride) return
  try {
    await ensureLayaReady()
  } catch {
    // Provisioning/load failures surface through the real-request degraded path below.
  }
}

/**
 * Core System-1 call. Returns { ok, answers, error, degraded }.
 * On timeout/failure, returns degraded heuristic answers when questions are known.
 */
export async function queryLaya(state, questions, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? LAYA_DEFAULT_TIMEOUT_MS
  // Complete-state dispatch (#66, AC-14 amended): the state is passed whole
  // on every path. The old 1200-char tail-clip here silently starved every
  // caller (including the canonical v2 judge path) after packing; per-caller
  // excerpting, where a caller wants it, stays explicit via truncateForLaya
  // at that call site (lib/jev_read.mjs / lib/jev_write.mjs). Windowing is
  // the worker's job by token count (lib/scripts/laya_worker.py): its
  // predict/predict_long handlers route ≤8192 tokens in one multilingual
  // window and longer states through predict_long.
  const full = state == null ? '' : String(state)

  if (typeof opts.predict === 'function') {
    try {
      const result = await opts.predict(full, questions)
      return { ok: true, answers: normalizeAnswers(result), usage: resultUsage(result), routing: resultRouting(result), degraded: false }
    } catch (e) {
      return { ok: false, answers: heuristicAnswers(questions, full), error: String(e), degraded: true }
    }
  }

  if (_predictOverride) {
    try {
      const result = await _predictOverride(full, questions)
      return { ok: true, answers: normalizeAnswers(result), usage: resultUsage(result), routing: resultRouting(result), degraded: false }
    } catch (e) {
      process.stderr.write(
        `[laya] WARNING: System-1 degraded (predictOverride threw) — ${e}. Falling back to heuristics.\n`
      )
      return { ok: false, answers: heuristicAnswers(questions, full), error: String(e), degraded: true }
    }
  }

  await warmLayaIfNeeded()
  const resp = await layaRequest('predict', { state: full, questions, model: 'multilingual' }, timeoutMs)
  if (!resp.ok) {
    const errMsg = resp.error || 'laya failed'
    // Laya is mandatory — a failure here means System-1 is not working.
    // Emit a visible warning so operators know this is not running correctly.
    process.stderr.write(
      `[laya] WARNING: System-1 degraded — ${errMsg}. ` +
      `Run lib/scripts/ensure-laya-env.sh to fix. Falling back to heuristics.\n`
    )
    return {
      ok: false,
      answers: heuristicAnswers(questions, full),
      error: errMsg,
      degraded: true,
    }
  }
  return { ok: true, answers: normalizeAnswers(resp.result), usage: resultUsage(resp.result), routing: resultRouting(resp.result), degraded: false }
}

function normalizeAnswers(result) {
  if (!result) return {}
  if (result.answers && typeof result.answers === 'object') return result.answers
  return result
}

// Usage/routing preservation (#66, AC-12): the SDK result's usage (windows,
// state_tokens_dropped, truncated) and routing (checkpoint) ride alongside
// the answers so structured verdict records can show which tier decided.
// Absent on test overrides and legacy shapes → null, never invented.
function resultUsage(result) {
  if (result && typeof result === 'object' && result.usage && typeof result.usage === 'object') return result.usage
  return null
}

function resultRouting(result) {
  if (result && typeof result === 'object' && result.routing && typeof result.routing === 'object') return result.routing
  return null
}

function noulProb(answers, key) {
  const a = answers?.[key]
  if (a == null) return 0
  if (typeof a === 'number') return a
  if (typeof a.noul === 'number') return a.noul
  if (typeof a.probability === 'number') return a.probability
  return 0
}

function choiceOf(answers, key, fallback = 'investigating') {
  const a = answers?.[key]
  if (!a) return fallback
  if (typeof a === 'string') return a
  if (typeof a.choice === 'string') return a.choice
  return fallback
}

function confidenceOf(answers, key) {
  const a = answers?.[key]
  if (a && typeof a.confidence === 'number') return a.confidence
  return null
}

/** Keyword heuristic fallback when Laya is unavailable — never crash the CLI. */
export function heuristicAnswers(questions, stateText = '') {
  const t = (stateText || '').toLowerCase()
  const out = {}
  for (const [key, q] of Object.entries(questions || {})) {
    if (q.type === 'choice' && key === 'task_status') {
      let choice = 'investigating'
      if (/\b(error|fail|blocked|denied)\b/.test(t)) choice = 'blocked'
      else if (/\b(test|pytest|npm test|verify|build)\b/.test(t)) choice = 'verifying'
      else if (/\b(edit|write|patch|implement|search\/replace)\b/.test(t)) choice = 'modifying_code'
      else if (/\b(please confirm|awaiting|should i)\b/.test(t)) choice = 'awaiting_user'
      out[key] = { choice, confidence: 0.4 }
    } else if (q.type === 'choice' && key === 'task_domain') {
      let choice = 'code_edit'
      if (/\b(odse|telemetry|inverter|huawei|solaredge|enphase|sungrow|bess|scada|kwh|grid|meter|oemid|fusionsolar)\b/.test(t)) choice = 'energy_data'
      else if (/\b(ipynb|notebook|jupyter|ipython|kernel|cell)\b/.test(t)) choice = 'notebook_research'
      else if (/\b(test|fail|error|assert|stack trace|exception|debug)\b/.test(t)) choice = 'test_debug'
      else if (/\b(deploy|docker|ci|cd|aws|lambda|infra|env|config|environment)\b/.test(t)) choice = 'infrastructure'
      else if (/\b(explain|what is|how does|document|readme|concept)\b/.test(t)) choice = 'research'
      else if (/\b(read|review|understand|look at|show me|what does)\b/.test(t)) choice = 'code_review'
      out[key] = { choice, confidence: 0.4 }
    } else if (q.type === 'choice' && key === 'task_scope') {
      let choice = 'single_file'
      if (/\b(schema|interface|protocol|architect|subsystem|refactor.*all|across)\b/.test(t)) choice = 'architectural'
      else if (/\b(files|modules|multiple|several|both)\b/.test(t)) choice = 'multi_file'
      out[key] = { choice, confidence: 0.4 }
    } else if (q.type === 'noul') {
      let p = 0.3
      if (key === 'escalation_risk' || key === 'blocked') p = /\b(error|fail|blocked)\b/.test(t) ? 0.7 : 0.2
      if (key === 'episodic') p = 0.6
      if (key === 'semantic') p = 0.5
      if (key === 'procedural') p = /\b(run|command|step)\b/.test(t) ? 0.6 : 0.3
      if (key === 'sufficient') p = 0.5
      if (key === 'further_utility') p = 0.4
      if (key === 'requires_domain_context') p = /\b(odse|telemetry|inverter|kwh|bess|scada|huawei|solaredge|enphase|sungrow|fusionsolar)\b/.test(t) ? 0.85 : 0.1
      if (key === 'is_safe_to_auto_approve') p = 0.3  // conservative: default to requiring confirmation
      out[key] = { noul: p, confidence: 0.35 }
    } else if (q.type === 'choice') {
      const first = Object.keys(q.criteria || {})[0] || 'other'
      out[key] = { choice: first, confidence: 0.3 }
    }
  }
  return out
}

/**
 * Classify the user's intent from their message text.
 * Returns { task_domain, task_scope, requires_domain_context, degraded }.
 * Never throws — degraded heuristics always available.
 */
export async function classifyUserIntent(userText, opts = {}) {
  const q = await queryLaya(userText, INTENT_QUESTIONS, opts)
  return {
    task_domain:             choiceOf(q.answers, 'task_domain', 'code_edit'),
    task_scope:              choiceOf(q.answers, 'task_scope', 'single_file'),
    requires_domain_context: noulProb(q.answers, 'requires_domain_context') >= 0.6,
    degraded:                q.degraded,
  }
}

/**
 * Extract canonical session control state from transcript tail + tool file paths.
 * file_target is hybrid: deterministic paths win; Laya only sets categorical fields.
 */
export async function extractCanonicalState(transcriptText, filePaths = [], opts = {}) {
  const paths = Array.isArray(filePaths) ? filePaths.filter(Boolean) : []
  const file_target = paths.length ? paths[paths.length - 1] : null
  const q = await queryLaya(transcriptText, SESSION_STATE_QUESTIONS, opts)
  const answers = q.answers
  const task_status = choiceOf(answers, 'task_status')
  const escalation_risk = noulProb(answers, 'escalation_risk') >= 0.5
  const conf = confidenceOf(answers, 'task_status') ?? (q.degraded ? 0.35 : 0.7)
  return {
    task_status,
    file_target,
    escalation_risk,
    confidence_score: conf,
    degraded: q.degraded,
    error: q.error || null,
  }
}

export async function typeMemoryObservation(text, opts = {}) {
  const q = await queryLaya(text, TYPE_QUESTIONS, opts)
  // Degraded typing stores NULL type scores (#66 Batch A / A10), mirroring
  // assessEvidence/judgeGrounding below: heuristic numbers are never
  // persisted as System-1 verdicts. Persistence still completes (the row is
  // written with NULL t_*), so degraded typing never loses the observation.
  // heuristicAnswers itself is untouched — other degraded consumers remain.
  if (q.degraded) {
    return {
      t_episodic: null,
      t_semantic: null,
      t_procedural: null,
      t_preference: null,
      degraded: true,
    }
  }
  return {
    t_episodic: noulProb(q.answers, 'episodic'),
    t_semantic: noulProb(q.answers, 'semantic'),
    t_procedural: noulProb(q.answers, 'procedural'),
    t_preference: noulProb(q.answers, 'preference'),
    degraded: false,
  }
}

export async function judgeRelations(pairText, opts = {}) {
  const q = await queryLaya(pairText, RELATION_QUESTIONS, opts)
  return {
    semantic: noulProb(q.answers, 'semantic_related'),
    causal: noulProb(q.answers, 'causal_influence'),
    same_episode: noulProb(q.answers, 'same_episode'),
    entity: noulProb(q.answers, 'entity_equivalent'),
    degraded: q.degraded,
  }
}

export async function routeQuery(queryText, opts = {}) {
  const q = await queryLaya(queryText, ROUTE_QUESTIONS, opts)
  return {
    semantic: noulProb(q.answers, 'need_semantic'),
    temporal: noulProb(q.answers, 'need_temporal'),
    causal: noulProb(q.answers, 'need_causal'),
    entity: noulProb(q.answers, 'need_entity'),
    multi_hop: noulProb(q.answers, 'multi_hop'),
    recency: noulProb(q.answers, 'recency_important'),
    degraded: q.degraded,
  }
}

export async function assessEvidence(evidenceText, opts = {}) {
  const startedAt = Date.now()
  const q = await queryLaya(evidenceText, EVIDENCE_QUESTIONS, opts)
  const elapsedMs = Date.now() - startedAt
  if (q.degraded) {
    // #66: System-1 is constitutive — a judge that could not judge returns
    // null probabilities and the concrete error, never heuristic numbers
    // dressed up as System-1 verdicts.
    return { sufficient: null, further_utility: null, missing_required: null, contradiction: null, degraded: true, error: q.error || 'laya unavailable', elapsedMs, usage: null, routing: null, answers: q.answers || null }
  }
  return {
    sufficient: noulProb(q.answers, 'sufficient'),
    further_utility: noulProb(q.answers, 'further_utility'),
    missing_required: noulProb(q.answers, 'missing_required'),
    contradiction: noulProb(q.answers, 'contradiction'),
    degraded: false,
    error: null,
    elapsedMs,
    usage: q.usage || null,
    routing: q.routing || null,
    // Per-answer window ranges ride through untouched (#66 Batch A / A7):
    // each answer object keeps its window{index,token_start,token_end}.
    answers: q.answers || null,
  }
}

export const GROUNDING_QUESTIONS = {
  supported: {
    type: 'noul',
    instructions: 'Is every claim in the candidate answer supported by the packaged evidence?',
    criteria: { true: 'every claim in the candidate is supported by the packaged evidence', false: 'at least one claim in the candidate is not supported by the packaged evidence' },
    labels: { true: 'supported', false: 'unsupported' },
  },
  unsupported_claim: {
    type: 'noul',
    instructions: 'Does the candidate answer make a claim the packaged evidence does not support?',
    criteria: { true: 'the candidate makes at least one claim the packaged evidence does not support', false: 'every claim in the candidate is supported by the packaged evidence' },
    labels: { true: 'unsupported', false: 'supported' },
  },
  contradicts: {
    type: 'noul',
    instructions: 'Does the candidate answer contradict the packaged evidence?',
    criteria: { true: 'the candidate contradicts the packaged evidence', false: 'the candidate does not contradict the packaged evidence' },
    labels: { true: 'contradicts', false: 'consistent-with' },
  },
}

/**
 * System-1 grounding judgment (#66, WG-13): the model-owned decision whether
 * a diagnosis candidate is faithful to the packaged evidence. Returns
 * probabilities plus `degraded` (judge could not judge). Thresholds are the
 * caller's (THETA_SUFF / THETA_CONT in lib/jev_read.mjs).
 */
export async function judgeGrounding(candidateText, opts = {}) {
  const startedAt = Date.now()
  const q = await queryLaya(candidateText, GROUNDING_QUESTIONS, opts)
  const elapsedMs = Date.now() - startedAt
  if (q.degraded) {
    return { supported: null, unsupported_claim: null, contradicts: null, degraded: true, error: q.error || 'laya unavailable', elapsedMs, usage: null, routing: null, answers: q.answers || null }
  }
  return {
    supported: noulProb(q.answers, 'supported'),
    unsupported_claim: noulProb(q.answers, 'unsupported_claim'),
    contradicts: noulProb(q.answers, 'contradicts'),
    degraded: false,
    error: null,
    elapsedMs,
    usage: q.usage || null,
    routing: q.routing || null,
    // Per-answer window ranges ride through untouched (#66 Batch A / A7).
    answers: q.answers || null,
  }
}

export async function scoreCandidate(candidateText, opts = {}) {
  const q = await queryLaya(candidateText, CANDIDATE_QUESTIONS, opts)
  return {
    relevance: noulProb(q.answers, 'relevance'),
    relation_useful: noulProb(q.answers, 'relation_useful'),
    novelty: noulProb(q.answers, 'novelty'),
    supports_evidence: noulProb(q.answers, 'supports_evidence'),
    degraded: q.degraded,
  }
}

export { noulProb, choiceOf }
