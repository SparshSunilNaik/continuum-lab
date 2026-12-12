# Architecture

## Processes

```
Browser ──HTTP 127.0.0.1:4580──▶ supervisor (node src/cli.ts up)
                                  ├─ dashboard (static files) and /api read model
                                  ├─ reliability-laboratory runner (scenario actions, barriers)
                                  ├─ ownership records + lifecycle log  <dataDir>/run/
                                  │
                                  ├─ spawns ─▶ publisher (node src/cli.ts publisher)   127.0.0.1:4581
                                  │             └─ own SQLite file  <dataDir>/publisher.sqlite
                                  │
                                  └─ spawns ─▶ worker (node src/cli.ts worker)
                                                ├─ RivetKit 3.1.3 registry: researchWorkflow + workflowIndex actors
                                                │    └─ spawns (or reuses) ─▶ Rivet Engine  127.0.0.1:6460 (+6461 peer, +6470 metrics)
                                                │                               └─ storage <dataDir>/rivet/  (actor SQLite + workflow history)
                                                ├─ agentOS sidecar (child): one VM per tool call
                                                └─ HTTP client ─▶ publisher
```

| Process | Owns | Started by | Stops on |
|---|---|---|---|
| Supervisor | Dashboard and API, lab runner, run directory | `pnpm up` / `pnpm demo` | `Ctrl-C`, `pnpm down` (SIGTERM) |
| Publisher | `publisher.sqlite` | Supervisor (restarted after an unexpected exit) | Supervisor |
| Worker | Actors in memory, VM sidecar | Supervisor (replaced after an unexpected exit) | Supervisor |
| Rivet Engine | Actor placement, actor storage, workflow history | The worker's RivetKit registry (reused when a healthy one is already on the port) | The registry that spawned it. Otherwise the supervisor stops it through its ownership record. |

**One worker at a time.** RivetKit's local engine belongs to the process that
spawned it, and the engine reassigns a dead worker's actors only after its loss
threshold. Continuum doesn't add distributed coordination. See
KNOWN_LIMITATIONS.md.

## Supervision and process ownership (`src/supervisor/`)

- **Ownership records.** Every process the supervisor starts or observes gets a
  record in `<dataDir>/run/<role>.json`: pid, OS-reported start time
  (`ps -o lstart`) and a command-line marker. A process is terminated only if
  all three still match. That defeats pid reuse, and nothing is killed by name.
- **Engine.** It is recorded when a process listening on Continuum's engine port
  runs this checkout's `@rivetkit/engine-cli` binary.
- **Replacement.** An unexpected worker or publisher exit is logged
  (`worker_exited`, with the signal) and the process is restarted, within a
  budget of 6 restarts in 120 s. After a worker SIGKILL on macOS the engine
  survives (`engine_survived_worker_exit`) and the next worker reuses it.
- **Stale state.** At startup, records left by a supervisor that died are
  reclaimed: a matching process is stopped, a mismatching one is left alone
  (`identity_mismatch`), and the records are removed. If an unknown process holds
  one of Continuum's ports, startup is refused.
- **Clean stop.** The supervisor stops the worker (SIGTERM, then the worker's
  `registry.shutdown()`), then the publisher, then any engine that is still
  running and owned (one reused by a later worker), and removes the records.
- **Lifecycle log.** `<dataDir>/run/lifecycle.jsonl` records supervisor, worker,
  publisher, engine and lab events with millisecond timestamps. The dashboard's
  evidence trace merges it with the workflow history.

The supervisor doesn't coordinate workflows. RivetKit's workflow durability and
actor placement do that.

## Actors

### `researchWorkflow` (key `[workflowId]`)

`onCreate(c, input)` stores the task and the optional fault plan in the actor's
SQLite database. `onWake` records an `actor_woken` event on every start, which
makes moves between workers visible. `run` is a RivetKit workflow:

| Step | Kind | Attempts | Output | Failure behaviour |
|---|---|---|---|---|
| `load-input` | step | 1 | stored input | critical if missing |
| `plan` | tryStep | 3 | `{ queries, sourceIds, rationale }` | model unavailable or interrupted stream: retry; invalid output: terminal |
| `retrieve` | tryStep | 2 | catalog entries | unknown source: terminal |
| `process` | tryStep | 3 | validated findings from the agentOS VM | guest exception or wall-clock timeout: retry; CPU budget, invalid output, input over 1 MiB: terminal |
| `report` | tryStep | 3 | structured report with a content hash | as `plan` |
| `publish` | tryStep | 6, backoff 250 ms–2 s | `{ receiptId, reconciled, deduplicated }` | reconcile first; unreachable or uncertain: retry; payload conflict: terminal |
| `finalize-*` | step | 1 | — | — |

`runAttempt()` wraps every stage attempt:

1. **Terminal-failure guard.** If the stage is already recorded as `failed`, it
   records `terminal_failure_replay_blocked` and fails without running the body.
   This guards an upstream replay behaviour (UPSTREAM_INTEGRATION.md, finding 1).
2. **Durable attempt numbering.** The attempt number comes from the event log,
   so the budget holds across restarts.
3. **Start record.** It records `attempt_started`, with a recovery note when the
   previous attempt has no recorded outcome.
4. **Outcome record.** It runs the body and records `attempt_succeeded` or
   `attempt_failed` (category, retryable flag, message).
5. **Terminal failures** throw `CriticalError`, so RivetKit stops retrying and
   `tryStep` returns a failure that the workflow records as `workflow_failed`.

Actions: `status`, `history`, `stageOutput`.

### `workflowIndex` (key `["global"]`)

`register` is an atomic insert-if-absent (`INSERT … ON CONFLICT DO NOTHING
RETURNING`), so concurrent identical submissions create one workflow. The same
id with a different task is rejected with a public `UserError`
(`workflow_conflict`, which becomes HTTP 409).

## Isolated tool execution (`src/tools/sandbox.ts`)

A fresh agentOS VM per call:
- `defaultSoftware: false`;
- V8 heap 64 MB, CPU 5 s, wall clock 10 s;
- one typed host function, `sources.read`, which serves only bundled fixtures.

The tool's input is capped at 1 MiB, checked before any VM is created. Output is
validated with Zod, and `dispose()` always runs. A host-call hook gives the
`during_tool` crash point: the worker kills itself while the guest is suspended
inside the VM.

## Publisher process (`src/publisher/server.ts`, `client.ts`)

| Endpoint | Result |
|---|---|
| `POST /operations` | 201 created, 200 deduplicated, 409 conflict, 400, 503 |
| `GET /operations/:key` | lookup |
| `GET /operations` | all operation records |
| `GET /requests` | the request log |
| `GET /health` | health check |
| `POST /faults` | queue faults (only when faults are enabled) |

- **Atomicity.** Each publish is one synchronous `BEGIN IMMEDIATE` transaction
  in a single-threaded process, so concurrent requests for one key serialize.
- **Uncertainty.** The client separates "not delivered" (connection refused)
  from "uncertain" (timeout, reset, dropped response). An uncertain outcome is
  never treated as a failure of the effect: the retry starts with a lookup.

## Dashboard (`dashboard/`)

Plain HTML, CSS and an ES module, with no build step. It follows the Signature
1.0 tokens and uses Plus Jakarta Sans and Geist Mono, served from their npm
packages. It polls `/api/*` every 2 s and skips the DOM update when nothing has
changed.

All figures come from:
- actor histories, read through the RivetKit client with a 2.5 s timeout; while
  a worker is being replaced, the last snapshot is shown and marked stale;
- the publisher's store;
- the supervisor's lifecycle log.

Lab controls require `CONTINUUM_ENABLE_FAULTS=1`, an `x-continuum-lab` header
and a same-origin caller. The UI offers only the catalogued scenarios. There
are no arbitrary commands and no process controls.
