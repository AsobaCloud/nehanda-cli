# Issue #0077: feat(v2): add /batch mode with strict YAML/MD plan spec and confirmed-plan discovery

Status: create_tests (RED pending)
Created: 2026-12-27T06:49:00-06:00
GitHub Issue: https://github.com/AsobaCloud/nehanda-cli/issues/77
Project: Project #4 (Ona Roadmap)

## Observed vs. Expected Behavior

- **Observed:** Nehanda v2 (`v2/lib/controller.mjs`, `v2/schema.sql`, `bin/nehanda-ui.mjs`, `lib/slashCommands.mjs`) only supports interactive single-pass execution of `implement` and has no `/batch` command, no strict YAML/MD batch spec validator, no confirmed-plan picker across `ona-v2-session.db`, and no Pre-Turn Guard / Post-Turn Deterministic Verifier loop for 1-Task-ID-per-turn execution.
- **Expected:** Nehanda v2 supports `/batch` (interactive menu when no file is passed; strict schema validation when `/batch <file.yml|file.md>` is passed), discovers confirmed plans in the active or prior `project_dir` conversations, enforces Pre-Turn Guard + 1-Task-ID-per-turn + Post-Turn Deterministic Verifier with `/tmp/<campaign>/<ID>-*` proof artifacts, pauses on `⛔GATE` / `✖ BLOCKED`, and converges `governed` campaigns into `verify → safety → confirm_fix → done`.

## Behavioral Specification (Given–When–Then)

1. **GWT-1 (`/batch` slash registration):** Given `TUI_SLASH_COMMANDS`, when inspected, then `/batch` is registered for v2 TUI command dispatch and `/help`.
2. **GWT-2 (Batch SQLite schema):** Given `v2/schema.sql`, when initialized, then `batch_campaigns` and `batch_tasks` tables exist with campaign mode, pinned provider/model, status, dependencies, gate, and proof/error paths.
3. **GWT-3 (Strict external spec validation):**
   - Given a valid `version: 1` YAML or Markdown-frontmatter spec, when `validateBatchSpec` runs, then it returns a normalized campaign spec.
   - Given an invalid spec (missing `pass_cmd`, `governed` without `issue`, `allowed_paths` escaping `cwd`, cyclic `depends_on`, or unknown tool), when `validateBatchSpec` runs, then it throws a descriptive validation error and performs zero DB writes.
4. **GWT-4 (Confirmed-plan discovery & mid-SDLC hop):**
   - Given an active conversation in `planning` or `implement` with `plan` + `plan_approval` (`approved: true`), when `findConfirmedPlans` runs, then it surfaces that plan.
   - Given another uncompleted conversation in `ona-v2-session.db` for the same `project_dir` with `plan_approval`, when `findConfirmedPlans` runs in `idle`, then it returns that confirmed plan.
   - Given an active conversation in `explore` or `create_tests` without `plan_approval`, when starting batch from the active conversation is attempted, then it rejects with the unmet prerequisite.
5. **GWT-5 (Deterministic batch loop):**
   - Given a campaign with `T-001` (`gate: false`) and `T-002` (`depends_on: ['T-001']`, `gate: true`), when `T-001` runs and `pass_cmd` + proof succeed, then `T-001` becomes `done` and `T-002` halts at `gate` awaiting operator approval.
   - Given a task whose `pass_cmd` or `negative_control_cmd` fails, when the Post-Turn Verifier runs, then `T-001` becomes `blocked`, the campaign halts, the error is saved under `/tmp`, and `T-001-fix` is appended.
   - Given a `governed` campaign where all tasks complete `done`, when the campaign finishes, then the controller advances to `verify` (preserving `verify → safety → confirm_fix → done`).

## Acceptance Criteria

- [ ] AC-01: Genuine RED captured in `tests/unit/issue77-batch-mode_behavioral.mjs`.
- [ ] AC-02: Plan Triad approved by operator before production edits.
- [ ] AC-03: All GWT-1..GWT-5 behavioral tests pass GREEN against unchanged tests.
- [ ] AC-04: All 3 safety checkers pass + changed-production branch coverage >= 70%.
