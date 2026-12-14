// Issue #66 — Group 1 harness (behavioral, smoke-test file).
//
// Dual citations: doc = .issues/66/requirements.md (SVG-derived clauses) +
// .issues/66/test-plan.md §2/§7; code = production owners cited inline.
// This file owns NO requirement rows. Its single test is the §2.7 harness
// smoke test. Helpers live in ./issue66-harness.mjs (test-plan §7 D-b:
// Node's runner executes imported *_behavioral.mjs files as test files, so
// helpers must not live in this file). G2–G5 import from the helper.
//
// Constraints honored: no source-text assertions, no SQLite lifecycle
// seeding (identity-row bootstrap only, mirroring production registration),
// no setLayaPredictOverride / layaOpts.predict, no pty.fork() drivers.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import {
  makeWorkspace,
  openHermeticStore,
  makeExploreTools,
  makeController,
  makeLiveProvider,
  v2Events,
} from './issue66-harness.mjs'

// SVG clause: none — harness self-check (§2.7), guards every later group.
// Doc: .issues/66/test-plan.md §2.7. Code: lib/store.mjs:openStore:130;
// v2/lib/controller.mjs:createController:1219 / Controller.beginTask:334-347
// / Controller.record:815-818 ('v2_'+type); lib/tools.mjs:executeBuiltinTool:168
// (Read branch); v2/lib/providers/openai.mjs:createOpenAICompatProvider:1-58;
// bin/nehanda-ui.mjs:1164-1181 (explore-tools wiring replicated verbatim).
test(
  'Given a hermetic workspace When makeWorkspace makeController and the live provider run Then a real Read returns file content and records a v2_task row',
  async (t) => {
    const ws = makeWorkspace()
    const live = makeLiveProvider()
    let controller
    try {
      openHermeticStore(ws)
      const fixtureRel = 'fixture-smoke.txt'
      const fixtureBytes = 'issue66 harness fixture bytes\nsecond line\n'
      fs.writeFileSync(path.join(ws.dir, fixtureRel), fixtureBytes)

      controller = makeController({
        ws,
        provider: live.provider,
        instructions: 'Issue66 harness smoke instructions.',
      })

      // Real lifecycle entrypoint: records v2_task, then flips idle->explore
      // so the phase gate in executeBuiltinTool admits Read afterward.
      await controller.beginTask('issue66 harness smoke task')

      const tools = makeExploreTools(ws, {
        onToolStart: controller.onToolStart,
        onToolResult: controller.onToolResult,
      })
      const readTool = tools.find((tool) => tool.name === 'Read')
      assert.ok(readTool, 'makeExploreTools must expose a Read tool')

      const result = await readTool.execute({ file_path: fixtureRel })

      // [FS] fixture read content equals written bytes (real builtin Read).
      // Production toolRead numbers lines (`1\t<line>` at tools:336-364), so
      // the written bytes appear line-prefixed, never raw — assert the
      // numbered form for each written line (H-3 follow-up, Prompt 10).
      assert.equal(result.is_error, false, 'Read must succeed in explore phase')
      const numberedFixture = fixtureBytes.replace(/\n$/, '').split('\n')
        .map((line, i) => `${i + 1}\t${line}`).join('\n')
      assert.ok(
        String(result.content).includes(numberedFixture),
        'Read content must contain the exact fixture bytes written by the test',
      )

      // [DB] exactly one v2_task row, recorded by Controller.record.
      const taskRows = v2Events(ws.db, ws.conversationId, 'task')
      assert.equal(taskRows.length, 1, 'beginTask must record exactly one v2_task row')
      assert.equal(taskRows[0].task, 'issue66 harness smoke task')

      // [WIRE] one live /chat/completions exchange captured via the
      // production provider observer (onExchange model_request), proving
      // the REAL provider called the real configured endpoint over HTTP.
      const resp = await controller.provider.invoke({
        messages: [{ role: 'user', content: 'smoke ping: reply with the single word READY and nothing else' }],
        tools,
      })
      assert.equal(resp.error, null, 'live provider invoke must not error')
      assert.ok(typeof resp.content === 'string' && resp.content.length > 0,
        'live model must return a non-empty completion (got: ' + String(resp.content) + ')')
      const reqs = live.exchanges.filter((e) => e.type === 'model_request')
      assert.equal(reqs.length, 1)
      assert.equal(reqs[0].body.model, live.modelConfig.custom_model_name || live.modelConfig.model_id)
      assert.ok(
        reqs[0].body.messages.some((m) => m.content === 'smoke ping: reply with the single word READY and nothing else'),
        'wire log must carry the exact request the test sent through the real provider',
      )
    } finally {
      ws.cleanup()
    }
  },
)
