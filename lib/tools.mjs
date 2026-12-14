import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { setPhase, getPhase, planningGateDeniesTool, getRedTestEvidence, recordRedTestEvidence, captureTestExecution, getOriginalRedEvidence, snapshotTestInputs, isMcpMutatingTool, isMcpExecutionTool } from './workflow.mjs'
import { withTransaction, upsertPinnedContext } from './store.mjs'
import { getMcpServer, listMcpServers, mcpListResources, mcpReadResource } from './mcp.mjs'
import { applyEnergyNormalization } from './energy-middleware.mjs'
import { ingestObservation } from './jev_write.mjs'
import {exploreReadCache, getExploreState, resetExploreReadCache} from './explore.mjs'
export {resetExploreReadCache} from './explore.mjs'
import { runHooks } from './hookplane.mjs'
import { formatBlockNotice } from './ui.mjs'
import { createWorktree, removeWorktree, getCurrentWorktree } from './worktree.mjs'
import { addTeammate, setTeammateIdle } from './team.mjs'
import { validateBashCommand } from './bashguard.mjs'
import { cacheSessionApproval, hasSessionApproval, cacheCanonicalReadApproval, hasCanonicalReadApproval, canonicalReadApprovalKey } from './permissions.mjs'
import { queryLaya } from './laya.mjs'
import { runSandboxedCommand } from './sandbox.mjs'
import { prepareTestEvidenceCommand, readTestEvidence } from './testEvidence.mjs'
import { getPackageVersion } from './version.mjs'

const BASH_CAP = 1048576
const TRUNC = '[SDLC_TRUNCATED]'
const READ_CAP = 1048576
// P-14 approved source caps for declined (non-SDLC) turns: a single
// Read/Grep result is capped at 12,000 chars (~4k tokens) with a
// line-range continuation hint, so one large file/grep never consumes
// the whole input window. Governed phases keep the 1 MiB caps verbatim.
const NONSDLC_READ_CAP = 12000
const NONSDLC_GREP_CAP = 12000

// Dynamically load declarative tools from the 'tools' directory
const TOOLS_CONFIG_DIR = path.join(path.dirname(new URL(import.meta.url).pathname), 'tools')
export const dynamicTools = new Map()

export const EXPLORE_ONLY_TOOLS = new Set(['Read', 'Glob', 'Grep'])

// Tool-name aliases emitted by some models (e.g. WriteFile); canonical names
// are the registered tools. Resolved BEFORE phase gates, permission prompts,
// and dispatch so an alias never prompts then fails as unknown.
export const TOOL_NAME_ALIASES = new Map([
  ['WriteFile', 'Write'],
  ['WriteFiles', 'Write'],
  ['ReadFile', 'Read'],
  ['EditFile', 'Edit'],
])
export function canonicalToolName(toolName) {
  return TOOL_NAME_ALIASES.get(toolName) || toolName
}
export function normalizeToolInput(input) {
  if (!input || typeof input !== 'object') return input
  const out = { ...input }
  if (out.file_path === undefined && out.path !== undefined) out.file_path = out.path
  if (out.path === undefined && out.file_path !== undefined) out.path = out.file_path
  return out
}
// Registered tool names (builtin dispatch cases + dynamic + MCP prefixes).
// Used to reject unknown tools before any permission prompt.
export const KNOWN_BUILTIN_TOOLS = new Set([
  'Read', 'Grep', 'Glob', 'Write', 'Edit', 'Bash', 'NotebookEdit', 'ApplyPatch',
  'WebFetch', 'WebSearch', 'AskUserQuestion', 'Brief', 'TodoWrite', 'TaskOutput',
  'TaskStop', 'EnterPlanMode', 'ExitPlanMode', 'SubmitImplementation', 'SubmitTest',
  'Agent', 'Skill', 'ToolSearch', 'EnterWorktree', 'ExitWorktree',
  'ListMcpResources', 'ReadMcpResource',
])
export function isKnownTool(toolName) {
  const name = canonicalToolName(toolName)
  return KNOWN_BUILTIN_TOOLS.has(name) || dynamicTools.has(name) ||
    (typeof name === 'string' && name.startsWith('mcp__'))
}
export function isExplorePermittedTool(toolName) {
  toolName = canonicalToolName(toolName)
  if (EXPLORE_ONLY_TOOLS.has(toolName)) return true
  if (typeof toolName === 'string' && toolName.startsWith('mcp__')) {
    return !isMcpMutatingTool(toolName) && !isMcpExecutionTool(toolName)
  }
  return false
}
const PLANNING_BLOCKED_TOOLS = new Set(['Write', 'Edit', 'Bash', 'NotebookEdit'])

try {
  if (fs.existsSync(TOOLS_CONFIG_DIR)) {
    const files = fs.readdirSync(TOOLS_CONFIG_DIR)
    for (const file of files) {
      if (file.endsWith('.json')) {
        const filePath = path.join(TOOLS_CONFIG_DIR, file)
        const config = JSON.parse(fs.readFileSync(filePath, 'utf8'))
        dynamicTools.set(config.name, config)


        if (config.phases?.planning_blocked) {
          PLANNING_BLOCKED_TOOLS.add(config.name)
        }
      }
    }
  }
} catch (err) {
  console.error('Failed to load declarative tools:', err)
}

// ─── Tool dispatch ────────────────────────────────────────────



const NON_FILE_REDIRECT_TARGETS = new Set(['/dev/null', '/dev/zero', '/dev/random', '/dev/urandom', '/dev/stdin', '/dev/stdout', '/dev/stderr', '/dev/tty', '/dev/console'])
// fd duplication (`2>&1`) and pseudo-device sinks write no file, so only a real
// path target can escape tests/ (issue #50).
function isNonFileRedirectTarget(target) {
  return NON_FILE_REDIRECT_TARGETS.has(target) || /^\/dev\/fd\/\d+$/.test(target)
}

export function createTestsBashBlock(cmd, cwd) {
  const workspace = path.resolve(cwd)
  const testsDirReal = resolveRealPathWithAncestor(path.resolve(workspace, 'tests'))
  const redirectCmd = cmd.replace(/\d?>&\s*[\d-]+/g, ' ')
  // A comparison operator (`awk 'NR>=44'`) is not a redirect: `>` never precedes `=` in shell redirection.
  const redirects = [...redirectCmd.matchAll(/(?:\d?>{1,2}|&>)(?!=)\s*["']?([^"\s;)]+)["']?/g)]
  for (const match of redirects) {
    const target = match[1]
    if (isNonFileRedirectTarget(target)) continue
    const resolved = resolvePermissionPath(target, workspace)
    const realTarget = resolveRealPathWithAncestor(resolved)
    if (!isWithinPath(realTarget, testsDirReal)) {
      return { ok: false, risk_score: 'high', status: 'blocked', reason: `Bash write redirect outside tests/: ${target}`, proposed_remediation: ['review_command'] }
    }
  }

  if (/\b(node|nodejs)\s+(--eval|-e)\b/i.test(cmd)) {
    const dangerous = /\b(writeFileSync|appendFileSync|mkdirSync|unlinkSync|renameSync|copyFileSync|writeFile|appendFile)\b/i
    if (dangerous.test(cmd)) {
      return { ok: false, risk_score: 'high', status: 'blocked', reason: 'Bash node -e filesystem mutation outside create_tests authorization', proposed_remediation: ['review_command'] }
    }
  }

  // Shell write primitives must stay inside tests/.
  const mutableOps = ['cp', 'mv', 'touch', 'mkdir', 'tee']
  const tokens = cmd.split(/\s+/)
  for (const op of mutableOps) {
    if (tokens.includes(op)) {
      const target = tokens[tokens.lastIndexOf(op) + 1]
      if (!target) continue
      const resolved = resolvePermissionPath(target, workspace)
      const realResolved = resolveRealPathWithAncestor(resolved)
      if (!isWithinPath(realResolved, testsDirReal)) {
        return { ok: false, risk_score: 'medium', status: 'blocked', reason: `${op} outside tests/`, proposed_remediation: ['review_command'] }
      }
    }
  }
  return null
}

function resolvePermissionPath(candidate, cwd) {
  if (candidate.startsWith('~')) {
    candidate = path.join(process.env.HOME || '/root', candidate.slice(1))
  }
  if (path.isAbsolute(candidate) && candidate.startsWith(cwd)) return path.resolve(candidate.replace(/^['"]|['"]$/g, ''))
  if (candidate.startsWith('/')) return path.resolve(candidate)
  return path.resolve(cwd, candidate.replace(/^['"]|['"]$/g, ''))
}

function nearestExistingAncestor(target) {
  let current = path.resolve(target)
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return current
}

function resolveRealPathWithAncestor(target) {
  const resolved = path.resolve(target)
  const ancestor = nearestExistingAncestor(resolved)
  let realAncestor = ancestor
  try { realAncestor = fs.realpathSync(ancestor) } catch { realAncestor = path.resolve(ancestor) }
  const tail = path.relative(ancestor, resolved)
  return path.resolve(realAncestor, tail)
}

function isWithinPath(child, parent) {
  const c = path.resolve(child)
  const p = path.resolve(parent)
  return c === p || c.startsWith(p + path.sep)
}

function createTestsFileMutationAllowed(filePath, cwd) {
  if (typeof filePath !== 'string' || !filePath.trim()) return false
  const workspace = path.resolve(cwd)
  const targetRaw = path.resolve(workspace, filePath)
  const rel = path.relative(workspace, targetRaw)
  if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) return false

  const segments = rel.split(path.sep)
  const nested = segments[0] === 'services' && segments[2] === 'tests' && segments.length >= 4
  if (!nested && (segments[0] !== 'tests' || segments.length < 2)) return false
  if (segments.includes('..')) return false

  const workspaceReal = resolveRealPathWithAncestor(workspace)
  const testRoot = nested ? segments.slice(0, 3).join(path.sep) : 'tests'
  const testsRoot = path.resolve(workspace, testRoot)
  if (nested && !fs.statSync(testsRoot, { throwIfNoEntry: false })?.isDirectory()) return false
  const testsRootReal = resolveRealPathWithAncestor(testsRoot)
  if (testsRootReal !== path.resolve(workspaceReal, testRoot)) return false

  const targetReal = resolveRealPathWithAncestor(targetRaw)
  return isWithinPath(targetReal, testsRootReal)
}

export async function executeBuiltinTool(db, ctx, toolName, toolInput, io) {
  const { conversationId, cwd } = ctx
  // Alias resolution first: WriteFile -> Write (+ file_path/path normalization)
  // so gates, prompts upstream, and dispatch all see the canonical tool.
  toolName = canonicalToolName(toolName)
  toolInput = normalizeToolInput(toolInput)

  // Non-SDLC turn (operator declined the workflow): the SDLC idle-phase
  // mutation gate does not apply -- the interactive Allow prompt in the
  // caller is the gate. Scoped to idle only; every governed phase below
  // keeps its hard enforcement verbatim.
  const nonSdlcIdle = ctx?.nonSdlc === true && getPhase(db, conversationId) === 'idle'

  // The harness owns phase-based tool filtering. If a model calls a blocked tool
  // anyway (e.g. hallucination), enforce it here as a hard stop.
  // Hard-enforce AGENTS phase ownership. Mutating tools are denied before
  // implement/refactor work; tools.ts-planning phase remains read-only.
  const phase = getPhase(db, conversationId)
  if (!nonSdlcIdle && ((phase==='explore'&&!isExplorePermittedTool(toolName))||planningGateDeniesTool(db, conversationId, toolName))) {
    return { content: `Tool ${toolName} is not available in ${phase} phase. Use Read, Glob, or Grep to gather evidence and let the SDLC harness own phase transitions.`, is_error: true }
  }

  if (phase === 'create_tests' && (toolName === 'Write' || toolName === 'Edit' || toolName === 'NotebookEdit')) {
    if (!createTestsFileMutationAllowed(toolInput?.file_path || toolInput?.path, cwd)) {
      return { content: `Forbidden in create_tests phase: ${toolName} targets outside tests/ (path outside authorized test directory: ${toolInput?.file_path || toolInput?.path || 'missing path'}).`, is_error: true }
    }
  }

  // §1 Bug fix: surface JSON parse failures from streaming tool call arguments
  // P-13: name the tool + likely cause + remedy so the model can self-correct
  // (shorten/split the payload) instead of seeing only an opaque raw head.
  if (toolInput?._parseError) {
    const raw = String(toolInput._raw || '').slice(0, 200)
    return { content: `${toolName}: arguments could not be parsed (truncated JSON). The call was likely cut off by the output limit. Re-emit the complete call; for Write, keep \`content\` under ~4096 tokens or write in chunks with Edit. Raw head: ${raw}`, is_error: true }
  }

  try {
    switch (toolName) {
      case 'Read':
      case 'Grep':
      case 'Glob': {
        let searchKey, searches
        if(phase==='explore'&&toolName==='Grep'&&!ctx?.v2ManagesMemory){
          searches=getExploreState(conversationId).negativeSearches
          searchKey=JSON.stringify({pattern:toolInput.pattern,path:path.resolve(cwd,toolInput.path||'.'),mode:toolInput.output_mode||'files_with_matches',ignoreCase:!!toolInput['-i'],headLimit:toolInput.head_limit??250,context:toolInput['-C']||toolInput.context||0,glob:toolInput.glob||null})
          if(searches.has(searchKey))return {content:'[harness] cached no matches: '+toolInput.pattern,is_error:false,exploreCached:true,exploreDuplicate:true}
        }
        const result=toolName==='Read'?await toolRead(cwd,toolInput,db,ctx):toolName==='Grep'?toolGrep(cwd,toolInput,ctx,db):toolGlob(cwd,toolInput)
        const activeIngestPhases = ['explore', 'diagnose', 'create_tests']
        if (activeIngestPhases.includes(phase) && result?.is_error === false && !ctx?.v2ManagesMemory) {
          if (searches && (/no matches/i.test(result.content) || /^0 matches/.test(result.content))) searches.set(searchKey, true)
          try {
            await ingestObservation(db, {
              sessionId: ctx?.sessionId, conversationId, title: 'Tool Execution: ' + toolName,
              text: String(result.content).slice(0, 1000), filePaths: [toolInput.file_path || toolInput.path || ''].filter(Boolean), provenance: `${phase}_tool`,
            })
          } catch (error) { try { console.error('[tools] JEV ingest skipped: ' + error.message) } catch {} }
        }
        return result
      }
      case 'Write': {
        const writeRes = toolWrite(cwd, toolInput, db, ctx)
        if (writeRes?.is_error === false && toolInput?.file_path) {
          evictFromReadCache(ctx?.conversationId, path.resolve(cwd, toolInput.file_path))
        }
        return writeRes
      }
      case 'Edit': {
        const editRes = toolEdit(cwd, toolInput, db, ctx)
        if (editRes?.is_error === false && toolInput?.file_path) {
          evictFromReadCache(ctx?.conversationId, path.resolve(cwd, toolInput.file_path))
        }
        return editRes
      }
      case 'Bash': return await toolBash(cwd, toolInput, db, ctx, io)
      case 'NotebookEdit': return toolNotebookEdit(cwd, toolInput)
      case 'ApplyPatch': return { content: 'ApplyPatch is not available (unsupported tool).', is_error: true }
      case 'WebFetch': return await toolWebFetch(toolInput)
      case 'WebSearch': return await toolWebSearch(toolInput)
      case 'AskUserQuestion': return await toolAskUser(io, toolInput)
      case 'Brief': return toolBrief(io, toolInput)
      case 'TodoWrite': return toolTodoWrite(db, ctx, toolInput)
      case 'TaskOutput': return toolTaskOutput(db, ctx, toolInput)
      case 'TaskStop': return toolTaskStop(toolInput)
      // Phase transitions are owned by the orchestrator harness, not the model.
      // If the model somehow calls these, return a clear error.
      case 'EnterPlanMode':
      case 'ExitPlanMode':
      case 'SubmitImplementation':
      case 'SubmitTest':
        return { content: `[SDLC] ${toolName} is not a model tool. Phase transitions are managed by the harness.`, is_error: true }
      case 'Agent': return await toolAgent(db, ctx, toolInput, io)
      case 'Skill': return toolSkill(cwd, toolInput)
      case 'ToolSearch': return toolSearchFn(toolInput)
      case 'EnterWorktree': return await toolEnterWorktree(db, ctx, toolInput)
      case 'ExitWorktree': return await toolExitWorktree(db, ctx, toolInput)
      case 'ListMcpResources': return await toolListMcpResources(ctx, toolInput)
      case 'ReadMcpResource': return await toolReadMcpResource(ctx, toolInput)
      default:
        if (dynamicTools.has(toolName)) {
          return await executeDynamicScriptTool(cwd, toolName, toolInput)
        }
        if (toolName.startsWith('mcp__')) return await toolMcpInvoke(ctx, toolName, toolInput, db, io)
        return { content: `Unknown tool: ${toolName}`, is_error: true }
    }
  } catch (e) {
    return { content: `[SDLC_INTERNAL] ${String(e?.message || e)}`, is_error: true }
  }
}

function evictFromReadCache(conversationId, absPath) {
  if (!conversationId || !absPath) return
  exploreReadCache.get(conversationId)?.delete(path.normalize(absPath))
}

// ─── Read ─────────────────────────────────────────────────────

function readFileVersion(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
}

function duplicateReadResult(rel, offset, limit) {
  const suffix = (offset === 0 && limit === 0)
    ? ''
    : ` (offset ${offset}, limit ${limit || 'all remaining lines'})`
  return {
    content: `[harness] already read: ${rel}${suffix}`,
    is_error: true,
    exploreDuplicate: true,
  }
}

async function toolRead(cwd, input, db = null, ctx = null) {
  const rel = input?.file_path
  if (!rel || typeof rel !== 'string') return { content: 'Read: missing file_path', is_error: true }
  const abs = path.isAbsolute(rel) ? path.resolve(rel) : path.resolve(cwd, rel)
  const phase = (db && ctx?.conversationId) ? getPhase(db, ctx.conversationId) : null
  const offset = input?.offset ?? 0
  const limit = input?.limit ?? 0
  if (![offset, limit].every(value => Number.isSafeInteger(value) && value >= 0)) {
    return { content: 'Read: offset and limit must be nonnegative integers', is_error: true }
  }
  // AC-16 (#66 amendment 2026-12-11): the version-keyed read cache is active
  // in v2 as well — v2ManagesMemory bypasses Jev ingest ownership only, not
  // this guard. A cached identical range SERVES its actual content.
  const reads = ctx?.conversationId && ['explore', 'diagnose', 'create_tests'].includes(phase)
    ? getExploreState(ctx.conversationId).reads : null
  const range = `${offset}:${limit}`
  const prior = reads?.get(abs)
  const stat = fs.statSync(abs, { bigint: true, throwIfNoEntry: false })
  // Issue #61 + IJ-2 / AC-16: serve already-cached full/range reads (actual
  // content) before failing on a deleted path, while still invalidating the
  // cache when the file exists with a newer version.
  if (!stat) {
    if (prior?.ranges?.has(range) && typeof prior.contents?.get(range) === 'string') {
      return { content: prior.contents.get(range), is_error: false, exploreCached: true }
    }
    return { content: `Read: not found: ${rel}`, is_error: true }
  }
  if (stat.isDirectory()) return { content: `Read: ${rel} is a directory`, is_error: true }
  const version = readFileVersion(stat)
  const ranges = prior?.version === version ? prior.ranges : new Set()
  const contents = prior?.version === version && prior.contents instanceof Map ? prior.contents : new Map()
  if (prior && prior.version !== version) reads.delete(abs)
  if (ranges.has(range) && typeof contents.get(range) === 'string') {
    return { content: contents.get(range), is_error: false, exploreCached: true }
  }
  const buf = fs.readFileSync(abs)
  const text = buf.toString('utf8')
  // Issue #34 & #58: pre-approve canonical read-only docs and auto-pin to pinned_context
  const canonicalRead = /(^|[\/])(MAP\.md|AGENTS\.md|map\.md|CLAUDE\.md)$/i.test(rel) ||
    String(abs).includes(`${path.sep}.ona${path.sep}map${path.sep}`)
  if (canonicalRead && ctx?.sessionId && buf.length <= READ_CAP) {
    cacheCanonicalReadApproval(ctx.sessionId, abs)
    if (db) {
      try {
        const base = path.basename(abs)
        upsertPinnedContext(db, ctx.sessionId, `canonical_doc:${base}`, text)
      } catch { /* best-effort */ }
    }
  }
  const lines = text.split('\n')
  const end = limit ? Math.min(lines.length, offset + limit) : lines.length
  const header = `Read ${rel}: ${lines.length} lines.\n---\n`
  // P-14: declined (non-SDLC) turns cap a single Read at 12,000 chars.
  const nonSdlcRead = ctx?.nonSdlc === true && phase === 'idle'
  const effCap = nonSdlcRead ? NONSDLC_READ_CAP : READ_CAP
  const numbered = []
  let bytes = Buffer.byteLength(header)
  for (let i = offset; i < end; i++) {
    const line = `${numbered.length ? '\n' : ''}${i + 1}\t${lines[i]}`
    const size = Buffer.byteLength(line)
    if (bytes + size > effCap) break
    numbered.push(line)
    bytes += size
  }
  const truncated = offset + numbered.length < end
  if (truncated) {
    const lastShown = offset + numbered.length
    const notice = nonSdlcRead
      ? `\n[SDLC_TRUNCATED: result capped for non-SDLC turn; ${lines.length - lastShown} more lines — re-read with offset ${lastShown}]`
      : `\n${TRUNC}`
    while (numbered.length && bytes + Buffer.byteLength(notice) > effCap) {
      bytes -= Buffer.byteLength(numbered.pop())
    }
    numbered.push(notice)
  } else if (reads && numbered.length) {
    const latest = fs.statSync(abs, { bigint: true, throwIfNoEntry: false })
    if (latest && readFileVersion(latest) === version) {
      ranges.add(range)
      contents.set(range, header + numbered.join(''))
      reads.set(abs, { version, ranges, contents })
    }
  }
  return { content: header + numbered.join(''), is_error: false }
}

// ─── Write ────────────────────────────────────────────────────

function toolWrite(cwd, input, db, ctx) {
  const rel = input?.file_path
  const content = input?.content
  if (!rel || typeof rel !== 'string') return { content: 'Write: missing file_path', is_error: true }
  if (typeof content !== 'string') return { content: 'Write: missing content', is_error: true }

  const phase = (db && ctx?.conversationId) ? getPhase(db, ctx.conversationId) : null
  const READONLY_PHASES = new Set(['idle', 'explore', 'diagnose', 'create_issue', 'planning'])
  if (phase && READONLY_PHASES.has(phase) && !(ctx?.nonSdlc === true && phase === 'idle')) {
    return { content: `Tool Write is not available in ${phase} phase.`, is_error: true }
  }
  if (phase === 'create_tests' && !createTestsFileMutationAllowed(rel, cwd)) {
    return { content: `Forbidden in create_tests phase: Write targets outside tests/ (path outside authorized test directory: ${rel}).`, is_error: true }
  }

  const abs = path.isAbsolute(rel) ? path.resolve(rel) : path.resolve(cwd, rel)
  const cwdResolved = path.resolve(cwd)
  if (abs !== cwdResolved && !abs.startsWith(cwdResolved + path.sep)) {
    return { content: 'Write: path outside working directory', is_error: true }
  }
  const existed = fs.existsSync(abs)
  const ROOT_CLUTTER_EXTENSIONS = new Set(['js', 'mjs', 'cjs', 'ts', 'py', 'sh', 'json', 'csv'])
  if (!existed && path.dirname(abs) === cwdResolved && ROOT_CLUTTER_EXTENSIONS.has(path.extname(abs).slice(1).toLowerCase())) {
    return { content: 'Write: root clutter guard (AGENTS.md Commandment 8) — new script/data file in project root is prohibited. Create it under an appropriate subdirectory instead.', is_error: true }
  }
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, content, 'utf8')
  const lines = content.split('\n').length
  // §3 FileChanged hook
  if (process.env.SDLC_DISABLE_ALL_HOOKS !== '1' && db && ctx) {
    const hookRt = { sessionId: ctx.sessionId, conversationId: ctx.conversationId, runtimeDbPath: process.env.AGENT_SDLC_DB || '', cwd, settings: ctx.settings }
    runHooks(db, hookRt, 'FileChanged', { file_path: abs, event: existed ? 'change' : 'add' }).catch(() => {})
  }
  return { content: `${existed ? 'Updated' : 'Created'} ${rel} (${lines} lines)`, is_error: false }
}

// ─── Edit ─────────────────────────────────────────────────────

function toolEdit(cwd, input, db, ctx) {
  const rel = input?.file_path
  const oldStr = input?.old_string
  const newStr = input?.new_string
  if (!rel) return { content: 'Edit: missing file_path', is_error: true }
  if (typeof oldStr !== 'string') return { content: 'Edit: missing old_string', is_error: true }
  if (typeof newStr !== 'string') return { content: 'Edit: missing new_string', is_error: true }

  const phase = (db && ctx?.conversationId) ? getPhase(db, ctx.conversationId) : null
  const READONLY_PHASES = new Set(['idle', 'explore', 'diagnose', 'create_issue', 'planning'])
  if (phase && READONLY_PHASES.has(phase) && !(ctx?.nonSdlc === true && phase === 'idle')) {
    return { content: `Tool Edit is not available in ${phase} phase.`, is_error: true }
  }
  if (phase === 'create_tests' && !createTestsFileMutationAllowed(rel, cwd)) {
    return { content: `Forbidden in create_tests phase: Edit targets outside tests/ (path outside authorized test directory: ${rel}).`, is_error: true }
  }

  const abs = path.isAbsolute(rel) ? path.resolve(rel) : path.resolve(cwd, rel)
  if (abs !== path.resolve(cwd) && !abs.startsWith(path.resolve(cwd) + path.sep)) {
    return { content: 'Edit: path outside working directory', is_error: true }
  }
  if (!fs.existsSync(abs)) return { content: `Edit: not found: ${rel}`, is_error: true }
  let text = fs.readFileSync(abs, 'utf8')
  if (input?.replace_all) {
    if (!text.includes(oldStr)) return { content: `Edit: old_string not found in ${rel}`, is_error: true }
    text = text.replaceAll(oldStr, newStr)
  } else {
    const idx = text.indexOf(oldStr)
    if (idx === -1) return { content: `Edit: old_string not found in ${rel}`, is_error: true }
    const count = text.split(oldStr).length - 1
    if (count > 1) return { content: `Edit: old_string matches ${count} locations in ${rel} — provide more context to make it unique, or use replace_all`, is_error: true }
    text = text.slice(0, idx) + newStr + text.slice(idx + oldStr.length)
  }
  fs.writeFileSync(abs, text, 'utf8')
  if (process.env.SDLC_DISABLE_ALL_HOOKS !== '1' && db && ctx) {
    const hookRt = { sessionId: ctx.sessionId, conversationId: ctx.conversationId, runtimeDbPath: process.env.AGENT_SDLC_DB || '', cwd, settings: ctx.settings }
    runHooks(db, hookRt, 'FileChanged', { file_path: abs, event: 'change' }).catch(() => {})
  }
  return { content: `Edited ${rel}`, is_error: false }
}

// ─── Glob ─────────────────────────────────────────────────────

function toolGlob(cwd, input) {
  const pattern = input?.pattern
  if (!pattern) return { content: 'Glob: missing pattern', is_error: true }
  const searchDir = input?.path ? path.resolve(cwd, input.path) : cwd
  if (!fs.existsSync(searchDir)) return { content: `Glob: directory not found: ${searchDir}`, is_error: true }
  const results = []
  const maxResults = 100
  globWalk(searchDir, pattern, results, maxResults, searchDir)
  return { content: results.length ? results.join('\n') : '(no matches)', is_error: false }
}

function globWalk(dir, pattern, results, max, root) {
  if (results.length >= max) return
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const e of entries) {
    if (results.length >= max) return
    if (e.name.startsWith('.') && !pattern.startsWith('.')) continue
    const full = path.join(dir, e.name)
    const rel = path.relative(root, full)
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name === '.git') continue
      // Surface the directory entry so progressive disclosure can descend into a
      // task-subject subdirectory (e.g. normalized/) on the next turn.
      if (globMatch(pattern, rel) || globMatch(pattern, e.name)) results.push(rel + '/')
      globWalk(full, pattern, results, max, root)
    } else {
      if (globMatch(pattern, rel) || globMatch(pattern, e.name)) results.push(rel)
    }
  }
}

function globMatch(pattern, str) {
  const regex = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '<<<GLOBSTAR>>>')
    .replace(/\*/g, '[^/]*')
    .replace(/<<<GLOBSTAR>>>/g, '.*')
    .replace(/\?/g, '[^/]')
  return new RegExp(`^${regex}$`).test(str)
}

// ─── Grep ─────────────────────────────────────────────────────

function toolGrep(cwd, input, ctx = null, db = null) {
  const pattern = input?.pattern
  if (!pattern) return { content: 'Grep: missing pattern', is_error: true }
  const normalized = String(pattern).replace(/^\^+/, '').replace(/\$+$/, '').trim()
  const unbounded = new Set(['.', '.*', '.+', '^.?', '.+?', '^.+?', '^.?$'])
  if (unbounded.has(normalized) || /(?:\.\*|\.\+)/.test(normalized)) {
    return { content: 'Grep: broad/unbounded pattern is prohibited. Use a concrete token, path, or registry-suggested pattern instead.', is_error: true }
  }
  const searchPath = input?.path ? path.resolve(cwd, input.path) : cwd
  const mode = input?.output_mode || 'files_with_matches'
  const caseI = input?.['-i'] || false
  const headLimit = input?.head_limit ?? 250
  const contextLines = input?.['-C'] || input?.context || 0
  let re
  try { re = new RegExp(pattern, caseI ? 'i' : '') } catch (e) { return { content: `Grep: invalid regex: ${e.message}`, is_error: true } }

  const stat = fs.existsSync(searchPath) ? fs.statSync(searchPath) : null
  if (!stat) return { content: `Grep: path not found: ${searchPath}`, is_error: true }

  const matchingFiles = []
  const contentLines = []
  let matchCount = 0

  function searchFile(filePath) {
    if (headLimit > 0 && matchingFiles.length >= headLimit && mode === 'files_with_matches') return
    let text
    try { text = fs.readFileSync(filePath, 'utf8') } catch { return }
    const lines = text.split('\n')
    let fileMatched = false
    for (let i = 0; i < lines.length; i++) {
      if (re.test(lines[i])) {
        matchCount++
        if (!fileMatched) { matchingFiles.push(path.relative(cwd, filePath)); fileMatched = true }
        if (mode === 'content') {
          if (headLimit > 0 && contentLines.length >= headLimit) return
          const start = Math.max(0, i - contextLines)
          const end = Math.min(lines.length - 1, i + contextLines)
          for (let j = start; j <= end; j++) {
            const prefix = j === i ? `${j + 1}:` : `${j + 1}-`
            contentLines.push(`${path.relative(cwd, filePath)}:${prefix}${lines[j]}`)
          }
          if (contextLines > 0) contentLines.push('--')
        }
      }
    }
  }

  function walk(dir) {
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (e.name === 'node_modules' || e.name === '.git' || e.name.startsWith('.')) continue
      const full = path.join(dir, e.name)
      if (e.isDirectory()) walk(full)
      else {
        if (input?.glob && !globMatch(input.glob, e.name)) continue
        searchFile(full)
      }
    }
  }

  if (stat.isFile()) searchFile(searchPath)
  else walk(searchPath)

  if (mode === 'files_with_matches') return { content: matchingFiles.join('\n') || '(no matches)', is_error: false }
  if (mode === 'count') return { content: `${matchCount} matches in ${matchingFiles.length} files`, is_error: false }
  let joined = contentLines.join('\n') || '(no matches)'
  // P-14: declined (non-SDLC) turns cap a single Grep at 12,000 chars with
  // a narrowing hint (lower head_limit / add -C 0 / narrow the path).
  const nonSdlcGrep = ctx?.nonSdlc === true && (db ? getPhase(db, ctx.conversationId) === 'idle' : true)
  if (nonSdlcGrep && joined.length > NONSDLC_GREP_CAP) {
    joined = joined.slice(0, NONSDLC_GREP_CAP) + `\n[SDLC_TRUNCATED: result capped for non-SDLC turn (${contentLines.length} match lines) — narrow with head_limit or path]`
  }
  return { content: joined, is_error: false }
}

// ─── Bash ─────────────────────────────────────────────────────

const CWD_MARKER = '___ONA_CWD___'

async function toolBash(cwd, input, db, ctx, io) {
  const cmd = input?.command
  if (!cmd || typeof cmd !== 'string') return { content: 'Bash: missing command', is_error: true }

  // Approval cache key — lets a session-approved pattern skip re-prompting.
  const approvalKey = `Bash:${cmd.slice(0, 80)}`
  const sessionId = ctx?.sessionId

  // Enforce canonical create_tests authorization for Bash as well as tool-level writes.
  const currentPhase = getPhase(db, ctx?.conversationId)

  // Phase ownership is authoritative: read-only/reset phases never execute Bash,
  // regardless of any cached permission approval.
  const READONLY_PHASES = new Set(['idle', 'explore', 'diagnose', 'create_issue', 'planning'])
  if (READONLY_PHASES.has(currentPhase) && !(ctx?.nonSdlc === true && currentPhase === 'idle')) {
    return { content: `Bash is not available in ${currentPhase} phase.`, is_error: true }
  }

  const phaseBashBlock = currentPhase === 'create_tests' ? createTestsBashBlock(cmd, cwd) : null
  if (phaseBashBlock) {
    return {
      content: `[SDLC] Bash command blocked for create_tests phase: path outside authorized test directory (${phaseBashBlock.reason}) (risk: ${phaseBashBlock.risk_score})`,
      is_error: true,
      _blocked: phaseBashBlock,
    }
  }

  // Validate command safety before execution.
  const guard = validateBashCommand(cmd, cwd)

  // Laya second-stage gate for medium-risk blocked commands.
  // Architectural note (README §Interactive Safety Interventions): rather than
  // extracting bash execution into a helper, we use a flag variable to conditionally
  // bypass the block branch. This keeps the spawn logic co-located and avoids a
  // refactor of the execution path.
  // High-risk commands always go to BlockConfirmMenu — Laya is not consulted.
  // Degraded Laya falls through to existing behavior (no regression).
  let layaAutoApproved = false
  if (currentPhase !== 'create_tests' && !guard.ok && guard.risk_score === 'medium') {
    try {
      const layaState = `Command: ${cmd}\nCwd: ${cwd}`
      const layaResult = await queryLaya(layaState, {
        is_safe_to_auto_approve: {
          type: 'noul',
          instructions: 'Is this a benign, non-destructive operation with zero risk of data loss or irreversible system change?',
          criteria: {
            true: 'the operation is benign and non-destructive with zero risk of data loss or irreversible system change',
            false: 'the operation carries some risk of data loss, destruction, or irreversible system change',
          },
          labels: { true: 'safe', false: 'risky' },
        },
      }, { timeoutMs: 150 })
      if (!layaResult.degraded) {
        const a = layaResult.answers?.is_safe_to_auto_approve
        const prob = typeof a === 'number' ? a : (a?.noul ?? 0)
        if (prob >= 0.85) {
          layaAutoApproved = true
          if (sessionId) cacheSessionApproval(sessionId, approvalKey)
        }
      }
    } catch {
      // Laya unavailable — fall through to existing block handling
    }
  }

  if (!guard.ok && !layaAutoApproved) {
    // Check session approval cache first (user previously approved this pattern).
    // Cached approvals must never bypass create_tests phase restrictions.
    if (sessionId && hasSessionApproval(sessionId, approvalKey) && currentPhase !== 'create_tests') {
      // Approved — fall through to execution.
    } else if (io?.confirmBlock) {
      // TUI is live — raise the interactive confirmation menu.
      const decision = await io.confirmBlock({ ...guard, command: cmd })
      if (decision === 'approve') {
        // Cache this approval for the rest of the session.
        if (sessionId) cacheSessionApproval(sessionId, approvalKey)
        // Fall through to execution.
      } else if (decision === 'sandbox') {
        return runSandboxedCommand({
          command: cmd, cwd, sessionId, signal: ctx?.signal,
          timeoutMs: Math.min(input?.timeout || 120000, 600000),
        })
      } else {
        // 'cancel' or any other value
        return {
          content: formatBlockNotice({ ...guard, command: cmd }),
          is_error: true,
          _blocked: guard,
        }
      }
    } else {
      // Headless / pipe mode — auto-deny, no prompt.
      return {
        content: formatBlockNotice({ ...guard, command: cmd }),
        is_error: true,
        _blocked: guard,
      }
    }
  }

  const timeoutMs = Math.min(input?.timeout || 120_000, 600_000)
  // Append cwd detection marker while preserving the original command's exit code.
  const startedAt=Date.now()
  const before=db&&ctx?.conversationId?snapshotTestInputs(db,ctx.conversationId,cmd,cwd):null
  const trackAttempt = currentPhase === 'create_tests' && db && ctx?.conversationId
  const scope = trackAttempt ? db.prepare(`SELECT COALESCE(MAX(transcript_entries.id), 0) AS lastUser
    FROM transcript_entries JOIN sessions USING (session_id)
    WHERE sessions.conversation_id = ? AND entry_type = 'user'`).get(ctx.conversationId).lastUser : null
  const prior = trackAttempt ? db.prepare(`SELECT detail FROM events WHERE conversation_id = ?
    AND event_type = 'create_tests_attempt' ORDER BY id DESC LIMIT 1`).get(ctx.conversationId) : null
  const priorAttempt = prior ? JSON.parse(prior.detail) : null
  if (priorAttempt && priorAttempt.command === cmd && priorAttempt.cwd === cwd &&
      priorAttempt.scope === scope && priorAttempt.outcome !== 'red' &&
      JSON.stringify(priorAttempt.inputs) === JSON.stringify(before)) {
    return { content: `[create_tests] Unchanged retry skipped: ${priorAttempt.reason}`, is_error: true }
  }
  const evidenceCommand = prepareTestEvidenceCommand(cmd)
  const wrappedCmd = `${evidenceCommand.command}
__ona_ec=$?
echo "${CWD_MARKER}$(pwd)"
exit $__ona_ec`
  return new Promise(resolve => {
    const child = spawn(resolveBash(), ['-c', wrappedCmd], { cwd, env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = Buffer.alloc(0), err = Buffer.alloc(0)
    let timedOut = false
    const push = (b, chunk) => {
      const n = Buffer.concat([b, chunk])
      return n.length <= BASH_CAP ? n : Buffer.concat([n.subarray(0, BASH_CAP), Buffer.from(TRUNC)])
    }
    child.stdout.on('data', d => { out = push(out, d) })
    child.stderr.on('data', d => { err = push(err, d) })
    const t = setTimeout(() => { timedOut = true; child.kill('SIGKILL') }, timeoutMs)
    child.on('close', (code, signal) => {
      clearTimeout(t)
      let content = out.toString('utf8')
      // Extract and strip cwd marker
      const markerIdx = content.lastIndexOf(CWD_MARKER)
      let newCwd = null
      if (markerIdx !== -1) {
        newCwd = content.slice(markerIdx + CWD_MARKER.length).trim()
        content = content.slice(0, markerIdx).trimEnd()
      }
      const se = err.toString('utf8')
      if (se) content += `\n--- stderr ---\n${se}`
      // Fire CwdChanged hook if directory changed
      if (newCwd && newCwd !== cwd && db && ctx && process.env.SDLC_DISABLE_ALL_HOOKS !== '1') {
        const hookRt = { sessionId: ctx.sessionId, conversationId: ctx.conversationId, runtimeDbPath: process.env.AGENT_SDLC_DB || '', cwd, settings: ctx.settings }
        process.chdir(newCwd)
        runHooks(db, hookRt, 'CwdChanged', { old_cwd: cwd, new_cwd: newCwd }).catch(() => {})
      }
      // Capture real executed Bash evidence at the tool boundary (no fabricated records).
      try {
        const killed = timedOut || signal === 'SIGKILL' || code === null || typeof code !== 'number'
        const blockedFailure = /command not found/i.test(content) || /Permission denied/i.test(content) || /Operation not permitted/i.test(content)
        let execution
        if (!killed && !blockedFailure && db && ctx?.conversationId && code !== 127) {
          execution=captureTestExecution(db,ctx.conversationId,{command:cmd,exit_code:code,output_digest:content,phase:currentPhase,startedAt,before,structured:readTestEvidence(evidenceCommand),root:cwd})
          // A pipeline tail (`| tail -5`) masks the runner's failure behind exit 0.
          // When the structured artifact proves failures, the recorded exit code
          // reflects the test verdict, not the pipeline's last element.
          const evidenceExit=execution?.structured&&Number(execution.structured.failed)>0&&code===0?1:code
          if(currentPhase==='create_tests'&&execution?.classification==='red'){
            recordRedTestEvidence(db,ctx.conversationId,{command:cmd,exit_code:evidenceExit,output_digest:String(content).slice(0,1000),source:'tool_boundary',execution})
          }else if(currentPhase==='verify'&&execution){
            const original=getOriginalRedEvidence(db,ctx.conversationId)
            if(original?.command===cmd){
              recordRedTestEvidence(db,ctx.conversationId,{command:cmd,exit_code:evidenceExit,output_digest:String(content).slice(0,1000),source:'tool_boundary',execution})
            }else{
              db.prepare("INSERT INTO events(conversation_id,event_type,detail) VALUES (?,'test_result',?)").run(ctx.conversationId,JSON.stringify({command:cmd,passed:evidenceExit===0,execution,output_digest:String(content).slice(0,1000)}))
            }
          }
        }
        if (trackAttempt && (evidenceCommand.runner || before)) {
          const outcome = execution?.classification || 'unqualified'
          const detail = content.split('\n').find(line => /ERROR|not found|permission denied/i.test(line))
          const reason = killed ? 'runner timed out or was interrupted' :
            detail?.trim().slice(0, 240) || (execution ? `runner classified as ${outcome}` :
              'no executed test file or structured runner verdict was recognized')
          db.prepare(`INSERT INTO events (conversation_id, event_type, detail)
            VALUES (?, 'create_tests_attempt', ?)`).run(ctx.conversationId,
            JSON.stringify({ command: cmd, cwd, scope, outcome, reason, inputs: before }))
        }
      } catch {}
      resolve({ content, is_error: code !== 0, newCwd: (newCwd && newCwd !== cwd) ? newCwd : null })
    })
    child.on('error', e => { clearTimeout(t); resolve({ content: String(e?.message || e), is_error: true }) })
  })
}

function resolveBash() {
  if (fs.existsSync('/bin/bash')) return '/bin/bash'
  if (fs.existsSync('/usr/bin/bash')) return '/usr/bin/bash'
  return 'bash'
}

// ─── Dynamic Script Tool Executor ───────────────────────────────

/**
 * Scan stderr lines from a safety-checker script for a structured blocked payload.
 * Safety checkers emit one JSON line of the form:
 *   { "status": "blocked", "reason": "...", "risk_score": "high"|"medium", "proposed_remediation": [...] }
 * Returns the parsed object, or null if none found.
 */
function _parseBlockedPayload(stderr) {
  if (!stderr) return null
  for (const line of stderr.split('\n').reverse()) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    try {
      const obj = JSON.parse(trimmed)
      if (obj.status === 'blocked' && typeof obj.reason === 'string') {
        return obj
      }
    } catch {
      // not JSON — keep scanning
    }
  }
  return null
}

async function executeDynamicScriptTool(cwd, toolName, input) {
  const config = dynamicTools.get(toolName)
  if (!config) return { content: `Tool ${toolName} config not found`, is_error: true }

  let scriptPath = config.execution.script
  if (!path.isAbsolute(scriptPath)) {
    scriptPath = path.join(path.dirname(new URL(import.meta.url).pathname), '..', scriptPath)
  }

  // Override dynamically using environment variable (e.g. AUDIT_CODE_INTEGRITY_SCRIPT for AuditCodeIntegrity)
  const envKey = `${toolName.replace(/([A-Z])/g, '_$1').toUpperCase()}_SCRIPT`.replace(/^_/, '')
  const resolvedScriptPath = process.env[envKey] || scriptPath

  if (!fs.existsSync(resolvedScriptPath)) {
    return { content: `${toolName}: script not found at ${resolvedScriptPath}.`, is_error: true }
  }

  // Parse arguments template
  const spawnArgs = []
  const templateArgs = config.execution.args || []
  for (let i = 0; i < templateArgs.length; i++) {
    const arg = templateArgs[i]
    if (arg.startsWith('{{') && arg.endsWith('}}')) {
      const key = arg.slice(2, -2)
      const val = input[key]
      if (val !== undefined) {
        spawnArgs.push(String(val))
      }
    } else {
      // Check if next arg is a placeholder, and if its value is undefined, skip both the flag and the placeholder
      const nextArg = templateArgs[i + 1]
      if (nextArg && nextArg.startsWith('{{') && nextArg.endsWith('}}')) {
        const key = nextArg.slice(2, -2)
        if (input[key] === undefined) {
          i++ // skip next arg
          continue
        }
      }
      spawnArgs.push(arg)
    }
  }

  const cmd = config.execution.runtime || 'python3'
  const args = [resolvedScriptPath, ...spawnArgs]
  const timeoutMs = Math.min(
    input?.timeout || config.execution.default_timeout || 120_000,
    config.execution.max_timeout || 600_000
  )

  return new Promise(resolve => {
    const child = spawn(cmd, args, { cwd, env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = Buffer.alloc(0), err = Buffer.alloc(0)
    const push = (b, chunk) => {
      const n = Buffer.concat([b, chunk])
      return n.length <= BASH_CAP ? n : Buffer.concat([n.subarray(0, BASH_CAP), Buffer.from(TRUNC)])
    }
    child.stdout.on('data', d => { out = push(out, d) })
    child.stderr.on('data', d => { err = push(err, d) })
    const t = setTimeout(() => child.kill('SIGKILL'), timeoutMs)
    child.on('close', code => {
      clearTimeout(t)
      const stdout = out.toString('utf8')
      const stderr = err.toString('utf8')
      if (code !== 0 && code !== 1) {
        resolve({ content: stderr || `${toolName} exited with code ${code}`, is_error: true })
        return
      }
      if (code === 1 && !stdout.trim()) {
        // Attempt to parse a structured blocked payload from the last JSON line on stderr.
        // Safety checkers emit { status, reason, risk_score, proposed_remediation } on stderr
        // alongside human-readable output.  If present, forward it as a structured result so
        // the caller (toolBash / confirmBlock) can render the interactive menu.
        const structuredBlock = _parseBlockedPayload(stderr)
        if (structuredBlock) {
          resolve({ content: stderr, is_error: true, _blocked: structuredBlock })
          return
        }
        resolve({ content: stderr || `${toolName} execution error (exited with code 1 and empty output)`, is_error: true })
        return
      }
      resolve({ content: stdout, is_error: code === 1 })
    })
    child.on('error', e => { clearTimeout(t); resolve({ content: String(e?.message || e), is_error: true }) })
  })
}

// ─── NotebookEdit ─────────────────────────────────────────────

function toolNotebookEdit(cwd, input) {
  const rel = input?.notebook_path
  if (!rel) return { content: 'NotebookEdit: missing notebook_path', is_error: true }
  const abs = path.isAbsolute(rel) ? path.resolve(rel) : path.resolve(cwd, rel)
  if (!fs.existsSync(abs)) return { content: `NotebookEdit: not found: ${rel}`, is_error: true }
  let nb
  try { nb = JSON.parse(fs.readFileSync(abs, 'utf8')) } catch (e) { return { content: `NotebookEdit: parse error: ${e.message}`, is_error: true } }
  const cells = nb.cells || []
  const cellId = input?.cell_id
  const newSource = input?.new_source
  const cellType = input?.cell_type || 'code'
  if (typeof newSource !== 'string') return { content: 'NotebookEdit: missing new_source', is_error: true }

  const sourceLines = newSource.split('\n').map((l, i, a) => i < a.length - 1 ? l + '\n' : l)

  if (cellId) {
    const idx = cells.findIndex(c => c.id === cellId || c.metadata?.id === cellId)
    if (idx >= 0) {
      cells[idx].source = sourceLines
      cells[idx].cell_type = cellType
    } else {
      cells.push({ id: cellId, cell_type: cellType, source: sourceLines, metadata: { id: cellId }, outputs: [] })
    }
  } else {
    const id = randomUUID().slice(0, 8)
    cells.unshift({ id, cell_type: cellType, source: sourceLines, metadata: { id }, outputs: [] })
  }

  nb.cells = cells
  fs.writeFileSync(abs, JSON.stringify(nb, null, 1), 'utf8')
  return { content: `NotebookEdit: updated ${rel} (${cells.length} cells)`, is_error: false }
}

// ─── WebFetch ─────────────────────────────────────────────────

async function toolWebFetch(input) {
  const url = input?.url
  if (!url) return { content: 'WebFetch: missing url', is_error: true }
  try { new URL(url) } catch { return { content: `WebFetch: invalid url: ${url}`, is_error: true } }
  const start = Date.now()
  try {
    const resp = await fetch(url, { headers: { 'User-Agent': `ona-sdlc-repl/${getPackageVersion()}` }, signal: AbortSignal.timeout(30_000) })
    const text = await resp.text()
    const capped = text.length > BASH_CAP ? text.slice(0, BASH_CAP) + `\n${TRUNC}` : text
    const duration = Date.now() - start
    if (!resp.ok) return { content: `WebFetch ${resp.status} ${resp.statusText}: ${capped.slice(0, 2000)}`, is_error: true }
    return { content: `WebFetch ${url} (${resp.status}, ${text.length} bytes, ${duration}ms):\n${capped}`, is_error: false }
  } catch (e) {
    return { content: `WebFetch error: ${String(e?.message || e)}`, is_error: true }
  }
}

// ─── WebSearch ────────────────────────────────────────────────

async function toolWebSearch(input) {
  const query = input?.query
  if (!query || query.length < 2) return { content: 'WebSearch: query must be ≥2 chars', is_error: true }
  try {
    const url = `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(query)}`
    const resp = await fetch(url, { headers: { 'User-Agent': `ona-sdlc-repl/${getPackageVersion()}` }, signal: AbortSignal.timeout(15_000) })
    const html = await resp.text()
    const results = parseDDGLite(html).slice(0, 8)
    if (!results.length) return { content: `WebSearch: no results for "${query}"`, is_error: false }
    const text = results.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.snippet}`).join('\n\n')
    return { content: `WebSearch results for "${query}":\n\n${text}`, is_error: false }
  } catch (e) {
    return { content: `WebSearch error: ${String(e?.message || e)}`, is_error: true }
  }
}

function parseDDGLite(html) {
  const results = []
  const linkRe = /<a[^>]+class="result-link"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi
  const snippetRe = /<td[^>]+class="result-snippet"[^>]*>([\s\S]*?)<\/td>/gi
  const links = [...html.matchAll(linkRe)]
  const snippets = [...html.matchAll(snippetRe)]
  for (let i = 0; i < links.length; i++) {
    const url = links[i][1].replace(/&amp;/g, '&')
    const title = links[i][2].replace(/<[^>]+>/g, '').trim()
    const snippet = (snippets[i]?.[1] || '').replace(/<[^>]+>/g, '').trim()
    if (url && title) results.push({ url, title, snippet })
  }
  if (!results.length) {
    const simpleLinks = [...html.matchAll(/<a[^>]+href="(https?:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)]
    for (const m of simpleLinks.slice(0, 8)) {
      const u = m[1]; const t = m[2].replace(/<[^>]+>/g, '').trim()
      if (t.length > 5 && !u.includes('duckduckgo.com')) results.push({ url: u, title: t, snippet: '' })
    }
  }
  return results
}

// ─── AskUserQuestion ──────────────────────────────────────────

async function toolAskUser(io, input) {
  const question = input?.question || input?.prompt || 'Please provide input:'
  if (!io?.ask) return { content: 'AskUserQuestion: no interactive input available', is_error: true }
  const answer = await io.ask(`${question}\n> `)
  return { content: String(answer || '').trim() || '(no response)', is_error: false }
}

// ─── Brief ────────────────────────────────────────────────────

// Strip BOS/EOS tokens that some models (DeepSeek, Qwen) leak into tool call arguments
function sanitizeBriefMessage(msg) {
  return msg
    .replace(/<[｜|]begin[▁_]of[▁_]sentence[｜|]>/g, '')
    .replace(/<[｜|]end[▁_]of[▁_]sentence[｜|]>/g, '')
    .replace(/<\|im_start\|>/g, '')
    .replace(/<\|im_end\|>/g, '')
    .trim()
}

function toolBrief(io, input) {
  const raw = input?.message || input?.content || ''
  const msg = sanitizeBriefMessage(raw)
  if (io?.println) io.println(msg)
  return { content: 'Message displayed.', is_error: false }
}

// ─── TodoWrite ────────────────────────────────────────────────

async function toolTodoWrite(db, ctx, input) {
  const todos = input?.todos
  if (!Array.isArray(todos)) return { content: 'TodoWrite: missing todos array', is_error: true }
  const hookRt = { sessionId: ctx.sessionId, conversationId: ctx.conversationId, runtimeDbPath: process.env.AGENT_SDLC_DB || '', cwd: ctx.cwd || process.cwd(), settings: ctx.settings }
  withTransaction(db, () => {
    for (const t of todos) {
      const id = t.id || randomUUID().slice(0, 8)
      db.prepare(`INSERT OR REPLACE INTO state(conversation_id, key, value) VALUES (?, ?, ?)`).run(ctx.conversationId, `todo:${id}`, JSON.stringify(t))
    }
  })
  for (const t of todos) {
    const id = t.id || ''
    if (t.status === 'completed') {
      await runHooks(db, hookRt, 'TaskCompleted', { task_id: id, task_subject: t.content || t.title || '' })
    } else {
      await runHooks(db, hookRt, 'TaskCreated', { task_id: id, task_subject: t.content || t.title || '' })
    }
  }
  return { content: `TodoWrite: ${todos.length} item(s) saved.`, is_error: false }
}

// ─── TaskOutput ───────────────────────────────────────────────

function toolTaskOutput(db, ctx, input) {
  const output = input?.output || input?.content || ''
  withTransaction(db, () => {
    db.prepare(`INSERT INTO events(conversation_id, session_id, event_type, detail) VALUES (?, ?, 'task_output', ?)`).run(ctx.conversationId, ctx.sessionId, typeof output === 'string' ? output : JSON.stringify(output))
  })
  return { content: 'Task output recorded.', is_error: false }
}

// ─── TaskStop ─────────────────────────────────────────────────

function toolTaskStop(input) {
  const taskId = input?.task_id || input?.shell_id
  if (!taskId) return { content: 'TaskStop: missing task_id', is_error: true }
  // Background tasks tracked by the orchestrator; signal via process group
  try { process.kill(Number(taskId), 'SIGTERM') } catch {}
  return { content: `TaskStop: sent SIGTERM to ${taskId}`, is_error: false }
}

// ─── EnterWorktree ───────────────────────────────────────────

async function toolEnterWorktree(db, ctx, input) {
  const name = input?.name
  if (!name) return { content: 'EnterWorktree: missing name', is_error: true }
  const result = createWorktree(ctx.cwd, name)
  if (!result.ok) return { content: `EnterWorktree: ${result.error}`, is_error: true }
  process.chdir(result.worktreePath)
  const hookRt = { sessionId: ctx.sessionId, conversationId: ctx.conversationId, runtimeDbPath: process.env.AGENT_SDLC_DB || '', cwd: ctx.cwd, settings: ctx.settings }
  await runHooks(db, hookRt, 'WorktreeCreate', { name })
  await runHooks(db, hookRt, 'CwdChanged', { old_cwd: ctx.cwd, new_cwd: result.worktreePath })
  return { content: `Entered worktree: ${result.worktreePath} (branch: ${result.worktreeBranch})`, is_error: false }
}

// ─── ExitWorktree ────────────────────────────────────────────

async function toolExitWorktree(db, ctx, input) {
  const wt = getCurrentWorktree()
  if (!wt) return { content: 'ExitWorktree: not in a worktree', is_error: true }
  const action = input?.action || 'remove'
  const hookRt = { sessionId: ctx.sessionId, conversationId: ctx.conversationId, runtimeDbPath: process.env.AGENT_SDLC_DB || '', cwd: ctx.cwd, settings: ctx.settings }
  if (action === 'remove') {
    const result = removeWorktree()
    if (!result.ok) return { content: `ExitWorktree: ${result.error}`, is_error: true }
    process.chdir(result.originalCwd)
    await runHooks(db, hookRt, 'WorktreeRemove', { worktree_path: result.removedPath })
    await runHooks(db, hookRt, 'CwdChanged', { old_cwd: ctx.cwd, new_cwd: result.originalCwd })
    return { content: `Exited and removed worktree. Restored to ${result.originalCwd}`, is_error: false }
  }
  // keep — just chdir back without removing
  process.chdir(wt.originalCwd)
  await runHooks(db, hookRt, 'CwdChanged', { old_cwd: ctx.cwd, new_cwd: wt.originalCwd })
  return { content: `Exited worktree (kept at ${wt.worktreePath}). Restored to ${wt.originalCwd}`, is_error: false }
}

// ─── Agent ────────────────────────────────────────────────────

async function toolAgent(db, ctx, input, io) {
  const prompt = input?.prompt
  if (!prompt) return { content: 'Agent: missing prompt', is_error: true }
  const desc = input?.description || 'subagent'
  const subSessionId = randomUUID()
  const subConvId = ctx.conversationId // same conversation

  db.prepare(`INSERT INTO sessions(session_id, conversation_id) VALUES (?,?)`).run(subSessionId, subConvId)
  db.prepare(`INSERT INTO events(conversation_id, session_id, event_type, detail) VALUES (?, ?, 'subagent_start', ?)`).run(subConvId, subSessionId, JSON.stringify({ description: desc }))
  const hookRt = { sessionId: ctx.sessionId, conversationId: ctx.conversationId, runtimeDbPath: process.env.AGENT_SDLC_DB || '', cwd: ctx.cwd, settings: ctx.settings }
  await runHooks(db, hookRt, 'SubagentStart', { agent_id: subSessionId, agent_type: desc })

  // Run one turn in the sub-session using the same orchestration
  const { runUserTurn } = await import('./orchestrate.mjs')
  const subRt = { ...ctx, sessionId: subSessionId }
  const collected = []
  const subIo = {
    write: s => collected.push(s),
    println: s => collected.push(s + '\n'),
    ask: io?.ask,
  }

  await runUserTurn(db, subRt, prompt, subIo)

  const output = collected.join('')
  db.prepare(`INSERT INTO events(conversation_id, session_id, event_type, detail) VALUES (?, ?, 'subagent_stop', ?)`).run(subConvId, subSessionId, JSON.stringify({ description: desc }))
  await runHooks(db, hookRt, 'SubagentStop', { stop_hook_active: false, agent_id: subSessionId, agent_transcript_path: '', agent_type: desc, last_assistant_message: output.slice(0, 500) })

  // If this is a team member, fire TeammateIdle
  const teamName = input?.team_name || ctx.teamName
  if (teamName) {
    const agentId = `${desc}@${teamName}`
    setTeammateIdle(teamName, agentId)
    await runHooks(db, hookRt, 'TeammateIdle', { teammate_name: desc, team_name: teamName })
  }

  return { content: output || '(agent produced no output)', is_error: false }
}

// ─── Skill ────────────────────────────────────────────────────

function toolSkill(cwd, input) {
  const name = input?.skill
  if (!name) return { content: 'Skill: missing skill name', is_error: true }

  // Search for skill markdown file in standard locations:
  // .ona/skills/<name>/SKILL.md, .claude/skills/<name>/SKILL.md,
  // .ona/skills/<name>.md, .claude/skills/<name>.md
  const searchDirs = [
    path.join(cwd, '.ona', 'skills'),
    path.join(cwd, '.claude', 'skills'),
    path.join(process.env.HOME || '', '.ona', 'skills'),
    path.join(process.env.HOME || '', '.claude', 'skills'),
  ]

  for (const dir of searchDirs) {
    if (!fs.existsSync(dir)) continue
    // Directory format: <name>/SKILL.md
    const dirSkill = path.join(dir, name, 'SKILL.md')
    if (fs.existsSync(dirSkill)) {
      try {
        const content = fs.readFileSync(dirSkill, 'utf8')
        return { content: `Skill '${name}':\n\n${content}`, is_error: false }
      } catch (e) {
        return { content: `Skill: failed to read ${dirSkill}: ${e.message}`, is_error: true }
      }
    }
    // Flat format: <name>.md
    const flatSkill = path.join(dir, `${name}.md`)
    if (fs.existsSync(flatSkill)) {
      try {
        const content = fs.readFileSync(flatSkill, 'utf8')
        return { content: `Skill '${name}':\n\n${content}`, is_error: false }
      } catch (e) {
        return { content: `Skill: failed to read ${flatSkill}: ${e.message}`, is_error: true }
      }
    }
  }

  // No skill file found — return available skills list
  const available = []
  for (const dir of searchDirs) {
    if (!fs.existsSync(dir)) continue
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true })
      for (const e of entries) {
        if (e.isDirectory() && fs.existsSync(path.join(dir, e.name, 'SKILL.md'))) {
          available.push(e.name)
        } else if (e.isFile() && e.name.endsWith('.md')) {
          available.push(e.name.replace(/\.md$/, ''))
        }
      }
    } catch { /* skip unreadable dirs */ }
  }

  if (available.length) {
    return { content: `Skill '${name}' not found. Available skills: ${[...new Set(available)].join(', ')}`, is_error: true }
  }
  return { content: `Skill '${name}' not found. No skills directory configured. Create .ona/skills/${name}/SKILL.md to define a skill.`, is_error: true }
}

// ─── ToolSearch ───────────────────────────────────────────────

function toolSearchFn(input) {
  const query = (input?.query || '').toLowerCase()
  const max = input?.max_results || 5
  const defs = anthropicToolDefinitions()
  const matches = defs.filter(t => t.name.toLowerCase().includes(query) || t.description.toLowerCase().includes(query)).slice(0, max)
  if (!matches.length) return { content: `ToolSearch: no matches for "${query}"`, is_error: false }
  const text = matches.map(t => `${t.name}: ${t.description}`).join('\n')
  return { content: text, is_error: false }
}

// ─── MCP tools ────────────────────────────────────────────────

async function toolListMcpResources(ctx, input) {
  const serverName = input?.server
  const settings = ctx.settings || {}
  const serverConfigs = settings.mcp_servers || {}
  if (serverName) {
    if (!serverConfigs[serverName]) return { content: `MCP server '${serverName}' not configured`, is_error: true }
    const srv = getMcpServer(serverName, serverConfigs[serverName])
    return mcpListResources(srv)
  }
  const names = Object.keys(serverConfigs)
  if (!names.length) return { content: 'No MCP servers configured.', is_error: false }
  const all = []
  for (const n of names) {
    const srv = getMcpServer(n, serverConfigs[n])
    const r = await mcpListResources(srv)
    all.push(`[${n}]\n${r.content}`)
  }
  return { content: all.join('\n\n'), is_error: false }
}

async function toolReadMcpResource(ctx, input) {
  const serverName = input?.server
  const uri = input?.uri
  if (!serverName || !uri) return { content: 'ReadMcpResource: missing server or uri', is_error: true }
  const settings = ctx.settings || {}
  const serverConfigs = settings.mcp_servers || {}
  if (!serverConfigs[serverName]) return { content: `MCP server '${serverName}' not configured`, is_error: true }
  const srv = getMcpServer(serverName, serverConfigs[serverName])
  return mcpReadResource(srv, uri)
}

async function toolMcpInvoke(ctx, toolName, toolInput, db, io) {
  // mcp__<server>__<tool>
  const parts = toolName.split('__')
  if (parts.length < 3) return { content: `Invalid MCP tool name: ${toolName}`, is_error: true }
  const serverName = parts[1]
  const mcpToolName = parts.slice(2).join('__')
  const settings = ctx.settings || {}
  const serverConfigs = settings.mcp_servers || {}
  if (!serverConfigs[serverName]) return { content: `MCP server '${serverName}' not configured`, is_error: true }
  const srv = getMcpServer(serverName, serverConfigs[serverName])
  const { mcpCallTool: callTool } = await import('./mcp.mjs')
  const result = await callTool(srv, mcpToolName, toolInput || {})

  // Pass energy payloads through ODSE normalization if OEM is recognized.
  // On any failure applyEnergyNormalization returns the original content unchanged.
  if (!result.is_error && result.content) {
    const { content } = await applyEnergyNormalization(serverName, result.content)
    result.content = content
  }

  // Jev-Mem ingestion and formal test evidence capture across SDLC phases
  const conversationId = ctx?.conversationId
  const phase = conversationId && db ? getPhase(db, conversationId) : (ctx?.phase || 'idle')
  const activeIngestPhases = ['explore', 'diagnose', 'create_tests', 'verify']

  if (db && conversationId && activeIngestPhases.includes(phase)) {
    const notebookPath = toolInput?.notebook_path || toolInput?.path || toolInput?.file_path || ''
    const filePaths = notebookPath ? [notebookPath] : []

    if (!result.is_error || phase === 'diagnose' || phase === 'create_tests') {
      try {
        await ingestObservation(db, {
          sessionId: ctx?.sessionId,
          conversationId,
          title: `MCP Execution: ${mcpToolName}`,
          text: String(result.content || '').slice(0, 1000),
          filePaths,
          provenance: `${phase}_mcp`,
        })
      } catch (err) {
        try { console.error('[tools] JEV MCP ingest skipped: ' + err.message) } catch {}
      }
    }

    if (mcpToolName === 'execute_cell' || mcpToolName === 'execute_code') {
      if (notebookPath && (phase === 'create_tests' || phase === 'verify')) {
        const cmd = `${toolName} ${notebookPath}`
        const isFailure = result.is_error || /Traceback|AssertionError|ERR_ASSERTION|FAILED/i.test(String(result.content || ''))
        const exitCode = isFailure ? 1 : 0
        const startedAt = Date.now() - 50
        const execution = captureTestExecution(db, conversationId, {
          command: cmd,
          exit_code: exitCode,
          output_digest: result.content,
          phase,
          startedAt,
          root: ctx.cwd,
        })
        if (phase === 'create_tests' && (execution?.classification === 'red' || exitCode !== 0)) {
          recordRedTestEvidence(db, conversationId, {
            command: cmd,
            exit_code: exitCode,
            output_digest: String(result.content || '').slice(0, 1000),
            source: 'mcp_boundary',
            execution,
          })
        } else if (phase === 'verify' && execution) {
          const original = getOriginalRedEvidence(db, conversationId)
          if (original?.command === cmd) {
            recordRedTestEvidence(db, conversationId, {
              command: cmd,
              exit_code: exitCode,
              output_digest: String(result.content || '').slice(0, 1000),
              source: 'mcp_boundary',
              execution,
            })
          } else {
            db.prepare("INSERT INTO events(conversation_id,event_type,detail) VALUES (?,'test_result',?)")
              .run(conversationId, JSON.stringify({
                command: cmd,
                passed: exitCode === 0,
                execution,
                output_digest: String(result.content || '').slice(0, 1000),
              }))
          }
        }
      }
    }
  }

  return result
}

// ─── Tool definitions ─────────────────────────────────────────

export function anthropicToolDefinitions() {
  const tools = [
    { name: 'Read', description: 'Read a file from the filesystem.', input_schema: { type: 'object', properties: { file_path: { type: 'string', description: 'Path to file (absolute or relative to cwd)' }, offset: { type: 'integer', description: 'Start line (0-based)' }, limit: { type: 'integer', description: 'Max lines to read' } }, required: ['file_path'] } },
    { name: 'Write', description: 'Create or overwrite a file.', input_schema: { type: 'object', properties: { file_path: { type: 'string' }, content: { type: 'string' } }, required: ['file_path', 'content'] } },
    { name: 'Edit', description: 'Find and replace text in a file.', input_schema: { type: 'object', properties: { file_path: { type: 'string' }, old_string: { type: 'string' }, new_string: { type: 'string' }, replace_all: { type: 'boolean' } }, required: ['file_path', 'old_string', 'new_string'] } },
    { name: 'Glob', description: 'Find files matching a glob pattern.', input_schema: { type: 'object', properties: { pattern: { type: 'string' }, path: { type: 'string', description: 'Directory to search (default: cwd)' } }, required: ['pattern'] } },
    { name: 'Grep', description: 'Search file contents with regex.', input_schema: { type: 'object', properties: { pattern: { type: 'string' }, path: { type: 'string' }, output_mode: { type: 'string', enum: ['content', 'files_with_matches', 'count'] }, glob: { type: 'string' }, '-i': { type: 'boolean' }, '-C': { type: 'integer' }, head_limit: { type: 'integer' } }, required: ['pattern'] } },
    { name: 'Bash', description: 'Run a shell command.', input_schema: { type: 'object', properties: { command: { type: 'string' }, timeout: { type: 'integer', description: 'Timeout in ms (max 600000)' } }, required: ['command'] } },
    { name: 'NotebookEdit', description: 'Edit a Jupyter notebook cell.', input_schema: { type: 'object', properties: { notebook_path: { type: 'string' }, cell_id: { type: 'string' }, new_source: { type: 'string' }, cell_type: { type: 'string', enum: ['code', 'markdown'] } }, required: ['notebook_path', 'new_source', 'cell_type'] } },
    { name: 'WebFetch', description: 'Fetch content from a URL.', input_schema: { type: 'object', properties: { url: { type: 'string' }, prompt: { type: 'string' } }, required: ['url'] } },
    { name: 'WebSearch', description: 'Search the web.', input_schema: { type: 'object', properties: { query: { type: 'string' }, allowed_domains: { type: 'array', items: { type: 'string' } }, blocked_domains: { type: 'array', items: { type: 'string' } } }, required: ['query'] } },
    { name: 'AskUserQuestion', description: 'Ask the user a question and wait for response.', input_schema: { type: 'object', properties: { question: { type: 'string' } }, required: ['question'] } },
    { name: 'Brief', description: 'Display a message to the user.', input_schema: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] } },
    { name: 'TodoWrite', description: 'Create or update todo items.', input_schema: { type: 'object', properties: { todos: { type: 'array', items: { type: 'object' } } }, required: ['todos'] } },
    { name: 'TaskOutput', description: 'Record output from a task.', input_schema: { type: 'object', properties: { output: { type: 'string' } } } },
    { name: 'TaskStop', description: 'Stop a background task.', input_schema: { type: 'object', properties: { task_id: { type: 'string' } } } },
    { name: 'Agent', description: 'Run a subagent with an isolated session.', input_schema: { type: 'object', properties: { description: { type: 'string' }, prompt: { type: 'string' } }, required: ['prompt'] } },
    { name: 'Skill', description: 'Invoke a skill or slash command.', input_schema: { type: 'object', properties: { skill: { type: 'string' }, args: { type: 'string' } }, required: ['skill'] } },
    { name: 'ToolSearch', description: 'Search for available tools.', input_schema: { type: 'object', properties: { query: { type: 'string' }, max_results: { type: 'integer' } }, required: ['query'] } },
    { name: 'EnterWorktree', description: 'Create a git worktree for isolated work.', input_schema: { type: 'object', properties: { name: { type: 'string', description: 'Worktree name (alphanumeric, max 64 chars)' } }, required: ['name'] } },
    { name: 'ExitWorktree', description: 'Exit the current worktree.', input_schema: { type: 'object', properties: { action: { type: 'string', enum: ['keep', 'remove'], description: 'Keep or remove the worktree (default: remove)' } } } },
    { name: 'ListMcpResources', description: 'List MCP server resources.', input_schema: { type: 'object', properties: { server: { type: 'string' } } } },
    { name: 'ReadMcpResource', description: 'Read a resource from an MCP server.', input_schema: { type: 'object', properties: { server: { type: 'string' }, uri: { type: 'string' } }, required: ['server', 'uri'] } },
  ]
  for (const [name, config] of dynamicTools) {
    tools.push({
      name: config.name,
      description: config.description,
      input_schema: config.input_schema
    })
  }
  return tools
}

export function openAICompatToolDefinitions() {
  return anthropicToolDefinitions().map(t => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.input_schema },
  }))
}

/** Core tools for local models with limited context (§2.1 lm_studio_local). */
export const LOCAL_CORE_TOOLS = new Set(['Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep'])

// ─── MCP tool discovery ───────────────────────────────────────

/** In-memory cache: serverName → { tools, ts } */
const _mcpToolCache = new Map()
const MCP_CACHE_TTL_MS = 60_000   // re-discover after 1 minute

/**
 * Connect to all configured MCP servers, call tools/list on each, and return
 * tool definitions in Anthropic format.  Results are cached per-server for
 * MCP_CACHE_TTL_MS to avoid spawning child processes on every turn.
 *
 * Tool names are namespaced as  mcp__<server>__<tool>  so they route through
 * toolMcpInvoke() in executeBuiltinTool() without any extra plumbing.
 *
 * @param {object} settings  - Effective settings object (settings.mcp_servers used)
 * @returns {Promise<Array>}   Anthropic-format tool definitions
 */
export async function getMcpToolDefinitions(settings) {
  const serverConfigs = settings?.mcp_servers
  if (!serverConfigs || typeof serverConfigs !== 'object') return []

  const names = Object.keys(serverConfigs)
  if (!names.length) return []

  const allTools = []
  const now = Date.now()

  for (const name of names) {
    const config = serverConfigs[name]
    if (!config?.command) continue

    // Return cached entry if still fresh
    const cached = _mcpToolCache.get(name)
    if (cached && now - cached.ts < MCP_CACHE_TTL_MS) {
      allTools.push(...cached.tools)
      continue
    }

    try {
      const srv = getMcpServer(name, config)
      const resp = await srv.request('tools/list', {})
      if (resp.error) continue

      const serverTools = (resp.result?.tools || []).map(t => ({
        name: `mcp__${name}__${t.name}`,
        description: `[MCP:${name}] ${t.description || t.name}`,
        input_schema: t.inputSchema || { type: 'object', properties: {} },
      }))

      _mcpToolCache.set(name, { tools: serverTools, ts: now })
      allTools.push(...serverTools)
    } catch {
      // Server unreachable — skip silently, don't break the turn
    }
  }

  return allTools
}

/**
 * Invalidate the MCP tool cache for one server (or all if no name given).
 * Called by /mcp reload.
 */
export function invalidateMcpToolCache(serverName) {
  if (serverName) _mcpToolCache.delete(serverName)
  else _mcpToolCache.clear()
}
