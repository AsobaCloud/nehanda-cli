# Task
Get the failing test suite `tests/unit/issue66-e2e-duration-feature_behavioral.mjs` to pass by fixing root causes in production code only.

## Hard Constraints
1. **Do NOT modify any file under `tests/`.** Tests and acceptance criteria are immutable.
2. **Do NOT weaken requirements or add fallbacks.** No regex/deterministic fallbacks behind System-1 (`laya`), no silent catches, no hardcoded defaults masking errors. If `laya` fails/degrades, surface a hard error (`LayaUnavailableError`).
3. **Stay strictly within existing architecture.** Reuse existing modules and conventions in `v2/lib/` and `docs/MAP.md`. Do not refactor unrelated code.

## Iteration Loop (repeat until green)
For each failure:
1. **Reproduce & isolate:** Run:
   `LAYA_TIMEOUT_MS=15000 NEHANDA_BASE_URL=https://nehanda-vllm-oc7spnp7y.gobrev.dev/v1 node --test --test-concurrency=1 tests/unit/issue66-e2e-duration-feature_behavioral.mjs`
2. **Ground before editing:**
   - Read the exact local files implicated by the stack trace and `docs/MAP.md`.
   - If the bug involves an external library, API, vLLM parameter, or Node behavior you are not 100% certain of, **consult official documentation or web search first** rather than guessing.
3. **State the root cause in 1–2 lines:** Record what broke, which invariant/AC it violates, and the minimal production change needed.
4. **Apply the minimal fix** to production code only.
5. **Re-run the test** and inspect stdout/stderr (do not assume a fix worked).

## Stop Conditions
- **Success:** Test exits `0` with `pass 1, fail 0`. Output the final diff summary (`git diff --stat`) and the exact root cause fixed at each step.
- **Hard Stop (escalate instead of looping):** If the same failure repeats **3 times** with no new information, or if fixing it would require editing `tests/`, changing an AC, or adding a fallback—stop immediately and report the exact blocker and evidence.