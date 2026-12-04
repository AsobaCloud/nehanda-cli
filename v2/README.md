# Nehanda v2

Initial Ink CLI design for [issue #35](https://github.com/AsobaCloud/nehanda-cli/issues/35) and its Project #4 workflow. The [Diagnosis acceptance criteria](https://github.com/AsobaCloud/nehanda-cli/issues/63) define the evidence-to-answer handoff.

## Operator experience

The terminal shows the current phase, completed messages, activity, and one input. A normal prompt starts a read-only turn. `/sdlc <task>` opens an explicit confirmation for a governed change. The terminal shows the original task and the evidence required at an approval prompt. Esc cancels the active operation and leaves the run at its last durable phase.

The v2 package owns its entry point, dependencies, runtime, and tests. It uses Ink, React, SQLite, and one OpenAI-compatible model endpoint. Runtime state lives in a separate v2 SQLite database. The project being worked on is selected at launch.

## Harness design decisions

- **One model and one tool loop.** Use the model API directly. Let the model choose which evidence to gather and how to synthesize it. Use explicit controller steps only where there is a distinct input, deliverable, or approval. Every tool has a small input schema and returns the result the environment actually produced, including empty results, truncation, and failures. [Anthropic, Building effective agents](https://www.anthropic.com/research/building-effective-agents)
- **Keep session history and Jev-Mem separate.** In the same SQLite database, keep an append-only run history for what happened and a Jev-Mem index for what can be recalled. Every model call records its phase, exact outgoing messages and arguments, response content before application processing, and provider outcome. Tool results link to their original calls. Credentials stay outside the history. A resumed run reads the durable phase, original task, and evidence it already collected. The controller rebuilds each request from those records. [Anthropic, Scaling Managed Agents with stable interfaces](https://www.anthropic.com/research/managed-agents)
- **Enforce permissions at the tool boundary.** The controller passes each phase only the tools it may use. The executor checks the same policy and canonical paths, including symlink targets, before dispatch. Use a separate task workspace for governed writes and subprocesses. File edits, test executions, and approvals are bound to that workspace and run. Ink only reads view state and sends user input. [OpenAI, Harness engineering](https://openai.com/index/harness-engineering/) · [Anthropic, Building effective agents](https://www.anthropic.com/research/building-effective-agents)
- **Checkpoint completed work and recover at the interruption.** Persist evidence and completed phase outputs before advancing. For a side effect such as issue publication, record the attempt before the call and reconcile the outcome on restart before retrying. A resumed task can continue with the same evidence and the next unfinished step. [Anthropic, Effective harnesses for long-running agents](https://www.anthropic.com/research/effective-harnesses-for-long-running-agents)

## Ownership

| Proposed file | Responsibility |
|---|---|
| `package.json` and `cli.mjs` | Define the v2 package and entry point. Open the database, resolve project and model configuration, and mount Ink. |
| `app.mjs` | Render the controller's phase, activity, transcript, and approval state. Forward input, approval, and cancellation to the controller. |
| `controller.mjs` | Own one active operation per run. Pass each phase its inputs, persist results, and present completed messages in order. |
| `workflow.mjs` | Define the canonical phase sequence, retry edges, transition prerequisites, and tool admission. Use the same admission policy for model tool definitions and execution. |
| `jev.mjs` and `schema.sql` | Implement the Jev-Mem System-1 store. Save source observations with repository, task, path, range, and version. Maintain a full-text index and source-entity links for recall. Store the current task's evidence inventory and approved workflow records in SQLite. |
| `model.mjs` | Send phase-specific messages and native tool definitions to the configured endpoint. Return answer content, tool calls, and the provider outcome separately. Preserve the received answer for inspection. |
| `tools.mjs` | Run workspace reads, scoped writes, the selected test command, and the three safety checkers. Return actual command results and file identities to the controller. |

## Explore and Diagnose

1. Explore receives the original task. The model directs Read, Glob, and Grep. The controller writes successful observations to Jev-Mem before requesting the next model action. A completed Read is identified by path, range, and file version.
2. Diagnose gets a dedicated request containing the original task, the complete current-task evidence inventory with source attribution, and the applicable report instructions. Jev-Mem can supply prior context as labeled recall. Reserve room for the answer before adding optional recall. If the available context cannot hold the task and current evidence, pause with the evidence intact.
3. The model returns either a synthesis or an explicit blocker. Prefer a native structured result on the chosen endpoint, containing a free-form report or the evidence needed to continue. The controller uses the result to route the workflow. The live acceptance check evaluates whether the report actually answers the task. Provider transport success alone satisfies neither condition. [vLLM, Structured Outputs](https://docs.vllm.ai/en/stable/features/structured_outputs/) · [Diagnosis acceptance criteria](https://github.com/AsobaCloud/nehanda-cli/issues/63)
4. The controller records the full synthesis and places it in the terminal transcript. In SDLC, the same report becomes the input to Create Issue. In a read-only turn, the report ends the turn. An explicit blocker, a transport failure, or an incomplete response keeps the original task and evidence available for retry.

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

The first deliverable is the real Ink path from Explore through a visible synthesis. Run it against a real model on several fresh trials and record the model, input, answer, terminal output, and result for each trial. Evaluate whether the answer combines facts from both sources and addresses the task. Check terminal ordering and persisted state independently. Natural source references are valid. Follow with the rest of the governed workflow one boundary at a time. Separate behavioral checks use an on-disk SQLite store and actual test subprocesses for phase and tool enforcement. [Anthropic, Demystifying evals for AI agents](https://www.anthropic.com/research/demystifying-evals-for-ai-agents) · [Anthropic, Effective harnesses for long-running agents](https://www.anthropic.com/research/effective-harnesses-for-long-running-agents)
