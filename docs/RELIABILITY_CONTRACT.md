# Reliability contract

What Continuum guarantees, which layer provides each guarantee, how it was
measured, and what is not guaranteed.

Two different mechanisms are at work, and they shouldn't be confused:

1. **Actor workflow durability (RivetKit).** A workflow's progress survives
   worker and engine crashes at step granularity. Completed steps are replayed;
   an interrupted step runs again.
2. **External side-effect deduplication (Continuum and the publisher).** The
   publisher process stores operation records keyed by idempotency key. The
   publish stage looks the key up before publishing, so a publish step that runs
   twice produces one effect. This is a property of the publisher, not of
   RivetKit.

## Persistence boundaries

| Data | Stored in | Durable when | Provided by |
|---|---|---|---|
| Completed step outputs (workflow history) | Rivet Engine storage `<dataDir>/rivet` | the step's history write is flushed (awaited before the next step) | RivetKit workflow engine |
| Workflow input, stage status, execution events | actor SQLite (`c.db`) in engine storage | each `execute` resolves | RivetKit actor SQLite, used by Continuum |
| Submitted workflows | `workflowIndex` actor SQLite | as above | as above |
| External operation records and request log | `<dataDir>/publisher.sqlite` (publisher process) | the transaction commits (`synchronous=FULL`, WAL) | Continuum's publisher |
| Process ownership records and lifecycle log | `<dataDir>/run/*.json`, `lifecycle.jsonl` | written synchronously | Continuum's supervisor |
| In-flight step work, VM state | worker memory | never | — |

**Not established:** the local engine's fsync behaviour. Only process
termination is tested, not power loss.

## Guarantees

1. **Stable identity and idempotent submission.** The same id and task return
   the existing workflow; the same id with a different task is rejected (409).
   Registration is atomic, so concurrent identical submissions create one
   workflow.
2. **Completed stages are not repeated** after worker or engine restarts. They
   are replayed from history.
3. **Interrupted stages run again: at-least-once.** The re-run is recorded
   ("attempt N has no recorded outcome").
4. **Bounded retries.** Attempt budgets are counted from durable events, so
   they hold across restarts. Terminal errors fail immediately.
5. **Terminal failures stay terminal.** A stage recorded as failed is never
   re-executed. Continuum guards this itself, because RivetKit 3.1.3 re-runs
   such a step after a restart (UPSTREAM_INTEGRATION.md, finding 1).
6. **No false success.** A stage completes only with validated output. A failed
   workflow never publishes.
7. **Deduplicated publishing.** The simulated publishing service deduplicates
   supported operations using durable idempotency keys. That does not imply
   exactly-once execution for arbitrary external services.
   - **Key.** `continuum:<workflowId>:publish:v1`, independent of attempts and
     time.
   - **Same key, same payload.** The original receipt is returned, with no new
     effect; the request is logged as `deduplicated`.
   - **Same key, different payload.** Rejected (`publish_conflict`).
   - **Concurrency.** Concurrent requests for one key create exactly one
     operation (20-request test).
   - **Uncertain outcomes are never assumed failed.** A timeout, a dropped
     connection, a 503 after commit, or a crash after commit leads to a retry
     that **reconciles** by lookup before publishing.
8. **Recovery without a client.** A restarted worker's sweep retries every
   indexed workflow until it answers (bounded at 120 s), which wakes unfinished
   workflows (tested).

## Not guaranteed

- Exactly-once execution of any stage.
- Effects in services without idempotency keys or lookups.
- Durability across power loss or disk failure.
- Prompt failover. See below.
- More than one worker at a time.

## Recovery latency

All measurements are on macOS arm64 with Node 26.15.0, on the final code.
Monotonic harness timing is combined with wall-clock timestamps from the
worker, the engine log and durable events, all on the same host.

**Instrumented trials** (`pnpm trials <scenario> 5`, `scripts/recovery-trials.ts`).
Each trial runs in a fresh data directory and SIGKILLs the worker; the
replacement is started immediately. Times are milliseconds after the kill, as
median (min–max) over 5 trials:

| Phase | Self-crash after publish commit | External SIGKILL mid-stage | Worker + engine SIGKILL (same storage) |
|---|---|---|---|
| Engine sees the disconnect | 15 (13–15) | 19 (16–22) | 18 (16–20) |
| Replacement worker ready | 393 (390–402) | 415 (411–435) | 2,361 (2,349–2,382), new engine |
| **Engine declares the worker gone** | **12,197 (12,192–12,208)** | **12,226 (12,207–12,246)** | **12,174 (12,155–12,190)** |
| Actor woken on the new worker | 15,250 (14,783–15,264) | 15,283 (14,746–15,305) | 15,219 (14,429–15,255) |
| Woken → interrupted step restarted | 21 (20–23) | 19 (18–21) | 19 (19–21) |
| Restart → first recovered progress | 12 (11–13) | 21 (19–22) | 20 (18–22) |
| **Kill → workflow completed** | **15,310 (14,842–15,326)** | **15,540 (14,989–15,556)** | **15,479 (14,684–15,510)** |

**Breakdown**, from source and logs (UPSTREAM_INTEGRATION.md, findings 2 and 3):

- **0 → ~0.02 s:** the engine notices the dropped connection immediately. Ping
  timeouts play no part.
- **~0.4 s (2.4 s with a new engine):** the replacement worker is ready. Its
  readiness does not determine recovery.
- **12.2 s:** the engine ends the dead worker's actor epochs. That is
  `node_lost_threshold` (7,000 ms, set by RivetKit's local-engine launcher)
  plus `ENVOY_GONE_MARGIN_MS` (5,000 ms, an engine constant). Neither is a
  RivetKit option. The documentation warns against values below the client's
  30 s reconnect backoff, and the local engine is already below it. **No
  supported, safe adjustment exists, and Continuum does not lower it.**
- **12.2 s → ~15.2 s, the remaining ~3.0 s:** the actor is restarted only when a
  request arrives. In these trials every read goes through the `workflowIndex`
  actor first, which was also on the dead worker, so the workflow actor is asked
  only after the index has recovered. The gateway then polls for the actor to
  start (`gateway_start_poll_after_ms`, 2 s). This attribution is supported by
  engine debug logs and by the next point. It has not been verified line by line.
- **Woken → completed: 30–300 ms.** Replay, restarting the interrupted step,
  reconciliation, and the remaining stages.

**Observed through the supervisor** (dashboard records, 5 crash recoveries in one
`pnpm lab:all` run):
- **E, F, H: 12.42–12.47 s** from crash to actor woken. The dashboard and lab
  runner poll the workflow actor directly, so a request is already waiting when
  the 12.2 s decision lands, and the actor wakes about 0.2 s later.
- **G: 19.67 s**, and 19.31 s in an earlier run. The supervisor kills the
  **engine before the worker**, so no disconnect is recorded. The new engine can
  judge the worker lost only from its last heartbeat, which adds about 7 s. The
  heartbeat explanation is a hypothesis. The trials kill the worker first, and
  there it is the usual 12.2 s.

**Linux** (GitHub Actions, Ubuntu 26.04.1, Node 24.22.3, 5 trials per
scenario): kill to completion took a median of 14,755 / 15,298 / 15,264 ms
(range 13,202–15,588), and the engine's loss decision came at about 12.1 s.
Details and the platform comparison are in VALIDATION.md.

**Summary:** after a worker crash, a workflow resumes **12.4–15.6 s** later
(macOS; 13.2–15.6 s on Linux). At
least 12.2 s of that is the engine's loss decision; the rest depends on request
routing. Killing the engine before the worker raises it to about 20 s.
