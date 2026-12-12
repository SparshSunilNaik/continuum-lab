# Reliability contract

This document states what Continuum guarantees, which layer provides each
guarantee, and how it was tested. Anything not listed here is not guaranteed.

## Persistence boundaries

| Data | Stored in | Durable when | Provided by |
|---|---|---|---|
| Completed step outputs (workflow history) | Rivet Engine storage (`<dataDir>/rivet`) | the step's history write is flushed; RivetKit awaits this before running the next step | RivetKit workflow engine |
| Workflow input, stage status, execution events | the actor's SQLite database (`c.db`), in engine storage | each `execute` call resolves (RivetKit docs: "a write is durable as soon as `c.db.execute` resolves") | RivetKit actor SQLite, used by Continuum's own code |
| Submitted workflows | the `workflowIndex` actor's SQLite database | as above | RivetKit actor SQLite, used by Continuum's own code |
| External operation records | `<dataDir>/publisher.sqlite`, a separate file | the publish transaction commits (`synchronous=FULL`) | Continuum (simulated external service) |
| In-flight step work, VM state, model and tool intermediate results | worker memory | never | — |

Continuum does not use actor `c.state`, which RivetKit 3.x deprecates. Its
saves are throttled, about 1 s by default, so a SIGKILL can lose recent writes.

**Not established:** the fsync behaviour of the local Rivet Engine's storage.
Continuum's crash tests kill processes, not the operating system, so they show
survival of process termination. They do not show survival of power loss.

## Guarantees

1. **Stable identity.** A workflow is addressed by `workflowId`. Resubmitting
   the same id with the same task returns the existing workflow. The same id
   with a different task is rejected. The default id is a hash of the task.
2. **Completed stages are not repeated.** After a worker restart, RivetKit
   replays completed steps from history. Their bodies don't run again and their
   recorded outputs are reused.
3. **Interrupted stages re-run: at-least-once.** A stage whose step result was
   not committed runs again in the next worker. Its side effects can therefore
   happen more than once unless the stage is idempotent. The `process` stage
   re-runs its VM tool; the `publish` stage reconciles (see 6).
4. **Bounded retries.** Each stage has an attempt budget. Attempts are counted
   from durable events, so the budget holds across restarts. Retryable errors
   use the budget. Terminal errors (invalid input, invalid model output, CPU
   budget exhaustion, invalid tool output, publish conflict) fail the workflow
   immediately.
5. **No false success.** A stage is recorded `completed` only after its body
   returns a validated output. A failed, timed-out or invalid tool execution
   fails the attempt. A failed workflow never reaches `publish`.
6. **Publishing is deduplicated by the publisher, durably.** The simulated
   publishing service deduplicates supported operations using durable
   idempotency keys. This does not imply exactly-once execution for arbitrary
   external services. Concretely:
   - The key is `continuum:<workflowId>:publish:v1`, independent of attempt
     numbers and time.
   - The same key and payload return the original receipt without a new
     effect, and the request is logged as `deduplicated`.
   - The same key with a different payload is rejected (`publish_conflict`).
   - Before publishing, the stage looks the key up. If a record exists, the
     attempt is recorded as `publish_reconciled` and reuses the receipt without
     sending a new request. This covers an uncertain result (failure reported
     after commit) and a crash between commit and checkpoint.
7. **No silent loss of acknowledged progress** within the boundaries above:
   - a stage recorded as completed in history stays completed;
   - an operation the publisher committed stays committed;
   - every attempt is visible in the event log, including interrupted ones,
     which carry a recovery note on the next attempt.

## What is not guaranteed

- **Exactly-once execution of any stage.** Stages are at-least-once.
- **Effects in services without idempotency keys or lookups.** The
  reconciliation pattern depends on the publisher's operation records.
- **Automatic resumption without a request.** An interrupted workflow resumes
  when its actor wakes. Continuum's worker wakes every indexed workflow at
  startup (the recovery sweep). With no worker running, nothing resumes.
- **Prompt failover.** After a worker crash, the interrupted workflow resumed
  only after a delay. In the demo's crash-after-publish case, the workflow
  completed 14.5–15.1 s after the new worker was ready (3 runs). In the RivetKit
  probe it took about 11 s, including a 4 s step. The engine source sets a
  7 s node-lost threshold for the local engine. Which other wait accounts for
  the rest (for example the actor stop grace period) has not been established.
- **Durability across power loss or disk failure** (see above).
- **Concurrent workers.** Tests run one worker at a time against one engine.
  See KNOWN_LIMITATIONS.md.

## Test evidence (macOS arm64, Node 26.15.0, local runs)

| Scenario | Test | Real or simulated |
|---|---|---|
| A. Normal completion | `e2e: A …` | real engine, worker and VM |
| B. Duplicate submission; conflicting task; content-derived ids | `e2e: B …`, `api: creates, deduplicates…` | real |
| C. Transient model failure retried; retries bounded; invalid output terminal | `e2e: C …` | injected model faults (simulated provider failures) |
| D. Guest exception, CPU-budget exhaustion, invalid output in the VM | `e2e: D …`, `tool.test.ts` | real guest failures inside agentOS VMs, triggered by an injected flag |
| E. Worker SIGKILLed by the harness mid-stage; new worker resumes | `e2e: E: the worker process is SIGKILLed…` | **real process termination** (external `SIGKILL`) |
| E. Worker SIGKILLs itself after the tool ran, before the checkpoint | `e2e: E: a worker crash after a tool ran…` | **real process termination** (`process.kill(pid, "SIGKILL")`) |
| E. Worker and engine both SIGKILLed; fresh engine on the same storage | `e2e: E: full local restart…` | **real process termination** of both processes |
| F. Publish commits, worker SIGKILLs itself before the checkpoint, recovery reconciles (one publisher request in total) | `e2e: F: publish commits…` | **real process termination** |
| F. Failure reported after commit (uncertain result) is reconciled | `e2e: F: an uncertain publish result…` | simulated publisher fault |
| F. Outage before commit is retried | `e2e: F: a publisher outage…` | simulated publisher fault |
| Publisher records survive reopening the store | `publisher.test.ts` | real SQLite file |
| Graceful shutdown leaves no sidecar | `e2e: cleanup …` | real |

Simulated exceptions are never described as crashes. Every scenario labelled
"real process termination" ends a process with `SIGKILL`, so no shutdown code
runs.
