# A/B Testing `Kev-0.8B` vs. Laya in `nehanda-cli` (v2)

This guide walks through a **zero-risk, reversible A/B test** comparing **`jaredpalmer/kev-0.8b`** (Apache 2.0, `Qwen/Qwen3.5-0.8B-Base` + LoRA/pointer head) against the current **Laya** daemon inside `nehanda-cli` v2.

Instead of modifying `laya_sidecar.mjs`, `laya_worker.py`, or `postinstall.mjs`, this test uses the existing **`setLayaPredictOverride(fn)`** hook already exported by `lib/laya.mjs`. All `v2/lib/controller.mjs` logic, deterministic floors, and `jev-mem` read/write paths stay untouched.

---

## Prerequisites

* **Python 3.12 or 3.13** (Kev's supported runtime) and **`uv`** (recommended for isolated env setup).
* **Apple Silicon (macOS)** with ~2 GB free unified memory, or a Linux box with CPU/GPU.
* An existing `nehanda-cli` checkout with Laya already provisioned (so you can run the Laya baseline).
* **Node.js `v22+`**.

---

## Step 1 — Start a Local `Kev-0.8B` Server

Run `kev.serve` in a dedicated terminal (do not modify your `~/.nehanda/venv`).

```bash
# Clone Kev into a scratch directory
mkdir -p /tmp/kev-eval && cd /tmp/kev-eval
git clone https://github.com/jaredpalmer/kev.git
cd kev

# Launch the System-1 HTTP server on port 8008
uv run --extra serve python -m kev.serve \
  --run jaredpalmer/kev-0.8b \
  --port 8008
```

> **Note:** On first launch, `kev.serve` downloads `Qwen/Qwen3.5-0.8B-Base` and the `jaredpalmer/kev-0.8b` adapter (~1.6 GB total in `bf16`). Wait until the server logs that it is listening on `http://127.0.0.1:8008`.

### Quick Health Check (in a second terminal)

```bash
curl -sS -X POST http://127.0.0.1:8008/v1/systemone \
  -H 'Content-Type: application/json' \
  -d '{
    "state": "Read package.json: version is 1.0.0.",
    "questions": {
      "sufficient": {
        "type": "noul",
        "instructions": "Is the evidence sufficient to state the version?",
        "criteria": { "true": "yes", "false": "no" },
        "labels": { "true": "sufficient", "false": "insufficient" }
      }
    }
  }' | jq .
```

You should receive a JSON response containing `answers.sufficient.noul` (a probability between `0` and `1`).

---

## Step 2 — Create the Override Adapter

Save the following script inside `/tmp/kev-eval/kev-override.mjs`. It implements a predictor matching `lib/laya.mjs`'s `queryLaya` contract and returns the `usage`/`routing` shape expected by `v2/lib/controller.mjs`.

```javascript
// /tmp/kev-eval/kev-override.mjs
const KEV_URL = process.env.KEV_URL || 'http://127.0.0.1:8008/v1/systemone'

export async function kevPredict(state, questions) {
  const res = await fetch(KEV_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ state, questions }),
  })

  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error(`kev HTTP ${res.status}: ${body.slice(0, 200)}`)
  }

  const data = await res.json()

  // Preserve the usage/routing fields that controller.mjs logs into events
  return {
    answers: data.answers ?? data,
    usage: data.usage ?? {
      windows: 1,
      state_tokens_dropped: 0,
      truncated: false,
    },
    routing: data.routing ?? {
      model: 'kev-0.8b',
    },
  }
}
```

---

## Step 3 — Run a Side-by-Side Micro-Benchmark

Create `/tmp/kev-eval/ab-compare.mjs` to run the exact same `v2` question sets (`EVIDENCE_QUESTIONS` and `GROUNDING_QUESTIONS`) through **both** Laya and Kev-0.8B and print a comparison table of probabilities and latencies.

```javascript
// /tmp/kev-eval/ab-compare.mjs
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import { kevPredict } from './kev-override.mjs'

const NEHANDA_REPO = process.env.NEHANDA_REPO || path.resolve(process.env.HOME, 'Workbench/nehanda-cli')
const layaMod = await import(pathToFileURL(path.join(NEHANDA_REPO, 'lib/laya.mjs')).href)

const CASES = [
  {
    name: 'grounding_supported',
    questions: layaMod.GROUNDING_QUESTIONS,
    state: [
      'Diagnosis Grounding Assessment',
      'Task: Why does slug(" Foo  Bar ") return "foo- bar"?',
      'Candidate: In lib/slug.mjs, replace(" ", "-") only replaces the first space instead of all whitespace runs.',
      'Evidence items (1):',
      '- [read] lib/slug.mjs (full): export function slug(name) { return String(name).trim().toLowerCase().replace(" ", "-") }',
    ].join('\n'),
  },
  {
    name: 'grounding_unsupported',
    questions: layaMod.GROUNDING_QUESTIONS,
    state: [
      'Diagnosis Grounding Assessment',
      'Task: Why does slug(" Foo  Bar ") return "foo- bar"?',
      'Candidate: The bug is in lib/parser.mjs where regex flags are stripped by the bundler.',
      'Evidence items (1):',
      '- [read] lib/slug.mjs (full): export function slug(name) { return String(name).trim().toLowerCase().replace(" ", "-") }',
    ].join('\n'),
  },
  {
    name: 'sufficiency_complete',
    questions: layaMod.EVIDENCE_QUESTIONS,
    state: [
      'Exploration Sufficiency Assessment',
      'Task: Report the version field in package.json.',
      'Evidence items (1):',
      '- [read] package.json (full): {"name":"fixlab","version":"1.2.3","type":"module"}',
    ].join('\n'),
  },
  {
    name: 'sufficiency_missing',
    questions: layaMod.EVIDENCE_QUESTIONS,
    state: [
      'Exploration Sufficiency Assessment',
      'Task: Read lib/slug.mjs and explain why repeated spaces fail.',
      'Evidence items (1):',
      '- [read] package.json (full): {"name":"fixlab","version":"1.2.3","type":"module"}',
    ].join('\n'),
  },
]

async function runCase(label, c) {
  const t0 = Date.now()
  const res = await layaMod.queryLaya(c.state, c.questions, { timeoutMs: 10_000 })
  const ms = Date.now() - t0
  const summary = Object.fromEntries(
    Object.entries(res.answers || {}).map(([k, v]) => [k, Number((v.noul ?? 0).toFixed(3))])
  )
  return { engine: label, case: c.name, ms, degraded: res.degraded, ...summary }
}

const rows = []

// 1. Baseline: Laya daemon
layaMod.clearLayaPredictOverride()
for (const c of CASES) rows.push(await runCase('laya', c))

// 2. Candidate: Kev-0.8B HTTP server
layaMod.setLayaPredictOverride(kevPredict)
for (const c of CASES) rows.push(await runCase('kev-0.8b', c))

layaMod.clearLayaPredictOverride()
console.table(rows)
process.exit(0)
```

Run it from your shell:

```bash
NEHANDA_REPO="$HOME/Workbench/nehanda-cli" node /tmp/kev-eval/ab-compare.mjs
```

---

## Step 4 — Replay Real `v2` Traces (Optional Deeper Check)

Once the micro-benchmark looks healthy, compare both models on your actual `v2` SQLite event logs before changing any production code:

```bash
DB="$HOME/.config/nehanda/ona-session.db"
sqlite3 -header -column "$DB" "
  SELECT event_type,
         json_extract(detail, '$.ok') AS ok,
         json_extract(detail, '$.gateOk') AS gateOk,
         json_extract(detail, '$.elapsedMs') AS ms,
         json_extract(detail, '$.stateChars') AS chars,
         json_extract(detail, '$.stateWindows') AS win
  FROM events
  WHERE event_type IN ('v2_sufficiency', 'v2_grounding')
  ORDER BY id DESC
  LIMIT 20;
"
```

Pay close attention to:
1. **False rejects:** Cases where `gateOk = 1` (deterministic floor passed) but `ok = 0` (Laya rejected it, forcing an invisible repair resend or extra explore loop).
2. **Latency vs. state size:** Compare `elapsedMs` for states over `8192` chars, where Laya switches to `predict_long` sliding windows while Kev-0.8B stays in a single prefill pass.
3. **Threshold calibration:** Check whether `THETA_SUFF = 0.6` and `THETA_CONT = 0.45` (from `lib/jev_read.mjs`) cleanly separate supported vs. unsupported answers under Kev-0.8B.

---

## Step 5 — Decision Criteria & Cleanup

| Metric | Keep Laya | Worth Migrating to `Kev-0.8B` |
| :--- | :--- | :--- |
| **Grounding accuracy** | Laya matches or beats Kev on `unsupported_claim` / `contradicts` | Kev catches indirect contradictions and cuts repair resends |
| **Latency (short states)** | Kev is >2× slower on your target hardware | Kev is competitive within your `3000 ms` budget |
| **Long states (>8K chars)** | Laya `predict_long` is accurate enough | Kev eliminates sliding-window drops and timeouts |
| **Distribution footprint** | Adding Python 3.12+ / Qwen base download is too heavy | Single `~0.8B` model replaces both Laya checkpoints cleanly |

When finished, stop `kev.serve` (`Ctrl+C`) and remove the scratch directory if you no longer need it:

```bash
rm -rf /tmp/kev-eval
```