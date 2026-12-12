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
| Node.js | 26.15.0 (macOS); 24.x (Linux CI) | | RivetKit requires `^22.20.0 \|\| >=24.5.0`; `node:sqlite` is built in |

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

### 1. A step that failed with `CriticalError` is re-executed when the actor restarts (confirmed)

- **Version:** `@rivetkit/workflow-engine` 3.1.3 (`v3.1.3`; `main` has no newer
  engine commits as of 2026-12-12).
- **Observed:** a step whose callback threw `CriticalError` on attempt 1, inside
  `ctx.tryStep({ maxRetries: 3 })`, ran again after the actor restarted. A
  graceful worker restart is enough; no crash is needed. The workflow had
  recorded the failure in a later step, and its `run` function had returned.
- **Minimal reproduction:** [`spikes/rivet-critical-replay.ts`](../spikes/rivet-critical-replay.ts),
  about 50 lines, independent of Continuum's code:

  ```
  before restart: [critical-step-body @31725, record-failure @31725]
  after restart:  [critical-step-body @31725, record-failure @31725, critical-step-body @31765]
  ```

- **Cause (source):** when `executeStep` replays an existing entry, it returns
  the recorded output only if `status === "completed"`. Otherwise it treats the
  step as failed-and-retryable unless `metadata.attempts > maxRetries`, and
  never checks for the `exhausted` status that a `CriticalError` sets
  (`workflow-engine/src/context.ts`, `executeStep`, replay branch). A critical
  failure on attempt 1 with `maxRetries ≥ 1` is therefore retried on every
  wake, until the attempts exceed `maxRetries`.
- **Why it matters:** `CriticalError` is documented as not retried. A terminal
  failure that caused a side effect (Continuum's K scenario runs a VM tool) will
  cause it again after any restart.
- **Status:** I searched rivet-dev/rivet issues and found no report. Not
  reported upstream, as the session rules require.
- **Continuum's mitigation:** before running a stage, `runAttempt()` checks the
  stage's durable status. A stage already recorded as `failed` emits
  `terminal_failure_replay_blocked` and is not re-executed. Covered by
  `chaos: a terminally failed stage is not re-executed…`.
- **Discovery:** the dashboard's expected-versus-observed check for K showed
  "process attempts: expected 1, observed 2" after a supervisor restart.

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
