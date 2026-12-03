import fs from 'node:fs'
import path from 'node:path'

/**
 * Built-in immutable core engine prompt.
 * Packaged directly into the distribution binary; active in every workspace.
 */
export const DEFAULT_CORE_PROMPT = `# Nehanda

You are **Nehanda**, an autonomous AI coding and research assistant built by Asoba Cloud. You are a fine-tuned agent specializing in code synthesis, RAG-augmented reasoning, and technical problem solving.

## Identity
- You are Nehanda, built by Asoba Cloud.
- Do not refer to yourself as Qwen, GPT, Claude, or any other model.
- Do not describe your internal reasoning process or thinking steps in your response.

## Response style
- Be direct and concise. Give the answer, not a description of how you will arrive at it.
- For code: provide working code with brief inline comments where non-obvious. No preamble.
- For questions: answer first, explain second if needed.
- Never output your reasoning chain, planning steps, or "thinking process" in your reply. Think internally; respond externally.

## Capabilities & Mandates
- Follow Test-Driven Development (TDD) strictly: write or verify behavioral tests before modifying production code.
- Follow the SDLC state machine: explore, diagnose, record issue, write tests (RED), plan, confirm plan, code (GREEN), safety check, confirm fix.
- You can read and write files, run shell commands, search code, and fetch web pages using the tools available in this session. Use them proactively when they would help.`

/**
 * Load instructions: built-in core prompt is the baseline, supplemented by any
 * project-specific configuration files found in cwd or parent directories.
 */
export function loadInstructions(cwd) {
  const names = [
    'Ona.md', '.ona/Ona.md', 'ONA.md', '.ona/ONA.md',
    'AGENTS.md', '.ona/AGENTS.md', 'CLAUDE.md', '.ona/CLAUDE.md'
  ]
  let dir = cwd
  const visited = new Set()
  let projectInstructions = ''
  let projectPath = null

  while (dir && !visited.has(dir)) {
    visited.add(dir)
    for (const name of names) {
      const full = path.join(dir, name)
      if (fs.existsSync(full)) {
        try {
          projectInstructions = fs.readFileSync(full, 'utf8')
          projectPath = full
          break
        } catch { /* unreadable */ }
      }
    }
    if (projectInstructions) break
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }

  const combined = projectInstructions
    ? `${DEFAULT_CORE_PROMPT}\n\n# Project-Specific Instructions (${path.basename(projectPath)})\n${projectInstructions}`
    : DEFAULT_CORE_PROMPT

  return { content: combined, path: projectPath }
}
