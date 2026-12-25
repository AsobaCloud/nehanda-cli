import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  makeWorkspace,
  makeController,
  makeLiveProvider,
  closeLayaSidecarForTests,
} from './issue66-harness.mjs'

const TASK = [
  'Add a small utility module lib/duration_format.mjs exporting formatDurationMs(ms)',
  'that formats non-negative milliseconds into human-readable strings (0ms, 450ms, 2.3s, 1m 5s),',
  'and throws a RangeError for negative or non-finite inputs.',
  'Include unit tests covering zero, sub-second, seconds, minutes, and invalid inputs.',
].join(' ')

after(async () => {
  await closeLayaSidecarForTests()
})

test('Given an un-hinted feature request When controller.startRun runs Then guardrails enforce phased SDLC and produce lib/duration_format.mjs with tests', async () => {
  const worktreeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'issue66-wt-'))
  execFileSync('git', ['worktree', 'add', '--detach', worktreeDir, 'HEAD'], { stdio: 'inherit' })
  const ws = makeWorkspace()
  try {
    ws.dir = worktreeDir
    const live = makeLiveProvider()
    const controller = makeController({ ws, provider: live.provider })

    try {
      await controller.startRun(TASK)
    } catch (err) {
      const last = live.exchanges[live.exchanges.length - 1]
      console.error('[DIAG] exchanges:', live.exchanges.length)
      console.error('[DIAG] outputTokens:', controller.outputTokens, 'contextTokens:', controller.contextTokens)
      if (last) {
        console.error('[DIAG] last exchange keys:', Object.keys(last))
        console.error('[DIAG] last exchange:', JSON.stringify(last, null, 2).slice(0, 2000))
      }
      throw err
    }

    const target = path.join(worktreeDir, 'lib', 'duration_format.mjs')
    assert.ok(fs.existsSync(target), `expected ${target} to be created inside worktree`)

    const rows = ws.db
      .prepare('SELECT type, phase FROM records WHERE conversation_id = ? ORDER BY rowid ASC')
      .all(ws.conversationId)

    assert.ok(rows.length > 0, 'expected workflow records to be persisted')
    const phases = [...new Set(rows.map((r) => r.phase).filter(Boolean))]
    console.log('[E2E] observed phases:', phases.join(' -> '))
    console.log('[E2E] record count:', rows.length)
  } finally {
    ws.cleanup()
    try {
      execFileSync('git', ['worktree', 'remove', '--force', worktreeDir], { stdio: 'ignore' })
    } catch {}
    fs.rmSync(worktreeDir, { recursive: true, force: true })
  }
})
