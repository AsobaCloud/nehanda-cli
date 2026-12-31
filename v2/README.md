# Nehanda v2

The Ink workflow is tracked by [issue #66](https://github.com/AsobaCloud/nehanda-cli/issues/66) in Project #4. The [Diagnosis acceptance criteria](https://github.com/AsobaCloud/nehanda-cli/issues/63) define the evidence-to-answer handoff.

## Operator experience

Launch `node /path/to/nehanda-cli/v2/bin/cli.mjs` from the target workspace, or run `NEHANDA_V2=1 nehanda` when the checkout's Nehanda TUI is installed. The v2 entry uses the configured Nehanda agent. Submitting a task starts Explore with read-only tools. The terminal shows the current phase, completed messages, activity, and operator questions. Esc cancels the current operation and leaves the run recoverable.

The production Ink adapter is `bin/nehanda-ui.mjs`. V2 uses `~/.config/nehanda/ona-v2-session.db`. Run `/resume [session-id]` or `/retry` to continue from durable state, or `/batch [file.yml|file.md]` to run an approved SDLC plan or strict batch spec one Task ID per turn. At Confirm Fix, review the original regression command, the three checker results, and branch coverage. After confirming, use `/commit` to review and separately authorize a scoped commit, or `/done` to acknowledge reset.

## Harness design decisions

- **One model and one tool loop.** Use the model API directly. Let the model choose which evidence to gather and how to synthesize it. Use explicit controller steps only where there is a distinct input, deliverable, or approval. Every tool has a small input schema and returns the result the environment actually produced, including empty results, truncation, and failures. [Anthropic, Building effective agents](https://www.anthropic.com/research/building-effective-agents)
- **Keep session history and Jev-Mem separate.** In the same SQLite database, keep an append-only run history for what happened and a Jev-Mem index for what can be recalled. Every model call records its phase, exact outgoing messages and arguments, response content before application processing, and provider outcome. Tool results link to their original calls. Credentials stay outside the history. A resumed run reads the durable phase, original task, and evidence it already collected. The controller rebuilds each request from those records. [Anthropic, Scaling Managed Agents with stable interfaces](https://www.anthropic.com/research/managed-agents)
- **Enforce permissions at the tool boundary.** The controller passes each phase only the tools it may use. The executor checks the same policy and canonical paths, including symlink targets, before dispatch. Use a separate task workspace for governed writes and subprocesses. File edits, test executions, and approvals are bound to that workspace and run. Ink only reads view state and sends user input. [OpenAI, Harness engineering](https://openai.com/index/harness-engineering/) · [Anthropic, Building effective agents](https://www.anthropic.com/research/building-effective-agents)
- **Checkpoint completed work and recover at the interruption.** Persist evidence and completed phase outputs before advancing. For a side effect such as issue publication, record the attempt before the call and reconcile the outcome on restart before retrying. A resumed task can continue with the same evidence and the next unfinished step. [Anthropic, Effective harnesses for long-running agents](https://www.anthropic.com/research/effective-harnesses-for-long-running-agents)

## Ownership

| File | Responsibility |
|---|---|
| `v2/bin/cli.mjs` and `bin/nehanda-ui.mjs` | Select v2, mount the existing Ink interface, and forward input, approval, and cancellation. |
| `v2/lib/controller.mjs` | Restore the task and phase, execute the phase handlers, run `/batch` campaigns, and present completed results and decisions. |
| `v2/lib/batch/spec.mjs` | Parse and strictly validate `version: 1` YAML / Markdown-frontmatter batch specs (`governed` or `standalone`, workspace-canonical `allowed_paths`, acyclic `depends_on`). |
| `v2/lib/workflow/machine.mjs` and `v2/lib/execution/permissions.mjs` | Define phase and retry edges, tool admission, and authorized write paths. |
| `v2/lib/memory/jev.mjs` and SQLite | Use the shared Jev-Mem/Laya store for durable source observations and recall. Execution, phase, and approval records are stored separately from retrieval. |
| `v2/lib/providers/openai.mjs` | Send phase messages and native tools to the configured endpoint. Record request bodies without headers, provider responses, reasoning, and completion separately. |
| `v2/lib/execution/verification.mjs`, `lib/safety-gate.mjs`, and `lib/branch-coverage-collector.mjs` | Execute the original regression and three checkers and associate real LCOV results with current qualifying executions. |

## Explore and Diagnose

1. Explore receives the original task. The model directs Read, Glob, and Grep. The controller writes successful observations to Jev-Mem before requesting the next model action. A completed Read is identified by path, range, and file version.
2. Diagnose gets a dedicated request containing the original task, the complete current-task evidence inventory with source attribution, and the applicable report instructions. Jev-Mem can supply prior context as labeled recall. Reserve room for the answer before adding optional recall. If the available context cannot hold the task and current evidence, pause with the evidence intact.
3. The model writes the synthesis using attributable evidence. The provider returns the answer and completion outcome separately. The live acceptance check evaluates whether the answer substantively addresses the task. [Diagnosis acceptance criteria](https://github.com/AsobaCloud/nehanda-cli/issues/63)
4. Ink displays the completed answer before Create Issue. The issue phase receives the original task and the same report. It can bind a verified issue or ask the operator to publish a substantiated draft. If the task supports no engineering change, it reports that blocker. A transport failure or incomplete response retains the original task and evidence for retry.

Jev-Mem is responsible for remembering and retrieving evidence. The model is responsible for interpreting it and writing the diagnosis. The controller is responsible for advancing the workflow.

## Governed change

| Phase | Required result before moving on |
|---|---|
| Explore | Completed exploration with its evidence inventory |
| Diagnose | A model-generated synthesis presented to the operator |
| Create Issue | Existing issue identity verified, or an authorized issue created, with a tracked local record |
| Create Tests | An actual behavioral assertion fails for a criterion of that issue |
| Planning | Issue-bound plan, affected paths, Given–When–Then coverage, and explicit operator approval |
| Implement | Changes within the approved scope, leaving test edits to Create Tests |
| Verify | The original regression passes against the current source |
| Safety | Current JS, Shell, and Python checker runs pass, with at least 70% changed-production branch coverage |
| Confirm Fix | Operator reviews current evidence and explicitly confirms the fix |
| Done | Commit authorization is recorded before a commit. Reset returns the active run to idle and retains durable Jev-Mem observations. |

## Behavioral acceptance

- Given a clean launch, when the operator submits a read-only task, then the terminal shows evidence-backed model output and completes the turn.
- Given two source files containing distinct facts, when Explore reads both and Diagnose runs, then the real model uses both facts in its synthesis and the terminal displays that synthesis before SDLC proceeds to Create Issue.
- Given an interrupted run, when the operator resumes it, then the stored phase and original task are restored and previously gathered evidence is available.
- Given missing RED evidence, unrelated test evidence, or a declined plan, when a production write is attempted, then the project remains unchanged and the terminal names the unmet prerequisite.
- Given an approved implementation, when the original regression and safety checks complete, then the terminal presents their results and waits for final confirmation.

Launch the production Ink UI with the configured Nehanda model for live acceptance. Record the actual request, source observations, model answer, terminal output, and phase outcome. Evaluate the substantive synthesis and its natural source references. Continue a supported engineering task through the original RED and GREEN, current safety and coverage, and actual operator approval. The unchanged workflow prerequisite regression is `v2/tests/issue66-workflow-prerequisites.behavioral.mjs`. SQLite, tool, renderer, and subprocess checks support debugging and regression control. Live acceptance is separate. [Anthropic, Demystifying evals for AI agents](https://www.anthropic.com/research/demystifying-evals-for-ai-agents)
