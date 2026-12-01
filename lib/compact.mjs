import { appendEntry } from './transcript.mjs'
import { withTransaction, getLayaJevState, upsertLayaJevState, getPinnedContextBlocks } from './store.mjs'
import { runHooks } from './hookplane.mjs'
import { extractCanonicalState, scoreCandidate, noulProb } from './laya.mjs'
import {
  transcriptTailText,
  extractRecentFilePaths,
  ingestObservation,
} from './jev_write.mjs'
import { retrieveEvidence } from './jev_read.mjs'

/**
 * Compact a conversation by summarizing old messages into a collapse_commit entry.
 * Old entries are NOT deleted — they remain for full recall.
 * The transcript builders detect collapse_commit and skip prior entries.
 *
 * When Jev-Mem is available, prefers a canonical System-1 header over free-text
 * System-2 prose summaries (see compactWithJev / compactConversationWithJev).
 */
export async function compactConversation(db, rt, summarize, log) {
  const hookRt = {
    sessionId: rt.sessionId, conversationId: rt.conversationId,
    runtimeDbPath: rt.runtimeDbPath, cwd: rt.cwd,
    permissionMode: rt.settings?.permissions?.defaultMode ?? 'default',
    settings: rt.settings,
  }

  const lastCollapse = db.prepare(
    `SELECT sequence FROM transcript_entries WHERE session_id = ? AND entry_type = 'collapse_commit' ORDER BY sequence DESC LIMIT 1`
  ).get(rt.sessionId)
  const startSeq = lastCollapse ? lastCollapse.sequence + 1 : 0

  const entries = db.prepare(
    `SELECT entry_type, payload_json FROM transcript_entries WHERE session_id = ? AND sequence >= ? AND entry_type != 'collapse_commit' ORDER BY sequence ASC`
  ).all(rt.sessionId, startSeq)

  if (entries.length < 4) {
    log('Not enough messages to compact.')
    return null
  }

  await runHooks(db, hookRt, 'PreCompact', { trigger: 'manual' })

  // Fetch pinned blocks — these are never passed to the distillation summariser.
  const pinnedBlocks = getPinnedContextBlocks(db, rt.sessionId)

  log('Compacting conversation (Jev-Mem)...')
  let summary
  try {
    summary = await buildJevCollapseSummary(db, rt, pinnedBlocks)
  } catch {
    // Fallback summarizer path: score tool_result entries for relevance before
    // assembling the distillation text. Low-relevance entries are excluded.
    // Scope note: this gates the fallback path only. Memory-graph-level pruning
    // (filtering what retrieveEvidence returns) requires a session_prune_score
    // column in the memories table — tracked as a follow-on issue.
    const taskContext = entries
      .filter(e => e.entry_type === 'user')
      .slice(-1)
      .map(e => { try { return extractText(JSON.parse(e.payload_json)) } catch { return '' } })
      .join('').slice(0, 200)

    const scoredEntries = await scoreTranscriptEntries(entries, taskContext, rt.layaOpts || {})

    const text = scoredEntries.map(e => {
      if (e._prune) return ''
      try {
        const p = JSON.parse(e.payload_json)
        if (e.entry_type === 'user') return `User: ${extractText(p)}`
        if (e.entry_type === 'assistant') return `Assistant: ${extractText(p)}`
        if (e.entry_type === 'tool_result') {
          const raw = typeof p.content === 'string' ? p.content : (p.content?.[0]?.text ?? JSON.stringify(p.content ?? ''))
          return `Tool result: ${raw}`
        }
        return ''
      } catch { return '' }
    }).filter(Boolean).join('\n')
    log('Jev compact failed; falling back to summarizer.')
    summary = await summarize(text)
    // Reattach pinned blocks verbatim even on fallback path.
    if (pinnedBlocks.length) {
      summary += '\n\n' + formatPinnedBlocksSection(pinnedBlocks)
    }
  }

  withTransaction(db, () => {
    appendEntry(db, rt.sessionId, 'collapse_commit', {
      _t: 'collapse_commit',
      summary,
      compacted_count: entries.length,
      compacted_from_sequence: startSeq,
      jev: true,
      pinned_keys: pinnedBlocks.map(b => b.key),
    })

    db.prepare(
      `INSERT OR REPLACE INTO summaries(conversation_id, content, word_count) VALUES (?, ?, ?)`
    ).run(rt.conversationId, summary, summary.split(/\s+/).length)
  })

  await runHooks(db, hookRt, 'PostCompact', { trigger: 'manual', compact_summary: summary })

  log(`Compacted ${entries.length} entries.`)
  return summary
}

async function buildJevCollapseSummary(db, rt, pinnedBlocks = []) {
  const paths = extractRecentFilePaths(db, rt.sessionId)
  const tail = transcriptTailText(db, rt.sessionId)
  const state = await extractCanonicalState(tail, paths, rt.layaOpts || {})
  upsertLayaJevState(db, rt.sessionId, state)
  const retrieved = await retrieveEvidence(db, tail || 'continue the current task', {
    sessionId: rt.sessionId,
    conversationId: rt.conversationId,
    layaOpts: rt.layaOpts || {},
  })
  let summary = formatCanonicalHeader(state) + '\n' + formatEvidenceBlock(retrieved.evidence)
  if (pinnedBlocks.length) {
    summary += '\n\n' + formatPinnedBlocksSection(pinnedBlocks)
  }
  return summary
}

export function formatCanonicalHeader(layaState) {
  if (!layaState) {
    return `[CANONICAL SYSTEM 1 STATE (Laya)]\n- Task Status: unknown\n- Target File: (none)\n- Escalation Flag: FALSE\n--------------------------------------------------`
  }
  const esc = layaState.escalation_risk ? 'TRUE' : 'FALSE'
  const conf = Number(layaState.confidence_score || 0)
  const confStr = Number.isFinite(conf) ? ` (p=${conf.toFixed(2)})` : ''
  return [
    '[CANONICAL SYSTEM 1 STATE (Laya 421M)]',
    `- Task Status: ${layaState.task_status || 'investigating'}${confStr}`,
    `- Target File: ${layaState.file_target || '(none)'}`,
    `- Escalation Flag: ${esc}`,
    '--------------------------------------------------',
  ].join('\n')
}

export function formatEvidenceBlock(evidence = []) {
  if (!evidence.length) return '[RETRIEVED EVIDENCE]\n(none)\n--------------------------------------------------'
  const lines = evidence.slice(0, 6).map((e, i) => {
    const raw = String(e.content || '').trim()
    const body = raw.length > 1500 ? raw.slice(0, 1500) + '... [truncated]' : raw
    return `${i + 1}. (${e.via || 'mem'}) ${e.title || e.id}:\n${body}`
  })
  return ['[RETRIEVED EVIDENCE]', ...lines, '--------------------------------------------------'].join('\n')
}

/**
 * Serialise pinned context blocks into a labelled section that is appended
 * verbatim to the collapse_commit summary — never distilled.
 */
export function formatPinnedBlocksSection(blocks = []) {
  if (!blocks.length) return ''
  const lines = ['[PINNED DOMAIN INVARIANTS]']
  for (const b of blocks) {
    lines.push(`-- ${b.key} --`)
    lines.push(String(b.content || ''))
  }
  lines.push('--------------------------------------------------')
  return lines.join('\n')
}

/**
 * Rough token estimate (~4 chars/token) for behavioral budgets.
 */
export function estimateTokens(text) {
  return Math.ceil(String(text || '').length / 4)
}

export function estimateMessagesTokens(messages) {
  let n = 0
  for (const m of messages || []) {
    if (typeof m.content === 'string') n += estimateTokens(m.content)
    else if (Array.isArray(m.content)) {
      for (const b of m.content) {
        if (typeof b === 'string') n += estimateTokens(b)
        else if (b?.text) n += estimateTokens(b.text)
        else if (b?.content) n += estimateTokens(typeof b.content === 'string' ? b.content : JSON.stringify(b.content))
        else n += estimateTokens(JSON.stringify(b))
      }
    } else if (m.tool_calls) {
      n += estimateTokens(JSON.stringify(m.tool_calls))
    }
  }
  return n
}

/**
 * Find index ranges for "last N user turns" in an OpenAI-style message list.
 * A turn starts at a user message that is not solely tool_result packing.
 */
export function selectTrailingMessages(messages, { turns = 6, maxTokens = 16000, includeLastFailedTool = true } = {}) {
  if (!Array.isArray(messages) || !messages.length) return []
  const userIdxs = []
  for (let i = 0; i < messages.length; i++) {
    if (messages[i].role === 'user') userIdxs.push(i)
  }
  let startUser = userIdxs.length <= turns
    ? (userIdxs[0] ?? 0)
    : userIdxs[userIdxs.length - turns]

  let slice = messages.slice(startUser)

  // Token-budget dynamic expansion: include earlier turns if under maxTokens
  if (startUser > 0 && maxTokens > 0) {
    let currentTokens = estimateMessagesTokens(slice)
    const userPos = userIdxs.indexOf(startUser)
    for (let u = (userPos > 0 ? userPos - 1 : 0); u >= 0; u--) {
      const candidateSlice = messages.slice(userIdxs[u], startUser)
      const additionalTokens = estimateMessagesTokens(candidateSlice)
      if (currentTokens + additionalTokens <= maxTokens) {
        startUser = userIdxs[u]
        slice = messages.slice(startUser)
        currentTokens += additionalTokens
      } else {
        break
      }
    }
  }

  // Anchor the immutable initial user task prompt (Letta / MemGPT Core Memory)
  if (userIdxs.length > 0 && startUser > userIdxs[0]) {
    const initialTurn = [messages[userIdxs[0]]]
    if (messages[userIdxs[0] + 1]?.role === 'assistant') {
      initialTurn.push(messages[userIdxs[0] + 1])
    }
    const sliceSet = new Set(slice)
    const dedupedInitial = initialTurn.filter(m => !sliceSet.has(m))
    if (dedupedInitial.length) {
      slice = [...dedupedInitial, ...slice]
    }
  }

  if (includeLastFailedTool) {
    let lastFail = -1
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i]
      if (m.role === 'tool' && isFailedToolContent(m.content)) lastFail = i
      if (m.role === 'user' && Array.isArray(m.content)) {
        for (const b of m.content) {
          if (b?.type === 'tool_result' && b.is_error) lastFail = i
        }
      }
    }
    if (lastFail >= 0 && !slice.includes(messages[lastFail])) {
      let from = lastFail
      if (from > 0 && messages[from - 1]?.role === 'assistant') from = from - 1
      const extra = []
      for (let i = from; i <= lastFail; i++) {
        if (!slice.includes(messages[i])) extra.push(messages[i])
      }
      slice = [...extra, ...slice]
    }
  }

  // Retain the active DIAGNOSE evidence message across retry feedback unless under an explicit tiny budget.
  if (!(maxTokens > 0 && maxTokens < 2000)) {
    const diagMsg = [...messages].reverse().find(isProtectedDiagnoseMessage)
    if (diagMsg && !slice.includes(diagMsg)) {
      const insertAt = (userIdxs.length > 0 && slice.includes(messages[userIdxs[0]])) ? 1 : 0
      slice = [...slice.slice(0, insertAt), diagMsg, ...slice.slice(insertAt)]
    }
  }

  return slice
}

function isFailedToolContent(content) {
  const s = typeof content === 'string' ? content : JSON.stringify(content ?? '')
  return /\b(FAILED|is_error\s*[:=]\s*true|exit code [1-9]\d*|permission denied|ENOENT|Command failed)\b/i.test(s)
}

/**
 * Build System-2 message list: pinned blocks + canonical header + evidence + last turns + last failed tool.
 * Tool payloads in the trailing window are capped so prefill stays bounded.
 * pinnedBlocks rows come from getPinnedContextBlocks — they are prepended verbatim before the
 * canonical header so they are never truncated by the trailing-message window.
 */
export function compactWithJev(messages, layaState, evidence = [], opts = {}) {
  const header = formatCanonicalHeader(layaState)
  const ev = formatEvidenceBlock(evidence)
  const pinnedBlocks = opts.pinnedBlocks || []

  // Pinned invariants are injected first — outside the truncation budget.
  const pinnedSection = formatPinnedBlocksSection(pinnedBlocks)
  const preamble = pinnedSection
    ? `${pinnedSection}\n\n${header}\n${ev}`
    : `${header}\n${ev}`

  const isExplicitCollapse = opts.hotPath !== true && (opts.collapse === true || opts.toolCapChars != null || estimateMessagesTokens(messages) > 3000)
  const defaultTurns = isExplicitCollapse ? 2 : 6
  const defaultMaxTokens = isExplicitCollapse ? 0 : 16000

  const trailing = selectTrailingMessages(messages, {
    turns: opts.turns ?? defaultTurns,
    maxTokens: opts.maxTokens ?? defaultMaxTokens,
    includeLastFailedTool: opts.includeLastFailedTool !== false,
  })

  const payloadOpts = isExplicitCollapse
    ? { toolCapChars: 280, failedToolCapChars: 480, textCapChars: 400, ...opts }
    : opts

  const body = truncateTrailingPayloads(trailing.length ? trailing : (messages || []).slice(-6), payloadOpts)

  return [
    { role: 'user', content: preamble },
    { role: 'assistant', content: 'Acknowledged. Continuing from canonical System-1 state and retrieved evidence.' },
    ...body,
  ]
}

const SWE_AGENT_OBSERVATION_THRESHOLD = 10000

function truncateOversizedOutput(text, threshold = SWE_AGENT_OBSERVATION_THRESHOLD) {
  if (typeof text !== 'string' || text.length <= threshold) return text
  const lines = text.split('\n')
  if (lines.length <= 120) {
    return text.slice(0, threshold) + `\n... [truncated ${text.length - threshold} chars]`
  }
  const HEAD_LINES = 40
  const TAIL_LINES = 80
  const head = lines.slice(0, HEAD_LINES).join('\n')
  const tail = lines.slice(-TAIL_LINES).join('\n')
  const omitted = lines.length - HEAD_LINES - TAIL_LINES
  return `${head}\n\n... [${omitted} lines omitted; showing first ${HEAD_LINES} and last ${TAIL_LINES} lines. Use line-selective tools or pagination to inspect] ...\n\n${tail}`
}

function isProtectedDiagnoseMessage(msg) {
  if (!msg || msg.role !== 'user') return false
  const text = typeof msg.content === 'string'
    ? msg.content
    : (Array.isArray(msg.content) ? msg.content.map(b => b?.text || '').join('\n') : '')
  return text.includes('DIAGNOSE:') && text.includes('Based on the gathered evidence')
}

function truncateTrailingPayloads(messages, opts = {}) {
  const cap = opts.toolCapChars ?? null
  const failCap = opts.failedToolCapChars ?? null
  const textCap = opts.textCapChars ?? null
  const threshold = opts.observationThreshold ?? SWE_AGENT_OBSERVATION_THRESHOLD

  return (messages || []).map(m => {
    // AC-2 / AC-3: Preserve task-scoped diagnosis evidence handoff intact during normal compaction.
    if (cap == null && textCap == null && isProtectedDiagnoseMessage(m)) {
      return m
    }
    if (m.role === 'tool') {
      const raw = typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')
      const isFail = isFailedToolContent(raw)
      const maxLen = isFail ? (failCap ?? threshold) : (cap ?? threshold)
      if (cap != null) {
        if (raw.length <= maxLen) return m
        return { ...m, content: raw.slice(0, maxLen) + `\n... [truncated ${raw.length} chars]` }
      }
      const content = truncateOversizedOutput(raw, threshold)
      return content === m.content ? m : { ...m, content }
    }
    if (m.role === 'user' || m.role === 'assistant') {
      if (typeof m.content === 'string') {
        if (textCap != null && m.content.length > textCap) {
          return { ...m, content: m.content.slice(0, textCap) + '\n... [truncated]' }
        }
        if (m.content.length > threshold) {
          return { ...m, content: truncateOversizedOutput(m.content, threshold) }
        }
      }
      if (Array.isArray(m.content)) {
        return {
          ...m,
          content: m.content.map(b => {
            if (b?.type === 'tool_result') {
              const raw = typeof b.content === 'string' ? b.content : JSON.stringify(b.content ?? '')
              const maxLen = b.is_error ? (failCap ?? threshold) : (cap ?? threshold)
              if (cap != null) {
                if (raw.length <= maxLen) return b
                return { ...b, content: raw.slice(0, maxLen) + `\n... [truncated ${raw.length} chars]` }
              }
              const content = truncateOversizedOutput(raw, threshold)
              return content === b.content ? b : { ...b, content }
            }
            if (b?.type === 'text' && typeof b.text === 'string') {
              if (textCap != null && b.text.length > textCap) {
                return { ...b, text: b.text.slice(0, textCap) + '\n... [truncated]' }
              }
              if (b.text.length > threshold) {
                return { ...b, text: truncateOversizedOutput(b.text, threshold) }
              }
            }
            return b
          }),
        }
      }
    }
    return m
  })
}

/**
 * Hot-path: refresh System-1 state + retrieve evidence + compact messages.
 * On any failure, returns windowed truncation of the original messages.
 */
export async function buildJevSystem2Messages(db, rt, messages, opts = {}) {
  const turns = opts.turns ?? 2
  try {
    const paths = extractRecentFilePaths(db, rt.sessionId)
    const tail = transcriptTailText(db, rt.sessionId)
    const layaOpts = opts.layaOpts || rt.layaOpts || {}

    // #24: Check if the graph is empty before parallelizing — if so, retrieveEvidence
    // can skip the assessEvidence/scoreCandidate loop entirely.
    let preExistingCount = 0
    try {
      preExistingCount = db.prepare(`SELECT COUNT(*) as c FROM memories WHERE session_id = ? OR conversation_id = ?`)
        .get(rt.sessionId, rt.conversationId).c
    } catch { /* table may not exist yet */ }

    // #24: Parallelize write-path (ingestObservation) and read-path (retrieveEvidence).
    // retrieveEvidence queries the existing graph — it does NOT depend on the
    // observation being ingested in this same call. routeQuery, rrfAnchors, and
    // the scoring loop all operate on pre-existing nodes, not the one being inserted.
    // Exception: when ingest is skipped, extractCanonicalState must still run first
    // to populate laya_jev_state before getLayaJevState reads it.
    let ingestPromise
    if (opts.ingest !== false && tail) {
      ingestPromise = ingestObservation(db, {
        sessionId: rt.sessionId,
        conversationId: rt.conversationId,
        text: tail,
        title: `turn:${Date.now()}`,
        provenance: 'hot_path',
        filePaths: paths,
        layaOpts,
        updateSessionState: true,
      })
    } else {
      ingestPromise = extractCanonicalState(tail, paths, layaOpts).then(extracted => {
        upsertLayaJevState(db, rt.sessionId, extracted)
      })
    }

    // Read-path runs concurrently with write-path.
    // #24: Pass emptyGraph flag so retrieveEvidence can skip the assessEvidence
    // loop when the graph had no memories before this turn's ingest.
    const retrievePromise = retrieveEvidence(db, opts.query || tail || 'continue', {
      sessionId: rt.sessionId,
      conversationId: rt.conversationId,
      layaOpts,
      emptyGraph: preExistingCount === 0,
    })

    // Await both — ingestPromise must complete before getLayaJevState
    await ingestPromise
    const retrieved = await retrievePromise

    const state = getLayaJevState(db, rt.sessionId)

    // Pinned blocks are always reattached — they survive every compaction cycle.
    const pinnedBlocks = getPinnedContextBlocks(db, rt.sessionId)

    return compactWithJev(messages, state, retrieved.evidence, { turns, pinnedBlocks, hotPath: true, maxTokens: opts.maxTokens || 16000 })
  } catch {
    // Resilience: rolling window fallback — never crash the CLI
    return selectTrailingMessages(messages, { turns, includeLastFailedTool: true })
  }
}

/**
 * Score transcript entries for relevance to the current task using Laya System-1.
 * Only scores tool_result entries older than SCORE_SKIP_RECENT turns.
 * Entries below SCORE_PRUNE_THRESHOLD are marked _prune=true.
 * Degraded Laya: all entries retain _prune=false (keep-all fallback — no data loss).
 *
 * Scope: gates the fallback summarizer path in compactConversation.
 * Memory-graph-level pruning (filtering retrieveEvidence output) requires a
 * session_prune_score column in the memories table — tracked as a follow-on issue.
 *
 * @param {Array} entries - transcript_entries rows with entry_type and payload_json
 * @param {string} taskContext - short string describing the current task
 * @param {object} layaOpts - passed through to queryLaya
 * @returns {Promise<Array>} same entries array, each annotated with _relevance and _prune
 */
const SCORE_SKIP_RECENT = 6    // last N entries always kept, never scored
const SCORE_MAX_ENTRIES = 20   // max tool_result entries scored per compaction
const SCORE_PRUNE_THRESHOLD = 0.25  // relevance noul below this → prune

export async function scoreTranscriptEntries(entries, taskContext = '', layaOpts = {}) {
  const toScore = entries
    .slice(0, Math.max(0, entries.length - SCORE_SKIP_RECENT))
    .filter(e => e.entry_type === 'tool_result')
    .slice(0, SCORE_MAX_ENTRIES)

  for (const entry of toScore) {
    try {
      const p = JSON.parse(entry.payload_json)
      const content = typeof p.content === 'string' ? p.content.slice(0, 400) : ''
      const candidateText = `Task: ${taskContext}\nEntry: ${content}`
      const result = await scoreCandidate(candidateText, { ...layaOpts, timeoutMs: 150 })
      entry._relevance = result.relevance
      entry._prune = !result.degraded && result.relevance < SCORE_PRUNE_THRESHOLD
    } catch {
      entry._relevance = 1    // on error: keep the entry
      entry._prune = false
    }
  }
  return entries
}

function extractText(payload) {
  const blocks = payload.content
  if (!Array.isArray(blocks)) return ''
  return blocks.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n')
}
