import test from 'node:test'
import assert from 'node:assert/strict'
import { createOpenAICompatProvider } from '../lib/providers/openai.mjs'

function stubFetch(response) {
  const calls = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    calls.push({ url: url, init: init })
    return response
  }
  return { calls: calls, restore: () => { globalThis.fetch = originalFetch } }
}

test('createOpenAICompatProvider maps a content response', async () => {
  const payload = {
    choices: [{ message: { content: 'hello world' } }],
    usage: { total_tokens: 5 }
  }
  const { calls, restore } = stubFetch({ ok: true, status: 200, json: async () => payload })
  try {
    const provider = createOpenAICompatProvider({ baseUrl: 'http://localhost:11434', apiKey: 'ollama', model: 'llama3' })
    const result = await provider.invoke({ messages: [{ role: 'user', content: 'hi' }], tools: [] })
    assert.equal(result.content, 'hello world')
    assert.equal(result.error, null)
    assert.equal(result.toolCalls.length, 0)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, 'http://localhost:11434/chat/completions')
    assert.equal(calls[0].init.headers.Authorization, 'Bearer ollama')
  } finally {
    restore()
  }
})

test('createOpenAICompatProvider maps tool_calls', async () => {
  const payload = {
    choices: [{ message: { tool_calls: [{ id: 't1', function: { name: 'Read', arguments: '{"path":"a"}' } }] } }]
  }
  const { restore } = stubFetch({ ok: true, status: 200, json: async () => payload })
  try {
    const provider = createOpenAICompatProvider({ baseUrl: 'http://localhost:11434', apiKey: 'k', model: 'm' })
    const result = await provider.invoke({ messages: [], tools: [] })
    assert.equal(result.toolCalls.length, 1)
    assert.equal(result.toolCalls[0].id, 't1')
    assert.equal(result.toolCalls[0].name, 'Read')
    assert.equal(result.toolCalls[0].arguments, '{"path":"a"}')
  } finally {
    restore()
  }
})

test('createOpenAICompatProvider throws on HTTP error', async () => {
  const { restore } = stubFetch({ ok: false, status: 500 })
  try {
    const provider = createOpenAICompatProvider({ baseUrl: 'http://localhost:11434', apiKey: 'k', model: 'm' })
    await assert.rejects(() => provider.invoke({ messages: [], tools: [] }), /HTTP 500/)
  } finally {
    restore()
  }
})

test('createOpenAICompatProvider maps tools and bare tool call ids', async () => {
  const payload = { choices: [{ message: { tool_calls: [{ id: 't9' }] } }] }
  const { calls, restore } = stubFetch({ ok: true, status: 200, json: async () => payload })
  try {
    const provider = createOpenAICompatProvider({ baseUrl: 'http://localhost:11434', apiKey: 'k', model: 'm' })
    const tools = [{ name: 'Read', schema: { type: 'object' } }]
    const result = await provider.invoke({ messages: [], tools: tools })
    assert.equal(result.toolCalls[0].id, 't9')
    assert.equal(result.toolCalls[0].arguments, '{}')
    const body = JSON.parse(calls[0].init.body)
    assert.equal(body.tools.length, 1)
    assert.equal(body.tools[0].function.name, 'Read')
  } finally {
    restore()
  }
})

test('a Create Issue retry sends required as a string and preserves both issue tools (#66-B)', async () => {
  const payload = {
    choices: [{ message: { tool_calls: [{ id: 'issue-1', function: { name: 'UseIssue', arguments: '{}' } }] } }]
  }
  const { calls, restore } = stubFetch({ ok: true, status: 200, json: async () => payload })
  try {
    const provider = createOpenAICompatProvider({ baseUrl: 'http://localhost:11434', apiKey: 'k', model: 'm' })
    const tools = ['UseIssue', 'DraftIssue'].map(name => ({ name, schema: { type: 'object' } }))
    await provider.invoke({
      messages: [{ role: 'user', content: 'Register the issue for this diagnosis.' }],
      tools,
      toolChoice: { type: 'required' }
    })

    assert.equal(calls.length, 1)
    const body = JSON.parse(calls[0].init.body)
    assert.deepEqual(body.tools.map(tool => tool.function.name), ['UseIssue', 'DraftIssue'])
    assert.equal(body.tool_choice, 'required')
  } finally {
    restore()
  }
})
