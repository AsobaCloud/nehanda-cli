import fs from 'node:fs'
import path from 'node:path'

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

export const TOOLS = tools
export function findTool(name) { return tools.find((t) => t.name === name) }
