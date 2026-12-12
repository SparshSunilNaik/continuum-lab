# Engineering notes

A short technical account of how Continuum is built, what it shows, and what
was learned. Measurements come from the documents linked inline.

## Why RivetKit

The workflow needs durable progress that survives the process running it.
RivetKit supplies the three pieces Continuum would otherwise have to build:

- **Actors with an address and storage.** Each workflow is a `researchWorkflow`
  actor keyed by its workflow id. Its SQLite database (`c.db`) holds the
  execution records, and a write is durable once `execute` resolves.
- **Durable workflow steps.** `run: workflow(...)` with `ctx.step` and
  `ctx.tryStep` records each completed step's output. A restarted worker replays
  completed steps and re-runs the one that was in flight.
- **Placement and failover.** The Rivet Engine, a binary RivetKit spawns
  locally, moves a dead worker's actors to a live one.

Continuum does not implement its own actor runtime, workflow history or
placement. It adds what an application must add:
- execution records;
- attempt budgets that count durable attempts;
- a workflow index for idempotent submission;
- a startup recovery sweep;
- reconciliation against external records.

## Why agentOS

The `process` stage runs code against untrusted input, so it runs in an
isolated environment: one agentOS VM per call (`@rivet-dev/agentos-core`). The
guest has:
- no host filesystem, credentials or network;
- CPU, heap and wall-clock limits;
- exactly one capability, a typed host function `sources.read`, which serves
  bundled fixtures.

Output is validated before it can become stage output. A guest exception, a
timeout or invalid output fails the attempt and never produces a false success.

## Persistence boundaries

| What | Where | Owner |
|---|---|---|
| Step outputs (workflow history) | engine storage | RivetKit |
| Execution records, stage status | actor SQLite in engine storage | Continuum, on RivetKit |
| External operations, request log | `publisher.sqlite`, a separate process | Continuum's publisher |
| Process ownership, lifecycle log | `run/` | Continuum's supervisor |

Only process termination was tested. Power loss was not, and the engine's fsync
behaviour has not been established.

## At-least-once workflow execution

RivetKit commits a step's result only after the step succeeds. If a worker dies
while a step runs, or after its side effect but before the commit, the step runs
again on the next worker. Continuum makes this visible rather than hiding it:
- every attempt is recorded;
- an attempt with no recorded outcome is marked on the next attempt ("attempt N
  has no recorded outcome");
- the evidence trace shows each attempt in the lane of the worker process that
  ran it.

## Idempotent external operations

Workflow durability does not make a side effect happen once; the publisher
does that.
- **The key** is `continuum:<workflowId>:publish:v1`, independent of attempts
  and time.
- **The publish stage looks the key up first.** If a record exists, it reuses
  the receipt without a new request (`publish_reconciled`). Otherwise it
  publishes with the key.
- **The publisher enforces the key atomically.** It runs one SQLite
  transaction in a single-threaded process: 20 concurrent same-key requests
  produce one operation. It also rejects reuse with a different payload.
- **The client separates outcomes.** "Not delivered" (connection refused) is
  distinct from "uncertain" (timeout, reset, dropped response, 503). An
  uncertain outcome is never treated as a failure; the retry reconciles.

The guarantee is deduplication within this service. It is not exactly-once
execution in general, and it depends on the external service supporting keys
or lookups.

## Failure-injection methodology

**Real crashes are SIGKILLs**, so no shutdown code runs. They come in two forms:
- **Self-inflicted, at named fault points:** `during_tool` (while the VM guest
  waits on a host call), `after_tool_before_checkpoint` and
  `after_publish_commit`.
- **Inflicted by the supervisor or test harness** on an owned process (worker,
  engine or publisher), at a point observed in the recorded events.

**Simulated faults** inject model errors (transient, invalid output,
interrupted stream), VM guest failures (exception, CPU exhaustion, invalid
output) and publisher faults (outage, failure after commit, dropped or delayed
response).

**Methodology:**
- Faults are stored with the workflow, so they apply deterministically across
  restarts.
- Barriers wait on recorded events, never on sleeps.
- Every scenario states its expected behaviour, and checks compare it with the
  recorded data. Thirteen scenarios matched in two full runs on the final code, one from a
  fresh clone (see [FAILURE_SCENARIOS.md](FAILURE_SCENARIOS.md)).

## Recovery latency

After a worker crash, a workflow resumes **12.4–15.6 s** later on macOS and
**13.2–15.6 s** later on Linux. On macOS it is **about 20 s** if the engine is
killed before the worker. The breakdown:

- **The engine notices the dropped connection within about 20 ms.** The
  replacement worker is ready in about 0.4 s (2.4 s with a new engine). Neither
  sets the pace.
- **At 12.2 s the engine declares the dead worker gone.** That is
  `node_lost_threshold` (7 s, set by RivetKit's local-engine launcher) plus
  `ENVOY_GONE_MARGIN_MS` (5 s, an engine constant). **This part is confirmed
  from source.** It is not a RivetKit option, and the configuration
  documentation advises against lowering it.
- **After that, the actor restarts only when a request arrives.** If a request
  for the workflow actor is already waiting, it wakes about 0.2 s later (12.4 s
  total, as observed through the dashboard). If requests go through the index
  actor first, which also has to recover, about 3 s more passes (15.2–15.5 s,
  in the trials). **This part is supported by engine debug logs, not verified
  line by line.**
- **Killing the engine first raised it to about 20 s** (2 runs). The
  explanation, that the new engine can judge the worker lost only from its last
  heartbeat, is a hypothesis.

Full tables: [RELIABILITY_CONTRACT.md](RELIABILITY_CONTRACT.md#recovery-latency).

## Integration challenges

- **Package selection.**
  - `@rivet-dev/agentos` `latest` is a hosted-actor client without host
    functions.
  - Its release candidate pins a second RivetKit.
  - `@rivet-dev/agentos-core` 0.4.9 is the embedded library RivetKit's own
    example uses.
- **Deprecations.** `c.state` is deprecated in RivetKit 3.x, and its saves are
  throttled (about 1 s), so durable records go in `c.db`.
- **Public errors.** A plain `Error` thrown in an action reaches the client as
  a non-public internal error; `UserError` with a `code` is needed.
- **The local engine is a child process.** On macOS a SIGKILLed worker orphans
  it, because the parent-death signal is Linux-only. An engine also belongs to
  whoever spawned it. Continuum runs one worker and has a supervisor that
  records, reuses or stops the engine by verified identity.
- **Recovery needs a request.** A single-attempt recovery sweep can time out
  before the engine moves the actor, so the sweep retries until each workflow
  answers.
- **Port conventions.** The engine uses its port, port + 1 and port + 10.
  Test suites use separate port blocks.

## The CriticalError finding

**Summary.** In `@rivetkit/workflow-engine` 3.1.3, a step whose callback throws
`CriticalError` is executed again when the workflow is re-run on its persisted
state (which is what an actor restart does), as long as its attempts have not
exceeded `maxRetries`.

**Documented intent:**
- `workflow-engine/docs/retries.md`: "Use `CriticalError` or `RollbackError` for
  failures that should not retry."
- Re-running an exhausted step requires an explicit `handle.recover()`, which
  "clears retry metadata … and schedules the workflow to run again".
- Upstream test "should not retry CriticalError" (2.x branch) asserts one
  execution, but only within a single run.
- The only rerun test, "should not re-report exhausted step failures on rerun",
  uses `maxRetries: 0`, the one configuration where the replay check happens to
  hold.

**Source.**
- On a `CriticalError`, the engine marks the step's metadata `exhausted`.
- On replay, `executeStep` returns a recorded result only for `completed`
  entries.
- Otherwise it re-executes unless `attempts > maxRetries`. It never consults the
  `exhausted` status.

**Observed** (macOS arm64, Node 26.15.0, rivetkit and workflow-engine 3.1.3, the
current stable release):

| Reproduction | Result |
|---|---|
| Engine only (`spikes/workflow-engine-critical-rerun.mjs`): no actors, no processes, the workflow re-run 3× on the same in-memory driver state | `step` + `CriticalError`, default `maxRetries`: **3 executions in 3 runs** (expected 1). `tryStep`, `maxRetries` 3: 3. With `maxRetries: 0`: 1. Identical across 5 repeats. |
| RivetKit actor (`spikes/rivet-critical-replay.ts`, `critical-replay-trials.ts`), clean worker shutdown (SIGTERM) then a new worker | re-executed in **5/5** trials; the failure was recorded once in each |
| Same, worker SIGKILL then a new worker | re-executed in **5/5** trials |
| Linux (CI, Ubuntu 26.04.1, Node 24.22.3) | the standalone reproductions were not run; the Continuum guard test passed by observing the engine re-enter a terminally failed stage, which is the same behaviour ([VALIDATION.md](VALIDATION.md)) |

**Not an application misuse.** The reproductions use only documented APIs, in
the documented way (`ctx.step` or `ctx.tryStep` with `CriticalError`, like the
`validate` example in `retries.md`), with default or explicit `maxRetries`.

**Classification: A.** A confirmed violation of an intended contract, based on
the documented "should not retry", the engine's own `exhausted` status, and the
`recover()` semantics. One caveat: no document states explicitly that terminal
failure persists across a worker restart, so a maintainer could still describe
the behaviour as intended. Not reported upstream yet.

**Continuum's guard.** A stage recorded as `failed` is never re-executed; the
attempt emits `terminal_failure_replay_blocked` instead. A terminal failure that
happens just before its record is written can still be re-run once.
