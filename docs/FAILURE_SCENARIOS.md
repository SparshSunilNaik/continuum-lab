# Failure scenarios

Thirteen scenarios (A–L, with L in two variants) run from the dashboard's
Laboratory, from `pnpm lab:all`, and, with stricter assertions, in
`tests/chaos.test.ts` and `tests/e2e.test.ts`.

**Simulated faults versus real crashes.** A **simulated fault** is injected
behaviour: a model, VM tool or publisher error. A **real crash** ends an
operating-system process with `SIGKILL`, so no shutdown code runs:
- either the worker kills itself at a named fault point;
- or the supervisor or test harness kills an owned process at a point it
  observes in the recorded events (a barrier, not a sleep).

No scenario touches a real external system.

## Results

Run: `pnpm lab:all` against `pnpm demo` on macOS 27.2.1 arm64 with Node 26.15.0,
2026-12-12. Final code, fresh data directory. 13/13 matched expectations. A
second run in Session 08, from a fresh clone of the repository, also matched
13/13. On Linux (GitHub Actions run 48965479704) the scenarios were exercised
by the test suite (`e2e.test.ts`, `chaos.test.ts`, `supervisor.test.ts`), and all
passed; `pnpm lab:all` itself was not run on Linux.

Column meanings:
- **Attempts** is per stage, in the order plan, retrieve, process, report,
  publish.
- **Recovery** is the time from the crash to the actor waking on the new
  worker, taken from durable records.
- **Requests** and **Ops** are the publisher's request-log entries and
  committed operation records for the workflow's key.

| | Scenario | Failure | Expected | Final state | Attempts | Recovery | Requests | Ops | Settled |
|---|---|---|---|---|---|---|---|---|---|
| A | Normal execution | none | every stage once; one publish | completed | 1,1,1,1,1 | — | 1 created | 1 | 0.5 s |
| B | Concurrent duplicate submissions (5 at once) | none | one workflow, one execution, one publish | completed | 1,1,1,1,1 | — | 1 created | 1 | 0.5 s |
| C | Transient model failure, bounded retries | simulated | plan fails twice (retryable), succeeds on attempt 3 | completed | 3,1,1,1,1 | — | 1 created | 1 | 1.0 s |
| D | Interrupted model stream | simulated | report stream breaks; partial output discarded; attempt 2 succeeds | completed | 1,1,1,2,1 | — | 1 created | 1 | 0.5 s |
| E | Worker SIGKILL during an active agentOS VM tool | **real crash** | new worker re-runs only the process stage | completed | 1,1,2,1,1 | 12.47 s | 1 created | 1 | 13.1 s |
| F | Worker SIGKILL after the tool, before its checkpoint | **real crash** | tool result lost; process stage re-runs once | completed | 1,1,2,1,1 | 12.43 s | 1 created | 1 | 13.1 s |
| G | Worker and engine terminated; recovery from the same storage | **real crash** (both) | new worker starts a new engine on the same storage and resumes | completed | 2,1,1,1,1 | 19.67 s | 1 created | 1 | 26.8 s¹ |
| H | Worker SIGKILL after the publisher commits | **real crash** | reconcile the existing receipt; no second publish request | completed | 1,1,1,1,2 | 12.42 s | 1 created | 1 | 13.2 s |
| I | Publisher commits, response lost (connection dropped) | simulated | outcome treated as uncertain, key looked up, receipt reused | completed | 1,1,1,1,2 | — | 1 created | 1 | 1.0 s |
| J | Publisher process SIGKILLed and restarted | **real crash** (publisher) | publish fails while it is down; records persist; one publish | completed | 1,1,1,1,2 | — | 1 created | 1 | 4.2 s |
| K | Terminal guest tool failure (CPU budget in the VM) | simulated | terminal; workflow fails; nothing published | failed | 1,1,1,0,0 | — | 0 | 0 | 5.6 s |
| L | Large tool arguments (768 KiB into the VM) | none | completes | completed | 1,1,1,1,1 | — | 1 created | 1 | 0.5 s |
| L | Tool input over the limit (2 MiB) | none | rejected before any VM is created; terminal; nothing published | failed | 1,1,1,0,0 | — | 0 | 0 | 0.5 s |

¹ G includes 3 s of deliberate model latency per model call, which opens the
window to kill during planning.

**Process cleanup.** After the run, the supervisor's ownership records listed
exactly one live worker, publisher and engine. The only agentOS sidecar
belonged to the live worker, so none was orphaned by the SIGKILLs in E–H. A
later `pnpm down` stopped every owned process and freed every port; see the
supervisor tests.

## What each scenario demonstrates

- **A, B.** Identity and idempotent submission. B is checked against a
  concurrent race: the index uses an atomic `INSERT … ON CONFLICT DO NOTHING
  RETURNING`. In the tests, 8 concurrent submissions produced 1 `created` and
  7 `existing`.
- **C, D.** Bounded retries with errors classified as retryable or terminal. In
  D the partial stream output never becomes stage output.
- **E, F, G, H.** Actor-workflow durability under real crashes:
  - completed stages are replayed, not re-run;
  - the interrupted stage re-runs on the new worker (at-least-once);
  - each re-run records "attempt N has no recorded outcome";
  - recovery is driven by the new worker's own sweep, with no client needed
    (tested).
- **H, I.** External side-effect deduplication. These are separate from
  workflow durability. The publisher's durable records answer "did it
  happen?", so the effect occurs once although the publish step ran twice.
- **J.** The publisher's persistence is independent of the worker. Records
  survive its SIGKILL and restart, and the worker retries until it is back.
- **K.** A terminal failure inside the VM fails the workflow without publishing.
  This scenario also exposed an upstream behaviour: a terminally failed step
  is re-executed after a restart (UPSTREAM_INTEGRATION.md, finding 1). It is
  now blocked by a guard.
- **L.** Large arguments pass into the VM within Continuum's 1 MiB tool-input
  limit. Over the limit, input is rejected before any VM is created.

## Reproduce

```sh
pnpm demo                 # terminal 1
pnpm lab:all              # terminal 2: runs all 13 scenarios and prints the checks
pnpm vitest run tests/chaos.test.ts tests/e2e.test.ts   # the scenario tests
```
