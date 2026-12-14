import readline from 'node:readline'
import { randomUUID } from 'node:crypto'
import Anthropic from '@anthropic-ai/sdk'
import { resolveAnthropicCredentials, resolveZhipuApiKey, resolveOpenAiCompatKey } from './auth.mjs'
import { classifyUserIntent, assessEvidence } from './laya.mjs'
import { retrieveEvidence } from './jev_read.mjs'
import { createIssue, parseIssueReport, publishToGitHub, reportSections } from './issues.mjs'
import { resolveWireModel, anthropicBaseUrl, omitToolChoice } from './modelConfig.mjs'
import { runHooks } from './hookplane.mjs'
import { appendEntry, transcriptToAnthropicMessages, transcriptToOpenAIMessages, makeUserPayload, makeAssistantPayload, makeToolResultPayload, applyEpistemicFilter } from './transcript.mjs'
import { evaluatePermission } from './permissions.mjs'
import { executeBuiltinTool, anthropicToolDefinitions, openAICompatToolDefinitions, LOCAL_CORE_TOOLS, EXPLORE_ONLY_TOOLS, isExplorePermittedTool, dynamicTools, getMcpToolDefinitions, canonicalToolName, normalizeToolInput, isKnownTool, resetExploreReadCache as resetExploreReadCacheTools } from './tools.mjs'
import { streamOpenAIChatCompletion, isAbortError, estimateMessagesTokens } from './openaiCompat.mjs'
import { withTransaction } from './store.mjs'
import { upsertSummary } from './store.mjs'
import { upsertPinnedContext } from './store.mjs'
import { getPhase, setPhase, canTransition, validatePlanSchema, planningGateDeniesTool } from './workflow.mjs'
import { countPlanScenarios } from './workflow.mjs'
import { getRedTestEvidence, recordRedTestEvidence, getOriginalRedEvidence, getCurrentGreenEvidence, normalizeLegacyPhase, hasCurrentSafetyChecks } from './workflow.mjs'
import { runSafetyChecks } from './safety-gate.mjs'
import { collectBranchCoverage } from './branch-coverage-collector.mjs'
import fs from 'node:fs'
import path from 'node:path'
import { buildJevSystem2Messages } from './compact.mjs'
import { ingestObservation } from './jev_write.mjs'
import {
  markTaskCycleBoundary,
  getTaskCycleStartSeq,
  collectAuthoritativeEvidence,
  assessExplorationSufficiency,
  buildDiagnoseEvidenceMessage,
  recordDiagnoseDispatchManifest,
  loadDiagnoseDispatchManifest,
  validateDiagnosisReport,
  detectDiagnosisDependencyRequest,
  evaluateDiagnosisProgress,
  isSourceGroundedMemoryRow,
} from './sdlc-evidence.mjs'

// ─── Dynamic tool prompt injection ───────────────────────────

function getMandatoryToolInstructions(phase) {
  const instructions = []
  for (const [, config] of dynamicTools) {
    if (config.phases?.mandatory_in?.includes(phase) && config.prompt?.mandatory_instruction) {
      instructions.push(`- MANDATORY: ${config.prompt.mandatory_instruction}`)
    }
  }
  if (instructions.length === 0) return ''
  return `- After tests pass, you MUST run these mandatory safety checks. Do NOT skip them. If any fail, fix the issues and re-run.\n${instructions.join('\n')}\n`
}

function getAvailableToolHints() {
  const hints = []
  for (const [, config] of dynamicTools) {
    if (config.prompt?.available_hint) {
      hints.push(`- ${config.name}: ${config.prompt.available_hint}`)
    }
  }
  if (hints.length === 0) return ''
  return `\n# Safety & Analysis Tools\nYou have access to these tools for code review and safety analysis:\n${hints.join('\n')}\n\n`
}

// ─── Domain context notes for intent-shaped system prompts ───

/**
 * Per-domain preamble injected into the system prompt when Laya classifies
 * the user's intent. Used by buildSystemPrompt when intentMeta is present.
 * Only active in idle/explore/default phases — not in implement/test.
 */
const DOMAIN_CONTEXT_NOTES = {
  energy_data:       'This task involves energy telemetry normalization. Preserve ODS-E field names and units exactly. Do not rename or reformat telemetry fields without verifying the full OEM schema mapping.',
  notebook_research: 'This task involves Jupyter notebooks. Use configured mcp__jupyter__* tools to inspect notebook structure, manage cells, and execute kernels instead of editing raw .ipynb JSON via file tools.',
  test_debug:        'A test or build is failing. Diagnose the root cause before proposing a fix. Do not suppress errors, skip assertions, or mark tests as passing without running them.',
  architectural:     'This task crosses subsystem boundaries. Preserve existing interfaces and verify all call sites before modifying function signatures or module contracts.',
  infrastructure:    'This task affects deployment configuration. Validate environment variable names and resource names against the documented naming conventions before writing changes.',
}

// ─── Phase system prompts ─────────────────────────────────────

function getPathCoverage(db, conversationId) {
  const rows = db.prepare(`SELECT detail FROM events WHERE conversation_id = ? AND event_type = 'path_coverage' ORDER BY id DESC`).all(conversationId)
  for (const r of rows) {
    try {
      const d = JSON.parse(r.detail || '{}')
      for (const key of ['pathCoverage','path_coverage','coverage']) {
        const n = Number(d?.[key])
        if (Number.isFinite(n)) return n
      }
    } catch {}
  }
  return 0
}

/**
 * Canonical plan template — the single source of truth for the plan gate.
 * Every consumer (planning system prompt, planning user message) renders
 * through this function so the prompt and the gate cannot drift apart.
 *
 * @param {number|null} issueNumber - Recorded issue number for this conversation
 * @returns {string}
 */
export function planTemplate(issueNumber) {
  const ref = Number.isInteger(issueNumber) && issueNumber > 0 ? `#${issueNumber}` : '#<recorded issue number>'
  return `## Issue Reference
${ref}

## Objective
<one sentence describing what you will produce>

## Plan
1. <exact command, script invocation, or file write — not vague intent>
2. <exact command, script invocation, or file write>
...

Rules: every step must name exact paths and commands. Never use "review", "reference", or "based on documentation" as a step.

## Behavioral Specification
Given <precondition>, When <action>, Then <observable outcome>.

## Coverage Matrix
| Scenario | Test File |
| --- | --- |
| <behavior> | <actual regression path> |

## Proof of Success
<specific file or output that will exist when done>`
}

/**
 * Latest issue recorded for a conversation, or null when none has been created.
 *
 * @param {object} db - Store handle
 * @param {string} conversationId
 * @returns {{number: number, file: string|null, url: string|null, backend: string}|null}
 */
export function recordedIssue(db, conversationId) {
  try {
    const row = db.prepare(`SELECT detail FROM events WHERE conversation_id = ? AND event_type = 'issue_created' ORDER BY id DESC LIMIT 1`).get(conversationId)
    const parsed = JSON.parse(row?.detail || '{}')
    if (!parsed || typeof parsed !== 'object' || !Number.isInteger(parsed.issueNumber) || parsed.issueNumber <= 0) return null
    return { number: parsed.issueNumber, file: parsed.file || null, url: parsed.githubUrl || null, backend: parsed.backend || 'local' }
  } catch {
    return null
  }
}

const PHASE_SYSTEM = {
  explore: (cwd, provider, model, date, os, shell, onaInstructions) => `You are ona, an autonomous CLI agent.

You are in EXPLORE phase. Your ONLY job is to find and read files relevant to the task.
- Use Glob, Grep, and Read to explore the codebase
- Read every file that could be relevant to the task
- Do NOT write plans, suggest steps, ask questions, or produce any output other than tool calls
- When you have read everything relevant, output EXACTLY this single line and nothing else:
  Exploration complete.

# Environment
- Working directory: ${cwd}
- Platform: ${os} | Shell: ${shell} | Date: ${date}
- Provider: ${provider} | Model: ${model}${onaInstructions ? `\n\n# Project Instructions\n${onaInstructions}` : ''}`,

  diagnose: (cwd, provider, model, date, os, shell, onaInstructions) => `You are ona, an autonomous CLI agent.

You are in DIAGNOSE phase. Analyze the EXPLORATION EVIDENCE and record a diagnosis.
- You MUST output your diagnosis in EXACTLY this format (after any reasoning):
  ## Observed Behavior
  ## Expected Behavior
  ## Root Cause
  ## Evidence (verbatim lines from the file content provided above)
- Under Evidence, give one verbatim tool-output line per bullet. If root cause remains unknown, say so and continue diagnosis.
- Do NOT use tools in this phase. Do NOT output only reasoning — you must produce the diagnosis text.
- Do NOT include <think> blocks, <thinking> blocks, or any reasoning traces. Output the diagnosis format directly.
# Environment
- Working directory: ${cwd}\n- Platform: ${os} | Shell: ${shell} | Date: ${date}\n- Provider: ${provider} | Model: ${model}${onaInstructions ? `\n\n# Project Instructions\n${onaInstructions}` : ''}`,

  create_issue: (cwd, provider, model, date, os, shell, onaInstructions) => `You are ona, an autonomous CLI agent.

You are in CREATE_ISSUE phase. Prepare a concise issue record from the diagnosis.
- Start with Title: <specific defect>. Use ## Observed Behavior, ## Expected Behavior, ## Evidenced Diagnosis, and ## Acceptance Criteria with task-specific bullets.
# Environment\n- Working directory: ${cwd}\n- Platform: ${os} | Shell: ${shell} | Date: ${date}\n- Provider: ${provider} | Model: ${model}${onaInstructions ? `\n\n# Project Instructions\n${onaInstructions}` : ''}`,

  create_tests: (cwd, provider, model, date, os, shell, onaInstructions) => `You are ona, an autonomous CLI agent.

You are in CREATE_TESTS phase. Follow TDD: create and run tests that reproduce or confirm expected behavior before implementation.
- Confirm the RED state expected by the approved plan.
- Do not edit production code in this phase.
# Environment\n- Working directory: ${cwd}\n- Platform: ${os} | Shell: ${shell} | Date: ${date}\n- Provider: ${provider} | Model: ${model}${onaInstructions ? `\n\n# Project Instructions\n${onaInstructions}` : ''}`,

  verify: (cwd, provider, model, date, os, shell, onaInstructions) => `You are ona, an autonomous CLI agent.

You are in VERIFY phase. Run and review the relevant tests for GREEN evidence.
- Confirm the implementation behavior before safety checks.
# Environment\n- Working directory: ${cwd}\n- Platform: ${os} | Shell: ${shell} | Date: ${date}\n- Provider: ${provider} | Model: ${model}${onaInstructions ? `\n\n# Project Instructions\n${onaInstructions}` : ''}`,

  safety: (cwd, provider, model, date, os, shell, onaInstructions) => `You are ona, an autonomous CLI agent.

You are in SAFETY phase. Evaluate the mandatory safety checkers and path coverage.
- Do not commit until all gates pass.
# Environment\n- Working directory: ${cwd}\n- Platform: ${os} | Shell: ${shell} | Date: ${date}\n- Provider: ${provider} | Model: ${model}${onaInstructions ? `\n\n# Project Instructions\n${onaInstructions}` : ''}`,

  confirm_fix: (cwd, provider, model, date, os, shell, onaInstructions) => `You are ona, an autonomous CLI agent.

You are in CONFIRM_FIX phase. Confirm the completed fix before the terminal handoff.
# Environment\n- Working directory: ${cwd}\n- Platform: ${os} | Shell: ${shell} | Date: ${date}\n- Provider: ${provider} | Model: ${model}${onaInstructions ? `\n\n# Project Instructions\n${onaInstructions}` : ''}`,

  planning: (cwd, provider, model, date, os, shell, onaInstructions, issue) => `You are ona, an autonomous CLI agent.

You are in PLANNING phase. File summaries from exploration are provided below.
Write your plan based ONLY on those summaries. Do NOT use any tools.

Write your plan using EXACTLY this template and nothing else:

${planTemplate(issue?.number)}

# Environment
- Working directory: ${cwd}
- Platform: ${os} | Shell: ${shell} | Date: ${date}
- Provider: ${provider} | Model: ${model}${onaInstructions ? `\n\n# Project Instructions\n${onaInstructions}` : ''}`,

  implement: (cwd, provider, model, date, os, shell, onaInstructions) => `You are ona, an autonomous CLI agent.

You are in IMPLEMENT phase. Execute the approved plan exactly.
- Use Write or Edit to create/modify files
- Use Bash to run commands if needed
- When all implementation work is done, write a one-line summary as your final response: "Done: <what you did>"
- Do not ask questions. Do not explain. Just implement.

# Environment
- Working directory: ${cwd}
- Platform: ${os} | Shell: ${shell} | Date: ${date}
- Provider: ${provider} | Model: ${model}${onaInstructions ? `\n\n# Project Instructions\n${onaInstructions}` : ''}`,

  test: (cwd, provider, model, date, os, shell, onaInstructions) => {
    const mandatoryChecks = getMandatoryToolInstructions('test')
    return `You are ona, an autonomous CLI agent.

You are in TEST phase.
- Run the project tests using Bash
- If tests fail, fix the code and re-run
${mandatoryChecks}
- When all tests pass AND all mandatory checks pass, write a one-line summary as your final response: "Tests passed: <what was verified>"
- Do not ask questions. Do not explain. Just run the tests and checks.

# Environment
- Working directory: ${cwd}
- Platform: ${os} | Shell: ${shell} | Date: ${date}
- Provider: ${provider} | Model: ${model}${onaInstructions ? `\n\n# Project Instructions\n${onaInstructions}` : ''}`
  },

  default: (cwd, provider, model, date, os, shell, onaInstructions) => {
    const availableHints = getAvailableToolHints()
    return `You are ona, an interactive CLI agent that helps users with software engineering tasks.

- Proactively use tools. Do not ask for permission.
- Be concise. Lead with actions, not reasoning.
- Use Read to understand files before editing.
- For discovery — listing files, finding paths, searching file contents — use Glob and Grep, not Bash. Reserve Bash for actual execution: running commands, tests, installs, git operations.
${availableHints}
# Environment
- Working directory: ${cwd}
- Platform: ${os} | Shell: ${shell} | Date: ${date}
- Provider: ${provider} | Model: ${model}${onaInstructions ? `\n\n# Project Instructions\n${onaInstructions}` : ''}`
  },
}

// ─── Phase user message templates ────────────────────────────

export function buildExploreUserMessage(userRequest, cwd = process.cwd()) {
  const base = path.resolve(cwd || process.cwd())
  const repoMapPath = path.join(base, 'docs', 'MAP.md')
  const cacheMapPath = path.join(base, '.ona', 'map', 'map.md')
  const hasRepoMap = fs.existsSync(repoMapPath)
  const hasCacheMap = !hasRepoMap && fs.existsSync(cacheMapPath)
  let registryInstruction
  if (hasRepoMap) {
    registryInstruction = '1. Read docs/MAP.md first to identify the required entry point, contract, and relevant context registry entries.'
  } else if (hasCacheMap) {
    registryInstruction = '1. No docs/MAP.md exists; read .ona/map/map.md first as a compact exploration cache. Treat it as cached guidance, not canonical source documentation.'
  } else {
    registryInstruction = '1. No docs/MAP.md or .ona/map/map.md exists. Build a tiny exploration index in memory (high-signal paths, roots, ignore rules, relevant symbols). You may promote it to .ona/map/map.md only after the operator explicitly approves persisting it (never to the project root).'
  }
  return `Task: ${userRequest}

Explore using the AGENTS.md Phase 1 procedure for this specific task:

${registryInstruction}
2. Do not re-read a file or repeat a search after no new information. If a file has already been logged in this exploration and you do not have a new file-specific reason, stop and hand off.
3. Use grep and glob to find existing patterns only with task keywords or registry-suggested narrow patterns. Whole-file sweeps are prohibited. Unbounded patterns such as .+, .*, ^.?$, or empty strings are invalid.
4. Trace the execution path end to end and read only files directly implicated by the task.
5. If no matching context is found for this task, report that the registry has no corresponding entry, do not broaden into unrelated repository data, and prepare for exploration exhausted handoff. "No matching context in current repo; provide clarification or expanded scope."
6. Compare the documentation, code, configuration, and tests for that path; identify discrepancies before proposing changes.
7. Do not read broad data files, archived docs, or unrelated service directories unless they are specifically named in the execution path.

IMPORTANT: Your task is "${userRequest}". Only read files related to this task.

Use the working directory as the base for all tool calls.
Do NOT guess paths. Only read files that appear in glob/grep results.
When done reading, output EXACTLY:
  Exploration complete.`
}

export function buildDiagnoseUserMessage(filesRead, userRequest, opts = {}) {
  return buildDiagnoseEvidenceMessage(filesRead, userRequest, opts)
}

function computeDiagnoseEvidenceCharBudget(rt) {
  const numCtx = Number(rt?.settings?.model_config?.num_ctx)
  if (Number.isFinite(numCtx) && numCtx > 0) {
    return Math.max(12000, Math.floor(numCtx * 2.0))
  }
  return 80000
}

function buildPlanningUserMessage(summaries, userRequest, issue = null) {
  let fileSection
  if (!summaries || summaries.length === 0) {
    fileSection = '(no files were successfully read during exploration)'
  } else {
    fileSection = summaries.map(({ path, header, summary }) => {
      const parts = [`### ${path}`]
      if (summary) parts.push(`**Relevance:** ${summary}`)
      if (header) parts.push('**File header (first 50 lines):**\n```\n' + header + '\n```')
      return parts.join('\n')
    }).join('\n\n')
  }

  return `Exploration and summarization are complete. Here is what each file contains that is relevant to the task:

${fileSection}

Original task: ${userRequest}

Write your plan using ONLY the content above. Do NOT reference files not listed here. Do NOT use any tools.

${planTemplate(issue?.number)}

Do NOT use any tools. Write the plan only.`
}

function buildCreateTestUserMessage(planContent) {
  return `Per TDD (AGENTS.md Phase 4), create or update behavioral tests now BEFORE modifying production code. Do this without assuming any prior plan approval beyond the current gate.

${planContent}

Write the behavioral test and run it using Bash to confirm it is demonstrably RED (failing for the diagnosed reason). End with "Tests failed: <reason>".`
}

function buildImplementUserMessage(planContent) {
  return `Approved plan:

${planContent}

Implement the plan now using Write, Edit, and Bash as needed.`
}

function buildTestUserMessage() {
  return `Implementation accepted. You MUST run the tests now using Bash before doing anything else. Execute the appropriate test command for this project (e.g. python hello_world.py, pytest, npm test, etc.).`
}

function buildImplementSummaryPrompt(toolResults) {
  return `You just completed the implementation. Here is what actually happened:

${toolResults}

Fill in this summary using ONLY the information above — do not invent anything:

## Files Changed
- <file path>: <what was done to it>

## Result
<one sentence: what was produced>`
}

function buildTestSummaryPrompt(toolResults) {
  return `You just ran the tests. Here is what actually happened:

${toolResults}

Fill in this summary using ONLY the information above — do not invent anything:

## Tests Run
<command that was executed>

## Result
<one sentence: passed or failed, what was verified>`
}

export function buildSystemPrompt(cwd, provider, model, phase, onaInstructions, injectedTools = null, intentMeta = null, context = null) {
  const os = process.platform === 'darwin' ? 'macOS' : process.platform === 'win32' ? 'Windows' : 'Linux'
  const shell = process.env.SHELL?.split('/').pop() || 'sh'
  const date = new Date().toISOString().split('T')[0]
  const ticks = String.fromCharCode(96, 96, 96)
  const LANGUAGE_LOCK = 'Always respond in English.'

  const issue = context?.issue || null
  // Non-SDLC turn (operator declined the SDLC gate): the workspace AGENTS.md
  // carries SDLC phase-anchor mandates (e.g. "Begin every response with
  // [CURRENT PHASE: ...]") that turned declined turns into prose-only Phase-1
  // narration with zero tool calls. Suppress onaInstructions for this idle
  // turn and say so explicitly; governed phases pass no flag (verbatim).
  const nonSdlcTurn = context?.nonSdlcTurn === true && phase === 'idle'
  const builder = PHASE_SYSTEM[phase] || PHASE_SYSTEM.default
  let prompt = builder(cwd, provider, model, date, os, shell, nonSdlcTurn ? null : onaInstructions, issue)

  // #22: Explicit grounded facts prevent reasoning models from spending tokens
  // debating their own awareness of date, cwd, or environment.
  prompt += `\n\n[GROUNDED FACTS]\nDate: ${date}\nWorking directory: ${cwd}\nPlatform: ${os} | Shell: ${shell}`
  if (nonSdlcTurn) {
    prompt += `\n\n[SDLC DISABLED]\nThe SDLC workflow is disabled for this turn (operator declined it). Execute tools directly (Read, Glob, Grep, Write, Edit, Bash) with no phase-banner headers until the task is complete. Do not emit SEARCH/REPLACE diff blocks; make changes with the Write/Edit tools.`
  } else {
    // AGENTS.md Commandment 11 + Phase 3: issue-first auth / fallback guidance.
    prompt += `\n\n[ISSUE WORKFLOW POLICY]\nCreate the GitHub issue for this repository first. If the directory is not a git repository or the GitHub CLI cannot authenticate, the harness records a tracked markdown issue under .issues/ instead. The harness performs this publication — do not attempt to run gh or write the issue yourself. Never search for, read, or log token files.`
  }

  // Phase 3→4→5 continuity: the recorded issue identity must reach the phases
  // that must consume it (RED test authoring and plan authoring).
  if (issue && !nonSdlcTurn) {
    prompt += `\n\n[RECORDED ISSUE]\n#${issue.number}${issue.url ? ` (${issue.url})` : ''}${issue.file ? `\nTracked artifact: ${issue.file}` : ''}`
    if (phase === 'create_tests') prompt += `\nWrite the RED behavioural test for issue #${issue.number}: reference #${issue.number} in the test file header and assert the documented defect. Do not modify production code.`
    if (phase === 'planning') prompt += `\nUse #${issue.number} verbatim as the body of the "## Issue Reference" section.`
  }

  // Inject intent-shaped task context preamble for idle/explore/default phases.
  // Not injected in implement/test/planning — those phases use generated template
  // messages that carry no real user intent signal. Never on a declined
  // (non-SDLC) turn: the operator declined the governed workflow, so its
  // System-1 task-context framing must not leak into the wire prompt (I-2).
  if (!nonSdlcTurn && intentMeta && ['idle', 'explore', 'default'].includes(phase)) {
    const domainNote = DOMAIN_CONTEXT_NOTES[intentMeta.task_domain] || ''
    const contextLines = [
      '[TASK CONTEXT — System 1]',
      `Domain: ${intentMeta.task_domain} | Scope: ${intentMeta.task_scope}`,
    ]
    if (intentMeta.requires_domain_context) {
      contextLines.push('Domain context: required — apply ODSE schema invariants and energy asset constraints precisely.')
    }
    if (domainNote) contextLines.push(domainNote)
    contextLines.push('--------------------------------------------------')
    prompt = contextLines.join('\n') + '\n\n' + prompt
  }

  // Pin output language for multilingual models (e.g. Qwen) that otherwise code-switch.
  if (!prompt.includes(LANGUAGE_LOCK)) {
    const nl = prompt.indexOf('\n')
    prompt = nl === -1
      ? `${prompt}\n\n${LANGUAGE_LOCK}`
      : `${prompt.slice(0, nl)}\n\n${LANGUAGE_LOCK}${prompt.slice(nl)}`
  }

  if (injectedTools && injectedTools.length > 0) {
    prompt += `\n\n# MANDATORY: Tool Calling Format
Your environment requires JSON tool calls in markdown blocks:
${ticks}json
{"tool": "ToolName", "input": {"param": "value"}}
${ticks}

Available Tools:
${injectedTools.map(t => `- ${t.function.name}: ${t.function.description} (Schema: ${JSON.stringify(t.function.parameters.properties)})`).join('\n')}`
  }

  return prompt
}

function buildXmlToolInstructions(tools, phase, nonSdlcTurn = false) {
  if (phase === 'planning' || !tools || tools.length === 0) return ''

  const KEY_TOOLS = ['Write', 'Read', 'Glob', 'Grep', 'Edit', 'Bash']
  const examples = tools
    .filter(t => KEY_TOOLS.includes(t.function?.name))
    .map(t => {
      const fn  = t.function
      const req = fn.parameters?.required || []
      const props = fn.parameters?.properties || {}
      const args = Object.entries(props)
        .filter(([k]) => req.includes(k))
        .map(([k, v]) => `    "${k}": "${v.type === 'integer' ? '0' : '...'}"`)
        .join(',\n')
      // Optional-but-common fields, hinted for the 6 keyed tools (I-8):
      // Read offset/limit (re-read with an offset to continue past a cap),
      // Grep output_mode/path/head_limit.
      const optionalHints = {
        Read: '"offset": 0, "limit": 0',
        Grep: '"path": "...", "output_mode": "content", "head_limit": 250',
      }[fn.name]
      const argsWithOptional = optionalHints ? `${args},\n    ${optionalHints}` : args
      return `[TOOL_CALL]\n{"name": "${fn.name}", "arguments": {\n${argsWithOptional}\n}}\n[/TOOL_CALL]`
    })
    .join('\n\n')

  const allNames = tools.filter(t => t.function?.name).map(t => t.function.name).join(', ')

  const firstActionRule = nonSdlcTurn === true && phase === 'idle'
    ? `- FIRST ACTION: when the user asks to inspect files or write/create a document, emit a [TOOL_CALL] block as your first action — no preamble, no phase-banner header, no plan narration.${'\n'}`
    : ''

  return `\n\n# Tool Calling Format\n\nTo call a tool, emit a [TOOL_CALL] block containing a valid JSON object. Do NOT use XML tags inside the block.\n\nExamples:\n\n${examples}\n\nAll available tools: ${allNames}\n\nRules:\n${firstActionRule}- Emit strictly [TOOL_CALL] {"name": "...", "arguments": {...}} [/TOOL_CALL]. Do NOT use <arguments> or XML tags.\n- Escape all double quotes inside command strings (e.g., "echo \\"---LOG---\\"").\n- One tool call per response. After tool use is complete, write your final answer as plain text.`
}


function filterToolsByPhase(tools, phase, db, conversationId, rt = null) {
  // Non-SDLC declined turn (idle, operator said no): expose the standard
  // interactive toolset -- Read/Glob/Grep/Write/Edit/Bash etc. -- with no
  // SDLC idle restriction (the Allow prompt remains the gate). Governed
  // phases and non-declined idle keep the restriction below verbatim.
  if (phase === 'idle' && rt?._nonSdlcTurn === true) {
    return tools
  }
  if (phase === 'explore') {
    return tools.filter(t => {
      const name = t.name || t.function?.name
      return isExplorePermittedTool(name)
    })
  }
  if (phase === 'planning' || phase === 'diagnose') {
    return []
  }
  return tools.filter(t => !planningGateDeniesTool(db, conversationId, t.name || t.function?.name))
}

const sessionTokens = new Map()

export function getSessionTokens(sessionId) {
  return sessionTokens.get(sessionId) || { input: 0, output: 0, calls: 0 }
}

function trackTokens(sessionId, inputTokens, outputTokens) {
  const prev = sessionTokens.get(sessionId) || { input: 0, output: 0, calls: 0 }
  sessionTokens.set(sessionId, {
    input: prev.input + (inputTokens || 0),
    output: prev.output + (outputTokens || 0),
    calls: prev.calls + 1,
  })
}

function makeAnthropicClient(cred, fetchImpl = globalThis.fetch) {
  const baseURL = anthropicBaseUrl()
  if (cred.mode === 'bearer') return new Anthropic({ authToken: cred.secret, apiKey: null, baseURL, defaultHeaders: { 'anthropic-beta': 'oauth-2025-04-20' }, fetch: fetchImpl })
  if (cred.mode === 'api_key') return new Anthropic({ apiKey: cred.secret, baseURL, fetch: fetchImpl })
  throw new Error('No credentials for the active model provider')
}

function activeProvider(settings) {
  return settings?.model_config?.provider || 'claude_code_subscription'
}

async function toolsForProvider(provider, settings, nativeToolSupport = true) {
  const coreOnly = provider === 'lm_studio_local' || (provider === 'ollama' && !nativeToolSupport)
  const mcpTools = await getMcpToolDefinitions(settings)

  const anthropicBase = coreOnly
    ? anthropicToolDefinitions().filter(t => LOCAL_CORE_TOOLS.has(t.name))
    : anthropicToolDefinitions()

  const openaiBase = coreOnly
    ? openAICompatToolDefinitions().filter(t => LOCAL_CORE_TOOLS.has(t.function.name))
    : openAICompatToolDefinitions()

  // Append MCP tools as Anthropic-format and OpenAI-compat-format entries
  const anthropicMcp = mcpTools  // already Anthropic format from getMcpToolDefinitions
  const openaiMcp = mcpTools.map(t => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.input_schema },
  }))

  return {
    anthropic: [...anthropicBase, ...anthropicMcp],
    openai: [...openaiBase, ...openaiMcp],
  }
}

const ollamaCapabilityCache = new Map()

async function detectOllamaToolSupport(baseUrl, modelName, signal) {
  const key = `${baseUrl}::${modelName}`
  if (ollamaCapabilityCache.has(key)) return ollamaCapabilityCache.get(key)

  let result = true
  try {
    const apiBase = baseUrl.replace(/\/v1\/?$/, '').replace(/\/+$/, '')
    // #22: compose rt.signal with the 3 s timeout so Esc cancels the probe immediately
    const timeoutSignal = AbortSignal.timeout(3000)
    const fetchSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
    const resp = await fetch(`${apiBase}/api/show`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: modelName }),
      signal: fetchSignal,
    })
    if (!resp.ok) { result = true }
    else {
      const data = await resp.json()
      result = !!(
        data.template?.includes('.Tools') ||
        data.modelfile?.includes('.Tools') ||
        data.capabilities?.includes('tools')
      )
    }
  } catch (e) {
    // #22: re-throw user aborts — don't swallow as "assume native"
    if (e?.name === 'AbortError') throw e
    result = true
  }

  ollamaCapabilityCache.set(key, result)
  return result
}

function mapAnthropicContent(content) {
  return content.map(b => {
    if (b.type === 'text') return { type: 'text', text: b.text }
    if (b.type === 'tool_use') return { type: 'tool_use', id: b.id, name: b.name, input: b.input || {} }
    return null
  }).filter(Boolean)
}

function classifyError(e) {
  const msg = String(e?.message || e).toLowerCase()
  if (msg.includes('401')) return 'authentication_failed'
  if (msg.includes('429')) return 'rate_limit'
  if (msg.includes('404')) return 'model_not_found'
  if (msg.includes('500') || msg.includes('503')) return 'server_error'
  return 'unknown'
}

/** Re-throw user aborts so Esc is not swallowed as a soft model failure (issue #7). */
function rethrowIfAborted(e) {
  if (!isAbortError(e)) return
  if (e.name === 'AbortError') throw e
  const err = new Error('abort')
  err.name = 'AbortError'
  err.cause = e
  throw err
}

async function askHuman(io, q, toolName = null) {
  // Non-TTY policy (I-12, approved): when stdin is not a TTY there is no
  // operator at the prompt, so mutating tools (Write/Edit/Bash) are denied
  // by default — only the explicit --yes flag / NEHANDA_AUTO_APPROVE=1
  // opts in. Read-only asks never reach here (auto-allowed), so a bare
  // `true` for them is unchanged. A provided io.ask always wins (tests,
  // bridges) — this branch is only the no-ask headless default.
  if (!process.stdin.isTTY) {
    const mutating = new Set(['Write', 'Edit', 'Bash'])
    if (toolName && mutating.has(toolName)) {
      const autoApprove = (process.argv?.includes('--yes') || process.env.NEHANDA_AUTO_APPROVE === '1')
      if (!autoApprove) {
        io?.println?.(`[permission] Denied (non-interactive): ${toolName} requires approval; set NEHANDA_AUTO_APPROVE=1 or pass --yes in non-TTY mode.`)
        return false
      }
    }
    return true
  }
  if (io?.ask) { const ans = await io.ask(q); return ans != null && ans.trim().toLowerCase().startsWith('y') }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  return new Promise(resolve => {
    rl.question(q, ans => { rl.close(); resolve(/^y(es)?$/i.test(String(ans || '').trim())) })
  })
}

function parseManualToolCalls(text, rejected = null) {
  const calls = []
  const ticks = String.fromCharCode(96, 96, 96)
  const pattern = ticks + '(?:json)?\\s*(\\{[\\s\\S]*?\\})\\s*' + ticks
  const blockRegex = new RegExp(pattern, 'g')
  let match
  while ((match = blockRegex.exec(text)) !== null) {
    try {
      const parsed = JSON.parse(match[1].trim())
      if (parsed.tool) {
        calls.push({ type: 'tool_use', id: `manual-${Math.random().toString(36).slice(2, 9)}`, name: parsed.tool, input: parsed.input || {} })
      }
    } catch {
      // I-8: a ```json block that fails to parse is a dropped tool call the
      // model must hear about — record it for synthetic feedback instead of
      // silently skipping (zero-call turns otherwise end with no signal).
      if (Array.isArray(rejected)) rejected.push({ name: (match[1].match(/"tool"\s*:\s*"([A-Za-z_][\w-]*)"/)?.[1]) || 'unknown', reason: 'unparseable JSON in fenced tool block' })
    }
  }
  return calls
}

function parseXmlToolCalls(text, knownToolNames = null, rejected = null) {
  if (!text || !text.includes('[TOOL_CALL]')) return []
  const calls = []
  const reject = (name, reason) => { if (Array.isArray(rejected)) rejected.push({ name: name || 'unknown', reason }) }

  let cursor = 0
  while (true) {
    const startIdx = text.indexOf('[TOOL_CALL]', cursor)
    if (startIdx === -1) break

    const contentStart = startIdx + '[TOOL_CALL]'.length
    let endIdx = text.indexOf('[/TOOL_CALL]', contentStart)
    if (endIdx === -1) {
      endIdx = text.length
    }

    cursor = endIdx + (endIdx === text.length ? 0 : '[/TOOL_CALL]'.length)

    let raw = text.slice(contentStart, endIdx).trim()
    if (!raw) { reject('unknown', 'empty [TOOL_CALL] block'); continue }

    raw = raw.replace(/<\/?arguments>/g, '').replace(/<\/?tool_call>/g, '').trim()

    const firstBrace = raw.indexOf('{')
    const lastBrace = raw.lastIndexOf('}')

    if (firstBrace === -1) { reject('unknown', 'no JSON object in [TOOL_CALL] block'); continue }

    if (lastBrace > firstBrace) {
      raw = raw.slice(firstBrace, lastBrace + 1)
    } else {
      raw = raw.slice(firstBrace)
    }

    // Repair the `{"ToolName", "arguments": {...}}` shorthand — model drops
    // the "name": key and leaves the tool name as a bare leading string.
    raw = raw.replace(/^\{\s*"([A-Za-z_][\w-]*)"\s*,/, '{"name":"$1",')

    let parsed = null
    let braceRepaired = false
    try {
      parsed = JSON.parse(raw)
    } catch {
      let openBraces = 0, openBrackets = 0
      for (const ch of raw) {
        if (ch === '{') openBraces++
        else if (ch === '}') openBraces--
        else if (ch === '[') openBrackets++
        else if (ch === ']') openBrackets--
      }

      let repaired = raw
      while (openBrackets > 0) { repaired += ']'; openBrackets-- }
      while (openBraces > 0) { repaired += '}'; openBraces-- }

      try {
        parsed = JSON.parse(repaired)
        braceRepaired = true
      } catch {
        reject((raw.match(/"name"\s*:\s*"([A-Za-z_][\w-]*)"/)?.[1]) || 'unknown', 'unparseable JSON (possibly truncated by the output limit)')
        continue
      }
    }

    if (!parsed || typeof parsed !== 'object') { reject('unknown', 'tool call is not a JSON object'); continue }

    const rawName = parsed.name || parsed.tool
    if (!rawName || typeof rawName !== 'string') { reject('unknown', 'missing tool name'); continue }
    // I-9: canonicalize BEFORE the known-name filter so XML aliases
    // (WriteFile -> Write) rescue identically to the native path; the
    // canonical name is what executes and what re-enters the transcript.
    const name = canonicalToolName(rawName)
    if (knownToolNames && knownToolNames.size > 0 && !knownToolNames.has(name)) {
      reject(rawName, `unknown tool ${rawName}`)
      continue
    }

    const args = parsed.arguments || parsed.input
    const input = (args && typeof args === 'object' && !Array.isArray(args)) ? args : {}
    // I-8/I-10: a brace-repaired call was truncated mid-generation. Tag it
    // so execution can note the risk (a Write may carry partial content)
    // instead of silently executing corruption. The tag is stripped in
    // executeToolUses before dispatch.
    if (braceRepaired) input._repaired = true

    calls.push({
      type: 'tool_use',
      id: `tc-${Math.random().toString(36).slice(2, 9)}`,
      name,
      input,
    })
  }

  return calls
}

function sanitizeModelText(text) {
  if (!text) return text
  return text
    .replace(/<[｜|]begin[▁_]of[▁_]sentence[｜|]>/g, '')
    .replace(/<[｜|]end[▁_]of[▁_]sentence[｜|]>/g, '')
    .replace(/<\|im_start\|>\w*/g, '')
    .replace(/<\|im_end\|>/g, '')
    .trim()
}

function sanitizeMessages(messages) {
  return messages.map(m => {
    if (typeof m.content === 'string') {
      return { ...m, content: sanitizeModelText(m.content) }
    }
    if (Array.isArray(m.content)) {
      return {
        ...m,
        content: m.content.map(block => {
          if (typeof block === 'string') return sanitizeModelText(block)
          if (block?.text) return { ...block, text: sanitizeModelText(block.text) }
          if (block?.content && typeof block.content === 'string') return { ...block, content: sanitizeModelText(block.content) }
          return block
        }),
      }
    }
    return m
  })
}

export function extractFilesRead(db, sessionId, conversationId = null, cwd = null) {
  return collectAuthoritativeEvidence(db, sessionId, conversationId, cwd)
}

async function summarizeFilesAnthropicForTask(client, rt, filesRead, userRequest, io) {
  if (!filesRead.length) return []
  const summaries = []

  for (const { path, content, header } of filesRead) {
    if (io.spinner) io.spinner.start(`Summarising ${path.split('/').pop()}`)
    const prompt = `File path: ${path}

File content:
\`\`\`
${content}
\`\`\`

Task: ${userRequest}

In 4-6 sentences, what does this file tell you that is directly relevant to accomplishing the task?
Focus on: exact script names, function signatures, argument names, expected file paths, output locations, prerequisites, and any constraints.
If this file is not relevant to the task, say "Not relevant" and nothing else.`

    try {
      const response = await client.messages.create({
        model: rt._model,
        max_tokens: 512,
        messages: [{ role: 'user', content: prompt }],
      }, { signal: rt.signal })
      const summary = sanitizeModelText(response.content?.[0]?.text || '')
      trackTokens(rt.sessionId, response.usage?.input_tokens, response.usage?.output_tokens)
      if (summary && !/^not relevant/i.test(summary)) {
        summaries.push({ path, header, summary })
      }
    } catch (e) {
      rethrowIfAborted(e)
      summaries.push({ path, header, summary: '(summarization failed — see header)' })
    }
    if (io.spinner) io.spinner.stop()
  }

  return summaries
}

async function summarizeFilesOpenAICompatForTask(baseUrl, apiKey, rt, filesRead, userRequest, io) {
  if (!filesRead.length) return []
  const summaries = []

  for (const { path, content, header } of filesRead) {
    if (io.spinner) io.spinner.start(`Summarising ${path.split('/').pop()}`)
    const prompt = `File path: ${path}

File content:
\`\`\`
${content}
\`\`\`

Task: ${userRequest}

In 4-6 sentences, what does this file tell you that is directly relevant to accomplishing the task?
Focus on: exact script names, function signatures, argument names, expected file paths, output locations, prerequisites, and any constraints.
If this file is not relevant to the task, say "Not relevant" and nothing else.`

    try {
      const out = await streamOpenAIChatCompletion({
        baseUrl, apiKey,
        model: rt._model,
        messages: [{ role: 'user', content: prompt }],
        tools: [],
        io,
        bufferOutput: true,
        maxTokens: 512,
        numCtx: rt.settings?.model_config?.num_ctx,
        signal: rt.signal,
      })
      const summary = sanitizeModelText(out.bufferedText || '')
      if (out.usage) trackTokens(rt.sessionId, out.usage.prompt_tokens, out.usage.completion_tokens)
      if (summary && !/^not relevant/i.test(summary)) {
        summaries.push({ path, header, summary })
      }
    } catch (e) {
      rethrowIfAborted(e)
      summaries.push({ path, header, summary: '(summarization failed — see header)' })
    }
    if (io.spinner) io.spinner.stop()
  }

  return summaries
}

async function evaluateAndEnterDiagnose(db, rt, io, userRequest, summarizeFn) {
  const evidenceItems = collectAuthoritativeEvidence(db, rt.sessionId, rt.conversationId, rt.cwd)
  const sufficiency = await assessExplorationSufficiency(db, rt, evidenceItems, userRequest)

  if (!sufficiency.sufficient) {
    rt._lastUnmetRequirement = sufficiency.unmetRequirement
    try {
      withTransaction(db, () => {
        db.prepare(`INSERT INTO events (conversation_id, session_id, event_type, detail) VALUES (?, ?, 'exploration_rejected', ?)`)
          .run(rt.conversationId, rt.sessionId || null, JSON.stringify({
            unmetRequirement: sufficiency.unmetRequirement,
            missingTargets: sufficiency.missingTargets || [],
            files: sufficiency.files || [],
          }))
      })
    } catch {}
    io?.println?.(`[explore] Remains open: ${sufficiency.unmetRequirement}`)
    return false
  }

  io?.println?.(`✓ Exploration complete. Summarising ${evidenceItems.length} evidence item(s)...`)
  const summaries = await summarizeFn(evidenceItems)
  // #11: persist summaries so a failed planning turn can be retried without re-exploration.
  upsertSummary(db, rt.conversationId, JSON.stringify(summaries))
  appendEntry(db, rt.sessionId, 'user', makeUserPayload(buildDiagnoseUserMessage(evidenceItems, userRequest, {
    maxEvidenceChars: computeDiagnoseEvidenceCharBudget(rt),
    cwd: rt.cwd,
  })))
  const exploreDigest = sufficiency.files.join(' → ') || 'none'
  upsertPinnedContext(db, rt.sessionId, 'explore_candidates_snapshot', exploreDigest)
  withTransaction(db, () => {
    db.prepare(`INSERT INTO events (conversation_id, event_type, detail) VALUES (?, 'exploration_complete', ?)`).run(
      rt.conversationId,
      JSON.stringify({
        basis: 'explore_gate',
        sufficient: true,
        sourceBacked: true,
        rationale: sufficiency.rationale,
        files: sufficiency.files,
        evidenceSources: sufficiency.evidenceSources,
      })
    )
  })
  const transitioned = setPhase(db, rt.conversationId, 'diagnose', 'explore_complete')
  if (!transitioned) {
    io?.println?.('[explore] Transition to diagnose rejected by workflow gate.')
    return false
  }
  io?.println?.('Entering diagnose phase.')
  return true
}

async function exploreGateAnthropic(db, rt, io, client, userRequest) {
  return evaluateAndEnterDiagnose(
    db, rt, io, userRequest,
    (items) => summarizeFilesAnthropicForTask(client, rt, items.filter(i => i.kind === 'read'), userRequest, io)
  )
}

export async function exploreGateOpenAICompat(db, rt, io, provider, baseUrl, apiKey, userRequest) {
  return evaluateAndEnterDiagnose(
    db, rt, io, userRequest,
    (items) => summarizeFilesOpenAICompatForTask(baseUrl, apiKey, rt, items.filter(i => i.kind === 'read'), userRequest, io)
  )
}

export async function diagnoseGate(db, rt, io, text) {
  const authoritativeItems = collectAuthoritativeEvidence(db, rt.sessionId, rt.conversationId, rt.cwd)
  const dispatchManifest = loadDiagnoseDispatchManifest(db, rt, authoritativeItems)
  const validation = await validateDiagnosisReport(db, rt, text, authoritativeItems, dispatchManifest)
  const phaseMeta = rt._lastPhaseMeta?.phase === 'diagnose' ? rt._lastPhaseMeta : null
  validation.finishReason = phaseMeta?.finishReason || null
  validation.emptyResponse = !String(text || '').trim()
  rt._lastDiagnosisValidation = validation

  if (!validation.ok) {
    const truncatedHint = (validation.finishReason === 'length' && validation.emptyResponse)
      ? '\nPrevious response exhausted its token limit during reasoning before emitting any diagnosis text. Keep reasoning brief (2-3 sentences) and immediately output all four required sections.\n'
      : ''
    const feedback = `[diagnose] Remains open: diagnosis not accepted (${validation.reason}).${truncatedHint}
Required format:
  ## Observed Behavior
  ## Expected Behavior
  ## Root Cause
  ## Evidence (verbatim lines from the file content provided above)

Common issues:
  - Missing or empty sections
  - Observed === Expected (no actual discrepancy identified)

Review the EXPLORATION EVIDENCE section above and ground the root cause in the cited evidence.`
    rt._lastDiagnosisFeedback = feedback
    io?.println?.(feedback)
    return false
  }

  withTransaction(db, () => {
    db.prepare(`INSERT INTO events (conversation_id, event_type, detail) VALUES (?, 'diagnosis_recorded', ?)`)
      .run(rt.conversationId, JSON.stringify({
        diagnosis: validation.cleaned,
        references: validation.references,
        status: 'confirmed',
        dispatchManifestSha256: dispatchManifest?.outboundSha256 || null,
      }))
  })
  const transitioned = setPhase(db, rt.conversationId, 'create_issue', 'diagnosis_recorded')
  if (!transitioned) {
    io?.println?.('[diagnose] Transition to create_issue rejected by workflow gate.')
    return false
  }
  io && typeof io.println === 'function' && io.println('Entering create_issue phase.')
  return true
}

export async function createIssueGate(db, rt, io, text) {
  const report = parseIssueReport(text)
  const recorded = db.prepare(`SELECT detail FROM events WHERE conversation_id = ?
    AND event_type = 'diagnosis_recorded' ORDER BY id DESC LIMIT 1`).get(rt.conversationId)
  let diagnosis
  try { diagnosis = JSON.parse(recorded?.detail) } catch {}
  if (!report || diagnosis?.status !== "confirmed" || !diagnosis.diagnosis) {
    io?.println?.("[create_issue] Supply a task-specific report and a confirmed diagnosis before publication.")
    return false
  }
  const { title, observed, expected, acceptanceCriteria } = report
  const evidencedDiagnosis = diagnosis.diagnosis
  const criteria = acceptanceCriteria.map(ac => `- [ ] ${ac}`).join("\n")
  const githubBody = `## Observed Behavior\n${observed}\n\n## Expected Behavior\n${expected}\n\n## Evidenced Diagnosis\n${evidencedDiagnosis}\n\n## Acceptance Criteria\n${criteria}`
  const github = publishToGitHub(rt.cwd, { title, body: githubBody })
  const issue = createIssue(rt.cwd, {
    title, observed, expected, diagnosis: evidencedDiagnosis, acceptanceCriteria,
    github: github.ok ? github : null,
  })
  withTransaction(db, () => {
    db.prepare(`INSERT INTO events (conversation_id, event_type, detail) VALUES (?, 'issue_created', ?)`).run(
      rt.conversationId,
      JSON.stringify({
        issueNumber: issue.number,
        file: issue.file,
        backend: github.ok ? 'github' : 'local',
        githubNumber: github.ok ? github.number : null,
        githubUrl: github.ok ? github.url : null,
      })
    )
  })
  setPhase(db, rt.conversationId, 'create_tests', 'issue_created')
  io && typeof io.println === 'function' && io.println(github.ok
    ? `✓ GitHub issue created: ${github.url}\n✓ Tracking artifact: ${issue.file}`
    : `✓ Issue recorded locally (fallback: ${github.reason}): ${issue.file}`)
  return true
}

export async function createTestsGate(db, rt, io, text) {
  let redEvidence = getOriginalRedEvidence(db, rt.conversationId)
  // A tool execution may have already persisted a genuine failing run (source
  // "tool_boundary"). Durably associate that real evidence before planning.
  if (redEvidence && Number(redEvidence.exit_code) !== 0 &&
      String(redEvidence.source || 'manual') === 'tool_boundary') {
    recordRedTestEvidence(db, rt.conversationId, {
      command: redEvidence.command,
      exit_code: redEvidence.exit_code,
      output_digest: redEvidence.output_digest,
      source: 'manual',execution:redEvidence.execution,
    })
    redEvidence = getOriginalRedEvidence(db, rt.conversationId)
  }
  if (!redEvidence || Number(redEvidence.exit_code) === 0) {
    if (io && typeof io.println === 'function') {
      io.println('[create_tests] Cannot advance: no RED test execution was recorded.')
      io.println('  The phase is paused, not lost — the conversation stays in create_tests.')
      const attempt = db.prepare(`SELECT detail FROM events WHERE conversation_id = ?
        AND event_type = 'create_tests_attempt' ORDER BY id DESC LIMIT 1`).get(rt.conversationId)
      if (attempt) {
        const { command, reason } = JSON.parse(attempt.detail)
        io.println(`  Last attempt: ${command}\n  Obstruction: ${reason}`)
      }
      io.println('  Run the behavioral test with the project runner after addressing the obstruction.')
    }
    return false
  }
  if(!setPhase(db, rt.conversationId, 'planning', 'red_tests_confirmed'))return false
  const summaries=db.prepare('SELECT content FROM summaries WHERE conversation_id=?').get(rt.conversationId)?.content
  let files=[];try{files=JSON.parse(summaries||'[]')}catch{}
  const issue=recordedIssue(db,rt.conversationId)
  const issueLine=issue?`#${issue.number}${issue.url?` (${issue.url})`:''}`:'none'
  appendEntry(db,rt.sessionId,'user',makeUserPayload(buildPlanningUserMessage(files,rt._userText||'',issue)+'\nRecorded issue: '+issueLine+'\nOriginal RED execution: '+redEvidence.command+'\n'+redEvidence.output_digest))
  io && typeof io.println === 'function' && io.println('✓ RED confirmed. Entering planning phase.')
  return true
}

export async function verifyGate(db, rt, io, text) {
  const hasGreen=getCurrentGreenEvidence(db,rt.conversationId)
  if (!hasGreen) {
    io && typeof io.println === 'function' && io.println('[verify] GREEN test result is required before safety phase.')
    return false
  }
  setPhase(db, rt.conversationId, 'safety', 'verify_green')
  return true
}

export async function safetyGate(db, rt, io, text) {
  const result = await runSafetyChecks(db, rt, io)
  const checkerRows = db.prepare(`SELECT detail FROM events WHERE conversation_id = ? AND event_type = 'safety_checker'`).all(rt.conversationId)
  const passed = new Set()
  for (const row of checkerRows) {
    try {
      const detail = JSON.parse(row.detail || '{}')
      if (detail.passed === true) passed.add(detail.checkerName || detail.checker || detail.checker_id)
    } catch {}
  }
  let coverage = 0
  const branchCoverage = collectBranchCoverage(db, rt)
  if (branchCoverage.accepted) {
    coverage = Number(branchCoverage.ratio) * 100
  }
  if (!Number.isFinite(coverage) || coverage < 70) {
    withTransaction(db, () => {
      db.prepare(`INSERT INTO events (conversation_id, event_type, detail) VALUES (?, 'coverage_evidence_missing', ?)`).run(
        rt.conversationId,
        JSON.stringify({ measured: false, blocking: true, threshold: 70, observed: Number.isFinite(coverage) ? coverage : null, reason: 'qualifying measured path coverage evidence absent' })
      )
    })
    coverage = 0
  }
  if (result.passed && hasCurrentSafetyChecks(db,rt.conversationId) && coverage >= 70) {
    const advanced = setPhase(db, rt.conversationId, 'confirm_fix', 'safety_complete')
    if (!advanced) return false
    io && typeof io.println === 'function' && io.println('✓ Safety checks passed. Entering confirm_fix phase.')
    return true
  }
  return false
}

export async function confirmFixGate(db, rt, io, text) {
  const answer = io && io.ask
    ? await io.ask('Confirm fix and allow commit? [y/N] ')
    : 'n'
  if (!/^y(es)?$/i.test(String(answer || '').trim())) {
    try {
      withTransaction(db, () => {
        db.prepare(`INSERT INTO events (conversation_id, session_id, event_type, detail) VALUES (?, ?, 'fix_rejected', ?)`).run(
          rt.conversationId,
          rt.sessionId || null,
          JSON.stringify({ approved: false, refused: true, operatorAnswer: String(answer || '').trim(), reason: 'operator declined fix' })
        )
      })
    } catch (err) {
      try { io && typeof io.println === 'function' && io.println(`[confirm_fix] Refusal event could not be persisted: ${err && err.message ? err.message : err}`) } catch {}
    }
    io && typeof io.println === 'function' && io.println('Confirmation rejected. Remaining in confirm_fix phase.')
    return false
  }
  withTransaction(db, () => {
    db.prepare(`INSERT INTO events (conversation_id, event_type, detail) VALUES (?, 'fix_confirmed', ?)`).run(
      rt.conversationId,
      JSON.stringify({ approved: true })
    )
  })
  if(!setPhase(db, rt.conversationId, 'done', 'fix_confirmed'))return false
  io && typeof io.println === 'function' && io.println('✓ Fix confirmed. Entering done phase.')
  return true
}


function planIssueReferenceMatches(db, rt, planText) {
  const clean = sanitizeModelText(planText)
  try {
    const issueRow = db.prepare(
      `SELECT detail FROM events WHERE conversation_id = ? AND event_type = 'issue_created' ORDER BY id DESC LIMIT 1`
    ).get(rt.conversationId)
    if (!issueRow || !issueRow.detail) return true
    const parsed = JSON.parse(issueRow.detail)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Number.isInteger(parsed.issueNumber) || parsed.issueNumber <= 0) return true
    const actualIssueNumber = parsed.issueNumber
    const allowedNumbers = new Set([actualIssueNumber])
    try {
      if (parsed.file && typeof parsed.file === 'string' && fs.existsSync(parsed.file)) {
        const issueContent = fs.readFileSync(parsed.file, 'utf8')
        for (const m of issueContent.matchAll(/#(\d+)/g)) allowedNumbers.add(Number(m[1]))
      }
    } catch {}
    const issueSectionMatch = clean.match(/##\s*Issue Reference\b([\s\S]*?)(?=##\s|$)/i)
    const searchSpace = issueSectionMatch ? issueSectionMatch[1] : clean
    const referenced = [...searchSpace.matchAll(/#(\d+)/g)].map((m) => Number(m[1]))
    if (referenced.length === 0) return false
    if (referenced.some((n) => !allowedNumbers.has(n))) return false
    return true
  } catch {
    return true
  }
}

export async function planGate(db, rt, io, planText) {
  const clean = sanitizeModelText(planText)
  if (!clean) {
    io.println('\n[planning] Model produced no plan text — response empty after reasoning-strip.')
    return false
  }

  // AGENTS.md Phase 4: require pre-recorded failing (RED) behavior before plan approval.
  const redEvidence = getOriginalRedEvidence(db, rt.conversationId)
  if (!redEvidence || Number(redEvidence.exit_code) === 0) {
    io.println('\n[planning] Plan rejected: RED test evidence is required before planning approval.')
    return false
  }

  // AGENTS.md Phase 5/6: reject plans that lack substantive issue reference,
  // Given/When/Then behavioral specification, or a coverage matrix with a real scenario row.
  const issueSection = (clean.match(/##\s*Issue Reference\b([\s\S]*?)(?=##\s|$)/i) || [null, ''])[1] || ''
  const behavioralSection = (clean.match(/##\s*Behavioral Specification\b([\s\S]*?)(?=##\s|$)/i) || [null, ''])[1] || ''
  const coverageSection = (clean.match(/##\s*Coverage Matrix\b([\s\S]*?)(?=##\s|$)/i) || [null, ''])[1] || ''
  const hasIssueRef = /#\d+/.test(issueSection)
  const hasBehavioralSpec = /given[\s\S]{0,200}when[\s\S]{0,200}then/i.test(behavioralSection)
  const hasCoverageMatrix = !!coverageSection.trim()
  const coverageScenarioCount = countPlanScenarios(clean)
  if (!hasIssueRef) {
    io.println('\n[planning] Plan rejected: missing issue reference (e.g. #1) required by AGENTS.md Phase 3.')
    io.println('[planning] Create a local issue first (/.issues/) and reference it in the plan.')
    return false
  }
  if (!hasBehavioralSpec) {
    io.println('\n[planning] Plan rejected: missing Behavioral Specification (Given-When-Then) required by AGENTS.md Phase 5.')
    io.println('[planning] Add a Given-When-Then section or table before requesting operator approval.')
    return false
  }
  if (!hasCoverageMatrix || coverageScenarioCount < 1) {
    io.println('\n[planning] Plan rejected: missing Coverage Matrix with at least one mapped scenario required by AGENTS.md Phase 5.')
    io.println('[planning] Add a "## Coverage Matrix" table mapping each scenario to its test file before requesting operator approval.')
    return false
  }

  // Bind the plan to the actual issue_created artifact for this conversation when one exists.
  // Reject wrong (but syntactically valid) issue references before any operator HITL prompt.
  let actualIssueNumber = null
  try {
    const issueRow = db.prepare(
      `SELECT detail FROM events WHERE conversation_id = ? AND event_type = 'issue_created' ORDER BY id DESC LIMIT 1`
    ).get(rt.conversationId)
    if (issueRow && issueRow.detail) {
      const parsed = JSON.parse(issueRow.detail)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Number.isInteger(parsed.issueNumber) && parsed.issueNumber > 0) {
        actualIssueNumber = parsed.issueNumber
      }
    }
  } catch {}
  if (actualIssueNumber !== null) {
    const allowedNumbers = new Set([actualIssueNumber])
    try {
      const issueRow2 = db.prepare(`SELECT detail FROM events WHERE conversation_id = ? AND event_type = 'issue_created' ORDER BY id DESC LIMIT 1`).get(rt.conversationId)
      if (issueRow2?.detail) {
        const parsed2 = JSON.parse(issueRow2.detail)
        if (parsed2?.file && typeof parsed2.file === 'string' && fs.existsSync(parsed2.file)) {
          const issueContent = fs.readFileSync(parsed2.file, 'utf8')
          for (const m of issueContent.matchAll(/#(\d+)/g)) allowedNumbers.add(Number(m[1]))
        }
      }
    } catch {}
    const issueSectionMatch = clean.match(/##\s*Issue Reference\b([\s\S]*?)(?=##\s|$)/i)
    const searchSpace = issueSectionMatch ? issueSectionMatch[1] : clean
    const referenced = [...searchSpace.matchAll(/#(\d+)/g)].map((m) => Number(m[1]))
    if (referenced.length === 0 || referenced.some((n) => !allowedNumbers.has(n))) {
      io.println('\n[planning] Plan rejected: issue reference must match the recorded issue for this conversation.')
      io.println(`[planning] Expected issue #${actualIssueNumber}.`)
      return false
    }
  }

  io.println(`\n${'─'.repeat(60)}\n${clean}\n${'─'.repeat(60)}`)
  const answer = io.ask ? await io.ask('Approve this plan? [y/N] ') : 'n'
  if (!/^y(es)?$/i.test(String(answer || '').trim())) {
    io.println('Plan rejected. Revise your request or try again.')
    try {
      withTransaction(db, () => {
        db.prepare(`INSERT INTO events (conversation_id, session_id, event_type, detail) VALUES (?, ?, 'plan_rejected', ?)`).run(
          rt.conversationId,
          rt.sessionId || null,
          JSON.stringify({ approved: false, refused: true, operatorAnswer: String(answer || '').trim(), reason: 'operator declined plan' })
        )
      })
    } catch (err) {
      try { io.println(`[planning] Plan rejection event could not be persisted: ${err && err.message ? err.message : err}`) } catch {}
    }
    return false
  }
  const hash = randomUUID().slice(0, 16)
  withTransaction(db, () => {
    db.prepare(`INSERT INTO plans(conversation_id, content, hash, status, approved_at) VALUES (?,?,?,'approved',datetime('now'))`).run(rt.conversationId, clean, hash)
  })
  if(!setPhase(db, rt.conversationId, 'implement', 'plan_approved'))return false
  io.println('✓ Plan approved. Entering implementation phase.')
  return true
}

/**
 * #11 — retry the planning turn exactly once when the model produced no plan text
 * (think-only / empty response). The first attempt's raw response and a nudge user
 * message are persisted to the transcript so the failure stays diagnosable.
 * Returns true only if the retried plan is approved.
 */
export async function retryEmptyPlanningTurn(db, rt, io, runPlanPhase) {
  io.println('\n[planning] Empty plan response — retrying once with a nudge...')
  appendEntry(db, rt.sessionId, 'user', makeUserPayload(
    'Your previous response contained no plan text (it was empty after reasoning-trace stripping). ' +
    'Output the plan as prose only. Do NOT use any tools. Do NOT include <think1> blocks or reasoning. ' +
    'Start your reply with "## Issue Reference" naming the recorded issue (e.g. #46), then "## Objective".'
  ))
  const text = await runPlanPhase()
  if (!text || !String(text).trim()) {
    io.println('\n[planning] No plan text after retry — aborting planning phase. Transcript retained for diagnosis.')
    return false
  }
  return planGate(db, rt, io, text)
}

async function implementGate(db, rt, io, summaryText) {
  if (summaryText) io.println(`\n${'─'.repeat(60)}\n${summaryText}\n${'─'.repeat(60)}`)
  const answer = io.ask ? await io.ask('Accept implementation and run tests? [y/N] ') : 'n'
  if (!/^y(es)?$/i.test(String(answer || '').trim())) {
    io.println('Implementation rejected. Continuing in implement phase.')
    return false
  }
  withTransaction(db, () => {
    db.prepare(`INSERT INTO events (conversation_id, event_type, detail) VALUES (?, 'implement', ?)`).run(
      rt.conversationId,
      JSON.stringify({ accepted: true })
    )
  })
  const ok = setPhase(db, rt.conversationId, 'verify', 'implementation_accepted')
  if (!ok) {
    io.println('Implementation acceptance did not advance to verify.')
    return false
  }
  io.println('✓ Implementation accepted. Entering verify phase.')
  return true
}

async function testGate(db, rt, io, summaryText) {
  if (summaryText) io.println(`\n${'─'.repeat(60)}\n${summaryText}\n${'─'.repeat(60)}`)
  const answer = io.ask ? await io.ask('Accept test results and complete task? [y/N] ') : 'n'
  if (!/^y(es)?$/i.test(String(answer || '').trim())) {
    io.println('Test results rejected. Continuing in test phase.')
    return false
  }
  setPhase(db, rt.conversationId, 'idle', 'tests_accepted')
  io.println('✓ Task complete. Returning to idle.')
  return true
}

function extractRecentToolResults(db, sessionId) {
  const rows = db.prepare(`
    SELECT entry_type, payload_json FROM transcript_entries
    WHERE session_id = ? ORDER BY sequence ASC
  `).all(sessionId)

  let lastUserIdx = -1
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i].entry_type === 'user') { lastUserIdx = i; break }
  }

  const startIdx = lastUserIdx >= 0 ? lastUserIdx + 1 : 0
  const toolCalls = new Map()
  const results = []

  for (let i = startIdx; i < rows.length; i++) {
    const row = rows[i]
    try {
      const payload = JSON.parse(row.payload_json)
      if (row.entry_type === 'assistant') {
        for (const b of payload.content || []) {
          if (b.type === 'tool_use') toolCalls.set(b.id, b.name)
        }
      } else if (row.entry_type === 'tool_result') {
        const name = toolCalls.get(payload.tool_use_id) || 'tool'
        const content = typeof payload.content === 'string' ? payload.content : JSON.stringify(payload.content)
        const status = payload.is_error ? '✗' : '✓'
        results.push(`${status} ${name}: ${content.slice(0, 300)}`)
      }
    } catch { }
  }

  if (!results.length) {
    for (const row of rows) {
      try {
        const payload = JSON.parse(row.payload_json)
        if (row.entry_type === 'assistant') {
          for (const b of payload.content || []) {
            if (b.type === 'tool_use') toolCalls.set(b.id, b.name)
          }
        } else if (row.entry_type === 'tool_result') {
          const name = toolCalls.get(payload.tool_use_id) || 'tool'
          const content = typeof payload.content === 'string' ? payload.content : JSON.stringify(payload.content)
          const status = payload.is_error ? '✗' : '✓'
          if (!results.some(r => r.includes(content.slice(0, 50)))) {
            results.push(`${status} ${name}: ${content.slice(0, 300)}`)
          }
        }
      } catch { }
    }
  }

  return results.length ? results.join('\n') : '(no tool results recorded)'
}

const PHASE_SPINNER_LABELS = {
  explore: 'Exploring',
  diagnose: 'Diagnosing',
  create_issue: 'Creating issue',
  create_tests: 'Writing tests',
  planning: 'Planning',
  implement: 'Implementing',
  verify: 'Verifying',
  safety: 'Checking safety',
  confirm_fix: 'Confirming fix',
}

function phaseSpinnerLabel(phase) {
  return PHASE_SPINNER_LABELS[phase] || 'Analyzing'
}

function recordAnthropicStreamDelta(delta, label, counts, io) {
  if (!delta) return ''
  if (delta.type === 'thinking_delta' && delta.thinking) {
    counts.thinking += String(delta.thinking).split(/\s+/).filter(Boolean).length
    if (counts.thinking > 0) io?.spinner?.update?.(`Thinking (${counts.thinking} tokens)…`)
    return ''
  }
  if (delta.type === 'text_delta' && delta.text) {
    counts.text += String(delta.text).split(/\s+/).filter(Boolean).length
    if (counts.text > 0) io?.spinner?.update?.(`${label} (${counts.text} tokens)…`)
    return delta.text
  }
  if (delta.type === 'input_json_delta' && delta.partial_json) {
    counts.tool += String(delta.partial_json).split(/\s+/).filter(Boolean).length || 1
    io?.spinner?.update?.(`Preparing tool call (${counts.tool} tokens)…`)
    return ''
  }
  return ''
}

async function runAnthropicSummaryTurn(db, rt, io, hookRt, client, summaryPrompt) {
  appendEntry(db, rt.sessionId, 'user', makeUserPayload(summaryPrompt))
  if (io?.spinner) io.spinner.start('Summarising')

  const currentPhase = getPhase(db, rt.conversationId)
  const system = buildSystemPrompt(rt.cwd, activeProvider(rt.settings), rt._model, currentPhase, rt.onaInstructions, null, rt._intentMeta, { issue: recordedIssue(db, rt.conversationId), nonSdlcTurn: rt?._nonSdlcTurn === true })
  const messages = applyEpistemicFilter(transcriptToAnthropicMessages(db, rt.sessionId), currentPhase)

  let bufferedText = ''
  const streamCounts = { thinking: 0, text: 0, tool: 0 }
  try {
    const stream = await client.messages.stream(
      { model: rt._model, max_tokens: 1024, system, messages, tools: [] },
      { signal: rt.signal },
    )
    for await (const ev of stream) {
      if (ev.type === 'content_block_delta') {
        bufferedText += recordAnthropicStreamDelta(ev.delta, 'Summarising', streamCounts, io)
      }
    }
    const final = await stream.finalMessage()
    trackTokens(rt.sessionId, final.usage?.input_tokens, final.usage?.output_tokens)
    appendEntry(db, rt.sessionId, 'assistant', makeAssistantPayload(mapAnthropicContent(final.content || [])))
  } catch (e) {
    rethrowIfAborted(e)
    if (io.spinner) io.spinner.stop()
    return null
  }
  if (io.spinner) io.spinner.stop()
  return sanitizeModelText(bufferedText)
}

async function runOpenAICompatSummaryTurn(db, rt, io, hookRt, provider, baseUrl, apiKey, summaryPrompt) {
  appendEntry(db, rt.sessionId, 'user', makeUserPayload(summaryPrompt))
  if (io.spinner) io.spinner.start('Summarising')

  const currentPhase = getPhase(db, rt.conversationId)
  const systemPrompt = buildSystemPrompt(rt.cwd, provider, rt._model, currentPhase, rt.onaInstructions, null, rt._intentMeta, { issue: recordedIssue(db, rt.conversationId), nonSdlcTurn: rt?._nonSdlcTurn === true })
  const rawMessages = transcriptToOpenAIMessages(db, rt.sessionId)
  const messages = [{ role: 'system', content: systemPrompt }, ...sanitizeMessages(rawMessages)]

  let result = null
  try {
    const out = await streamOpenAIChatCompletion({ baseUrl, apiKey, model: rt._model, messages, tools: [], io, bufferOutput: true, numCtx: rt.settings?.model_config?.num_ctx, signal: rt.signal, progressLabel: 'Summarising' })
    if (out.usage) trackTokens(rt.sessionId, out.usage.prompt_tokens, out.usage.completion_tokens)
    appendEntry(db, rt.sessionId, 'assistant', makeAssistantPayload(out.assistantBlocks))
    result = sanitizeModelText(out.bufferedText)
  } catch (e) {
    rethrowIfAborted(e)
  }
  if (io.spinner) io.spinner.stop()
  return result
}

// Context budget for runOpenAICompatPhase (#66 live blocker): multi-read
// turns accumulated unbounded tool results until input+8192 output exceeded
// the 32768 window. Fit the wire messages BEFORE the call: truncate
// oversized tool results, then evict oldest assistant+tool pairs, keeping
// the system prompt, the latest user turn, and the most recent tool
// results. Wire-only compaction -- the transcript in the DB is untouched.
// Token math mirrors lib/openaiCompat.mjs (CONSERVATIVE chars/3 + flat
// 2048 buffer, context default 32768) so the clamp there sees
// already-fitting input. /4 understated dense JSON/markdown (24577 real
// tokens passed at /4) -- /3 + buffer never underestimates a 32768 window.
// Output floor: a Write tool call's JSON (file_path + content) was
// truncated mid-generation when max_tokens was clamped to ~1000 after
// large read histories. Reserve 4096 output tokens: compact BEFORE the
// call until input fits ctx - 4096 - 1024 (27648 at 32768), which the
// wire clamp (ctx - bufferedInput - 1024, floor 512) then honours at
// >=4096 -- input below budget here means bufferedInput <= budget, so
// clamp >= ctx - budget - 1024 = 4096. TOOL_RESULT_CAP bounds each
// compacted result; eviction/truncation below preserve that guarantee.
const TOOL_RESULT_CAP = 800
const TOOL_RECEIPT_CAP = 200
const TOOL_TRUNCATION_MARKER = '...[truncated for context budget]'

function _truncateToolContent(content, maxChars) {
  const s = typeof content === 'string' ? content : JSON.stringify(content)
  if (s.length <= maxChars) return content
  return s.slice(0, Math.max(0, maxChars - TOOL_TRUNCATION_MARKER.length - 1)) + '\n' + TOOL_TRUNCATION_MARKER
}

// Compact one older role:'tool' result into a 1-line receipt (approved
// convergence ladder, I-4–I-7): `[Read <path>: <lines> lines]` for reads
// (path/lines lifted from the `Read <rel>: N lines.` header), otherwise a
// bounded head-slice. Receipts keep the evidence *shape* (which file, how
// big) after the body is gone, instead of an 800-char stub of raw content.
function _toolReceipt(content) {
  const s = typeof content === 'string' ? content : JSON.stringify(content ?? '')
  const m = s.match(/^Read ([^\n:]+): (\d+) lines\./)
  if (m) return `[Read ${m[1]}: ${m[2]} lines]`
  return _truncateToolContent(s, TOOL_RECEIPT_CAP)
}

function fitMessagesToContext(messages, { contextTokens = 32768, maxTokens = 8192, tools = [] } = {}) {
  const ctx = Number(contextTokens) > 0 ? Number(contextTokens) : 32768
  // 4096-token output floor: keep input <= ctx - 4096 - 1024 (27648 at
  // 32768) so the wire clamp can never starve a Write/tool JSON below
  // 4096 output tokens. requestedMaxTokens < 4096 (small calls) exempt.
  // P-1: the fit uses the SHARED wire estimator (estimateMessagesTokens,
  // incl. its 2048 buffer) so fit and wire-clamp can never diverge again;
  // the old FIT_MARGIN bridge + private _estMsgTokens are deleted. Budget
  // is exactly INPUT_BUDGET.
  const reqMax = Number(maxTokens) > 0 ? Number(maxTokens) : 8192
  const INPUT_BUDGET = reqMax >= 4096 ? ctx - 4096 - 1024 : ctx - reqMax - 1024
  const budget = INPUT_BUDGET
  if (budget < 1024) return messages
  let out = messages.map(m => ({ ...m }))
  const total = () => estimateMessagesTokens(out, tools?.length ? tools : [])
  // A tool result is "capped" once it carries the truncation marker or a
  // receipt prefix; the low-context guard keys off this.
  const isCapped = (s) => typeof s === 'string' && (s.includes(TOOL_TRUNCATION_MARKER) || s.startsWith('[Read ') && s.includes('lines]'))
  // 0) While over budget, truncate the OLDEST tool results first, each
  // capped to ~800 chars (keep the most recent tool output intact -- it
  // usually carries the live answer).
  for (let i = 0; i < out.length && total() > budget; i++) {
    if (out[i].role !== 'tool') continue
    out[i] = { ...out[i], content: _truncateToolContent(out[i].content, TOOL_RESULT_CAP) }
  }
  // 0b) Still over: compact older tool results into 1-line receipts
  // (oldest-first, newest left intact) before evicting anything.
  for (let i = 0; i < out.length && total() > budget; i++) {
    if (out[i].role !== 'tool') continue
    out[i] = { ...out[i], content: _toolReceipt(out[i].content) }
  }
  // 1) Still over: truncate the remaining tool results newest-first.
  for (let i = out.length - 1; i >= 0 && total() > budget; i--) {
    if (out[i].role !== 'tool') continue
    out[i] = { ...out[i], content: _truncateToolContent(out[i].content, TOOL_RESULT_CAP) }
  }
  // 2) Evict oldest non-system messages, keeping assistant/tool pairs whole.
  // The latest user turn (last role:'user') is never evicted: it carries the
  // operator's current request even when older pairs are condensed away.
  let guard = 0
  while (total() > budget && guard++ < 10000) {
    let lastUserIdx = -1
    out.forEach((m, i) => { if (m.role === 'user') lastUserIdx = i })
    const idx = out.findIndex((m, i) => i > 0 && m.role !== 'system' && i !== lastUserIdx)
    if (idx === -1) break
    const m = out[idx]
    let drop = 1
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const ids = new Set(m.tool_calls.map(tc => tc.id || tc.tool_call_id))
      if (out[idx + 1]?.role === 'tool' && ids.has(out[idx + 1].tool_call_id)) drop = 2
    }
    // Orphan guard: never strand a tool result by dropping its assistant,
    // and never drop a tool whose assistant is also gone (pair moves whole).
    if (m.role === 'tool' && out[idx - 1]?.role !== 'assistant' && Array.isArray(out[idx - 1]?.tool_calls)) break
    // Pair eviction must not swallow the protected latest user turn.
    if (drop === 2 && idx + 1 === lastUserIdx) drop = 1
    out.splice(idx, drop)
  }
  // 3) GUARANTEED CONVERGENCE (approved override of P-2's hard-fail):
  // never throw/abort and never ship an over-budget request. Truncate the
  // largest remaining message (role:'tool' preferred, I-7) with a
  // head+tail keep so both ends of the evidence survive; repeat until the
  // shared estimate fits. The latest user turn is truncated too as an
  // absolute last resort (it is the only remaining bulk once pairs are
  // evicted) — a shortened live request beats a doomed wire call.
  for (let round = 0; round < 8 && total() > budget; round++) {
    const over = (total() - budget) * 3
    let big = -1, bigLen = 0
    out.forEach((m, i) => {
      if (i === 0 || m.role === 'system') return
      const len = typeof m.content === 'string' ? m.content.length : 0
      const toolBonus = m.role === 'tool' ? len * 2 : len
      if (toolBonus > bigLen) { bigLen = toolBonus; big = i }
    })
    if (big === -1) break
    const cur = typeof out[big].content === 'string' ? out[big].content.length : 0
    const target = Math.max(200, cur - over)
    const s = typeof out[big].content === 'string' ? out[big].content : JSON.stringify(out[big].content ?? '')
    const keepHead = Math.ceil(target / 2), keepTail = Math.floor(target / 2)
    const shrunk = target >= s.length
      ? s
      : s.slice(0, keepHead) + '\n' + TOOL_TRUNCATION_MARKER + '\n' + (keepTail > 0 ? s.slice(-keepTail) : '')
    out[big] = { ...out[big], content: shrunk }
  }
  // 4) System prompt alone still over budget (pathological): head+tail
  // truncate it to fit. Only reachable with an enormous system message;
  // guarantees the returned estimate <= INPUT_BUDGET mathematically.
  if (total() > budget) {
    const sys = typeof out[0]?.content === 'string' ? out[0].content : ''
    let others = 0
    for (let i = 1; i < out.length; i++) others += _truncateToolContent(out[i].content, 200).length
    const sysTarget = Math.max(200, (budget - 2048 - 4 * out.length - Math.ceil(others / 3)) * 3)
    const keepHead = Math.ceil(sysTarget / 2), keepTail = Math.floor(sysTarget / 2)
    out[0] = { ...out[0], content: sys.slice(0, keepHead) + '\n' + TOOL_TRUNCATION_MARKER + '\n' + (keepTail > 0 ? sys.slice(-keepTail) : '') }
  }
  return out
}

function resolvePhaseRequestLimit(rt, currentPhase) {
  const limits = rt.settings?.resource_limits || {}
  // Declined (non-SDLC) idle turn: honor the configured max_requests cap,
  // defaulting to the approved 12-iteration ceiling when unset. Governed
  // idle (pre-consent) keeps null — only the declined turn is capped here.
  if (currentPhase === 'idle' && rt?._nonSdlcTurn === true) {
    const custom = limits.max_idle_requests ?? limits.max_requests ?? 12
    return Number.isFinite(Number(custom)) && Number(custom) > 0 ? Number(custom) : 12
  }
  if (currentPhase === 'explore') {
    const custom = limits.max_explore_requests ?? limits.max_requests ?? rt.maxExploreRequests ?? null
    return Number.isFinite(Number(custom)) && Number(custom) > 0 ? Number(custom) : null
  }
  if (currentPhase === 'diagnose') {
    const custom = limits.max_diagnose_requests ?? limits.max_requests ?? rt.maxDiagnoseRequests ?? null
    return Number.isFinite(Number(custom)) && Number(custom) > 0 ? Number(custom) : null
  }
  if (currentPhase === 'create_tests') {
    const custom = limits.max_create_tests_requests ?? limits.max_requests ?? null
    return Number.isFinite(Number(custom)) && Number(custom) > 0 ? Number(custom) : 20
  }
  return null
}

export function checkPhaseRequestBudget(db, rt, io, currentPhase) {
  const limit = resolvePhaseRequestLimit(rt, currentPhase)
  if (!rt._phaseRequestCounts) rt._phaseRequestCounts = {}
  const count = rt._phaseRequestCounts[currentPhase] || 0
  if (limit === null) {
    rt._phaseRequestCounts[currentPhase] = count + 1
    if (currentPhase === 'explore') rt._exploreRequestCount = rt._phaseRequestCounts[currentPhase]
    return { blocked: false, count: count + 1 }
  }
  if (count >= limit) {
    const reason = `${currentPhase}_request_budget_exhausted`
    if (rt._phaseBudgetReported?.has(currentPhase)) {
      return { blocked: true, reason, limit, blockingRequest: limit + 1 }
    }
    if (!rt._phaseBudgetReported) rt._phaseBudgetReported = new Set()
    rt._phaseBudgetReported.add(currentPhase)
    if (io?.println) {
      io.println(`[${currentPhase}] Saturation: resource limit reached at ${limit} upstream requests (${reason}). Retaining discovered evidence.`)
    }
    withTransaction(db, () => {
      db.prepare(`INSERT INTO events (conversation_id, event_type, detail) VALUES (?, ?, ?)`).run(
        rt.conversationId,
        'saturation',
        JSON.stringify({ reason, limit, blockingRequest: limit + 1 })
      )
      db.prepare(`INSERT INTO events (conversation_id, event_type, detail) VALUES (?, ?, ?)`).run(
        rt.conversationId,
        reason,
        JSON.stringify({ reason: 'saturation', limit, blockingRequest: limit + 1 })
      )
    })
    return { blocked: true, reason, limit, blockingRequest: limit + 1 }
  }
  rt._phaseRequestCounts[currentPhase] = count + 1
  if (currentPhase === 'explore') {
    rt._exploreRequestCount = rt._phaseRequestCounts[currentPhase]
  }
  return { blocked: false, count: count + 1 }
}

async function handleExploreStagnation(db, rt, io, runExploreGateFn) {
  rt._exploreStagnant = false
  const ok = await runExploreGateFn()
  if (ok) {
    rt._exploreHandoffComplete = true
    return { action: 'handoff', message: 'Exploration complete; advancing to diagnose.' }
  }
  rt._exploreStagnationCount = (rt._exploreStagnationCount || 0) + 1
  if (rt._exploreStagnationCount >= 2) {
    rt._exploreBlocked = true
    const msg = `[explore] Blocker: exploration stagnant with insufficient evidence (${rt._lastUnmetRequirement || 'missing required evidence'}). Remaining in explore.`
    io?.println?.(msg)
    return { action: 'block', message: msg }
  }
  appendEntry(db, rt.sessionId, 'user', makeUserPayload(
    `Exploration stagnant (${rt._lastUnmetRequirement || 'insufficient evidence'}). Do not repeat previous reads; perform a materially different targeted search or read another relevant file.`
  ))
  return { action: 'continue' }
}

async function runAnthropicPhase(db, rt, io, hookRt, client, tools, phase) {
  for (;;) {
    const currentPhase = getPhase(db, rt.conversationId)
    if (currentPhase === 'explore' && rt._exploreStagnant) {
      const stag = await handleExploreStagnation(db, rt, io, () => exploreGateAnthropic(db, rt, io, client, rt._userText))
      if (stag.action === 'handoff' || stag.action === 'block') return stag.message
    }

    const system = buildSystemPrompt(rt.cwd, activeProvider(rt.settings), rt._model, currentPhase, rt.onaInstructions, null, rt._intentMeta, { issue: recordedIssue(db, rt.conversationId), nonSdlcTurn: rt?._nonSdlcTurn === true })
    const filteredTools = filterToolsByPhase(tools, currentPhase, db, rt.conversationId, rt)

    const budgetCheck = checkPhaseRequestBudget(db, rt, io, currentPhase)
    if (budgetCheck.blocked) {
      if (currentPhase === 'explore') rt._exploreBlocked = true
      if (currentPhase === 'diagnose') rt._diagnoseBudgetExhausted = true
      return `[${currentPhase}] Suspended at configured resource limit (${budgetCheck.limit} requests); remaining in ${currentPhase}.`
    }

    const rawAnthropic = applyEpistemicFilter(transcriptToAnthropicMessages(db, rt.sessionId), currentPhase)
    const messages = await buildJevSystem2Messages(db, rt, rawAnthropic)
    if (currentPhase === 'diagnose') {
      const authoritative = collectAuthoritativeEvidence(db, rt.sessionId, rt.conversationId, rt.cwd)
      recordDiagnoseDispatchManifest(db, rt, authoritative, messages)
    }

    let assistantBlocks = [], stopReason = null, bufferedText = ''
    const phaseLabel = phaseSpinnerLabel(currentPhase)
    const streamCounts = { thinking: 0, text: 0, tool: 0 }
    if (io?.spinner) io.spinner.start(phaseLabel)
    try {
      const stream = await client.messages.stream(
        { model: rt._model, max_tokens: 8192, system, messages, tools: filteredTools },
        { signal: rt.signal },
      )
      for await (const ev of stream) {
        if (ev.type === 'content_block_delta') {
          bufferedText += recordAnthropicStreamDelta(ev.delta, phaseLabel, streamCounts, io)
        }
        // VF-1b/VF-2b: keep the spinner live across the turn; stop only at turn end/error.
      }
      const final = await stream.finalMessage()
      stopReason = final.stop_reason
      assistantBlocks = mapAnthropicContent(final.content || [])
      trackTokens(rt.sessionId, final.usage?.input_tokens, final.usage?.output_tokens)
    } catch (e) {
      rethrowIfAborted(e)
      if (io.spinner) io.spinner.stop()
      await runHooks(db, hookRt, 'StopFailure', { error: classifyError(e), error_details: e.message })
      io.println(`\n[model error] ${e.message}`)
      return null
    }

    if (io.spinner) io.spinner.stop()
    rt._lastPhaseMeta = { phase: currentPhase, finishReason: stopReason === 'max_tokens' ? 'length' : stopReason, rawLength: bufferedText.length }
    appendEntry(db, rt.sessionId, 'assistant', makeAssistantPayload(assistantBlocks))

    const toolUses = assistantBlocks.filter(b => b.type === 'tool_use')

    if (!toolUses.length || stopReason === 'end_turn') {
      return bufferedText
    }

    await executeToolUses(db, rt, io, hookRt, toolUses)
    if (rt._exploreBlocked) return 'Exploration paused: repeated no-progress retrieval.'
  }
}

// Append `Cancelled before execution.` tool_results for every tool_use in
// `toolUses` whose id is not in `doneIds` (P-6/I-14 pairing centralization).
// Used when a batch is interrupted (abort, exception) or a response ends in
// `length` so no orphan tool_use ever persists into later turns. Idempotent
// via the done-set check plus a transcript probe inside the caller helper.
function appendUnpairedResults(db, rt, toolUses, doneIds, reason) {
  for (const tu of toolUses || []) {
    if (!tu?.id || (doneIds && doneIds.has(tu.id))) continue
    appendEntry(db, rt.sessionId, 'tool_result', makeToolResultPayload(tu.id, reason, true), tu.id)
  }
}

export async function runOpenAICompatPhase(db, rt, io, hookRt, provider, baseUrl, apiKey, allTools, injectedTools, phase) {
  let activeTools = injectedTools ? [] : allTools
  let currentInjectedTools = injectedTools
  // Declined-idle loop state (I-11): iteration counting is owned here so
  // governed phases keep byte-identical budget behavior.
  let idleIterations = 0

  for (;;) {
    const currentPhase = getPhase(db, rt.conversationId)
    if (currentPhase === 'explore' && rt._exploreStagnant) {
      const stag = await handleExploreStagnation(db, rt, io, () => exploreGateOpenAICompat(db, rt, io, provider, baseUrl, apiKey, rt._userText))
      if (stag.action === 'handoff' || stag.action === 'block') return stag.message
    }
    const declinedIdle = rt?._nonSdlcTurn === true && currentPhase === 'idle'
    // I-11 iteration cap (declined idle only): at the cap, spend ONE final
    // synthesis turn restricted to Write/Edit (handled below via
    // _idleFinalSynthesis); a second arrival ends the turn cleanly.
    if (declinedIdle) {
      idleIterations++
      const idleCapDd = resolvePhaseRequestLimit(rt, 'idle') ?? 12
      if (idleIterations > idleCapDd) {
        if (rt._idleFinalSynthesisDone) {
          return '[non-SDLC] Iteration limit reached; stopping with the evidence gathered so far. No further tool calls were made.'
        }
        rt._idleFinalSynthesis = true
      }
    }

    const systemPrompt = buildSystemPrompt(rt.cwd, provider, rt._model, currentPhase, rt.onaInstructions, currentInjectedTools ? filterToolsByPhase(currentInjectedTools, currentPhase, db, rt.conversationId, rt) : null, rt._intentMeta, { issue: recordedIssue(db, rt.conversationId), nonSdlcTurn: rt?._nonSdlcTurn === true })
    let filteredTools = filterToolsByPhase(activeTools, currentPhase, db, rt.conversationId, rt)
    // I-11 forced synthesis: once flagged (cap or stagnation), the only
    // tools offered are Write/Edit so the model must land its deliverable.
    if (declinedIdle && rt._idleFinalSynthesis) {
      filteredTools = filteredTools.filter(t => ['Write', 'Edit'].includes(t.function?.name))
    }
    const xmlInstructions = (omitToolChoice(provider) || provider === 'nehanda')
      ? buildXmlToolInstructions(filteredTools, currentPhase, rt?._nonSdlcTurn === true)
      : ''

    const budgetCheck = declinedIdle
      ? { blocked: false, count: idleIterations }
      : checkPhaseRequestBudget(db, rt, io, currentPhase)
    if (budgetCheck.blocked) {
      if (currentPhase === 'explore') rt._exploreBlocked = true
      if (currentPhase === 'diagnose') rt._diagnoseBudgetExhausted = true
      return `[${currentPhase}] Suspended at configured resource limit (${budgetCheck.limit} requests); remaining in ${currentPhase}.`
    }

    const fullSystemPrompt = systemPrompt + xmlInstructions
    let rawMessages = transcriptToOpenAIMessages(db, rt.sessionId)
    // P-3b/I-2: on declined turns, strip phase-banner lines from resent
    // assistant text (wire-only; DB transcript untouched) so the model
    // cannot pattern-match a stale banner as its opening format.
    if (declinedIdle) {
      rawMessages = rawMessages.map(m => {
        if (m.role !== 'assistant' || typeof m.content !== 'string') return m
        const stripped = m.content
          .replace(/^\[CURRENT PHASE:[^\]]*\]\s*\n?/gm, '')
          .replace(/\n\[CURRENT PHASE:[^\]]*\]\s*/g, '\n')
        return stripped === m.content ? m : { ...m, content: stripped }
      })
    }
    const filteredMessages = applyEpistemicFilter(sanitizeMessages(rawMessages), currentPhase)
    const jevMessages = await buildJevSystem2Messages(db, rt, filteredMessages)

    const _ctxTokens = Number(rt.settings?.model_config?.context_tokens) || Number(rt.settings?.model_config?.num_ctx) || 32768
    const fitTools = xmlInstructions ? [] : filteredTools
    let messages = fitMessagesToContext(
      [{ role: 'system', content: fullSystemPrompt }, ...jevMessages],
      { contextTokens: _ctxTokens, maxTokens: 8192, tools: fitTools },
    )
    // Low-context guard (I-11): if the FITTED history is still saturated
    // (estimate at/above the fit budget after compaction, i.e. older tool
    // results were hollowed to stubs), inject the exhausted directive
    // once and flag the NEXT request final-only (no tools) so the model
    // must conclude from what remains instead of degenerating.
    if (declinedIdle && !rt._idleLowContextDirected) {
      const INPUT_BUDGET = _ctxTokens - 4096 - 1024
      const toolMsgs = messages.filter(m => m.role === 'tool')
      const cappedCount = toolMsgs.filter(m => typeof m.content === 'string' && (m.content.includes(TOOL_TRUNCATION_MARKER) || /^Read .* lines\]$/.test(m.content) || m.content.startsWith('[Read '))).length
      const est = estimateMessagesTokens(messages, fitTools)
      if (est >= INPUT_BUDGET - 256 && toolMsgs.length > 0 && cappedCount >= Math.ceil(toolMsgs.length / 2)) {
        messages = [...messages, { role: 'user', content: '[System note: Context budget nearly exhausted. Older tool outputs have been compacted to stubs. Stop gathering evidence; produce your final answer (or your Write/Edit deliverable) now from what remains.]' }]
        rt._idleFinalOnly = true
        rt._idleLowContextDirected = true
      }
    }
    // Mid-conversation directives go out as role:'user' notes, never
    // role:'system': strict servers 400 "System message must be at the
    // beginning" on a system message after index 0 (live :8000 endpoint).
    // messages[0] stays the sole system message.
    // Post-write completion nudge (I-11): after a successful Write/Edit on
    // a single-deliverable declined turn, steer the model to a brief
    // closing confirmation and a clean exit rather than redundant reads.
    // Names the exact written path(s) so the confirmation can disclose it.
    if (declinedIdle && rt._idlePostWriteNudge) {
      const writtenPaths = (rt._idleWrittenPaths || []).filter(Boolean)
      const what = writtenPaths.length ? writtenPaths.join(', ') : 'your deliverable'
      messages = [...messages, { role: 'user', content: `[System note: File written to ${what}. Provide a concise closing confirmation including the exact file path and stop. Do not re-read files you already gathered evidence from.]` }]
      rt._idlePostWriteNudge = false
    }
    // Forced synthesis directive on the final-synthesis turn (I-11).
    if (declinedIdle && rt._idleFinalSynthesis) {
      messages = [...messages, { role: 'user', content: '[System note: Read-only gathering is capped. Tools are now restricted to Write/Edit. Compose your deliverable from the evidence already gathered and write it now — do not request further reads.]' }]
    }
    if (currentPhase === 'diagnose') {
      const authoritative = collectAuthoritativeEvidence(db, rt.sessionId, rt.conversationId, rt.cwd)
      recordDiagnoseDispatchManifest(db, rt, authoritative, messages)
    }

    let assistantBlocks, bufferedText = null, finishReason = null
    let out = null
    const phaseLabel = phaseSpinnerLabel(currentPhase)
    if (io?.spinner) io.spinner.start(phaseLabel)
    // Parse-drops collected this iteration (P-4) drive synthetic feedback.
    let rejectedCalls = []
    try {
      // Final-only request (I-11 low-context flag set last iteration): no
      // tools offered, XML framing suppressed — the model must conclude.
      const finalOnly = declinedIdle && rt._idleFinalOnly === true && !rt._idleFinalSynthesis
      const toolsForRequest = finalOnly ? [] : (xmlInstructions ? [] : filteredTools)
      const thinkOption = rt.settings?.model_config?.thinking === false ? false : undefined
      const retryMaxTokens = (currentPhase === 'diagnose' && rt._lastPhaseMeta?.phase === 'diagnose' && rt._lastPhaseMeta?.finishReason === 'length') ? 16384 : undefined
      out = await streamOpenAIChatCompletion({ baseUrl, apiKey, model: rt._model, messages, tools: toolsForRequest, io, bufferOutput: true, numCtx: rt.settings?.model_config?.num_ctx, contextTokens: _ctxTokens, omitToolChoice: omitToolChoice(provider), useStream: !omitToolChoice(provider), signal: rt.signal, think: thinkOption, progressLabel: phaseLabel, ...(retryMaxTokens ? { maxTokens: retryMaxTokens } : {}) })
      assistantBlocks = out.assistantBlocks
      bufferedText = out.bufferedText
      finishReason = out.finishReason

      const text = assistantBlocks.filter(b => b.type === 'text').map(b => b.text).join('')
      const knownToolNames = new Set(filteredTools.map(t => t.function?.name).filter(Boolean))
      if (!finalOnly) {
        const xmlCalls = parseXmlToolCalls(text, knownToolNames, rejectedCalls)
        if (process.env.DEBUG_NEHANDA) console.log('\n[DEBUG] xmlCalls count:', xmlCalls.length, 'knownToolNames:', Array.from(knownToolNames))
        const manualCalls = xmlCalls.length > 0 ? xmlCalls : parseManualToolCalls(text, rejectedCalls)
        if (manualCalls.length > 0) {
          if (io.spinner) io.spinner.stop()
          assistantBlocks = [...assistantBlocks, ...manualCalls]
        }
      }

      if (out.usage) trackTokens(rt.sessionId, out.usage.prompt_tokens, out.usage.completion_tokens)
    } catch (e) {
      rethrowIfAborted(e)
      if (e.message?.includes('does not support tools') && activeTools.length > 0) {
        if (io.spinner) io.spinner.stop()
        io.println('\n[info] Model switching to manual tool injection...')
        activeTools = []
        currentInjectedTools = allTools
        const cacheKey = `${baseUrl}::${rt._model}`
        ollamaCapabilityCache.set(cacheKey, false)
        continue
      }
      // P-8 overflow retry (declined idle, once per turn): a provider 400
      // whose wording indicates context overflow gets ONE automatic retry;
      // the next iteration's guaranteed-convergence fit shrinks history
      // further. Never loops: rt._overflowRetried is run-scoped.
      const isOverflow = /maximum context length|too many tokens|context.*(?:exceed|too large|length)|input.*too long/i.test(String(e.message || ''))
      if (declinedIdle && isOverflow && !rt._overflowRetried) {
        rt._overflowRetried = true
        if (io.spinner) io.spinner.stop()
        io.println('\n[info] Context overflow from provider; retrying once with compacted history...')
        continue
      }
      if (io.spinner) io.spinner.stop()
      await runHooks(db, hookRt, 'StopFailure', { error: classifyError(e), error_details: e.message })
      io.println(`\n[model error] ${e.message}`)
      // P-8: zero-progress failures rethrow typed so the bin renders the
      // error card + /retry (lastFailedText) instead of an empty bubble.
      // Declined idle only, and only when no tool result was produced this
      // turn (prior iterations' evidence is preserved and summarized).
      if (declinedIdle) {
        let produced = 0
        try { produced = db.prepare(`SELECT COUNT(*) AS c FROM transcript_entries WHERE session_id = ? AND entry_type = 'tool_result'`).get(rt.sessionId)?.c || 0 } catch {}
        if (!produced) throw e
      }
      return null
    }

    if (io.spinner) io.spinner.stop()
    rt._lastPhaseMeta = { phase: currentPhase, finishReason, rawLength: out?.rawLength ?? 0 }

    if (!assistantBlocks.length) {
      // #11: persist a marker entry so an empty/think-only response stays diagnosable
      // instead of vanishing from the transcript before appendEntry ever runs.
      appendEntry(db, rt.sessionId, 'assistant', makeAssistantPayload([{
        type: 'text',
        text: `[empty model response — raw ${out.rawLength ?? 0} chars, finishReason ${finishReason ?? 'unknown'}]`,
      }]))
      return bufferedText
    }

    // P-4 parse-drop feedback: synthesize paired tool_use/tool_result
    // entries for calls the parsers rejected (unparseable, unknown name,
    // alias dropped pre-canonicalization) so the model can self-correct
    // next iteration instead of a silent zero-call exit. The synthetic
    // blocks ride in the SAME persisted assistant entry (pairing intact);
    // their error results are appended immediately and they are excluded
    // from execution below.
    let syntheticFeedback = []
    if (rejectedCalls.length > 0) {
      const knownList = filteredTools.map(t => t.function?.name).filter(Boolean).join(', ')
      for (const [idx, rej] of rejectedCalls.slice(0, 3).entries()) {
        const fid = `rejected-${idx}-${Math.random().toString(36).slice(2, 9)}`
        syntheticFeedback.push({ id: fid, text: `Your ${rej.name} tool call could not be parsed (${rej.reason}). Re-emit it exactly as [TOOL_CALL] {"name": "<Tool>", "arguments": {...}} [/TOOL_CALL] using an available tool: ${knownList}.` })
        assistantBlocks.push({ type: 'tool_use', id: fid, name: rej.name || 'unknown', input: {} })
      }
    }

    appendEntry(db, rt.sessionId, 'assistant', makeAssistantPayload(assistantBlocks))
    for (const fb of syntheticFeedback) {
      appendEntry(db, rt.sessionId, 'tool_result', makeToolResultPayload(fb.id, fb.text, true), fb.id)
    }
    const syntheticIds = new Set(syntheticFeedback.map(f => f.id))
    const toolUses = assistantBlocks.filter(b => b.type === 'tool_use' && !syntheticIds.has(b.id))
    if (syntheticFeedback.length > 0 && toolUses.length === 0 && finishReason !== 'length') {
      // Feedback-only iteration: loop so the model can re-emit correctly.
      continue
    }

    let displayText = bufferedText || ''
    if (displayText) {
      const ticks = String.fromCharCode(96, 96, 96)
      const pattern = ticks + '(?:json)?\\s*\\{[\\s\\S]*?\\}\\s*' + ticks
      // P-10/I-16: on declined turns the FINAL display text keeps valid
      // fenced blocks (a legitimate JSON/code example in prose must not
      // vanish); the strip still applies to governed turns verbatim.
      if (!declinedIdle) {
        displayText = displayText.replace(new RegExp(pattern, 'g'), '').trim()
      } else {
        displayText = displayText.trim()
      }
    }

    if (!toolUses.length) {
      return displayText || bufferedText
    }
    if (finishReason === 'length') {
      // P-5 length salvage: never discard a truncated response silently.
      // Pair every call with a truncation-error result, then allow ONE
      // bounded retry (second consecutive length ends the turn).
      appendUnpairedResults(db, rt, toolUses, new Set(),
        'Tool call may be truncated (response hit the output limit before completing it). Re-emit the complete call, keeping Write content under ~4096 tokens per call (split large writes across Write + Edit).')
      if (declinedIdle && !rt._lengthSalvaged) {
        rt._lengthSalvaged = true
        continue
      }
      return displayText || bufferedText
    }
    // Final-only response that still carried calls: execute none, pair
    // them as cancelled, and conclude with its text (I-11).
    if (declinedIdle && rt._idleFinalOnly === true && !rt._idleFinalSynthesis) {
      appendUnpairedResults(db, rt, toolUses, new Set(), 'Cancelled: final-answer-only turn (context budget); produce the conclusion as plain text.')
      return displayText || bufferedText
    }

    // P-10 intermediate narration (declined idle, buffered mode): emit
    // non-empty iteration text live so the operator sees progress; the
    // returned final text stays the last iteration's text only.
    if (declinedIdle && displayText) io.write(displayText)
    if (declinedIdle && rt._idleFinalSynthesis) rt._idleFinalSynthesisDone = true

    // Mid-batch pairing tracks THIS batch only.
    rt._executedToolIds = new Set()
    try {
      await executeToolUses(db, rt, io, hookRt, toolUses)
    } catch (execErr) {
      // P-6 mid-batch pairing: whatever was not executed gets a cancelled
      // result before the error propagates (abort) or surfaces.
      appendUnpairedResults(db, rt, toolUses, rt._executedToolIds || new Set(), 'Cancelled before execution.')
      throw execErr
    }
    if (rt._exploreBlocked) return 'Exploration paused: repeated no-progress retrieval.'
    if (declinedIdle && rt._idleBlocked) {
      return 'Exploration paused: repeated identical reads made no progress; composing from the evidence already gathered.'
    }
  }
}

async function executeToolUses(db, rt, io, hookRt, toolUses) {
  // Track executed ids for P-6 mid-batch pairing in the caller.
  if (!rt._executedToolIds) rt._executedToolIds = new Set()
  for (const tu of toolUses) {
    // Canonicalize aliases (WriteFile -> Write) + normalize path args BEFORE
    // hooks, gates, and the Allow prompt, so dispatch sees the real tool.
    const toolName = canonicalToolName(tu.name), toolUseId = tu.id, toolInput = normalizeToolInput(tu.input || {}) || {}
    // I-8: brace-repair tag rides the input until dispatch; strip it before
    // hooks/gates so tools never see the harness-only marker.
    const wasRepaired = toolInput._repaired === true
    if (wasRepaired) delete toolInput._repaired

    const pre = await runHooks(db, hookRt, 'PreToolUse', { tool_name: toolName, tool_input: toolInput, tool_use_id: toolUseId })
    if (!pre.ok) {
      // P-6/I-14: a blocked hook must still pair its tool_use with a result.
      appendEntry(db, rt.sessionId, 'tool_result', makeToolResultPayload(toolUseId, 'Blocked by PreToolUse hook.', true), toolUseId)
      rt._executedToolIds.add(toolUseId)
      if (io.onToolResult) io.onToolResult(toolName, 'Blocked by PreToolUse hook.', true)
      continue
    }

    const currentPhase = getPhase(db, rt.conversationId)
    const nonSdlcIdle = rt?._nonSdlcTurn === true && currentPhase === 'idle'

    // Existence check BEFORE prompting: an unknown tool must never reach
    // `Allow <Tool>?` only to fail as Unknown tool afterwards.
    if (!isKnownTool(toolName)) {
      appendEntry(db, rt.sessionId, 'tool_result', makeToolResultPayload(toolUseId, `Unknown tool: ${tu.name}`, true), toolUseId)
      rt._executedToolIds.add(toolUseId)
      continue
    }

    // Phase ownership precedes permission UI. Reuse the builtin boundary's
    // denial so unsolicited calls are recorded without announcing execution.
    // Non-SDLC declined idle turns bypass the SDLC gate (Allow prompt applies).
    if (!nonSdlcIdle && ((currentPhase === 'explore' && !isExplorePermittedTool(toolName)) || planningGateDeniesTool(db, rt.conversationId, toolName))) {
      const out = await executeBuiltinTool(db, {
        sessionId: rt.sessionId, conversationId: rt.conversationId,
        cwd: rt.cwd, settings: rt.settings, signal: rt.signal,
      }, toolName, toolInput, io)
      rt.signal?.throwIfAborted()
      withTransaction(db, () => {
        appendEntry(db, rt.sessionId, 'tool_result', makeToolResultPayload(toolUseId, out.content, out.is_error), toolUseId)
      })
      if (io.onToolResult) io.onToolResult(toolName, out.content, out.is_error)
      rt._executedToolIds.add(toolUseId)
      continue
    }

  // AC-E3: if the model repeats an exact call that already triggered exploreDuplicate,
  // intercept before onToolStart so redundant MAP attempts stay within <= 2.
  const dupKey = `${toolName}:${JSON.stringify(toolInput)}`
  if (currentPhase === 'explore' && rt._duplicateExploreKeys?.has(dupKey)) {
    const blockerMsg = `[explore] Blocker: repeated no-progress ${toolName} call suppressed (${rt._lastUnmetRequirement || 'insufficient evidence'}).`
    appendEntry(db, rt.sessionId, 'tool_result', makeToolResultPayload(toolUseId, blockerMsg, true), toolUseId)
    rt._executedToolIds.add(toolUseId)
    io?.println?.(blockerMsg)
    rt._exploreBlocked = true
    return
  }
  // I-11 declined-idle stagnation blocker: the 3rd identical read-only
  // call is suppressed before dispatch (2nd execution already flagged
  // forced synthesis); the blocker result steers the model to conclude.
  if (nonSdlcIdle && ['Read', 'Glob', 'Grep'].includes(toolName)) {
    const seen = rt._idleReadKeys?.get(dupKey) || 0
    if (seen >= 2) {
      const blockerMsg = `Repeated identical ${toolName} call suppressed (no progress). Compose your deliverable from the evidence already gathered.`
      appendEntry(db, rt.sessionId, 'tool_result', makeToolResultPayload(toolUseId, blockerMsg, true), toolUseId)
      rt._executedToolIds.add(toolUseId)
      if (io.onToolResult) io.onToolResult(toolName, blockerMsg, true)
      rt._idleFinalSynthesis = true
      continue
    }
  }

  // #37 graph-first: an already sufficient JEV graph must prevent exploration from
  // dispatching disk reads entirely. AC-E5: summary-only/synthetic JEV nodes cannot bypass.
  if (currentPhase === 'explore' && toolName === 'Read') {
    if (rt._jevGraphStateUnknown !== false) {
      const query = String(rt?._userText || '').trim()
      const seed = await retrieveEvidence(db, query || 'explore graph sufficiency', {
        sessionId: rt.sessionId,
        conversationId: rt.conversationId,
        layaOpts: rt.layaOpts || { timeoutMs: 50 },
      })
      const groundedNodes = (seed.evidence || []).filter(e => {
        const row = db.prepare(`SELECT provenance, content FROM memories WHERE id = ?`).get(e.id)
        return row && isSourceGroundedMemoryRow(row)
      })
      const evidenceText = groundedNodes.map(e => `- ${e.title}: ${String(e.content || '').slice(0, 300)}`).join('\n')
      const assessment = evidenceText
        ? await assessEvidence(`Query: ${query}\n\nEvidence:\n${evidenceText}`, rt.layaOpts || { timeoutMs: 50 })
        : { sufficient: 0 }
      rt._jevGraphSufficient = groundedNodes.length > 0 && seed.stoppedReason === 'sufficient' && (assessment.sufficient || 0) >= 0.9
      rt._jevExploreEvidence = { ...seed, evidence: groundedNodes }
      rt._jevGraphStateUnknown = false
    }
    if (rt._jevGraphSufficient) {
      const evidenceLines = (rt._jevExploreEvidence?.evidence || [])
        .map(e => `• ${e.title}: ${String(e.content || '').slice(0, 120)}`).join('\n')
      const graphResult = [
        'JEV graph evidence is sufficient for this exploration request; filesystem Read bypassed.',
        evidenceLines ? 'Sufficient evidence:\n' + evidenceLines : 'Sufficient evidence retained in JEV graph.',
      ].join('\n')
      const toolResult = makeToolResultPayload(toolUseId, graphResult, false)
      withTransaction(db, () => {
        appendEntry(db, rt.sessionId, 'tool_result', toolResult, toolUseId)
      })
      if (io.onToolResult) io.onToolResult(toolName, graphResult, false)
      rt._exploreStagnant = true
      continue
    }
  }

  const decision = evaluatePermission(rt.settings?.permissions, toolName, toolInput, currentPhase)
    if (decision === 'ask') {
      const ok = await askHuman(io, `Allow ${toolName}? [y/N] `, toolName)
      if (!ok) {
        appendEntry(db, rt.sessionId, 'tool_result', makeToolResultPayload(toolUseId, 'User denied permission.', true), toolUseId)
        rt._executedToolIds.add(toolUseId)
        // P-9/I-12: denial paints a visible card like any other result.
        if (io.onToolResult) io.onToolResult(toolName, 'User denied permission.', true)
        continue
      }
    } else if (decision === 'deny') {
      appendEntry(db, rt.sessionId, 'tool_result', makeToolResultPayload(toolUseId, 'Permission denied by policy.', true), toolUseId)
      rt._executedToolIds.add(toolUseId)
      if (io.onToolResult) io.onToolResult(toolName, 'Permission denied by policy.', true)
      continue
    }

    if (io.onToolStart) io.onToolStart(toolName, toolInput)
    const execCtx = { sessionId: rt.sessionId, conversationId: rt.conversationId, cwd: rt.cwd, settings: rt.settings, signal: rt.signal, nonSdlc: nonSdlcIdle }
    const out = await executeBuiltinTool(db, execCtx, toolName, toolInput, io)
    rt.signal?.throwIfAborted()
    if (currentPhase === 'explore' && out.exploreDuplicate) {
      rt._exploreStagnant = true
      if (!rt._duplicateExploreKeys) rt._duplicateExploreKeys = new Set()
      rt._duplicateExploreKeys.add(dupKey)
    }
    // I-11 declined-idle no-progress detector: the 2nd identical
    // Read/Glob/Grep (same tool+args) flags forced Write/Edit synthesis.
    if (nonSdlcIdle && ['Read', 'Glob', 'Grep'].includes(toolName)) {
      if (!rt._idleReadKeys) rt._idleReadKeys = new Map()
      const seen = (rt._idleReadKeys.get(dupKey) || 0) + 1
      rt._idleReadKeys.set(dupKey, seen)
      if (seen >= 2 && !rt._idleFinalSynthesis) rt._idleFinalSynthesis = true
    }
    // Post-write completion nudge (I-11): a successful Write/Edit on a
    // declined turn means the deliverable landed — steer the next
    // iteration to a brief closing confirmation instead of more reads.
    const delivered = nonSdlcIdle && (toolName === 'Write' || toolName === 'Edit') && out.is_error === false
    if (delivered) {
      rt._idlePostWriteNudge = true
      const writtenPath = toolInput.file_path || toolInput.path
      if (writtenPath) {
        if (!rt._idleWrittenPaths) rt._idleWrittenPaths = []
        if (!rt._idleWrittenPaths.includes(writtenPath)) rt._idleWrittenPaths.push(writtenPath)
      }
    }
    // Deterministic saved-file receipt: shown regardless of what the
    // model's closing prose says (or whether the closing turn succeeds),
    // so the operator always sees the exact destination path.
    if ((toolName === 'Write' || toolName === 'Edit') && out.is_error === false) {
      const writtenPath = toolInput.file_path || toolInput.path
      if (writtenPath) io.println?.(`✓ ${toolName === 'Write' ? 'Written' : 'Edited'}: ${writtenPath}`)
    }

    if (toolName === 'Bash' && out.newCwd) rt.cwd = out.newCwd

    withTransaction(db, () => {
      // P-4d/I-8: note brace-repair truncation risk on the persisted result
      // so the model (and operator) know a repaired Write may be partial.
      const note = (wasRepaired && toolName === 'Write')
        ? ' (note: your previous tool-call JSON was truncated and auto-repaired; keep Write content under ~4096 tokens or split into Edit calls)'
        : ''
      appendEntry(db, rt.sessionId, 'tool_result', makeToolResultPayload(toolUseId, String(out.content ?? '') + note, out.is_error), toolUseId)
    })
    rt._executedToolIds.add(toolUseId)

    if (io.onToolResult) io.onToolResult(toolName, out.content, out.is_error)

    await runHooks(db, hookRt, out.is_error ? 'PostToolUseFailure' : 'PostToolUse', {
      tool_name: toolName, tool_input: toolInput, tool_use_id: toolUseId,
      ...(out.is_error ? { error: out.content } : { tool_response: { content: out.content, is_error: out.is_error } }),
    })
  }
}

const CONTINUE_DIRECTIVE_RE = /^(?:continue|resume|retry|go on|keep going|proceed|try again)[.!\s]*$/i

function resolveTaskCyclePrompt(db, rt, userText, currentPhase) {
  const cleanInput = String(userText || '').trim()
  const isDirective = !cleanInput || CONTINUE_DIRECTIVE_RE.test(cleanInput)
  let stored = null
  try {
    stored = db.prepare(`SELECT value FROM state WHERE conversation_id = ? AND key = 'current_task_prompt'`).get(rt.conversationId)?.value || null
  } catch {}
  if (!isDirective && (currentPhase === 'idle' || !stored)) {
    try {
      db.prepare(`INSERT INTO state (conversation_id, key, value) VALUES (?, 'current_task_prompt', ?) ON CONFLICT(conversation_id, key) DO UPDATE SET value=excluded.value`).run(rt.conversationId, userText)
    } catch {}
    return userText
  }
  if (stored && !CONTINUE_DIRECTIVE_RE.test(stored)) {
    return stored
  }
  // Recover substantive task from current task cycle transcript entries if state has none
  try {
    const startSeq = getTaskCycleStartSeq(db, rt.conversationId, rt.sessionId)
    const rows = db.prepare(`SELECT payload_json FROM transcript_entries WHERE session_id = ? AND sequence > ? AND entry_type = 'user' ORDER BY sequence ASC`).all(rt.sessionId, startSeq)
    for (const r of rows) {
      const p = JSON.parse(r.payload_json)
      const txt = typeof p.content === 'string' ? p.content : (Array.isArray(p.content) ? p.content.map(b => b?.text || '').join('\n') : '')
      const trimmed = txt.trim()
      if (!trimmed || CONTINUE_DIRECTIVE_RE.test(trimmed)) continue
      const taskMatch = trimmed.match(/^Task:\s*(.+)$/m)
      const candidate = taskMatch ? taskMatch[1].trim() : trimmed
      if (candidate && !CONTINUE_DIRECTIVE_RE.test(candidate)) {
        try {
          db.prepare(`INSERT INTO state (conversation_id, key, value) VALUES (?, 'current_task_prompt', ?) ON CONFLICT(conversation_id, key) DO UPDATE SET value=excluded.value`).run(rt.conversationId, candidate)
        } catch {}
        return candidate
      }
    }
  } catch {}
  return userText
}

export async function runUserTurn(db, rt, userText, io, opts = {}) {
  const phase = normalizeLegacyPhase(db, rt.conversationId)
  rt._userText = resolveTaskCyclePrompt(db, rt, userText, phase)
  rt._lastPhaseMeta = null
  rt._phaseRequestCounts = {}
  rt._phaseBudgetReported = new Set()
  rt._exploreRequestCount = 0
  rt._exploreRequestBudgetExhausted = false
  rt._exploreStagnant = false
  rt._exploreStagnationCount = 0
  rt._exploreBlocked = false
  rt._explorePrematureRetried = false
  rt._exploreEvidenceSnapshotCount = 0
  rt._duplicateExploreKeys = new Set()
  rt._exploreHandoffComplete = false
  rt._diagnoseBudgetExhausted = false
  rt._diagnoseTracker = { attempts: [], noProgressStreak: 0 }
  rt._idleFinalSynthesis = false
  rt._idleFinalSynthesisDone = false
  rt._idleFinalOnly = false
  rt._idleLowContextDirected = false
  rt._idleReadKeys = new Map()
  rt._idlePostWriteNudge = false
  rt._idleWrittenPaths = []
  rt._idleBlocked = false
  rt._lengthSalvaged = false
  rt._overflowRetried = false
  rt._executedToolIds = new Set()
  // Declined-idle loop state (I-11/P-4..P-8): cleared every turn so flags
  // never leak across user turns on the long-lived runtime object.

  const provider = activeProvider(rt.settings)
  const hookRt = {
    sessionId: rt.sessionId, conversationId: rt.conversationId,
    runtimeDbPath: rt.runtimeDbPath, cwd: rt.cwd,
    permissionMode: rt.settings?.permissions?.defaultMode ?? 'default',
    settings: rt.settings,
  }

  const ups = await runHooks(db, hookRt, 'UserPromptSubmit', { prompt: userText })
  if (!ups.ok) { io.println(`UserPromptSubmit blocked: ${ups.userPrompt?.stderr || 'exit 2'}`); return }

  // Classify user intent for idle/explore phases so buildSystemPrompt can shape
  // instructions for lower-parameter models. Non-fatal — degraded heuristics cover failure.
  // #24: Run classifyUserIntent concurrently with detectOllamaToolSupport to save
  // up to 3s of sequential wait time. Both are independent operations.
  rt._intentMeta = null

  // Resolve model early so detectOllamaToolSupport can run concurrently
  let model
  try { model = resolveWireModel(rt.settings.model_config) } catch (e) { io.println(`[config] ${e.message}`); return }
  rt._model = model

  // #24: detectOllamaToolSupport is an HTTP probe (up to 3s) independent of
  // classifyUserIntent (Laya call). Run them concurrently.
  const intentPromise = (phase === 'idle' || phase === 'explore')
    ? classifyUserIntent(userText, rt.layaOpts || {}).catch(() => null)
    : Promise.resolve(null)

  const savedBaseUrl = rt.settings?.model_config?.base_url?.replace(/\/+$/, '')
  const ollamaBaseUrl = savedBaseUrl || process.env.OLLAMA_BASE_URL || 'http://localhost:11434/v1'
  const probePromise = (provider === 'ollama')
    ? detectOllamaToolSupport(ollamaBaseUrl, model, rt.signal).catch(() => true)
    : Promise.resolve(true)

  // Await both concurrently
  const [intentResult, nativeSupportResult] = await Promise.all([intentPromise, probePromise])
  rt._intentMeta = intentResult
  rt._ollamaNativeSupport = nativeSupportResult

  // skipSdlcPrompt (#66 live blocker): the v2 bin already asked this exact
  // gate and the operator declined; never prompt twice for one decision.
  // _nonSdlcTurn: run-scoped marker -- set when SDLC is declined/cancelled
  // on THIS turn (opts or the in-turn 'n' answer), cleared at turn start.
  // It only relaxes idle; governed phases keep every gate.
  rt._nonSdlcTurn = false
  if (phase === 'idle' && (opts.skipSdlcPrompt || opts.sdlcDeclined)) rt._nonSdlcTurn = true
  if (phase === 'idle' && io.ask && !opts.skipSdlcPrompt && !opts.sdlcDeclined) {
    const answer = await io.ask('Use SDLC workflow (explore → diagnose → issue → tests → plan → code → verify → safety)? [Y/n] ')
    // P18 real-bug fix (exposed by reconciled #12): a cancelled/missing ask
    // resolves null (bin bridge.ask) — never dereference it, and never let
    // it authorize the governed explore flip (UX-2.6). Explicit '' (Enter)
    // keeps the default-Y semantics.
    const answerText = answer == null ? null : String(answer).trim()
    const useSdlc = answerText !== null && (!answerText || /^y(es)?$/i.test(answerText))
    if (useSdlc) {
      setPhase(db, rt.conversationId, 'explore', 'user_confirmed')
      if (io && typeof io.println === 'function') io.println('diagnose → issue → tests → plan')
      appendEntry(db, rt.sessionId, 'user', makeUserPayload(buildExploreUserMessage(userText)))
    } else {
      // Declined/cancelled in-turn: plain interactive turn, full toolset.
      rt._nonSdlcTurn = true
      appendEntry(db, rt.sessionId, 'user', makeUserPayload(userText))
    }
  } else {
    appendEntry(db, rt.sessionId, 'user', makeUserPayload(userText))
  }

  // model and rt._model already resolved above for concurrent probe (#24)
  const currentPhase = getPhase(db, rt.conversationId)

  if (['lm_studio_local', 'openai_compatible', 'zhipu', 'ollama', 'nehanda'].includes(provider)) {
    await runSdlcOpenAICompat(db, rt, io, hookRt, provider, model, currentPhase)
  } else {
    await runSdlcAnthropic(db, rt, io, hookRt, model, currentPhase)
  }

  await runHooks(db, hookRt, 'Stop', { stop_hook_active: false })

  // Genuine end-of-turn completion: when the orchestration reached `done` (after
  // a real confirmed fix), persist the reset acknowledgement, then use the
  // ordinary protected `done -> idle` transition. Exploration cache is transient
  // and cleared here; durable memories/JEV evidence are intentionally retained.
  try {
    if (getPhase(db, rt.conversationId) === 'done') {
      withTransaction(db, () => {
        db.prepare(`INSERT INTO events (conversation_id, session_id, event_type, detail) VALUES (?, ?, 'reset_ack', ?)`).run(
          rt.conversationId,
          rt.sessionId || null,
          JSON.stringify({ reset: true, acknowledged: true, reason: 'turn completed' })
        )
      })
      try { resetExploreReadCacheTools(rt.conversationId) } catch {}
      try { db.prepare(`DELETE FROM state WHERE conversation_id = ? AND key = 'current_task_prompt'`).run(rt.conversationId) } catch {}
      setPhase(db, rt.conversationId, 'idle', 'reset_ack')
    }
  } catch (err) {
    try { io && typeof io.println === 'function' && io.println(`[completion] reset failed: ${err && err.message ? err.message : err}`) } catch {}
  }
}

function handleFailedExploreTurn(db, rt, io) {
  if (rt._exploreBlocked) return 'break'
  const currentEvidenceCount = collectAuthoritativeEvidence(db, rt.sessionId, rt.conversationId, rt.cwd).length
  const madeEvidenceProgress = currentEvidenceCount > (rt._exploreEvidenceSnapshotCount || 0)
  rt._exploreEvidenceSnapshotCount = currentEvidenceCount
  if (!rt._explorePrematureRetried || madeEvidenceProgress) {
    rt._explorePrematureRetried = true
    appendEntry(db, rt.sessionId, 'user', makeUserPayload(
      `Exploration incomplete: ${rt._lastUnmetRequirement || 'insufficient evidence'}. Continue targeted retrieval using Read, Grep, or Glob before declaring Exploration complete.`
    ))
    return 'continue'
  }
  io?.println?.(`[explore] Blocker: ${rt._lastUnmetRequirement || 'insufficient evidence'}. Remaining in explore.`)
  return 'break'
}

function handleFailedDiagnosisTurn(db, rt, io, text) {
  if (rt._diagnoseBudgetExhausted) return 'break'
  const limit = resolvePhaseRequestLimit(rt, 'diagnose')
  const count = rt._phaseRequestCounts?.diagnose || 0
  if (limit !== null && count >= limit) {
    io?.println?.(`[diagnose] Suspended at configured resource limit (${limit} requests); remaining in diagnose.`)
    return 'break'
  }
  const missingDep = detectDiagnosisDependencyRequest(text)
  if (missingDep && setPhase(db, rt.conversationId, 'explore', 'diagnose_dependency')) {
    appendEntry(db, rt.sessionId, 'user', makeUserPayload(
      `Missing dependency identified during diagnosis: ${missingDep}. Retrieve this missing evidence for task: ${rt._userText}`
    ))
    io?.println?.(`[diagnose] Returned to explore for missing dependency: ${missingDep}`)
    return 'reenter_explore'
  }
  if (!rt._diagnoseTracker) rt._diagnoseTracker = { attempts: [], noProgressStreak: 0 }
  const validation = rt._lastDiagnosisValidation || { ok: false, failureCategory: 'invalid', missing: [], references: [] }
  const progress = evaluateDiagnosisProgress(rt._diagnoseTracker, text, validation)
  if (progress.stagnant) {
    try {
      withTransaction(db, () => {
        db.prepare(`INSERT INTO events (conversation_id, session_id, event_type, detail) VALUES (?, ?, 'diagnosis_stagnant', ?)`)
          .run(rt.conversationId, rt.sessionId || null, JSON.stringify({ attempts: progress.attemptCount, reason: validation.reason }))
      })
    } catch {}
    io?.println?.(`[diagnose] Recoverable stagnation after ${progress.attemptCount} attempts (${validation.reason || 'no progress'}). Remaining in diagnose.`)
    return 'break'
  }
  const feedback = rt._lastDiagnosisFeedback || '[diagnose] Supply Observed Behavior, Expected Behavior, Root Cause, and verbatim Evidence.'
  appendEntry(db, rt.sessionId, 'user', makeUserPayload(
    `${feedback}\n\nTask: ${rt._userText}\nBased on the gathered evidence, what are the core reasons why the requested state in the prompt is not reflected in the current state and what would need to be done to get there?`
  ))
  return 'continue'
}

function appendPhaseTransitionPrompt(db, rt, phase) {
  if (phase === 'implement') {
    const plan = db.prepare(`SELECT content FROM plans WHERE conversation_id = ? AND status = 'approved' ORDER BY id DESC LIMIT 1`).get(rt.conversationId)
    appendEntry(db, rt.sessionId, 'user', makeUserPayload(buildImplementUserMessage(plan?.content || '')))
  } else if (phase === 'create_tests') {
    const issue = recordedIssue(db, rt.conversationId)
    if (issue) appendEntry(db, rt.sessionId, 'user', makeUserPayload(`Recorded issue: #${issue.number}${issue.url ? ` (${issue.url})` : ''}\nTracked artifact: ${issue.file || 'n/a'}\n\nWrite the RED behavioural test for #${issue.number} now. Reference #${issue.number} in the test header and assert the observed defect. Do not modify production code.`))
  } else if (phase === 'test') {
    const hasImplemented = db.prepare(`SELECT 1 FROM events WHERE conversation_id = ? AND event_type = 'phase' AND detail = 'implement' LIMIT 1`).get(rt.conversationId)
    if (!hasImplemented) {
      const plan = db.prepare(`SELECT content FROM plans WHERE conversation_id = ? AND status = 'approved' ORDER BY id DESC LIMIT 1`).get(rt.conversationId)
      appendEntry(db, rt.sessionId, 'user', makeUserPayload(buildCreateTestUserMessage(plan?.content || '')))
    } else {
      appendEntry(db, rt.sessionId, 'user', makeUserPayload(buildTestUserMessage()))
    }
  }
}

async function runSdlcAnthropic(db, rt, io, hookRt, model, startPhase) {
  if (io?.spinner) io.spinner.start(phaseSpinnerLabel(startPhase))
  const cred = resolveAnthropicCredentials({ bareMode: rt.bareMode, apiKeyHelper: rt.settings?.apiKeyHelper ?? null })
  if (cred.mode === 'none') { io.println('No credentials found.'); return }
  const client = makeAnthropicClient(cred, rt?.fetch ?? globalThis.fetch)
  const { anthropic: tools } = await toolsForProvider(activeProvider(rt.settings), rt.settings)

  let phase = startPhase

  if (phase === 'idle') {
    const text = await runAnthropicPhase(db, rt, io, hookRt, client, tools, phase)
    if (text) io.write(text)
    return
  }

  while (['explore', 'diagnose', 'create_issue', 'create_tests', 'planning', 'implement', 'verify', 'safety', 'confirm_fix'].includes(phase)) {
    const text = await runAnthropicPhase(db, rt, io, hookRt, client, tools, phase)
    if (text === null) return

    let advanced = false

    if (phase === 'explore' && rt._exploreHandoffComplete) {
      advanced = true
    } else if (phase === 'explore' && rt._exploreBlocked) {
      advanced = false
    } else if (phase === 'explore') {
      advanced = await exploreGateAnthropic(db, rt, io, client, rt._userText)
      if (!advanced) {
        if (handleFailedExploreTurn(db, rt, io) === 'continue') continue
        break
      }
    } else if (phase === 'planning') {
      const __candidatePlan = text && String(text).trim() ? String(text).trim() : ''
      const __hasTriadPlan = !!__candidatePlan && validatePlanSchema(__candidatePlan) && planIssueReferenceMatches(db, rt, __candidatePlan)
      const __planText = __hasTriadPlan ? text : null
      advanced = __planText
        ? await planGate(db, rt, io, __planText)
        : await retryEmptyPlanningTurn(db, rt, io, () => runAnthropicPhase(db, rt, io, hookRt, client, tools, 'planning'))
    } else if (phase === 'implement') {
      const toolResults = extractRecentToolResults(db, rt.sessionId)
      const summary = await runAnthropicSummaryTurn(db, rt, io, hookRt, client, buildImplementSummaryPrompt(toolResults))
      advanced = await implementGate(db, rt, io, summary)
    } else if (phase === 'diagnose') {
      if (rt._diagnoseBudgetExhausted) break
      advanced = await diagnoseGate(db, rt, io, text)
      if (!advanced) {
        const outcome = handleFailedDiagnosisTurn(db, rt, io, text)
        if (outcome === 'continue') continue
        if (outcome === 'reenter_explore') { phase = getPhase(db, rt.conversationId); continue }
        break
      }
    } else if (phase === 'create_issue') {
      advanced = await createIssueGate(db, rt, io, text)
    } else if (phase === 'create_tests') {
      advanced = await createTestsGate(db, rt, io, text)
    } else if (phase === 'verify') {
      advanced = await verifyGate(db, rt, io, text)
    } else if (phase === 'safety') {
      advanced = await safetyGate(db, rt, io, text)
    } else if (phase === 'confirm_fix') {
      advanced = await confirmFixGate(db, rt, io, text)
    }

    if (!advanced) break

    phase = getPhase(db, rt.conversationId)
    if (phase === 'idle') break
    appendPhaseTransitionPrompt(db, rt, phase)
  }
}

async function runSdlcOpenAICompat(db, rt, io, hookRt, provider, model, startPhase) {
  if (io.spinner) io.spinner.start('Analyzing')
  let baseUrl, apiKey
  const savedBaseUrl = rt.settings?.model_config?.base_url?.replace(/\/+$/, '')
  if (provider === 'ollama') {
    baseUrl = savedBaseUrl || process.env.OLLAMA_BASE_URL || 'http://localhost:11434/v1'
    apiKey = 'ollama'
  } else if (provider === 'nehanda') {
    baseUrl = savedBaseUrl || process.env.NEHANDA_BASE_URL || 'https://nehanda-ml.asoba.co/v1'
    apiKey = rt.settings?.model_config?.api_key || process.env.NEHANDA_API_KEY || ''
  } else if (provider === 'zhipu') {
    baseUrl = savedBaseUrl || 'https://open.bigmodel.cn/api/paas/v4'
    apiKey = resolveZhipuApiKey()
  } else {
    baseUrl = savedBaseUrl || process.env.OPENAI_BASE_URL
    apiKey = rt.settings?.model_config?.api_key || resolveOpenAiCompatKey()
  }

  const forceManual = rt.settings?.model_config?.force_manual_tools === true
  let nativeSupport = rt._ollamaNativeSupport ?? true

  const { openai: allTools } = await toolsForProvider(provider, rt.settings, nativeSupport)
  const injectedTools = (forceManual || !nativeSupport) ? allTools : null

  let phase = startPhase

  if (phase === 'idle') {
    const text = await runOpenAICompatPhase(db, rt, io, hookRt, provider, baseUrl, apiKey, allTools, injectedTools, phase)
    if (text) io.write(text)
    return
  }

  while (['explore', 'diagnose', 'create_issue', 'create_tests', 'planning', 'implement', 'verify', 'safety', 'confirm_fix'].includes(phase)) {
    const text = await runOpenAICompatPhase(db, rt, io, hookRt, provider, baseUrl, apiKey, allTools, injectedTools, phase)
    if (text === null) return

    let advanced = false

    if (phase === 'explore' && rt._exploreHandoffComplete) {
      advanced = true
    } else if (phase === 'explore' && rt._exploreBlocked) {
      advanced = false
    } else if (phase === 'explore') {
      advanced = await exploreGateOpenAICompat(db, rt, io, provider, baseUrl, apiKey, rt._userText)
      if (!advanced) {
        if (handleFailedExploreTurn(db, rt, io) === 'continue') continue
        break
      }
    } else if (phase === 'planning') {
      const __candidatePlan = text && String(text).trim() ? String(text).trim() : ''
      const __hasTriadPlan = !!__candidatePlan && validatePlanSchema(__candidatePlan) && planIssueReferenceMatches(db, rt, __candidatePlan)
      const __planText = __hasTriadPlan ? text : null
      advanced = __planText
        ? await planGate(db, rt, io, __planText)
        : await retryEmptyPlanningTurn(db, rt, io, () => runOpenAICompatPhase(db, rt, io, hookRt, provider, baseUrl, apiKey, allTools, injectedTools, 'planning'))
    } else if (phase === 'implement') {
      const toolResults = extractRecentToolResults(db, rt.sessionId)
      const summary = await runOpenAICompatSummaryTurn(db, rt, io, hookRt, provider, baseUrl, apiKey, buildImplementSummaryPrompt(toolResults))
      advanced = await implementGate(db, rt, io, summary)
    } else if (phase === 'diagnose') {
      if (rt._diagnoseBudgetExhausted) break
      advanced = await diagnoseGate(db, rt, io, text)
      if (!advanced) {
        const outcome = handleFailedDiagnosisTurn(db, rt, io, text)
        if (outcome === 'continue') continue
        if (outcome === 'reenter_explore') { phase = getPhase(db, rt.conversationId); continue }
        break
      }
    } else if (phase === 'create_issue') {
      advanced = await createIssueGate(db, rt, io, text)
    } else if (phase === 'create_tests') {
      advanced = await createTestsGate(db, rt, io, text)
    } else if (phase === 'verify') {
      advanced = await verifyGate(db, rt, io, text)
    } else if (phase === 'safety') {
      advanced = await safetyGate(db, rt, io, text)
    } else if (phase === 'confirm_fix') {
      advanced = await confirmFixGate(db, rt, io, text)
    }

    if (!advanced) break

    phase = getPhase(db, rt.conversationId)
    if (phase === 'idle') break
    appendPhaseTransitionPrompt(db, rt, phase)
  }
}
