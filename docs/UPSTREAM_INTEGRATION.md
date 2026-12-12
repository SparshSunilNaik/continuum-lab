# Upstream integration

Verified on 2026-12-12. Every version is pinned exactly in `package.json` and
`pnpm-lock.yaml`.

## Versions

| Component | Version | License | Notes |
|---|---|---|---|
| `rivetkit` | 3.1.3 (npm `latest`) | Apache-2.0 | Source: rivet-dev/rivet tag `v3.1.3` (`b5cd937ba`); the published `src` is identical to the tag |
| `@rivetkit/workflow-engine` | 3.1.3 | Apache-2.0 | Direct dependency, so `CriticalError` is the class RivetKit checks |
| `@rivetkit/engine-cli` (transitive) | 3.1.3 | — | The `rivet-engine` binary (darwin arm64/x64, linux musl) |
| `@rivet-dev/agentos-core` | 0.4.9 (npm `latest`) | Apache-2.0 | Embedded agentOS; the package RivetKit's own example uses |
| `@rivet-dev/agentos-runtime-sidecar-*` (transitive) | 0.4.9 | Apache-2.0 | `agentos-native-sidecar` binary |
| `zod` | 4.6.7 | MIT | |
| `@fontsource-variable/plus-jakarta-sans`, `geist-mono` | 5.3.1 | OFL-1.1 | Dashboard fonts, served locally |
| `playwright` (dev) | 1.66.0 | Apache-2.0 | Browser acceptance tests |
| Node.js | 26.15.0 (macOS arm64); 24.22.3 (Linux x86_64, CI) | | RivetKit requires `^22.20.0 \|\| >=24.5.0`; `node:sqlite` is built in |

**Package selection:**
- `@rivet-dev/agentos` `latest` is the client for agentOS's hosted Rust actor,
  which has no host functions.
- Its `0.5.0-rc.6` embeds the VM library but is a pre-release and pins
  `rivetkit@3.0.7`.
- `rivetkit/agent-os` is a stub that points to `@rivet-dev/agentos-core`.

No unmerged upstream patch is used.

## RivetKit contracts used (verified against source and by experiment)

Source paths are relative to `rivetkit-typescript/packages/` (or `engine/packages/`) at `v3.1.3`.

| Contract | Source | Verified by |
|---|---|---|
| `actor({ db, onCreate, onWake, run, actions })`, `setup({ use, startEngine, engineHost, enginePort, startServices, shutdown })`, `startAndWait()`, `shutdown()` | `rivetkit/src/registry/*` | worker |
| The local engine is spawned as a child process on `enginePort`, using `+1` (peer, always 127.0.0.1) and `+10` (metrics). Storage is under `RIVETKIT_STORAGE_PATH` | `rivetkit-rust/packages/engine-process/src/lib.rs` (`EnginePorts::resolve`, `engine_env`) | `lsof` |
| A healthy engine on the port is reused. `shutdown()` stops only an engine the registry spawned | engine-process | supervisor tests |
| `c.db.execute` writes are durable once they resolve. `c.state` is deprecated in 3.x | `src/common/database/*`, docs `actors/deprecated/state.mdx` | crash tests |
| `run: workflow(fn)`, `ctx.step` / `ctx.tryStep({ maxRetries, retryBackoffBase, retryBackoffMax, timeout })`, step context with `db` | `src/workflow/*`, `workflow-engine/src/types.ts` | e2e |
| Step results are committed only after success. An interrupted step re-runs (at-least-once) | `workflow-engine/src/context.ts` | e2e E/F/H |
| A workflow resumes when its actor wakes, and only a request wakes it | docs `actors/lifecycle.mdx`, engine debug logs | `chaos: recovery needs no client` |
| `UserError` (from `rivetkit/errors`) is public and carries `code`. A plain `Error` reaches the client as a non-public internal error | `src/actor/errors.ts` | e2e B |
| Node-loss detection: `node_lost_threshold` (7,000 ms for the local engine) plus `ENVOY_GONE_MARGIN_MS` (5,000 ms, a constant) | `engine-process/src/lib.rs:626`, `pegboard/src/actor_machine/mod.rs:54,2780`, `config/src/config/pegboard.rs:110` | recovery trials |

## agentOS contracts used

| Contract | Verified by |
|---|---|
| `AgentOs.create({ defaultSoftware: false, limits: { jsRuntime: { v8HeapLimitMb, cpuTimeLimitMs } }, hostFunctions })` | tool tests |
| Host-function collections are async globals in guest JavaScript. A schema violation rejects in the guest | probes, tool tests |
| `vm.javascript.execute(src, { timeoutMs, env, output: { capture: "all" } })` returns `{ exitCode, outcome, error?, stdout, stderr }`. `output` is accepted but missing from the 0.4.9 types | probes |
| A wall-clock timeout gives `timed_out` (137). The CPU budget gives exit 1 with a typed message | tool tests |
| Guests cannot see host paths. `dispose()` takes a few ms. No sidecar remains after the worker is SIGKILLed while a VM is active | probes, chaos E |

## Findings

### 1. A step that failed with `CriticalError` is re-executed when the workflow re-runs (classification A, not reported)

- **Versions:** `@rivetkit/workflow-engine` and `rivetkit` 3.1.3. This is npm's
  current stable release, and `main` is still `v3.1.3`. Node 26.15.0, macOS
  arm64. On Linux (CI) the standalone reproductions were not run, but
  Continuum's guard test observed the same re-entry.
- **Documented intent:**
  - `workflow-engine/docs/retries.md`: "Use `CriticalError` … for failures that
    should not retry."
  - Re-running an exhausted step needs `handle.recover()`.
  - Upstream test "should not retry CriticalError" covers one run only. The
    only rerun test uses `maxRetries: 0`.
- **Cause (source):** on replay, `executeStep` returns a recorded result only
  for `completed` entries. Otherwise it re-executes unless
  `attempts > maxRetries`, ignoring the `exhausted` status a `CriticalError`
  sets.
- **Engine-level reproduction:**
  [`spikes/workflow-engine-critical-rerun.mjs`](../spikes/workflow-engine-critical-rerun.mjs).
  It re-runs the workflow on the same `InMemoryDriver`, the pattern of
  upstream's own rerun test.
  - `ctx.step` + `CriticalError` with default `maxRetries`: **3 executions in 3
    runs**.
  - With `maxRetries: 0`: 1 execution.
  - Identical in 5/5 repeats.
- **RivetKit-level reproduction:**
  [`spikes/rivet-critical-replay.ts`](../spikes/rivet-critical-replay.ts) with
  [`spikes/critical-replay-trials.ts`](../spikes/critical-replay-trials.ts).
  - Clean worker shutdown, then a new worker: **5/5** re-executed.
  - SIGKILL, then a new worker: **5/5** re-executed.
  - The failure was recorded exactly once in every trial.
- **Not application misuse:** only documented APIs, used as documented.
- **Classification: A**, a confirmed violation of the intended "should not
  retry" contract. Caveat: no document explicitly promises that terminal
  failure persists across restarts.
- **Upstream search:** no existing issue. PR #5010 ("only commit step state
  after success") touched this code path. Nothing has been posted upstream; a
  draft report is in the Session 08 report.
- **Continuum's guard:** a stage recorded as `failed` emits
  `terminal_failure_replay_blocked` and is not re-executed. Tested in
  `chaos: a terminally failed stage is not re-executed…`.

### 2. Recovery latency after a worker crash is fixed by engine constants (explained, not a defect)

A crashed worker's actors are reassigned only after 7 s (`node_lost_threshold`,
set by the local engine launcher) plus 5 s (`ENVOY_GONE_MARGIN_MS`, a constant),
counted from the disconnect. Neither is exposed as a RivetKit option. The
config documentation says the threshold "must exceed the node client's longest
reconnect backoff (30 s), or an engine restart stops every actor"; the local
engine already sits below that. Continuum does not change either value.
Measurements: RELIABILITY_CONTRACT.md.

### 3. After the loss decision, an actor restarts only on a request (explained; an application gap was fixed)

Engine debug logs (`RUST_LOG=pegboard_gateway=debug`) show the following:
- the gateway retries a stranded actor's channel every ~500 ms while a request
  waits;
- the waiting request times out about 7 s after the crash;
- after the 12.2 s loss decision, the actor is reallocated only when the next
  request arrives.

Continuum's recovery sweep originally made one attempt per workflow. That
attempt timed out, so recovery depended on some other client happening to poll.
The sweep now retries until each workflow answers (bounded at 120 s).

### 4. Observations, not claimed as defects

- **Orphaned engine.** On macOS, a SIGKILLed worker leaves the engine running
  (parent pid 1). The parent-death signal is Linux-only (engine-process source).
  Continuum records and reuses or stops it.
- **Engine ownership.** An engine belongs to the process that spawned it. A
  second worker that reused it loses it when the first stops. Continuum runs
  one worker.
- **Services process.** Once, an orphaned `rivet-services` process (fixed port
  8642) blocked a restart. It is not reproduced minimally. Continuum sets
  `startServices: false`.
- **Environment limit not applied.** `limits.resources.maxProcessEnvBytes`
  (1 MiB) did not limit the environment of a top-level
  `vm.javascript.execute` in agentos-core 0.4.9; 2 MiB passed. It may be
  intentional, since the host supplies that environment and it is trusted.
  Continuum enforces its own 1 MiB tool-input limit.
- **Not reproduced:** an engine left after default SIGTERM handling (2 clean
  trials) and an orphaned agentOS sidecar (6 trials plus the E scenario).
