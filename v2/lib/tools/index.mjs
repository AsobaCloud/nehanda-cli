import fs from 'node:fs'
import path from 'node:path'
import { readNotebook, editNotebook, executeNotebook } from '../notebook.mjs'

const tools = []
function register(def) { tools.push(def); return def }

register({
  name: 'Read',
  schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  async execute(args) {
    const p = args.path
    const content = fs.readFileSync(p, 'utf8')
    return { path: p, content }
  }
})

register({
  name: 'Glob',
  schema: { type: 'object', properties: { pattern: { type: 'string' } }, required: ['pattern'] },
  async execute(args) {
    const entries = fs.readdirSync('.', { withFileTypes: true })
    return { pattern: args.pattern, files: entries.filter((e) => !e.isDirectory() && e.name.includes(args.pattern)).map((e) => e.name) }
  }
})

register({
  name: 'Grep',
  schema: { type: 'object', properties: { pattern: { type: 'string' }, path: { type: 'string' } }, required: ['pattern'] },
  async execute(args) {
    const dir = args.path ? args.path : '.'
    const files = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(dir, e.name))
    const matches = []
    for (const f of files) {
      const content = fs.readFileSync(f, 'utf8')
      for (const line of content.split('\n')) if (line.includes(args.pattern)) matches.push(f + ':' + line)
    }
    return { pattern: args.pattern, matches }
  }
})

register({
  name: 'NotebookRead',
  schema: {
    type: 'object',
    properties: { path: { type: 'string' } },
    required: ['path'],
  },
  async execute(args) {
    return readNotebook(args.path)
  }
})

register({
  name: 'NotebookEdit',
  schema: {
    type: 'object',
    properties: {
      path: { type: 'string' },
      operation: { type: 'string', enum: ['insert', 'replace', 'delete', 'move'] },
      cell_id: { type: 'string' },
      index: { type: 'integer' },
      cell_type: { type: 'string', enum: ['code', 'markdown', 'raw'] },
      new_source: { type: 'string' },
    },
    required: ['path', 'operation'],
  },
  async execute(args) {
    return editNotebook(args.path, args)
  }
})

register({
  name: 'NotebookExecute',
  schema: {
    type: 'object',
    properties: {
      path: { type: 'string' },
      mode: { type: 'string', enum: ['cell', 'code', 'verify_clean', 'shutdown'] },
      cell_id: { type: 'string' },
      index: { type: 'integer' },
      code: { type: 'string' },
      session_id: { type: 'string' },
      timeout_ms: { type: 'integer' },
    },
    required: ['mode'],
  },
  async execute(args) {
    return executeNotebook(args)
  }
})

export const TOOLS = tools
export function findTool(name) { return tools.find((t) => t.name === name) }
