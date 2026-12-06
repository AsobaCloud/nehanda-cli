# Issue #66-B — Work phases stall on a prose (no-tool-call) model response

**Status:** Diagnosed. RED test pending. Governed sub-issue of #66 (E2E SDLC run is a primary #66 acceptance target).
**GitHub Issue:** AsobaCloud/nehanda-cli#66, Project #4.

## Observed Behavior
- Live E2E run (conv `nehanda-1796458153439`) advanced explore→diagnose→create_issue, then stalled.
- In `create_issue` the configured model returned a **grounded issue mapping in prose** (title, observed, expected, evidence, blocker — all derived from the diagnosis, no fabrication) but **no structured tool call** (`tool_calls: null`).
- `v2/lib/loop.mjs:38-48`: when a response has no tool calls and `requireObservation` is not set (work phases), the loop `return { response, observations }` immediately — there is no corrective re-prompt.
- `v2/lib/controller.mjs` `runWorkPhase` then hits `if (!stop)` → `onMessage(prose)` → `return false`; `continueWorkflow` returns and the phase never advances.

## Expected Behavior
- A work phase that receives a no-tool-call response and has not satisfied its phase goal must **re-prompt the model to emit the required tool** (bounded retries), mirroring explore's `requireObservation` corrective loop, before returning false.
- The model's prose already contains the required fields; a single corrective turn should let it emit `UseIssue`/`DraftIssue`/`RunTests`/`SubmitPlan`/`FinishImplementation` and advance.

## Evidence
- Live: `v2_model_response` id 364/366 `tool_calls: null`, content = grounded issue mapping + "I will proceed to generate the tool call".
- Code: `v2/lib/loop.mjs:38-48`, `v2/lib/controller.mjs` `runWorkPhase` `if (!stop) return false`.

## Acceptance
- Given a work phase and a model that first returns prose with no tool call, when the phase runs, then the harness re-prompts and the model's subsequent tool call advances the phase (no stall).
- Original regression preserved; genuine assertion RED before the fix.

## Live provider follow-up (2026-12-05)

- A normal live run used `UseIssue` on its first reply and persisted `create_tests`.
- With the initial prose reply injected locally, the live vLLM endpoint rejected the retry with HTTP 400. `runWorkPhase` in `v2/lib/controller.mjs` supplied `{ type: 'required' }`, which `createOpenAICompatProvider` in `v2/lib/providers/openai.mjs` sent unchanged.
- A controlled probe sent the string `"required"` with the same tool choices. The provider returned `UseIssue`, the local GitHub fixture verified it, and the controller persisted `create_tests`.
- Given the Create Issue retry directive and both issue tools, when the provider sends a request, then the HTTP body must contain `tool_choice: "required"` and preserve both tool definitions.
