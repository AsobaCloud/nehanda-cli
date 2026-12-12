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
  startFakeProvider,
  v2Events,
} from './issue66-harness.mjs'
import { createOpenAICompatProvider } from '../../v2/lib/providers/openai.mjs'

// SVG clause: none — harness self-check (§2.7), guards every later group.
// Doc: .issues/66/test-plan.md §2.7. Code: lib/store.mjs:openStore:130;
// v2/lib/controller.mjs:createController:1219 / Controller.beginTask:334-347
// / Controller.record:815-818 ('v2_'+type); lib/tools.mjs:executeBuiltinTool:168
// (Read branch); v2/lib/providers/openai.mjs:createOpenAICompatProvider:1-58;
// bin/nehanda-ui.mjs:1164-1181 (explore-tools wiring replicated verbatim).
test(
  'Given a hermetic workspace When makeWorkspace makeController and the fake provider endpoint run Then a real Read returns file content and records a v2_task row',
  async (t) => {
    const ws = makeWorkspace()
    const providerServer = await startFakeProvider([
      { content: 'smoke completion' },
    ])
    let controller
    try {
      openHermeticStore(ws)
      const fixtureRel = 'fixture-smoke.txt'
      const fixtureBytes = 'issue66 harness fixture bytes\nsecond line\n'
      fs.writeFileSync(path.join(ws.dir, fixtureRel), fixtureBytes)

      controller = makeController({
        ws,
        provider: createOpenAICompatProvider({
          baseUrl: providerServer.baseUrl,
          apiKey: 'test',
          model: 'issue66-fake',
        }),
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
      assert.equal(result.is_error, false, 'Read must succeed in explore phase')
      assert.ok(
        String(result.content).includes(fixtureBytes),
        'Read content must contain the exact fixture bytes written by the test',
      )

      // [DB] exactly one v2_task row, recorded by Controller.record.
      const taskRows = v2Events(ws.db, ws.conversationId, 'task')
      assert.equal(taskRows.length, 1, 'beginTask must record exactly one v2_task row')
      assert.equal(taskRows[0].task, 'issue66 harness smoke task')

      // [WIRE] one captured /chat/completions request at the fake endpoint,
      // produced by the REAL provider calling invoke() over real HTTP.
      const resp = await controller.provider.invoke({
        messages: [{ role: 'user', content: 'smoke ping' }],
        tools,
      })
      assert.equal(resp.content, 'smoke completion')
      assert.equal(providerServer.requests.length, 1)
      assert.equal(providerServer.requests[0].model, 'issue66-fake')
      assert.ok(
        providerServer.requests[0].messages.some((m) => m.content === 'smoke ping'),
        'wire log must carry the exact request the test sent through the real provider',
      )
    } finally {
      await providerServer.close()
      ws.cleanup()
    }
  },
)
