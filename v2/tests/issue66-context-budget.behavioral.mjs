import test from 'node:test'
import assert from 'node:assert/strict'
import { assembleDiagnoseRequest, fitExploreMessages, splitEvidence } from '../lib/context.mjs'

test('Diagnosis refuses to send evidence that exceeds the available context', () => {
  const source = { path: 'evidence.txt', content: 'source evidence '.repeat(2000) }
  assert.throws(
    () => assembleDiagnoseRequest({ task: 'Analyze the evidence', evidence: [source], inputByteBudget: 4096 }),
    /context budget/i,
  )
})

test('Diagnosis retains all source text when it fits', () => {
  const source = { path: 'evidence.txt', content: 'A late finding establishes the cause.' }
  const messages = assembleDiagnoseRequest({ task: 'Analyze the evidence', evidence: [source], inputByteBudget: 4096 })
  assert.ok(messages.some(message => message.content.includes(source.content)))
})


test('Oversized source is split without losing unicode or later evidence', () => {
  const content = 'α😀 evidence\n'.repeat(500)
  const evidence = [{ tool: 'Read', args: { file_path: 'source.txt' }, result: { content } }]
  const fragments = splitEvidence(evidence, 128)
  assert.ok(fragments.length > 1)
  assert.equal(fragments.map(fragment => fragment.result.content).join(''), content)
  assert.ok(fragments.every(fragment => Buffer.byteLength(fragment.result.content) <= 128))
  assert.ok(fragments.every(fragment => fragment.args.file_path === 'source.txt'))
})
test('oversized optional evidence cannot block the original task and project instructions', () => {
  const required = [{ role: 'system', content: 'Read AGENTS.md and the project map.' }, { role: 'user', content: 'Find the applicable dataset terms.' }]
  const history = [...required, { role: 'user', content: 'Optional source evidence. '.repeat(100) }]
  const fitted = fitExploreMessages(history, 650)
  assert.deepEqual(fitted.slice(0, 2), required)
  assert.ok(Buffer.byteLength(JSON.stringify(fitted)) <= 650)
})

test('a large Read cannot hide the current tool results from the next model request', () => {
  const system = { role: 'system', content: 'Read the project instructions. '.repeat(280) }
  const task = { role: 'user', content: 'Find the applicable dataset terms.' }
  const assistant = { role: 'assistant', content: null, tool_calls: [{ id: 'read', type: 'function' }, { id: 'glob', type: 'function' }] }
  const content = 'Dataset terms start here. ' + 'Project navigation. '.repeat(900)
  const read = { role: 'tool', tool_call_id: 'read', content: JSON.stringify({ content, is_error: false }) }
  const glob = { role: 'tool', tool_call_id: 'glob', content: JSON.stringify({ content: 'docs/dataset-terms.md', is_error: false }) }
  const messages = [system, task, { role: 'user', content: 'Earlier evidence.' }, assistant, read, glob]

  const fitted = fitExploreMessages(messages, 14000)

  assert.ok(Buffer.byteLength(JSON.stringify(fitted)) <= 14000)
  assert.deepEqual(fitted.slice(0, 2), [system, task])
  assert.deepEqual(fitted.at(-3), assistant)
  assert.equal(fitted.at(-2).tool_call_id, 'read')
  const excerpt = JSON.parse(fitted.at(-2).content)
  assert.match(excerpt.content, /^Dataset terms start here\./)
  assert.equal(excerpt.context_truncated, true)
  assert.deepEqual(fitted.at(-1), glob)
  assert.equal(JSON.parse(read.content).content, content)
})
