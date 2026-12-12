import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

// Issue #69 (0069): docs/LAYA.md vendors https://nandhakishorm.github.io/laya/
// verbatim (38 upstream pages from NandhaKishorM/laya@main pinned commit
// a3f64e75e727179cb1ea330ccc73d1ce7325c174) as a single Markdown file.
// CANARY: every assertion below fails if the implementation produces the
// wrong system outcome (missing page, dropped line, broken link/anchor,
// missing provenance) — not merely a wrong internal representation.

const DOC_PATH = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..', 'docs', 'LAYA.md')
const PINNED_SHA = 'a3f64e75e727179cb1ea330ccc73d1ce7325c174'
const SITE_URL = 'https://nandhakishorm.github.io/laya/'

// All 38 upstream titles (docs/**/*.md H1 text at pinned commit), in .nav.yml order.
// Order = docs/.nav.yml: index; Guides(tools, glob*) — glob* files in sitemap order — then
// hooks/.nav.yml sub-nav; Deployment; Fine-tuning; reference/.nav.yml sub-nav.
const EXPECTED_TITLES = [
  'Laya',
  'Architectural Patterns and Production Use Cases',
  'Schema-driven decisions',
  'Prediction Hooks',
  'API reference',
  'Lifecycle',
  'Error handling',
  'Patterns and anti-patterns',
  'Examples',
  'Tracing',
  'Tool & Function Selection',
  'LangChain & LangGraph Integration',
  'LlamaIndex Integration',
  'CrewAI Integration',
  'Agno Integration',
  'Command line and MCP server',
  'HTTP API',
  'Questions and answers',
  'Routing',
  'Benchmarks and known limits',
  'Evaluation harness',
  'Guardrail Limitations',
  'compile=True and the TileLang fast path: engineering notes',
  'Fast backends',
  'Staged adoption',
  'TypeScript SDK design',
  'vegaml inside laya: `Agent(vegaml=True)`',
  'Docker quickstart',
  'ARM64 and DGX Spark containers',
  'Checkpoint integrity',
  'Fine-tuning Laya on your own decisions',
  'Fine-tuning Laya as a browser-agent decision head',
  'Python API',
  'Agent',
  'Router',
  'Helpers',
  'Fine-tuning',
  'LangChain components',
]
// Upstream docs/*.md path for each title (same order); used to map page anchors.
const EXPECTED_PATHS = [
  'index.md',
  'use-cases.md', 'structured.md',
  'hooks/index.md', 'hooks/api.md', 'hooks/lifecycle.md', 'hooks/errors.md', 'hooks/patterns.md', 'hooks/examples.md', 'hooks/tracing.md',
  'tools.md', 'langchain.md', 'llamaindex.md', 'crewai.md', 'agno.md',
  'cli-mcp.md', 'http-api.md', 'questions-and-answers.md', 'routing.md',
  'benchmarks.md', 'evals.md', 'guardrail-limitations.md', 'compile-and-fast-path.md', 'fast-backends.md', 'staged-adoption.md', 'typescript-sdk.md', 'vegaml.md',
  'docker.md', 'docker-platforms.md', 'security.md',
  'finetune.md', 'finetune_browser_agent.md',
  'reference/index.md', 'reference/agent.md', 'reference/router.md', 'reference/helpers.md', 'reference/train.md', 'reference/langchain.md',
]

function slugify(heading) {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_\s-]/gu, '')
    .replace(/\s+/g, '-')
}

function loadDoc() {
  assert.ok(fs.existsSync(DOC_PATH), `docs/LAYA.md must exist (conversion output missing)`)
  return fs.readFileSync(DOC_PATH, 'utf8')
}

function headingsOutsideFences(content) {
  const out = []
  let inFence = false
  for (const line of content.split('\n')) {
    if (/^```/.test(line)) { inFence = !inFence; continue }
    if (inFence) continue
    const m = line.match(/^(#{1,6})\s+(.*?)\s*#*\s*$/)
    if (m) out.push({ level: m[1].length, text: m[2] })
  }
  return out
}

test('Issue #69 - docs/LAYA.md behavioral contracts', async (t) => {
  const content = loadDoc()
  const lines = content.split('\n')
  const headings = headingsOutsideFences(content)

  await t.test('AC-01: docs/LAYA.md exists and is a substantial single file (>= 400000 chars)', () => {
    assert.ok(content.length >= 400000, `expected >= 400000 chars (38 pages / 504324 upstream), got ${content.length}`)
  })

  await t.test('AC-03: exactly one H1 (document title) in docs/LAYA.md', () => {
    const h1 = headings.filter(h => h.level === 1)
    assert.equal(h1.length, 1, `expected exactly 1 H1, got ${h1.length}: ${h1.map(h => h.text).join(' | ')}`)
    assert.match(h1[0].text, /laya/i, 'the single H1 must name Laya')
  })

  await t.test('AC-03: all 38 upstream page titles present as H2 headings, in nav order', () => {
    assert.equal(EXPECTED_TITLES.length, 38, 'fixture must list all 38 titles')
    assert.equal(EXPECTED_PATHS.length, 38, 'fixture must list all 38 paths')
    const h2seq = headings.filter(h => h.level === 2).map(h => h.text)
    const firstIdx = EXPECTED_TITLES.map(title => h2seq.indexOf(title))
    const missing = EXPECTED_TITLES.filter(title => !h2seq.includes(title))
    assert.deepEqual(missing, [], `missing H2 page titles: ${missing.join(' | ')}`)
    for (let i = 1; i < firstIdx.length; i++) {
      assert.ok(firstIdx[i] > firstIdx[i - 1], `H2 nav order broken at "${EXPECTED_TITLES[i]}" (index ${firstIdx[i]} <= ${firstIdx[i - 1]})`)
    }
  })

  await t.test('AC-02: fenced code preserved (562 fence lines upstream)', () => {
    const fences = lines.filter(l => /^```/.test(l)).length
    assert.equal(fences, 562, `expected 562 fence delimiter lines, got ${fences}`)
    assert.ok(content.includes('```python'), 'python code fences must survive conversion')
  })

  await t.test('AC-04: no relative .md links or ../../ escapes remain', () => {
    const linkTargets = [...content.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)].map(m => m[1])
    const relativeMd = linkTargets.filter(u => !/^(https?:\/\/|mailto:|#)/i.test(u) && /\.md(#.*)?$/.test(u))
    assert.deepEqual(relativeMd, [], `unresolved relative .md links remain: ${[...new Set(relativeMd)].slice(0, 10).join(', ')}`)
    const escapes = linkTargets.filter(u => u.startsWith('../../') || u.startsWith('../'))
    assert.deepEqual(escapes, [], `repo-escaping links remain: ${[...new Set(escapes)].slice(0, 10).join(', ')}`)
    const rewritten = linkTargets.filter(u => u.startsWith('https://github.com/NandhaKishorM/laya/blob/main/'))
    assert.ok(rewritten.length >= 7, `expected >= 7 ../../ links rewritten to absolute GitHub URLs, got ${rewritten.length}`)
  })

  await t.test('AC-04: every in-file #anchor resolves to a heading slug', () => {
    const slugCounts = new Map()
    for (const h of headings) {
      const base = slugify(h.text)
      const n = slugCounts.get(base) || 0
      slugCounts.set(base, n + 1)
      slugCounts.set(n === 0 ? base : `${base}-${n}`, (slugCounts.get(`${n === 0 ? base : `${base}-${n}`}`) || 0) + 1)
    }
    const slugs = new Set()
    const seen = new Map()
    for (const h of headings) {
      const base = slugify(h.text)
      const n = seen.get(base) || 0
      seen.set(base, n + 1)
      slugs.add(n === 0 ? base : `${base}-${n}`)
    }
    const anchors = [...content.matchAll(/\]\((#[^)\s]+)\)/g)].map(m => decodeURIComponent(m[1].slice(1)))
    assert.ok(anchors.length >= 100, `expected >= 100 in-file anchors, got ${anchors.length}`)
    const broken = anchors.filter(a => !slugs.has(a))
    assert.deepEqual([...new Set(broken)], [], `broken in-file anchors: ${[...new Set(broken)].slice(0, 10).join(', ')}`)
  })

  await t.test('AC-05: provenance header cites site, repo, pinned SHA, date, license', () => {
    const head = lines.slice(0, 40).join('\n')
    assert.ok(head.includes(SITE_URL), 'provenance must cite source site URL')
    assert.ok(head.includes('NandhaKishorM/laya'), 'provenance must cite upstream repo')
    assert.ok(head.includes(PINNED_SHA), 'provenance must cite pinned upstream commit SHA')
    assert.ok(head.includes('Apache'), 'provenance must cite Apache-2.0 license')
    assert.match(head, /\b20\d{2}-\d{2}-\d{2}\b/, 'provenance must include retrieval date (YYYY-MM-DD)')
  })

  await t.test('AC-04: table of contents section exists', () => {
    assert.match(content, /^#{1,3}\s+.*table of contents/im, 'document must contain a Table of contents heading')
  })
})
