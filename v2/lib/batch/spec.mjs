import path from 'node:path'

const ADMITTED_BATCH_TOOLS = new Set([
  'Read',
  'Glob',
  'Grep',
  'Write',
  'Edit',
  'Bash',
  'NotebookRead',
  'NotebookEdit',
  'NotebookExecute',
])

const ALLOWED_MODES = new Set(['governed', 'standalone'])

function stripComment(line) {
  let inSingle = false
  let inDouble = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === "'" && !inDouble) inSingle = !inSingle
    else if (ch === '"' && !inSingle) inDouble = !inDouble
    else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i).trimEnd()
    }
  }
  return line
}

function parseScalar(raw) {
  const s = raw.trim()
  if (s === 'true') return true
  if (s === 'false') return false
  if (s === 'null' || s === '~') return null
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s)
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1)
  }
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim()
    if (!inner) return []
    return inner.split(',').map(item => parseScalar(item))
  }
  return s
}

/**
 * Extract YAML frontmatter from a Markdown file (`--- ... ---`).
 */
export function extractYamlFrontmatter(text) {
  const src = String(text || '').replace(/\r\n/g, '\n')
  if (!src.startsWith('---\n')) {
    throw new Error('Markdown batch spec must start with YAML frontmatter (---)')
  }
  const end = src.indexOf('\n---', 4)
  if (end === -1) {
    throw new Error('Markdown batch spec frontmatter is missing closing ---')
  }
  return src.slice(4, end)
}

/**
 * Minimal deterministic YAML subset parser for strict batch specs.
 */
export function parseBatchYaml(yamlText) {
  const lines = String(yamlText || '').replace(/\r\n/g, '\n').split('\n')
  const cleaned = []
  for (let i = 0; i < lines.length; i++) {
    const noComment = stripComment(lines[i])
    if (!noComment.trim()) continue
    const indent = noComment.search(/\S/)
    cleaned.push({ indent, text: noComment.trim(), lineNo: i + 1 })
  }

  function parseBlock(startIdx, minIndent) {
    if (startIdx >= cleaned.length) return [null, startIdx]
    const first = cleaned[startIdx]
    if (first.text.startsWith('- ')) {
      const arr = []
      let idx = startIdx
      while (idx < cleaned.length && cleaned[idx].indent >= minIndent) {
        const cur = cleaned[idx]
        if (cur.indent !== first.indent || !cur.text.startsWith('- ')) break
        const rest = cur.text.slice(2).trim()
        const colonIdx = rest.indexOf(':')
        if (colonIdx !== -1 && !rest.startsWith('"') && !rest.startsWith("'") && !rest.startsWith('[')) {
          const obj = {}
          const key = rest.slice(0, colonIdx).trim()
          const valRaw = rest.slice(colonIdx + 1).trim()
          if (valRaw) {
            obj[key] = parseScalar(valRaw)
            idx++
          } else {
            const [nested, nextIdx] = parseBlock(idx + 1, cur.indent + 2)
            obj[key] = nested
            idx = nextIdx
          }
          while (idx < cleaned.length && cleaned[idx].indent > cur.indent) {
            const child = cleaned[idx]
            const cIdx = child.text.indexOf(':')
            if (cIdx === -1) throw new Error(`Invalid YAML mapping at line ${child.lineNo}`)
            const ck = child.text.slice(0, cIdx).trim()
            const cv = child.text.slice(cIdx + 1).trim()
            if (cv) {
              obj[ck] = parseScalar(cv)
              idx++
            } else {
              const [nested, nextIdx] = parseBlock(idx + 1, child.indent + 1)
              obj[ck] = nested
              idx = nextIdx
            }
          }
          arr.push(obj)
        } else {
          arr.push(parseScalar(rest))
          idx++
        }
      }
      return [arr, idx]
    }

    const obj = {}
    let idx = startIdx
    while (idx < cleaned.length && cleaned[idx].indent >= minIndent) {
      const cur = cleaned[idx]
      if (cur.indent !== first.indent) break
      const colonIdx = cur.text.indexOf(':')
      if (colonIdx === -1) throw new Error(`Invalid YAML key/value at line ${cur.lineNo}`)
      const key = cur.text.slice(0, colonIdx).trim()
      const valRaw = cur.text.slice(colonIdx + 1).trim()
      if (valRaw) {
        obj[key] = parseScalar(valRaw)
        idx++
      } else {
        const [nested, nextIdx] = parseBlock(idx + 1, cur.indent + 1)
        obj[key] = nested
        idx = nextIdx
      }
    }
    return [obj, idx]
  }

  const [parsed] = parseBlock(0, 0)
  return parsed
}

function assertPathWithinWorkspace(pattern, cwd) {
  const raw = String(pattern || '').trim()
  if (!raw) throw new Error('allowed_paths entries must be non-empty strings')
  if (path.isAbsolute(raw)) {
    throw new Error(`allowed_paths entry "${raw}" must be relative to workspace`)
  }
  const basePart = raw.split(/[*?[{]/)[0] || '.'
  const root = path.resolve(cwd)
  const resolved = path.resolve(root, basePart)
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error(`allowed_paths entry "${raw}" escapes workspace root`)
  }
}

function assertAcyclic(tasks) {
  const byId = new Map(tasks.map(t => [t.id, t]))
  const state = new Map() // 0/unset = unvisited, 1 = visiting, 2 = visited

  function visit(id) {
    const s = state.get(id)
    if (s === 1) throw new Error(`Cycle detected in tasks depends_on involving "${id}"`)
    if (s === 2) return
    state.set(id, 1)
    const task = byId.get(id)
    for (const dep of task.depends_on) {
      if (!byId.has(dep)) throw new Error(`Task "${id}" depends_on unknown task "${dep}"`)
      visit(dep)
    }
    state.set(id, 2)
  }

  for (const t of tasks) visit(t.id)
}

/**
 * Parse and strictly validate a v1 batch spec (YAML or Markdown frontmatter).
 */
export function validateBatchSpec(raw, options = {}) {
  const cwd = options.cwd || process.cwd()
  let obj = raw
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    const isMd = options.format === 'md' || (options.format !== 'yml' && options.format !== 'yaml' && trimmed.startsWith('---'))
    const yamlText = isMd ? extractYamlFrontmatter(trimmed) : trimmed
    obj = parseBatchYaml(yamlText)
  }

  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('Batch spec must be a YAML mapping object')
  }
  if (obj.version !== 1) {
    throw new Error('Batch spec version must be 1')
  }
  if (typeof obj.title !== 'string' || !obj.title.trim()) {
    throw new Error('Batch spec requires a non-empty title')
  }
  if (!ALLOWED_MODES.has(obj.mode)) {
    throw new Error('Batch spec mode must be "governed" or "standalone"')
  }
  if (obj.mode === 'governed' && (typeof obj.issue !== 'string' || !obj.issue.trim())) {
    throw new Error('Governed batch spec requires an issue reference (e.g. "#77")')
  }
  if (!Array.isArray(obj.allowed_paths) || obj.allowed_paths.length === 0) {
    throw new Error('Batch spec requires a non-empty allowed_paths list')
  }
  for (const p of obj.allowed_paths) assertPathWithinWorkspace(p, cwd)

  if (!Array.isArray(obj.tasks) || obj.tasks.length === 0) {
    throw new Error('Batch spec requires a non-empty tasks list')
  }

  const seenIds = new Set()
  const normalizedTasks = obj.tasks.map((t, i) => {
    if (!t || typeof t !== 'object') throw new Error(`tasks[${i}] must be an object`)
    if (typeof t.id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(t.id)) {
      throw new Error(`tasks[${i}].id must match ^[A-Za-z0-9_-]+$`)
    }
    if (seenIds.has(t.id)) throw new Error(`Duplicate task id "${t.id}"`)
    seenIds.add(t.id)
    if (typeof t.action !== 'string' || !t.action.trim()) {
      throw new Error(`tasks[${i}].action must be a non-empty string`)
    }
    if (typeof t.pass_cmd !== 'string' || !t.pass_cmd.trim()) {
      throw new Error(`tasks[${i}].pass_cmd must be a non-empty string`)
    }
    if (!Array.isArray(t.tools) || t.tools.length === 0) {
      throw new Error(`tasks[${i}].tools must be a non-empty array`)
    }
    for (const tool of t.tools) {
      if (!ADMITTED_BATCH_TOOLS.has(tool)) {
        throw new Error(`tasks[${i}].tools contains unsupported tool "${tool}"`)
      }
    }
    const deps = Array.isArray(t.depends_on) ? t.depends_on.map(String) : []
    return {
      id: t.id,
      action: t.action.trim(),
      tools: [...t.tools],
      pass_cmd: t.pass_cmd.trim(),
      negative_control_cmd: t.negative_control_cmd ? String(t.negative_control_cmd).trim() : null,
      depends_on: deps,
      gate: Boolean(t.gate),
    }
  })

  assertAcyclic(normalizedTasks)

  return {
    version: 1,
    title: obj.title.trim(),
    mode: obj.mode,
    issue: obj.issue ? String(obj.issue).trim() : null,
    pin: obj.pin && typeof obj.pin === 'object' ? obj.pin : null,
    allowed_paths: obj.allowed_paths.map(p => String(p).trim()),
    tasks: normalizedTasks,
  }
}
