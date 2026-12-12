# Architecture

## Processes

```
 CLI / HTTP client ──(RivetKit client, HTTP 127.0.0.1:6460)──▶ Rivet Engine (child process spawned by RivetKit)
                                                                   │  actor placement, gateway, persistent storage
                                                                   ▼
 Worker process (node src/cli.ts worker) ◀───────────── hosts the actors ─────────────
   ├─ RivetKit registry (rivetkit 3.1.3): researchWorkflow actors, workflowIndex actor
   ├─ agentOS sidecar (child process, @rivet-dev/agentos-core 0.4.9): one VM per tool call
   ├─ simulated publisher: node:sqlite file <dataDir>/publisher.sqlite
   └─ optional local HTTP API on 127.0.0.1:4580
```

- **Rivet Engine.** RivetKit 3.1.3 runs locally by spawning the `rivet-engine`
  binary from `@rivetkit/engine-cli` and connecting the worker to it. Actor
  state, actor SQLite databases and workflow history are stored by the engine
  under `RIVETKIT_STORAGE_PATH`. Continuum sets that to `<dataDir>/rivet` and
  binds the engine to `127.0.0.1:<CONTINUUM_ENGINE_PORT>`. RivetKit's optional
  "Services" actor host is disabled (`startServices: false`).
- **Worker.** Hosts the actors and runs workflow steps. The deterministic model,
  the agentOS tool runner and the publisher all run in the worker process.
- **Clients.** The CLI and the HTTP API call actor actions through the RivetKit
  client. They read the publisher's SQLite file directly, read-only in
  practice, because it is the source of truth for external effects.

## Actors

### `researchWorkflow` (key: `[workflowId]`)

`onCreate(c, input)` stores the task and the optional fault plan in the actor's
SQLite database. `run` is a RivetKit workflow:

| Step | Kind | Output | Failure behaviour |
|---|---|---|---|
| `load-input` | `step` | stored input | critical if missing |
| `plan` | `tryStep`, up to 3 attempts | `{ queries, sourceIds, rationale }` | model unavailable is retried; invalid output is terminal |
| `retrieve` | `tryStep`, up to 2 attempts | catalog entries | an unknown source is terminal |
| `process` | `tryStep`, up to 3 attempts | validated findings from the agentOS VM | a guest exception or wall-clock timeout is retried; CPU-budget exhaustion and invalid output are terminal |
| `report` | `tryStep`, up to 3 attempts | structured report with a content hash | as `plan` |
| `publish` | `tryStep`, up to 4 attempts | `{ receiptId, reconciled, deduplicated }` | reconcile first; an outage is retried; a payload conflict is terminal |
| `finalize-completed` / `finalize-failed` | `step` | — | — |

Each stage attempt runs inside a RivetKit step and goes through
`runAttempt()`, which:

1. counts earlier attempts from the durable event log and refuses to exceed the
   stage budget, so the budget holds across restarts;
2. records `attempt_started`, with a recovery note if the previous attempt has
   no recorded outcome (it was interrupted);
3. runs the stage body and records `attempt_succeeded` or `attempt_failed`
   (category, retryable flag, message);
4. throws `CriticalError` (from `@rivetkit/workflow-engine`) for a terminal or
   final failure, so RivetKit stops retrying. `tryStep` then returns a failure
   and the workflow records `workflow_failed`.

Actions: `status`, `history`, `stageOutput`.

Actor database tables:
- `meta`: input, status, timestamps, result and failure.
- `stages`: per-stage status, attempt count, output and last error.
- `events`: append-only execution history.

### `workflowIndex` (key: `["global"]`)

A durable list of submitted workflows (task, fault plan and task hash).
`register` is idempotent: the same id with the same task returns `existing`, and
the same id with a different task is rejected with a public `UserError`
(`workflow_conflict`, which becomes HTTP 409). Without an explicit id, the
workflow id is derived from a hash of the task, so identical submissions are
deduplicated.

## Submission and recovery

1. `createWorkflow` validates the task (and the fault plan, if faults are
   enabled), registers it in the index, then calls
   `researchWorkflow.getOrCreate([id], { createWithInput })`. Both calls are
   idempotent. If the client dies between them, the recovery sweep creates the
   actor from the index.
2. On startup, each worker runs a **recovery sweep**. It lists the index and
   calls `status` on every workflow actor. The verified RivetKit behaviour (see
   UPSTREAM_INTEGRATION.md) is that an actor's workflow resumes when the actor
   wakes, and a request wakes it. Without the sweep, an interrupted workflow
   would wait until something else touched it.

## Isolated tool execution

`runExtractFindings` (src/tools/sandbox.ts) creates a VM per call:

- `AgentOs.create({ defaultSoftware: false, limits.jsRuntime: { v8HeapLimitMb: 64, cpuTimeLimitMs: 5000 }, hostFunctions: { sources: { read } } })`.
- The guest script is a fixed string shipped with Continuum. Its input arrives
  through an environment variable. It reads documents only by calling the
  `sources.read({ id })` host-function global, which serves bundled fixtures
  by id and nothing else.
- `vm.javascript.execute(source, { timeoutMs: 10000, output: { capture: "all" } })`
  returns `outcome` (`succeeded`, `failed` or `timed_out`), the exit code and
  captured output.
- The result line is parsed and validated with Zod. Any non-success outcome,
  missing result or invalid result throws a stage error. A tool failure can
  never mark a stage successful.
- `vm.dispose()` runs in `finally`.

Guest isolation was checked directly: the guest sees `/home/agentos` as home
and cannot see host paths such as `/Users`.

## Simulated publisher

`PublisherService` owns `<dataDir>/publisher.sqlite`, opened with
`journal_mode=WAL` and `synchronous=FULL`. It has two tables: `operations`, one
row per idempotency key, and `requests`, a log of every publish request with
its outcome. A publish runs in a `BEGIN IMMEDIATE` transaction. The workflow
uses the key `continuum:<workflowId>:publish:v1`, derived only from stable
identifiers. Before publishing, the stage looks the key up (reconciliation).

## Observability

- **Workflow events** (actor database `events`): `workflow_created`,
  `workflow_started`, `attempt_started`, `attempt_succeeded`, `attempt_failed`,
  `attempt_budget_exhausted`, `tool_executed`, `publish_committed`,
  `publish_reconciled`, `injected_crash`, `workflow_completed` and
  `workflow_failed`. Each event records timestamp, stage, attempt, outcome,
  error category, retryable flag, recovery note, message, worker pid and JSON
  data.
- **Process logs:** JSON lines on stderr (`worker_ready`, `recovery_sweep`,
  `workflow_event`, `worker_stopping` and `worker_stopped`).
- **Publisher:** `operations` and `requests`.
