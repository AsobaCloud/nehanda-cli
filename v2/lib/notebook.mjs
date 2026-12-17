import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'

const KERNEL_SCRIPT = path.resolve(import.meta.dirname, 'scripts/notebook_kernel.py')
const activeKernels = new Map()

export function resolvePythonBin() {
  if (process.env.NEHANDA_PYTHON_BIN && fs.existsSync(process.env.NEHANDA_PYTHON_BIN)) {
    return process.env.NEHANDA_PYTHON_BIN
  }
  const venvPy = path.join(os.homedir(), '.nehanda', 'venv', 'bin', 'python3')
  if (fs.existsSync(venvPy)) return venvPy
  return 'python3'
}

function normalizeSource(src) {
  if (Array.isArray(src)) return src.join('')
  return typeof src === 'string' ? src : ''
}

function toSourceLines(text) {
  if (text === '') return []
  return text.split('\n').map((l, i, arr) => (i < arr.length - 1 ? l + '\n' : l))
}

function summarizeOutputs(outputs) {
  if (!Array.isArray(outputs) || outputs.length === 0) return []
  return outputs.map((out) => {
    if (out.output_type === 'stream') {
      return {
        output_type: 'stream',
        name: out.name || 'stdout',
        text: normalizeSource(out.text),
      }
    }
    if (out.output_type === 'error') {
      return {
        output_type: 'error',
        ename: out.ename || 'Error',
        evalue: out.evalue || '',
        traceback: Array.isArray(out.traceback) ? out.traceback.join('\n') : String(out.traceback || ''),
      }
    }
    if (out.output_type === 'display_data' || out.output_type === 'execute_result') {
      const cleanData = {}
      const data = out.data || {}
      for (const [mime, val] of Object.entries(data)) {
        if (mime.startsWith('image/') || mime.startsWith('application/')) {
          const raw = normalizeSource(val)
          cleanData[mime] = `[${mime} omitted (${raw.length} bytes)]`
        } else {
          cleanData[mime] = normalizeSource(val)
        }
      }
      return {
        output_type: out.output_type,
        execution_count: out.execution_count ?? null,
        data: cleanData,
      }
    }
    return { output_type: out.output_type || 'unknown' }
  })
}

export function readNotebook(filePath) {
  if (!fs.existsSync(filePath)) {
    return { is_error: true, content: `Notebook not found: ${filePath}` }
  }
  let nb
  try {
    nb = JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch (err) {
    return { is_error: true, content: `Invalid notebook JSON: ${err.message}` }
  }
  const cells = Array.isArray(nb.cells) ? nb.cells : []
  const formatted = cells.map((cell, index) => ({
    index,
    cell_id: cell.id || cell.metadata?.id || `cell-${index}`,
    cell_type: cell.cell_type || 'code',
    execution_count: cell.execution_count ?? null,
    metadata: cell.metadata || {},
    source: normalizeSource(cell.source),
    outputs: summarizeOutputs(cell.outputs),
  }))
  return {
    is_error: false,
    path: filePath,
    nbformat: nb.nbformat || 4,
    metadata: nb.metadata || {},
    cells: formatted,
  }
}

function findCellIndex(cells, { cell_id, index }) {
  if (cell_id) {
    const idx = cells.findIndex((c) => c.id === cell_id || c.metadata?.id === cell_id)
    if (idx !== -1) return idx
  }
  if (typeof index === 'number' && Number.isInteger(index) && index >= 0 && index < cells.length) {
    return index
  }
  return -1
}

export function editNotebook(filePath, input) {
  if (!fs.existsSync(filePath)) {
    return { is_error: true, content: `Notebook not found: ${filePath}` }
  }
  let nb
  try {
    nb = JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch (err) {
    return { is_error: true, content: `Invalid notebook JSON: ${err.message}` }
  }
  const cells = Array.isArray(nb.cells) ? [...nb.cells] : []
  const operation = input?.operation || 'replace'
  const cellType = input?.cell_type || 'code'

  if (operation === 'insert') {
    if (typeof input?.new_source !== 'string') {
      return { is_error: true, content: 'NotebookEdit insert requires new_source' }
    }
    const id = input.cell_id || randomUUID().slice(0, 8)
    const newCell = {
      id,
      cell_type: cellType,
      metadata: {},
      source: toSourceLines(input.new_source),
    }
    if (cellType === 'code') {
      newCell.execution_count = null
      newCell.outputs = []
    }
    const pos = typeof input?.index === 'number'
      ? Math.max(0, Math.min(cells.length, input.index))
      : cells.length
    cells.splice(pos, 0, newCell)
  } else if (operation === 'replace') {
    if (typeof input?.new_source !== 'string') {
      return { is_error: true, content: 'NotebookEdit replace requires new_source' }
    }
    const idx = findCellIndex(cells, input)
    if (idx === -1) {
      return { is_error: true, content: 'NotebookEdit replace: target cell not found' }
    }
    cells[idx] = {
      ...cells[idx],
      cell_type: input?.cell_type || cells[idx].cell_type || 'code',
      source: toSourceLines(input.new_source),
    }
  } else if (operation === 'delete') {
    const idx = findCellIndex(cells, input)
    if (idx === -1) {
      return { is_error: true, content: 'NotebookEdit delete: target cell not found' }
    }
    cells.splice(idx, 1)
  } else if (operation === 'move') {
    const idx = findCellIndex(cells, input)
    if (idx === -1 || typeof input?.index !== 'number') {
      return { is_error: true, content: 'NotebookEdit move requires valid cell_id/index and target index' }
    }
    const [cell] = cells.splice(idx, 1)
    const targetPos = Math.max(0, Math.min(cells.length, input.index))
    cells.splice(targetPos, 0, cell)
  } else {
    return { is_error: true, content: `Unsupported NotebookEdit operation: ${operation}` }
  }

  nb.nbformat = nb.nbformat || 4
  nb.nbformat_minor = nb.nbformat_minor ?? 5
  nb.cells = cells
  fs.writeFileSync(filePath, JSON.stringify(nb, null, 2) + '\n', 'utf8')
  return {
    is_error: false,
    path: filePath,
    operation,
    cellCount: cells.length,
  }
}

function getOrStartKernelSession(sessionId) {
  let entry = activeKernels.get(sessionId)
  if (entry && !entry.proc.killed && entry.proc.exitCode === null) {
    return entry
  }
  const proc = spawn(resolvePythonBin(), [KERNEL_SCRIPT], {
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const cleanup = () => {
    if (!proc.killed && proc.exitCode === null) proc.kill('SIGTERM')
  }
  process.once('exit', cleanup)
  const pending = []
  let buffer = ''
  proc.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8')
    let nl = buffer.indexOf('\n')
    while (nl !== -1) {
      const line = buffer.slice(0, nl).trim()
      buffer = buffer.slice(nl + 1)
      if (line && pending.length > 0) {
        const waiter = pending.shift()
        try {
          waiter.resolve(JSON.parse(line))
        } catch (err) {
          waiter.reject(err)
        }
      }
      nl = buffer.indexOf('\n')
    }
  })
  proc.on('exit', () => {
    activeKernels.delete(sessionId)
    while (pending.length > 0) {
      pending.shift().reject(new Error('Notebook kernel process exited'))
    }
  })
  entry = {
    proc,
    request(payload) {
      return new Promise((resolve, reject) => {
        pending.push({ resolve, reject })
        proc.stdin.write(JSON.stringify(payload) + '\n')
      })
    },
  }
  activeKernels.set(sessionId, entry)
  return entry
}

function runVerifyClean(filePath, timeoutMs) {
  return new Promise((resolve) => {
    const timeoutSec = Math.max(10, Math.ceil((timeoutMs || 120000) / 1000))
    const proc = spawn(resolvePythonBin(), [KERNEL_SCRIPT, '--verify-clean', filePath, '--timeout', String(timeoutSec)], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    proc.stdout.on('data', (d) => { stdout += d.toString('utf8') })
    proc.stderr.on('data', (d) => { stderr += d.toString('utf8') })
    proc.on('close', () => {
      try {
        const parsed = JSON.parse(stdout.trim())
        resolve(parsed)
      } catch {
        resolve({
          is_error: true,
          errorCount: 1,
          stdout,
          stderr: stderr || 'Failed to parse verify_clean output',
          traceback: stderr,
        })
      }
    })
  })
}

export async function executeNotebook(input) {
  const mode = input?.mode || 'cell'
  const filePath = input?.path
  const sessionId = input?.session_id || 'default'

  if (mode === 'shutdown') {
    const entry = activeKernels.get(sessionId)
    if (!entry) return { is_error: false, shutdown: true }
    try {
      await entry.request({ cmd: 'shutdown' })
    } catch {
      entry.proc.kill('SIGTERM')
    }
    activeKernels.delete(sessionId)
    return { is_error: false, shutdown: true }
  }

  if (mode === 'verify_clean') {
    if (!filePath || !fs.existsSync(filePath)) {
      return { is_error: true, errorCount: 1, stdout: '', stderr: `Notebook not found: ${filePath}`, traceback: '' }
    }
    return runVerifyClean(filePath, input?.timeout_ms)
  }

  let code = input?.code
  let nb = null
  let cellIdx = -1
  if (mode === 'cell') {
    if (!filePath || !fs.existsSync(filePath)) {
      return { is_error: true, stdout: '', stderr: `Notebook not found: ${filePath}`, traceback: '', artifacts: [] }
    }
    nb = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    const cells = Array.isArray(nb.cells) ? nb.cells : []
    cellIdx = findCellIndex(cells, input)
    if (cellIdx === -1) {
      return { is_error: true, stdout: '', stderr: 'NotebookExecute: target cell not found', traceback: '', artifacts: [] }
    }
    code = normalizeSource(cells[cellIdx].source)
  }

  if (typeof code !== 'string') {
    return { is_error: true, stdout: '', stderr: 'NotebookExecute: missing code or cell_id', traceback: '', artifacts: [] }
  }

  const session = getOrStartKernelSession(sessionId)
  const artifactDir = path.join(os.tmpdir(), 'nehanda-nb-artifacts', sessionId)
  const cwd = filePath ? path.dirname(path.resolve(filePath)) : process.cwd()
  const timeoutSec = Math.max(5, Math.ceil((input?.timeout_ms || 60000) / 1000))

  const result = await session.request({
    cmd: 'execute',
    code,
    cwd,
    artifact_dir: artifactDir,
    timeout_s: timeoutSec,
  })

  if (mode === 'cell' && nb && cellIdx >= 0) {
    nb.cells[cellIdx].execution_count = result.execution_count ?? nb.cells[cellIdx].execution_count ?? null
    if (Array.isArray(result.outputs)) {
      nb.cells[cellIdx].outputs = result.outputs
    }
    fs.writeFileSync(filePath, JSON.stringify(nb, null, 2) + '\n', 'utf8')
  }

  return {
    is_error: Boolean(result.is_error),
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    traceback: result.traceback || '',
    execution_count: result.execution_count ?? null,
    artifacts: result.artifacts || [],
  }
}
