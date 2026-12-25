export function assembleDiagnoseRequest(options) {
  const systemMessage = {
    role: 'system',
    content: 'Synthesize the collected evidence to answer the original task. Review each relevant artifact and identify its source. Distinguish established facts from inferences and unresolved questions. State when the evidence does not establish a requested conclusion. Use source paths exactly as given. Give the user a substantive answer, with the applicable observed state, expected state, cause, and supporting evidence when those concepts fit the task. Output ONLY the operator-facing answer: no phase labels, workflow narration, reasoning traces, premise checks, tokenizing notes, query restatements, or restated task instructions. Begin directly with the answers. Keep the whole answer under 400 words: one short paragraph per sub-question, then at most two synthesis sentences. Do not quote long source passages. Answer every explicit sub-question in the task, preserving requested identifiers and values verbatim (for example exact names, versions, paths, commands, and error text). If evidence does not establish part of an answer, say so explicitly for that part.'
  }
  const payload = {
    task: options.task,
    evidence: options.evidence || [],
    recall: options.recall || []
  }
  const userMessage = { role: 'user', content: JSON.stringify(payload) }
  const messages = [systemMessage, userMessage]
  if (options.inputByteBudget && Buffer.byteLength(JSON.stringify(messages)) > options.inputByteBudget) {
    throw new Error('Diagnosis evidence exceeds the context budget; source evidence is retained.')
  }
  return messages
}

export function countEvidence(options) {
  return (options.evidence || []).length
}

// Deterministic diagnose fitting (#66): when collected evidence exceeds the
// diagnose input budget, excerpt VERBATIM lines scored against the task terms
// (and each item's source path) back into source order until the assembled
// request fits. This replaces the old model-mediated fragment review, whose
// non-determinism (finish_reason=length mid-review) stranded successful
// explorations in diagnose with no synthesis. Fitting never calls a model and
// never mutates the original observations; full text remains in Jev-Mem.
const FIT_STOPWORDS = new Set(['what', 'which', 'does', 'do', 'the', 'and', 'with', 'from', 'that', 'this', 'into', 'read', 'find', 'file', 'files', 'source', 'each', 'fact', 'facts', 'answer', 'both', 'per', 'are', 'was', 'were', 'has', 'have', 'not', 'for', 'you', 'your'])

export function fitTaskTerms(task, evidence) {
  const terms = new Set()
  const collect = (text) => {
    for (const raw of String(text || '').toLowerCase().split(/[^a-z0-9_./-]+/)) {
      if (raw.length >= 3 && !FIT_STOPWORDS.has(raw)) terms.add(raw)
    }
  }
  collect(task)
  for (const item of evidence || []) {
    collect(item && item.args && (item.args.file_path || item.args.path) || '')
  }
  return terms
}

export function fitLineTerms(line, terms) {
  const lower = line.toLowerCase()
  const hit = new Set()
  for (const term of terms) { if (lower.includes(term)) hit.add(term) }
  return hit
}

// Dedup/scoring key for an evidence line: drop the Read ("NNN<TAB>") and
// Grep ("NNN-") line-number prefixes explore/tools attach, otherwise the
// same prose line under different prefixes counts as distinct evidence and
// its duplicates crowd decisive short lines out of the diagnose budget.
function fitLineKey(line) {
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

export function fitDiagnoseEvidence(task, evidence, inputByteBudget) {
  const items = evidence || []
  const terms = fitTaskTerms(task, items)
  const notice = '[Evidence excerpted to fit the model context; full observations retained in Jev-Mem. Verbatim task-relevant lines below.]'
  // Dedup identical (source, normalised-line) pairs first: explore often
  // reads the same file whole and again in windows / via Grep, and raw
  // duplicates inflate common lines so they crowd unique task-relevant lines
  // (e.g. package version) out of the budget. First occurrence wins;
  // originals stay in Jev-Mem untouched.
  const seenLine = new Set()
  const candidates = []
  for (const item of items) {
    const content = item && item.result && item.result.content
    if (typeof content !== 'string' || !content) continue
    const source = (item.args && (item.args.file_path || item.args.path)) || item.tool || 'evidence'
    content.split('\n').forEach((line, index) => {
      if (!line) return
      const key = String(source) + '\n' + fitLineKey(line)
      if (seenLine.has(key)) return
      seenLine.add(key)
      candidates.push({ item, source, line, index, hit: fitLineTerms(line, terms) })
    })
  }
  // IDF weighting: a term appearing in many lines (package.json, nehanda)
  // says little; a rare term on a line (version) marks it unique. Weight each
  // hit by log(1 + N / (1 + df)) so unique identifying lines outrank filler.
  const df = new Map()
  for (const c of candidates) for (const term of c.hit) df.set(term, (df.get(term) || 0) + 1)
  const total = candidates.length
  for (const c of candidates) {
    let score = 0
    for (const term of c.hit) score += Math.log(1 + total / (1 + df.get(term)))
    c.score = score
  }
  const build = (selected) => {
    const byItem = new Map()
    for (const c of selected) {
      if (!byItem.has(c.item)) byItem.set(c.item, [])
      byItem.get(c.item).push(c)
    }
    const flattened = []
    for (const item of items) {
      const kept = (byItem.get(item) || []).sort((a, b) => a.index - b.index)
      if (!kept.length) continue
      const source = kept[0].source
      for (const c of kept) flattened.push('- [' + source + '] ' + c.line.trim())
    }
    return [{ tool: 'Evidence', args: { excerpted: true }, result: { content: notice + '\n' + flattened.join('\n'), context_truncated: true } }]
  }
  const fits = (selected) => {
    try {
      assembleDiagnoseRequest({ task, evidence: build(selected), inputByteBudget })
      return true
    } catch { return false }
  }
  // Ranking: density-aware greedy. A long prose line can outscore a short
  // decisive line (package name/version) yet cost 20x the bytes; ranking by
  // raw score fills the budget with prose and drops the identity lines. Rank
  // by score per sqrt(bytes) so short high-signal lines win, ties keep
  // source order. Before the ranked fill, reserve each task-named source's
  // top lines (task text names it, e.g. package.json): a source the task
  // explicitly asks about must contribute its best lines even when another
  // source's prose dominates IDF. Restore source order in the excerpt.
  const bytesOf = c => Buffer.byteLength('- [' + c.source + '] ' + c.line.trim() + '\n')
  for (const c of candidates) c.density = c.score / Math.sqrt(Math.max(1, bytesOf(c)))
  const taskLower = String(task || '').toLowerCase()
  const namedSources = new Set()
  for (const item of items) {
    const src = String((item && item.args && (item.args.file_path || item.args.path)) || '')
    const base = src.split('/').pop().toLowerCase()
    if (base && taskLower.includes(base)) namedSources.add(src)
  }
  const ranked = [...candidates].sort((a, b) => b.density - a.density || b.score - a.score || String(a.source).localeCompare(String(b.source)) || a.index - b.index)
  const selected = []
  const selectedSet = new Set()
  const tryAdd = (candidate) => {
    if (selectedSet.has(candidate)) return
    selected.push(candidate)
    selectedSet.add(candidate)
    if (!fits(selected)) { selected.pop(); selectedSet.delete(candidate) }
  }
  const reservePerSource = 6
  for (const src of namedSources) {
    const mine = ranked.filter(c => String(c.source) === src && c.score > 0).slice(0, reservePerSource)
    for (const c of mine) tryAdd(c)
  }
  for (const candidate of ranked) tryAdd(candidate)
  if (selected.length && fits(selected)) return build(selected)
  throw new Error('Diagnosis evidence exceeds the context budget even after excerpting; source evidence is retained.')
}

// Manual quote-parity count (WG-13: no regex-based string processing in the
// diagnosis path; extraction itself is unchanged scaffolding stripping).
function countChar(text, ch) { let n = 0; for (const c of String(text || '')) if (c === ch) n++; return n }

const DIAGNOSIS_FILLER_MARKERS = ['[phase', 'task instruction:', 'prompt instruction:', 'context block:', 'premise check:', 'tokenizing:', 'match verification', 'final check:', 'anchor references:', '- query:', 'query: "', 'trigger:', 'gate check:', 'cross-checking every claim', 'verifying identifiers against']
const DIAGNOSIS_ANSWER_PREFIX = /^(answers?|answer:|synthesis:|conclusion:|result:|findings?:|diagnosis:|observed behavior|expected behavior|root cause|evidence\b)/i
// Quoted scaffolding blocks span lines: a Prompt Instruction opens with a
// quote and its continuation lines carry no marker, so line filtering alone
// leaks them. Detect a line that opens an unbalanced quote after a filler
// marker and drop it plus continuations until the quote closes.
const DIAGNOSIS_QUOTE_OPEN = /(prompt instruction:|task instruction:|context block:|trigger:|gate check:)[^\n]*"[^"]*$/i

// Extract the operator-facing diagnosis from a raw model response. Models of
// this family sometimes emit phase-style scaffolding before the actual answer
// ("[Phase 1: Input Analysis] ... [Phase 6: ...] Answers: ..."). That
// scaffolding must never be recorded or shown as the diagnosis. We strip
// filler lines anywhere they appear, drop a leading explicit answer label,
// and require surviving substantive prose. Returns null when nothing
// substantive remains (filler-only output is not a diagnosis).
function stripAnswerLabel(text) {
  const labels = ['answers:', 'answer:', 'synthesis:', 'conclusion:', 'result:', 'findings:', 'finding:', 'diagnosis:']
  const lower = text.toLowerCase()
  for (const label of labels) {
    if (lower.startsWith(label)) {
      let rest = text.slice(label.length)
      while (rest.startsWith(' ') || rest.startsWith('\t')) rest = rest.slice(1)
      return rest
    }
  }
  return text
}

export function extractDiagnosisAnswer(content) {
  if (typeof content !== 'string' || !content.trim()) return null
  const lines = content.split('\n')
  const kept = []
  let inQuotedBlock = false
  for (const line of lines) {
    if (inQuotedBlock) {
      // Continuation of a quoted instruction block: drop until the quote
      // closes, or until a phase heading resumes (models sometimes never
      // close the quote before continuing with scaffolding/answers).
      const lowerLine = line.toLowerCase()
      if (line.includes('"')) inQuotedBlock = false
      else if (lowerLine.includes('[phase')) inQuotedBlock = false
      else continue
      if (!line.includes('"')) {
        // Phase heading line that ended the block is itself scaffolding.
        continue
      }
      continue
    }
    const lower = line.toLowerCase()
    if (DIAGNOSIS_FILLER_MARKERS.some(marker => lower.includes(marker))) {
      if (DIAGNOSIS_QUOTE_OPEN.test(line) && countChar(line, '"') % 2 === 1) inQuotedBlock = true
      continue
    }
    kept.push(line)
  }
  while (kept.length && !kept[0].trim()) kept.shift()
  while (kept.length && !kept[kept.length - 1].trim()) kept.pop()
  // Drop a leading "Answers:"-style label line, keeping any same-line answer.
  if (kept.length && DIAGNOSIS_ANSWER_PREFIX.test(kept[0].trim())) {
    const trimmed = stripAnswerLabel(kept[0].trim())
    if (trimmed) kept[0] = trimmed
    else kept.shift()
  }
  const answer = kept.join('\n').trim()
  return answer.length >= 20 ? answer : null
}

// Deterministic grounding floor (AC-14 amended; prior art
// lib/sdlc-evidence.mjs:532-596 extractDiagnosisReferences /
// validateDiagnosisReport and :501-526 checkDegradedCausalGrounding).
// Two reference shapes decide; everything else is prose:
//  (a) four-section report shape (## Observed Behavior / ## Expected
//      Behavior / ## Root Cause / ## Evidence): every Evidence-section
//      reference line must be verbatim-contained in the RAW evidence or
//      name a collected source path, observed !== expected, plus the causal
//      check for cited lines inside multi-function files.
//  (b) free-prose v2 answers (no ## headings): every verbatim quoted
//      identifier the answer carries (backtick/double-quoted span, path
//      token, or digit/underscore-bearing token) must appear verbatim in
//      the RAW evidence or name a collected source path. Since #66/AC-14
//      amended, free prose must ALSO carry substance: >=40 kept chars and
//      >=1 grounded non-source-only reference (failure
//      'insubstantial-candidate') — a collected source path/basename alone
//      is attribution, not content, and live Prompt 1's vacuous
//      source-naming meta-text must not pass as a diagnosis (AC-07).
//      Prose carrying no identifier fails the substance floor for the same
//      reason: no grounded content to weigh.
// Synthetic truncation markers always fail (prior-art SYNTHETIC_MARKER_RE,
// lib/sdlc-evidence.mjs:10). Containment is exact string inclusion: no
// similarity score, no probability threshold decides acceptance here —
// these are floors beneath the System-1 grounding conjunction.
const SYNTHETIC_MARKER_RE = /\.\.\.\s*\[truncated|\blines omitted;|\[harness\]/i

const DIAGNOSIS_SECTION_HEADING = /^#{2,3}\s+([^\r\n]+)\r?$/gm

export function extractDiagnosisReferences(evidenceText) {
  const refs = []
  const seen = new Set()
  for (const line of String(evidenceText || '').split(/\r?\n/)) {
    let ref = String(line || '').trim()
    ref = ref.replace(/^\s*[-*]\s+/, '').trim()
    if (ref.startsWith('`') && ref.endsWith('`') && ref.length >= 2) ref = ref.slice(1, -1).trim()
    if (!ref || seen.has(ref)) continue
    seen.add(ref)
    refs.push(ref)
  }
  return refs
}

function diagnosisReportSections(text) {
  const sections = new Map()
  const headings = []
  for (const m of String(text || '').matchAll(DIAGNOSIS_SECTION_HEADING)) headings.push(m)
  const aliases = new Map([
    ['observed', 'observed behavior'],
    ['expected', 'expected behavior'],
    ['cause', 'root cause'],
  ])
  for (let i = 0; i < headings.length; i++) {
    const rawName = headings[i][1].trim().toLowerCase().replace(/\s*\([^)]*\)\s*$/, '').trim()
    const name = aliases.get(rawName) || rawName
    if (sections.has(name)) return new Map()
    const start = headings[i].index + headings[i][0].length
    const end = headings[i + 1] ? headings[i + 1].index : undefined
    sections.set(name, String(text || '').slice(start, end).trim())
  }
  return sections
}

function verbatimIdentifiers(text) {
  const found = []
  const seen = new Set()
  const push = (value) => {
    const v = String(value || '').trim()
    if (v.length < 3 || seen.has(v)) return
    seen.add(v)
    found.push(v)
  }
  for (const m of String(text || '').matchAll(/"([^"\n]{3,})"|`([^`\n]{3,})`/g)) push(m[1] || m[2])
  for (const m of String(text || '').matchAll(/[A-Za-z0-9_./-]+/g)) {
    // Sentence punctuation rides along on final tokens ("./v2/bin/cli.mjs.",
    // "1.6.0."); strip trailing . , ; : ! ? ) ] } so containment compares
    // the identifier itself, not its sentence terminator.
    const token = m[0].replace(/[.,;:!?)\]}]+$/, '')
    if (token.length < 4) continue
    const isPath = token.includes('/') || /\.(mjs|cjs|js|ts|py|sh|json|md|sql|db)$/.test(token)
    const hasDigit = /[0-9]/.test(token)
    const hasUnderscore = token.includes('_')
    if (isPath || hasDigit || hasUnderscore) push(token)
  }
  return found
}

function evidenceSourceOf(item, projectRoot) {
  const a = (item && item.args) || {}
  let source = String(a.file_path || a.path || (item && item.tool) || '')
  if (projectRoot && source.indexOf(String(projectRoot)) === 0) {
    source = source.slice(String(projectRoot).length).split('/').filter(Boolean).join('/') || source
  }
  return source
}

function checkCausalGrounding(cause, observed, references, items) {
  const diagText = String(cause || '') + ' ' + String(observed || '')
  for (const item of items) {
    const content = item && item.result && typeof item.result.content === 'string' ? item.result.content : ''
    if (!content) continue
    const lines = content.split('\n')
    const allFns = []
    for (const m of content.matchAll(/(?:export\s+)?(?:async\s+)?(?:function\s+|def\s+)([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)) allFns.push(m[1])
    if (allFns.length <= 1) continue
    for (const ref of references) {
      const idx = lines.findIndex(l => l.includes(ref))
      if (idx === -1) continue
      for (let i = idx; i >= 0; i--) {
        const m = lines[i].match(/(?:export\s+)?(?:async\s+)?(?:function\s+|def\s+)([A-Za-z_][A-Za-z0-9_]*)\s*\(/)
        if (m) {
          const fnName = m[1]
          let otherFnNamed = false
          for (const other of allFns) if (other !== fnName && diagText.includes(other)) { otherFnNamed = true; break }
          if (!diagText.includes(fnName) && (otherFnNamed || /unrelated|helper/i.test(fnName))) {
            return { ok: false, reason: 'Citation "' + ref + '" belongs to unrelated function "' + fnName + '" not implicated in Observed Behavior / Root Cause.' }
          }
          break
        }
      }
    }
  }
  return { ok: true }
}

// Deterministic grounding gate: returns { ok, reason, references,
// ungrounded }. `items` are the RAW collected observations (never the
// fitted diagnose excerpt): the candidate may only carry identifiers the
// full evidence establishes. `projectRoot` relativises source paths the
// way _packJudgeState/_deterministicSufficiency do.
export function deterministicGrounding(candidate, items, projectRoot) {
  const text = String(candidate || '')
  if (!text.trim()) return { ok: false, reason: 'empty-candidate', references: [], ungrounded: [] }
  if (SYNTHETIC_MARKER_RE.test(text)) return { ok: false, reason: 'synthetic-marker', references: [], ungrounded: [] }
  const list = (items || []).filter(it => it && it.result && !it.result.is_error && typeof it.result.content === 'string')
  const sources = list.map(it => evidenceSourceOf(it, projectRoot)).filter(Boolean)
  const grounded = (ref) => {
    const r = String(ref)
    if (list.some(it => String(it.result.content).includes(r))) return true
    return sources.some(src => src.length > 0 && r.includes(src))
  }
  const sections = diagnosisReportSections(text)
  if (sections.size > 0) {
    const observed = sections.get('observed behavior')
    const expected = sections.get('expected behavior')
    const cause = sections.get('root cause')
    const references = extractDiagnosisReferences(sections.get('evidence'))
    if (!observed || !expected || !cause || !references.length) {
      return { ok: false, reason: 'missing-sections', references, ungrounded: [] }
    }
    if (observed === expected) return { ok: false, reason: 'no-discrepancy', references, ungrounded: [] }
    const ungrounded = references.filter(ref => !grounded(ref))
    if (ungrounded.length) return { ok: false, reason: 'ungrounded-reference', references, ungrounded }
    const causal = checkCausalGrounding(cause, observed, references, list)
    if (!causal.ok) return { ok: false, reason: 'not-causally-grounded', references, ungrounded: [] }
    return { ok: true, reason: 'deterministic-grounded', references, ungrounded: [] }
  }
  const references = verbatimIdentifiers(text)
  const ungrounded = references.filter(ref => !grounded(ref))
  if (ungrounded.length) return { ok: false, reason: 'ungrounded-reference', references, ungrounded }
  // Substance floor (#66, AC-14 amended; AC-07): kept length uses the same
  // marker-filter discipline as isSubstantiveFinding below (>=40 kept
  // chars), and at least one grounded reference must be content, not mere
  // attribution to a collected source. A source path/basename is
  // source-only when it equals, or is contained in, a collected source
  // path (sources are projectRoot-relative, the same shape refs carry).
  const markers = ['[phase', 'prompt instruction:', 'premise check:', 'tokenizing:', 'match verification', 'final check:', 'anchor references:']
  const kept = text.split('\n').filter(line => {
    const lower = line.toLowerCase()
    return !markers.some(marker => lower.includes(marker))
  }).join(' ').trim()
  const isSourceOnly = (ref) => {
    const r = String(ref)
    const base = r.split('/').pop()
    return sources.some(src => src.length > 0 && (r === src || src.includes(r) || (base.length > 0 && src.split('/').pop() === base && r.length <= src.length && src.endsWith('/' + r) || src === r)))
  }
  const hasGroundedContent = references.some(ref => grounded(ref) && !isSourceOnly(ref))
  if (kept.length < 40 || !hasGroundedContent) {
    return { ok: false, reason: 'insubstantial-candidate', references, ungrounded: [] }
  }
  return { ok: true, reason: 'deterministic-grounded', references, ungrounded: [] }
}

// Substance/attribution gate for promoted diagnosis findings. A finding must make
// a concrete claim AND cite its source artifact before it may enter synthesis.
// Non-substantive structural filler (phase labels, premise/tokenizing markers)
// is rejected so degenerate worker output never becomes synthesis evidence.
export function isSubstantiveFinding(content, source) {
  if (typeof content !== 'string' || !content.trim()) return false
  const markers = ['[phase', 'prompt instruction:', 'premise check:', 'tokenizing:', 'match verification', 'final check:', 'anchor references:']
  const kept = content.split('\n').filter(line => {
    const lower = line.toLowerCase()
    return !markers.some(marker => lower.includes(marker))
  }).join(' ').trim()
  if (kept.length < 40) return false
  if (typeof source !== 'string' || !source) return false
  const base = source.split('/').pop()
  const attributed = content.includes(source) || (base.length > 0 && content.includes(base))
  return attributed
}


export function splitEvidence(evidence, maxContentBytes) {
  if (!Number.isSafeInteger(maxContentBytes) || maxContentBytes < 1) {
    throw new Error('Evidence fragment size must be a positive integer.')
  }
  const fragments = []
  for (const item of evidence) {
    const content = item && item.result && item.result.content
    if (typeof content !== 'string' || Buffer.byteLength(content) <= maxContentBytes) {
      fragments.push(item)
      continue
    }
    const parts = []
    let part = ''
    let size = 0
    for (const character of content) {
      const bytes = Buffer.byteLength(character)
      if (bytes > maxContentBytes) throw new Error('Evidence fragment size cannot hold a character.')
      if (size && size + bytes > maxContentBytes) {
        parts.push(part)
        part = ''
        size = 0
      }
      part += character
      size += bytes
    }
    if (part) parts.push(part)
    for (let i = 0; i < parts.length; i++) {
      fragments.push({
        ...item,
        result: { ...item.result, content: parts[i] },
        sourcePart: { index: i + 1, total: parts.length },
      })
    }
  }
  return fragments
}


export function fitExploreMessages(messages, inputByteBudget) {
  if (Buffer.byteLength(JSON.stringify(messages)) <= inputByteBudget) return messages
  if (messages.length < 3) throw new Error('The task and instructions exceed the model context budget.')
  const prefix = messages.slice(0, 2)
  // EXPLORE-08b (#66): history splits into seed messages (the
  // "Workspace evidence collected by the tools:" injections explore()
  // dispatches from AGENTS.md/docs/MAP.md seeds and saved observations) and
  // the conversational tail. Seeds are never dropped whole: an oversize
  // seed is excerpted head+tail with an in-message notice so a decisive
  // line near EOF still reaches the model (the live 35KB MAP was dropped
  // whole, forcing re-read loops). Tail messages are still evicted
  // oldest-first as before, and fitLatestToolExchange still owns the
  // latest exchange.
  const isSeed = (message) => message && message.role === 'user' && typeof message.content === 'string' &&
    message.content.startsWith('Workspace evidence collected by the tools:')
  // AC-15 (#66): continuation feedback is pinned beside the seeds, never
  // evicted as tail. The kept-DB live run showed fitting evicting the
  // feedback first (tail-oldest) while oversize seeds survived whole until
  // the tail was exhausted — round 2 then re-concluded with no corrective
  // signal. Feedback is small; pinning it costs one eviction slot of tail.
  const isFeedback = (message) => message && message.role === 'user' && typeof message.content === 'string' &&
    message.content.startsWith('Exploration incomplete:')
  const history = messages.slice(2)
  const seeds = history.filter(isSeed)
  const pinned = history.filter(isFeedback)
  const tail = history.filter(message => !isSeed(message) && !isFeedback(message))
  const latestToolCall = tail.findLast(message => message.role === 'assistant' && message.tool_calls)
  const evictedCalls = new Map()
  const recordEvictedTurn = (assistantMsg, toolMsgs) => {
    const byId = new Map()
    for (const tm of toolMsgs) {
      if (tm && tm.tool_call_id) byId.set(tm.tool_call_id, tm.content)
    }
    for (const tc of assistantMsg.tool_calls || []) {
      const fn = tc && tc.function ? tc.function : {}
      const name = fn.name || tc.name || 'tool'
      const rawArgs = fn.arguments || '{}'
      let label = name + '(' + rawArgs.slice(0, 120) + ')'
      try {
        const parsed = JSON.parse(rawArgs)
        if (name === 'Read' && parsed.file_path) label = 'Read(' + parsed.file_path + ')'
        else if (name === 'Glob' && parsed.pattern) label = 'Glob(' + parsed.pattern + ')'
        else if (name === 'Grep' && parsed.pattern) label = 'Grep(' + parsed.pattern + ')'
      } catch {}
      const rawRes = String(byId.get(tc.id) || '')
      let outcome = 'inspected'
      if (rawRes.includes('(no matches)')) outcome = '0 matches'
      else if (rawRes.includes('"is_error":true')) outcome = 'error'
      evictedCalls.set(label, outcome)
    }
  }
  const buildNotice = () => {
    if (!evictedCalls.size) {
      return {
        role: 'user',
        content: 'Earlier tool results are stored in Jev-Mem. Some prior messages were removed from the active context to fit the model window.',
      }
    }
    const entries = [...evictedCalls.entries()].slice(-30).map(([k, v]) => k + ' -> ' + v)
    return {
      role: 'user',
      content: 'Earlier tool results are stored in Jev-Mem and removed from the active window to fit context. Already-executed calls (do NOT repeat unless you need a different pattern or offset; 0 matches is valid negative evidence): ' + entries.join('; '),
    }
  }
  const bytesOf = (list) => Buffer.byteLength(JSON.stringify(list))
  // Excerpt the largest seed head+tail (halving it each pass, so this
  // terminates). Returns false when no seed can shrink further.
  const excerptLargestSeed = () => {
    let largest = -1
    let largestBytes = 0
    for (let i = 0; i < seeds.length; i++) {
      const size = Buffer.byteLength(String(seeds[i].content || ''))
      if (size > largestBytes) { largestBytes = size; largest = i }
    }
    if (largest < 0 || largestBytes < 64) return false
    const original = String(seeds[largest].content || '')
    const keep = Math.floor(largestBytes / 2)
    const head = Math.floor(keep / 2)
    const tailPart = keep - head
    const marker = '\n[seed excerpted to fit the explore context; middle omitted, full text retained in Jev-Mem]\n'
    // The excerpt (with its notice) must actually shrink the message.
    if (head + tailPart + marker.length >= original.length) return false
    const excerpt = (original.slice(0, head) + marker + original.slice(original.length - tailPart)).toWellFormed()
    seeds[largest] = { ...seeds[largest], content: excerpt }
    return true
  }
  for (;;) {
    const notice = buildNotice()
    const candidate = [...prefix, notice, ...seeds, ...pinned, ...tail]
    if (bytesOf(candidate) <= inputByteBudget) return candidate
    if (latestToolCall && tail[0] === latestToolCall) {
      // fitLatestToolExchange binary-searches tool contents down to empty;
      // if even that minimal exchange cannot fit beside the seeds, excerpt
      // seeds further and retry — seeds shrink before the turn dies. Only
      // when no seed can shrink further does the budget throw propagate.
      for (;;) {
        try {
          return fitLatestToolExchange([...prefix, notice, ...seeds, ...pinned], tail, inputByteBudget)
        } catch (error) {
          if (!excerptLargestSeed()) throw error
        }
      }
    }
    if (tail.length) {
      const first = tail.shift()
      if (first.role === 'assistant' && first.tool_calls) {
        const toolMsgs = []
        while (tail.length && tail[0].role === 'tool') toolMsgs.push(tail.shift())
        recordEvictedTurn(first, toolMsgs)
      }
      continue
    }
    if (!excerptLargestSeed()) break
  }
  throw new Error('The task and instructions exceed the model context budget.')
}

function fitLatestToolExchange(prefix, exchange, budget) {
  const results = exchange.filter(message => message.role === 'tool')
  let minimum = 0
  let maximum = Math.max(0, ...results.map(message => message.content.length))
  let fitted
  while (minimum <= maximum) {
    const limit = Math.floor((minimum + maximum) / 2)
    const candidate = [...prefix, ...exchange.map(message => {
      if (message.role !== 'tool' || message.content.length <= limit) return message
      let result
      try { result = JSON.parse(message.content) } catch (error) { result = null }
      const content = result && typeof result.content === 'string' ? result.content : message.content
      return {
        ...message,
        content: JSON.stringify({
          ...(result && typeof result === 'object' ? result : {}),
          content: content.slice(0, limit).toWellFormed(),
          context_truncated: true,
        }),
      }
    })]
    if (Buffer.byteLength(JSON.stringify(candidate)) <= budget) {
      fitted = candidate
      minimum = limit + 1
    } else maximum = limit - 1
  }
  if (fitted) return fitted
  throw new Error('Recent tool calls exceed the model context budget. Source observations are retained for narrower reads on retry.')
}
