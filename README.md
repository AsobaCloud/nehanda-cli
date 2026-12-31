# Nehanda Command-Line Interface (`nehanda-cli`)

An agentic terminal REPL and single-process engine built for energy systems research and governed software development. `nehanda-cli` connects to local and cloud models (Ollama, LM Studio, OpenRouter, Anthropic Claude, ZhipuAI, OpenAI-compatible APIs), normalizes multi-OEM energy telemetry through the ODSE protocol, and enforces a deterministic, verifiable SDLC across the entire research-to-production lifecycle.

Every turn, tool call, phase transition, and safety check is persisted in a local, queryable SQLite database you own.

![Nehanda CLI](docs/tifo.svg)

> 📖 **Full Documentation & Architectural Reference**: For exhaustive guides on Jev-Mem, Laya System-1, ODSE energy normalization, MCP servers, sandboxing, and schema contracts, visit the official documentation portal:
> 👉 **[https://code.asoba.co/nehanda-cli](https://code.asoba.co/nehanda-cli)**

---

## What's New in v2.0.0

Nehanda v2 (`nehanda`) replaces the legacy v1 loop with a single-process, checkpoint-recoverable SDLC harness (`v2/lib/controller.mjs`) backed by `ona-v2-session.db`:

* **Nehanda v2 Terminal Lifecycle (`#66`)**: Dedicated `v2/bin/cli.mjs` entrypoint, `Controller` + `runAgentLoop`, dual-gate sufficiency and grounding judges (deterministic floor + System-1), deterministic `fitDiagnoseEvidence` excerption, and durable `/resume`, `/retry`, `/commit`, `/done` recovery. The System-1 sufficiency judge evaluates the explore agent's distilled, factual-conclusion synthesis rather than the raw observation dump, so the verdict reflects the findings the agent actually established.
* **Configurable System-1 Engine (`#75`)**: Switch at runtime between the bundled Laya sidecar and a local KEV 0.8B server via `/config system1 <laya|kev-0.8b>`, with live `POST /v1/systemone` probe-before-persist, `AbortSignal.timeout` enforcement, and a one-shot `coldTimeoutMs` prefill budget.
* **Native v2 Jupyter Notebook Tooling (`#72`)**: Zero-daemon `NotebookRead`, `NotebookEdit`, and `NotebookExecute` tools (`v2/lib/notebook.mjs`) with persistent per-session kernels and clean top-to-bottom `verify_clean` reproducibility checks.
* **Persistent vLLM SSH Tunnel (`#70`)**: Managed `nehanda-vllm-tunnel` service (macOS `launchd` / Linux `systemd`) with local port fallback (`8000..8010`) and atomic `agents.json` endpoint publishing.
* **OS-Primitives Sandboxing (`#39`)**: Zero-container command isolation via macOS Seatbelt (`sandbox-exec`) and Linux Bubblewrap (`bwrap`) with an optional unix-socket allowlist proxy.
* **Explore Convergence & KEV Tuning *(in flight, `#76`)***: 20,000-char single-window judge state budgeting (`JUDGE_STATE_BUDGET`), negative-search retention, 2-turn stagnation synthesis, fail-loud `LayaUnavailableError` on degraded verdicts, `SCHEMA_VERSION = 5` (`records` table), and domain fine-tuning of KEV 0.8B for explore→diagnose convergence.

---

## First 5 Minutes: Quickstart

### Prerequisites

* **Node.js**: `v22.0.0` or higher
* **Python**: `3.10` or higher (powers the Laya System-1 control plane)
* **SQLite**: Local SQLite runtime support

---

### 1. Download & Installation

Choose your preferred installation method:

**Global npm install (Recommended):**

```bash
npm install -g @asobacloud/nehanda
```
During installation, `npm` automatically provisions a dedicated Python virtual environment and downloads the [Laya](https://huggingface.co/convaiinnovations/laya) checkpoint (~808 MB) once — subsequent startups are instant.

**Single-line curl installer:**

```bash
curl -fsSL https://asoba.co/releases/install.sh | sh
```
The installer downloads `nehanda-cli-latest.tar.gz` and automatically validates its SHA-256 digest against `SHA256SUMS` before unpacking into `~/.nehanda`. Prebuilt distribution artifacts (`.tar.gz`, `.bin`, `.dmg`) and cryptographic checksums are hosted at:
👉 [https://asoba.co/releases/SHA256SUMS](https://asoba.co/releases/SHA256SUMS)

**From source:**

```bash
git clone https://github.com/AsobaCloud/nehanda-cli.git
cd nehanda-cli
npm install
```

**Launch the REPL:**

```bash
nehanda
# or use the bundled aliases: ona, ona-code
```

---

### 2. BYOK (Bring Your Own Key) & Provider Setup

Nehanda is fully model-agnostic. Bring your own keys for cloud providers or connect directly to local inference backends. Run the interactive `/model` wizard:

```
❯ /model

◆  Which provider?
│  ● OpenRouter
└
◆  API key
│  sk-or-v1-… (input masked)
└
◆  API host
│  https://openrouter.ai/api/v1
└
  Fetching models from provider…
◆  Model
│  ● openai/gpt-4o
└
  ✓ Provider / host / model saved — session active
```

**Quick configuration shortcuts:**
* `/key openrouter sk-or-v1-...` — save provider API key and immediately discover models.
* `/key zhipu sk-zai-...` — configure ZhipuAI (GLM) backend.
* `/config` — view current provider, active model, endpoint, masked key status, and the active System-1 engine with its KEV endpoint and timeouts.
* `/config system1 <laya|kev-0.8b>` — switch the System-1 engine between the bundled Laya sidecar and a local KEV 0.8B server (`/config system1 kevUrl <URL>`, `timeoutMs <ms>`, `coldTimeoutMs <ms>` adjust the KEV endpoint and timeouts) — see [System-1 Engine](#system-1-engine-laya-default-or-kev-08b-optional).
* Local models (Ollama, LM Studio): select local provider in `/model`, accept default host (`http://localhost:11434`), and select from your downloaded models.

---

### 3. Work the SDLC in 5 Minutes

Nehanda enforces an **11-phase governed development lifecycle** that ensures every code change is backed by an issue, proven with behavioral tests, and validated through safety checkers before commit:

$$\text{idle} \rightarrow \text{explore} \rightarrow \text{diagnose} \rightarrow \text{create\_issue} \rightarrow \text{create\_tests} \rightarrow \text{planning} \rightarrow \text{implement} \rightarrow \text{verify} \rightarrow \text{safety} \rightarrow \text{confirm\_fix} \rightarrow \text{done}$$

Here is how you complete a full governed cycle in 5 minutes:

1. **Start with a task (`idle → explore`)**:
   Type your requirement or bug description:
   ```text
   ❯ Fix: energy-huawei tool fails when inverter state is missing run_state
   ```
   Nehanda initiates graph-first retrieval, reads target code with duplicate caching, and inspects repository architecture.

2. **Diagnose with evidence (`diagnose`)**:
   Nehanda evaluates observed vs. expected behavior with dual citations (code symbol + doc contract), identifying the root cause without speculative guesses.

3. **Track local issue (`create_issue`)**:
   Nehanda creates a structured local issue artifact in `.issues/` capturing the diagnosis, root cause, and concrete acceptance criteria.

4. **Author behavioral tests first (`create_tests`)**:
   In strict adherence to TDD, behavioral tests (`*_behavioral.py` or `*.mjs`) are authored and executed against current code. They must fail (**RED**) for the diagnosed defect before proceeding.

5. **Review & approve technical plan (`planning`)**:
   Nehanda presents a line-accurate plan specifying exact files, diffs, and risk mitigations. Review and approve the plan (`/plan approve`) to authorize code modifications.

6. **Implement & verify GREEN (`implement → verify`)**:
   Nehanda applies the approved surgical changes and immediately re-executes the regression suite to confirm tests pass (**GREEN**).

7. **Pass safety checkers & finalize (`safety → confirm_fix → done`)**:
   Automated safety checkers (JavaScript syntax/duplicates, Shell script hazards, Python bandit/lint) run alongside production branch coverage checks ($\ge 70\%$). Once confirmed, Nehanda creates a clean Git commit referencing the issue (`fix: description (#issue)`).

---

## System-1 Engine: Laya (default) or KEV 0.8B (optional)

Nehanda's fast decision path — the **System-1 engine** — runs through either the bundled **Laya** sidecar (default, ~808 MB checkpoint provisioned at install) or a local **KEV 0.8B** model served by a separate KEV server. Both engines plug into the same query path: the Laya core (`lib/laya.mjs`, `lib/laya_sidecar.mjs`) is never modified — the engine is swapped exclusively through the predict-override seam in `lib/laya.mjs`.

**Configuration.** The active engine lives in a `system1` block in your settings (persisted in the `settings_snapshot` table). Defaults:

```json
{
  "system1": {
    "engine": "laya",
    "kevUrl": "http://127.0.0.1:8008/v1/systemone",
    "timeoutMs": 3000,
    "coldTimeoutMs": 90000
  }
}
```

Invalid values fail loudly — `effectiveSystem1` throws a typed error (unknown `engine`, non-absolute or non-http(s) `kevUrl`, non-positive-integer timeouts) and never silently falls back to defaults. A broken persisted block refuses startup with a `[config] ...` message and a non-zero exit.

**Running the KEV engine.** KEV 0.8B runs as a standalone server you start yourself:

```bash
python -m kev.serve --run jaredpalmer/kev-0.8b --port 8008
```

All engine traffic is a single `POST` to the `kevUrl` endpoint (default `http://127.0.0.1:8008/v1/systemone`). Responses are strictly validated — malformed responses, HTTP errors, and timeouts surface as typed errors (`KevTimeoutError`, `KevHttpError`, `KevMalformedError`) on the query that failed. Note: the server refuses states over 65,536 tokens (`422`).

**Switching from the REPL:**

```text
❯ /config system1 kev-0.8b     # switch to KEV — a live probe runs FIRST
❯ /config system1 laya         # switch back to the bundled Laya sidecar
❯ /config system1 kevUrl http://127.0.0.1:8008/v1/systemone
❯ /config system1 timeoutMs 3000
❯ /config system1 coldTimeoutMs 90000
❯ /config                      # shows the active engine, endpoint, and timeouts
```

`/config` now displays:

```text
  System-1 engine:   kev-0.8b
  KEV endpoint:      http://127.0.0.1:8008/v1/systemone
  KEV timeouts:      3000 ms steady / 90000 ms cold
```

**How switching works:**

* **Probe before persist (KEV target).** Any change targeting `kev-0.8b` — an engine change *or* a `kevUrl`/`timeoutMs`/`coldTimeoutMs` change — first runs a live probe (a minimal `POST /v1/systemone`, budgeted by `coldTimeoutMs`; a `GET /health` is not used because `kev.serve` returns `404` for it). On success the change is persisted and the KEV adapter is registered: `System-1 engine: "kev-0.8b" (probe 132 ms) — active.` On failure **nothing is persisted** and the previous engine keeps running; the REPL prints the exact probe error plus the launch command for the port in your `kevUrl` (`System-1 switch failed — "laya" remains active.`).
* **Laya persists immediately.** `/config system1 laya` persists right away — the sidecar is a machine-local process, never probed over the network — and clears the override, so the next System-1 call goes back to the sidecar.
* **Two timeout budgets.** `timeoutMs` (default `3000`) is the steady-state per-call budget. `coldTimeoutMs` (default `90000`) is a one-shot budget consumed by the *first* call after startup or an engine switch, sized to cover a cold model's long-state prefill (worst case measured at ≈ 68 s in the #74 A/B evaluation); every subsequent call uses `timeoutMs`.
* **Startup applies the persisted engine without probing.** A configured-but-down KEV server never blocks the UI from launching — the first real System-1 query degrades visibly instead (warning + heuristic fallback), and you can then start the server or switch back with `/config system1 laya`.

---

## Deeper Dive: Documentation Portal

For detailed architectural references, configuration manuals, and API contracts, explore the official documentation:

* 🌐 **[Documentation Home](https://code.asoba.co/nehanda-cli)**
* 🧠 **[Jev-Mem System-1 & Laya](https://code.asoba.co/nehanda-cli)**: 421M non-autoregressive decision model, multi-relational memory graph, and pinned domain invariants.
* ⚡ **[ODSE Energy Normalization](https://code.asoba.co/nehanda-cli)**: Automatic OEM fingerprinting (Huawei, Enphase, SolarEdge, Sungrow, SMA) and SCADA table formatting.
* 🛡️ **[OS-Primitives Sandboxing](https://code.asoba.co/nehanda-cli)**: Zero-container isolated execution using macOS Seatbelt (`sandbox-exec`) and Linux Bubblewrap (`bwrap`).
* 🔌 **[MCP Servers & Declarative Tools](https://code.asoba.co/nehanda-cli)**: Zero-code tool registry (`lib/tools/`), `mcp.json` client configuration, and JupyterLab connectivity.
* 🗄️ **[Database Schema & Auditing](https://code.asoba.co/nehanda-cli)**: SQLite session persistence, transcript auditability, and queryable memory planes.
* 🛠️ **[Dynamic Tool Rescue (`[TOOL_CALL]`)](https://code.asoba.co/nehanda-cli)**: Stop-token bypass for endpoints stripping OpenAI tool schemas.

---

## Verification & Testing

Run the test suites locally to verify runtime integrity:

```bash
npm run acceptance     # Run full SDLC acceptance suite
npm run test:unit      # Run behavioral unit test suite
npm run test:sandbox   # Run OS-primitives sandbox test suite
npm run verify         # Verify SDLC hook execution order
```

---

## License

Published under the [Apache-2.0 License](LICENSE).
