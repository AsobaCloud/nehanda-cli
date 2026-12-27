import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { validateBatchSpec, parseBatchYaml, extractYamlFrontmatter } from '../../v2/lib/batch/spec.mjs'
import { Controller } from '../../v2/lib/controller.mjs'

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nehanda-issue77-cov-'))
}

test('spec parser handles comments, single quotes, null, numbers, and nested pin object', () => {
  const cwd = makeTempDir()
  const raw = [
    '# Leading comment',
    'version: 1',
    "title: 'Single quoted # not a comment'",
    'mode: standalone',
    'issue: null',
    'pin:',
    '  provider: openrouter',
    '  model: "openai/gpt-4o"',
    'allowed_paths:',
    '  - "lib/**"',
    'tasks:',
    '  - id: T-001',
    '    action: "Run check"',
    '    tools:',
    '      - Read',
    '      - Bash',
    '    pass_cmd: "true"',
    '    negative_control_cmd: "true"',
    '    depends_on: []',
    '    gate: false',
  ].join('\n')

  const spec = validateBatchSpec(raw, { cwd })
  assert.equal(spec.title, 'Single quoted # not a comment')
  assert.equal(spec.pin.provider, 'openrouter')
  assert.equal(spec.tasks[0].negative_control_cmd, 'true')
  assert.deepEqual(spec.tasks[0].tools, ['Read', 'Bash'])
})

test('spec validator rejects malformed frontmatter, invalid mode, bad tool, unknown dep, and duplicate task id', () => {
  const cwd = makeTempDir()
  assert.throws(() => extractYamlFrontmatter('no frontmatter'), /frontmatter/)
  assert.throws(() => extractYamlFrontmatter('---\nversion: 1\n'), /closing ---/)
  assert.throws(() => parseBatchYaml('badline'), /Invalid YAML/)

  assert.throws(() => validateBatchSpec({ version: 2 }, { cwd }), /version must be 1/)
  assert.throws(() => validateBatchSpec({ version: 1, title: '', mode: 'standalone', allowed_paths: ['a'], tasks: [] }, { cwd }), /title/)
  assert.throws(() => validateBatchSpec({ version: 1, title: 'x', mode: 'bad', allowed_paths: ['a'], tasks: [] }, { cwd }), /mode/)
  assert.throws(() => validateBatchSpec({ version: 1, title: 'x', mode: 'standalone', allowed_paths: ['/abs'], tasks: [] }, { cwd }), /relative/)
  assert.throws(() => validateBatchSpec({
    version: 1,
    title: 'x',
    mode: 'standalone',
    allowed_paths: ['lib/**'],
    tasks: [
      { id: 'T-1', action: 'a', tools: ['BadTool'], pass_cmd: 'true' },
    ],
  }, { cwd }), /unsupported tool/)
  assert.throws(() => validateBatchSpec({
    version: 1,
    title: 'x',
    mode: 'standalone',
    allowed_paths: ['lib/**'],
    tasks: [
      { id: 'T-1', action: 'a', tools: ['Read'], pass_cmd: 'true', depends_on: ['MISSING'] },
    ],
  }, { cwd }), /unknown task/)
  assert.throws(() => validateBatchSpec({
    version: 1,
    title: 'x',
    mode: 'standalone',
    allowed_paths: ['lib/**'],
    tasks: [
      { id: 'T-1', action: 'a', tools: ['Read'], pass_cmd: 'true' },
      { id: 'T-1', action: 'b', tools: ['Read'], pass_cmd: 'true' },
    ],
  }, { cwd }), /Duplicate task id/)
})

test('blocked batch task saves error log to /tmp and appends *-fix task', async () => {
  const cwd = makeTempDir()
  const dbPath = path.join(cwd, 'blocked.db')
  const controller = new Controller({
    provider: { name: 'fake', model: 'fake', async complete() { return { content: 'attempted', toolCalls: [] } } },
    cwd,
    dbPath,
  })
  const campaign = controller.startBatchCampaign({
    version: 1,
    title: 'Failing task',
    mode: 'standalone',
    allowed_paths: ['lib/**'],
    tasks: [
      { id: 'T-001', action: 'Fail check', tools: ['Read'], pass_cmd: 'exit 1' },
    ],
  }, { external: true })

  const step = await controller.runBatchStep(campaign.id)
  assert.equal(step.status, 'blocked')
  assert.ok(fs.existsSync(step.errorPath))
  const fixRow = controller.db.prepare("SELECT id, status FROM batch_tasks WHERE campaign_id = ? AND id = 'T-001-fix'").get(campaign.id)
  assert.equal(fixRow.status, 'todo')
})
