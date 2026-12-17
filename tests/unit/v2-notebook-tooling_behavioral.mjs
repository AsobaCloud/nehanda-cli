// Issue #72 — Native v2 research Jupyter notebook tooling behavioral suite (AC-1..AC-5).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { findTool } from '../../v2/lib/tools/index.mjs'
import { toolAdmissionForPhase } from '../../v2/lib/workflow/machine.mjs'
import { canWritePath } from '../../v2/lib/execution/permissions.mjs'
import { Controller } from '../../v2/lib/controller.mjs'

function makeSampleNotebook(cells) {
  return {
    nbformat: 4,
    nbformat_minor: 5,
    metadata: {
      kernelspec: { display_name: 'Python 3', language: 'python', name: 'python3' },
      language_info: { name: 'python', version: '3.11.0' },
    },
    cells,
  }
}

test('AC-1: Given a notebook with base64 image outputs, When NotebookRead runs, Then it returns indexed cells and strips base64 payloads', async () => {
  const tool = findTool('NotebookRead')
  assert.ok(tool, 'NotebookRead must be registered in v2/lib/tools/index.mjs')

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nehanda-nb-ac1-'))
  try {
    const nbPath = path.join(tmp, 'research.ipynb')
    const fakeBase64 = 'A'.repeat(2048)
    const nb = makeSampleNotebook([
      {
        id: 'cell-md-1',
        cell_type: 'markdown',
        metadata: {},
        source: ['# Experiment 1\n', 'Testing solar clearness index.'],
      },
      {
        id: 'cell-code-1',
        cell_type: 'code',
        execution_count: 3,
        metadata: { tags: ['plot'] },
        source: ['print("hello")\n', 'plot()'],
        outputs: [
          { output_type: 'stream', name: 'stdout', text: ['hello\n'] },
          {
            output_type: 'display_data',
            data: { 'image/png': fakeBase64, 'text/plain': ['<Figure size 640x480>'] },
            metadata: {},
          },
        ],
      },
    ])
    fs.writeFileSync(nbPath, JSON.stringify(nb, null, 2))

    const res = await tool.execute({ path: nbPath })
    assert.equal(res.is_error, false)
    assert.equal(res.cells.length, 2)
    assert.equal(res.cells[0].cell_id, 'cell-md-1')
    assert.equal(res.cells[0].cell_type, 'markdown')
    assert.equal(res.cells[1].index, 1)
    assert.equal(res.cells[1].execution_count, 3)
    const serialized = JSON.stringify(res)
    assert.equal(serialized.includes(fakeBase64), false, 'raw base64 payload must be stripped')
    assert.match(serialized, /image\/png/, 'stripped image mime type must be noted')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('AC-2: Given a valid nbformat 4 notebook, When NotebookEdit performs insert/replace/move/delete, Then nbformat structure and metadata remain valid', async () => {
  const editTool = findTool('NotebookEdit')
  assert.ok(editTool, 'NotebookEdit must be registered in v2/lib/tools/index.mjs')

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nehanda-nb-ac2-'))
  try {
    const nbPath = path.join(tmp, 'edit.ipynb')
    fs.writeFileSync(nbPath, JSON.stringify(makeSampleNotebook([
      { id: 'c0', cell_type: 'code', execution_count: null, metadata: {}, source: ['a = 1'], outputs: [] },
    ]), null, 2))

    const ins = await editTool.execute({
      path: nbPath,
      operation: 'insert',
      index: 1,
      cell_type: 'code',
      cell_id: 'c1',
      new_source: 'b = a + 1',
    })
    assert.equal(ins.is_error, false)

    const rep = await editTool.execute({
      path: nbPath,
      operation: 'replace',
      cell_id: 'c0',
      new_source: 'a = 10',
    })
    assert.equal(rep.is_error, false)

    const mov = await editTool.execute({
      path: nbPath,
      operation: 'move',
      cell_id: 'c1',
      index: 0,
    })
    assert.equal(mov.is_error, false)

    const del = await editTool.execute({
      path: nbPath,
      operation: 'delete',
      cell_id: 'c0',
    })
    assert.equal(del.is_error, false)

    const saved = JSON.parse(fs.readFileSync(nbPath, 'utf8'))
    assert.equal(saved.nbformat, 4)
    assert.equal(saved.cells.length, 1)
    assert.equal(saved.cells[0].id, 'c1')
    assert.equal(saved.cells[0].source.join(''), 'b = a + 1')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('AC-3: Given a persistent session kernel, When NotebookExecute runs sequential code cells and a plot, Then state persists across calls and PNG artifact is saved', async () => {
  const execTool = findTool('NotebookExecute')
  assert.ok(execTool, 'NotebookExecute must be registered in v2/lib/tools/index.mjs')

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nehanda-nb-ac3-'))
  try {
    const nbPath = path.join(tmp, 'stateful.ipynb')
    fs.writeFileSync(nbPath, JSON.stringify(makeSampleNotebook([
      { id: 'c0', cell_type: 'code', execution_count: null, metadata: {}, source: ['x = 41'], outputs: [] },
      {
        id: 'c1',
        cell_type: 'code',
        execution_count: null,
        metadata: {},
        source: [
          'import matplotlib.pyplot as plt\n',
          'print(f"VAL={x + 1}")\n',
          'fig, ax = plt.subplots()\n',
          'ax.plot([1, 2], [3, 4])\n',
          'plt.show()\n',
        ],
        outputs: [],
      },
    ]), null, 2))

    const sessionId = 'test-session-' + Date.now()
    try {
      const r0 = await execTool.execute({ path: nbPath, mode: 'cell', cell_id: 'c0', session_id: sessionId })
      assert.equal(r0.is_error, false)

      const r1 = await execTool.execute({ path: nbPath, mode: 'cell', cell_id: 'c1', session_id: sessionId })
      assert.equal(r1.is_error, false)
      assert.match(r1.stdout, /VAL=42/)
      assert.ok(Array.isArray(r1.artifacts) && r1.artifacts.length >= 1, 'PNG plot artifact path must be returned')
      assert.ok(fs.existsSync(r1.artifacts[0]), 'saved PNG artifact must exist on disk')
    } finally {
      await execTool.execute({ path: nbPath, mode: 'shutdown', session_id: sessionId })
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('AC-4: Given a notebook, When NotebookExecute runs verify_clean, Then valid notebooks pass with sequential counts and broken notebooks report error', async () => {
  const execTool = findTool('NotebookExecute')
  assert.ok(execTool, 'NotebookExecute must be registered in v2/lib/tools/index.mjs')

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nehanda-nb-ac4-'))
  try {
    const goodPath = path.join(tmp, 'good.ipynb')
    fs.writeFileSync(goodPath, JSON.stringify(makeSampleNotebook([
      { id: 'g0', cell_type: 'code', execution_count: null, metadata: {}, source: ['y = 10'], outputs: [] },
      { id: 'g1', cell_type: 'code', execution_count: null, metadata: {}, source: ['print(y * 2)'], outputs: [] },
    ]), null, 2))

    const goodRes = await execTool.execute({ path: goodPath, mode: 'verify_clean' })
    assert.equal(goodRes.is_error, false)
    assert.equal(goodRes.errorCount, 0)
    const savedGood = JSON.parse(fs.readFileSync(goodPath, 'utf8'))
    assert.equal(savedGood.cells[0].execution_count, 1)
    assert.equal(savedGood.cells[1].execution_count, 2)

    const badPath = path.join(tmp, 'bad.ipynb')
    fs.writeFileSync(badPath, JSON.stringify(makeSampleNotebook([
      { id: 'b0', cell_type: 'code', execution_count: null, metadata: {}, source: ['print(undefined_var_xyz)'], outputs: [] },
    ]), null, 2))

    const badRes = await execTool.execute({ path: badPath, mode: 'verify_clean' })
    assert.equal(badRes.is_error, true)
    assert.ok(badRes.errorCount >= 1)
    assert.match(badRes.stderr + (badRes.traceback || ''), /NameError/)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('AC-5: Given v2 workflow, permissions, and docs, Then notebook tools are admitted/contained and v1 deprecation is documented', async () => {
  assert.ok(toolAdmissionForPhase('explore', { notebook: true }).includes('NotebookRead'), 'explore with notebook must admit NotebookRead')
  assert.ok(toolAdmissionForPhase('implement').includes('NotebookEdit'), 'implement must admit NotebookEdit')
  assert.ok(toolAdmissionForPhase('implement').includes('NotebookExecute'), 'implement must admit NotebookExecute')
  assert.ok(toolAdmissionForPhase('create_tests').includes('NotebookEdit'), 'create_tests must admit NotebookEdit')

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nehanda-nb-ac5-'))
  try {
    fs.mkdirSync(path.join(tmp, 'notebooks'), { recursive: true })
    assert.equal(
      canWritePath('implement', path.join(tmp, 'notebooks/research.ipynb'), {
        workspace: tmp,
        approvedPaths: [path.join(tmp, 'notebooks/research.ipynb')],
      }),
      true,
    )
    assert.equal(
      canWritePath('implement', path.join(tmp, 'notebooks/unapproved.ipynb'), {
        workspace: tmp,
        approvedPaths: [path.join(tmp, 'notebooks/research.ipynb')],
      }),
      false,
    )

    const ctrl = new Controller({
      projectRoot: tmp,
      provider: { invoke: async () => ({ content: 'ok', toolCalls: [] }) },
    })
    ctrl.phase = 'implement'
    assert.equal(typeof ctrl.applyEdit, 'function')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }

  const devGuide = fs.readFileSync(path.resolve(import.meta.dirname, '../../docs/DEVELOPER_GUIDE.md'), 'utf8')
  assert.match(devGuide, /v1.*deprecated|deprecated.*v1/i, 'DEVELOPER_GUIDE.md must note that v1 is deprecated')
})
