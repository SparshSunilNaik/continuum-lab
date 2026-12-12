# Continuum

Continuum is a small, local reliability laboratory for durable agent execution.
It runs one realistic workflow, a research agent, on
[RivetKit](https://rivet.dev) actors, and executes its tool inside
[agentOS](https://rivet.dev/agentos) VMs. It then kills processes for real to
show what survives, what runs again, what is reconciled, and how long recovery
takes.

**Status: experimental engineering reference, not a production system.** Tested
on macOS arm64 and on Linux x86_64 (Ubuntu 26.04 on GitHub Actions). Continuum
is independent and not affiliated with Rivet.

![Recovery after a real worker SIGKILL: the publish committed, the worker died, a new worker reconciled the existing receipt](docs/screenshots/crash-recovery-excerpt.png)

## Why it exists

Durable-execution systems promise that work survives crashes. The useful
questions are concrete:
- Which work is replayed, and which runs again?
- What happens to a side effect that completed just before a crash?
- How long does recovery take, and why?

Continuum answers them with recorded evidence rather than assertions. Every
number below comes from execution records, test runs or measured trials.

## What it runs

| Process | Role |
|---|---|
| **Supervisor** (`pnpm up`) | Owns the other processes (verified by pid, start time and command; never by name). Replaces a crashed worker. Serves the dashboard and API on 127.0.0.1:4580. |
| **Worker** | RivetKit 3.1.3 registry with a `researchWorkflow` actor per workflow and a `workflowIndex` actor. Creates one agentOS VM (`@rivet-dev/agentos-core` 0.4.9) per tool call. |
| **Rivet Engine** | Spawned by RivetKit on 127.0.0.1:6460. Places actors and stores their SQLite databases and workflow history. |
| **Publisher** | The simulated external service: its own process on 127.0.0.1:4581, with its own SQLite file. |

The workflow is `plan` → `retrieve` → `process` → `report` → `publish`:
- `plan` and `report` use a deterministic model simulator, with no network and
  no credentials;
- `retrieve` reads bundled fixtures;
- `process` runs a fixed tool in an agentOS VM with CPU, heap and time limits
  and one typed host function;
- `publish` calls the publisher with a durable idempotency key.

Each stage is a RivetKit workflow step.

## Quick start

```sh
pnpm install --frozen-lockfile
pnpm demo
```

`pnpm demo` starts all four processes, prints the dashboard URL
(http://127.0.0.1:4580), and runs the deterministic demonstration:
1. the workflow publishes;
2. the worker SIGKILLs itself before recording the publish;
3. the supervisor starts a new worker;
4. the new worker finds the existing operation record, reuses its receipt
   without a second publish request, and completes the workflow.

Stop with `Ctrl-C` or `pnpm down`. Requirements: Node `^22.20.0 || >=24.5.0`
(tested on 26.15.0), pnpm 10, macOS. More detail in [docs/DEMO.md](docs/DEMO.md).

## Failure scenarios

Thirteen scenarios, each checked expected-versus-observed from recorded data.
All 13 matched in two full runs on the final code on macOS, one of them from a
fresh clone of this repository. Details and per-scenario numbers: [docs/FAILURE_SCENARIOS.md](docs/FAILURE_SCENARIOS.md).

| | Scenario | Failure |
|---|---|---|
| A | Normal execution | — |
| B | Concurrent duplicate submissions | — |
| C | Transient model failure, bounded retries | simulated |
| D | Interrupted model stream | simulated |
| E | Worker SIGKILL during an active agentOS VM tool | **real** |
| F | Worker SIGKILL after the tool, before its checkpoint | **real** |
| G | Worker and engine killed, recovered from the same storage | **real** |
| H | Worker SIGKILL after the publisher commits | **real** |
| I | Publisher commits, response lost | simulated |
| J | Publisher process killed and restarted | **real** |
| K | Terminal guest tool failure | simulated |
| L | Large tool arguments, and over-limit rejection | — |

## What is guaranteed, and what is not

- **Workflow durability (RivetKit).** Completed steps are replayed after a
  worker or engine crash. The interrupted step runs again: stages are
  **at-least-once**, and every re-run is recorded.
- **Side-effect deduplication (the publisher).** The simulated publishing
  service deduplicates supported operations using durable idempotency keys
  (20 concurrent same-key requests produce one operation). An uncertain publish
  (timeout, dropped response, crash after commit) is resolved by **looking the
  key up**, never by assuming failure. This is not exactly-once execution in
  general, and it relies on the external service supporting keys or lookups.
- **Terminal failures stay terminal.** Continuum guards this itself; see the
  finding below.
- **Not guaranteed:** production readiness, exactly-once execution, more than
  one worker, durability across power loss, or platforms other than the two
  tested.

Full contract: [docs/RELIABILITY_CONTRACT.md](docs/RELIABILITY_CONTRACT.md).

## Measured recovery

After a worker SIGKILL, the workflow resumes **12.4–15.6 s** later on macOS and
**13.2–15.6 s** later on Linux (5 trials per scenario per platform, plus
supervised runs on macOS). On macOS it takes **about 20 s** if the engine is
killed before the worker.

| Phase (median, ms after kill) | macOS: crash after publish | Linux: crash after publish | macOS: worker + engine killed | Linux: worker + engine killed |
|---|---|---|---|---|
| Replacement worker ready | 393 | 4,190 | 2,361 | 4,196 |
| Engine declares the worker gone | 12,197 | 12,110 | 12,174 | 12,099 |
| Workflow completed | 15,310 | 14,755 | 15,479 | 15,264 |

On macOS, a killed worker leaves its engine running and the replacement reuses
it, so the replacement is ready in about 0.4 s. On Linux, the replacement took
2.3–4.3 s, and the old engine logged no disconnect. Both are consistent with
the engine dying with the worker (the engine's parent-death signal is
Linux-only), so a new engine starts. The engine's loss decision lands at about
12.1–12.2 s on both platforms.

- **Confirmed (source):** the engine waits `node_lost_threshold` (7 s, set by
  RivetKit's local-engine launcher) plus a constant 5 s margin before moving a
  dead worker's actors. There is no supported setting to shorten it safely,
  and Continuum does not try.
- **Supported, not fully verified:** after that, the actor restarts only when a
  request arrives. With a request already waiting, that adds about 0.2 s; when
  reads must first recover the index actor, about 3 s.
- **Hypothesis:** the slower recovery when the engine dies first comes from
  heartbeat-based loss detection.

## Findings

- **RivetKit `CriticalError` steps re-execute after a restart (classification
  A: violates the documented "should not retry"; not yet reported upstream).**
  In `@rivetkit/workflow-engine` 3.1.3, a step that threw `CriticalError` runs
  again when the workflow re-runs on its persisted state, if attempts ≤
  `maxRetries` (default 3). It reproduced at engine level with no actors (5/5
  repeats) and with RivetKit actors after a clean shutdown (5/5) and after a
  SIGKILL (5/5), on macOS. On Linux, the guard test observed the engine
  re-entering a terminally failed stage. Reproductions are in `spikes/`, and the evidence is in
  [docs/ENGINEERING_NOTES.md](docs/ENGINEERING_NOTES.md#the-criticalerror-finding).
- **Recovery needs a request.** A one-shot recovery sweep could time out before
  the engine moved the actor. Continuum's sweep now retries, and a test proves
  recovery with no client polling.

## Screenshots

| | |
|---|---|
| ![Overview](docs/screenshots/overview.png) | ![Laboratory](docs/screenshots/laboratory.png) |
| ![Publisher records](docs/screenshots/publisher.png) | [Full workflow timeline: crash, recovery, reconciliation, outcome](docs/screenshots/workflow-crash-recovery-trace.png) |

## Validation

- **macOS arm64, Node 26.15.0:** 71 tests in 10 files (unit, real-process
  integration, chaos, supervisor and Playwright browser tests), all passing in
  the final runs.
- **Linux x86_64 (Ubuntu 26.04.1, Node 24.22.3), GitHub Actions:** 71/71 tests
  passed, recovery trials ran, and no Continuum process remained.
  [Run 48965479704](https://github.com/SparshSunilNaik/continuum-lab/actions/runs/48965479704).

Details: [docs/VALIDATION.md](docs/VALIDATION.md).

| Command | Purpose |
|---|---|
| `pnpm demo` / `pnpm up` / `pnpm down` / `pnpm status` | Run with or without the demo scenario; stop; inspect owned processes |
| `pnpm lab:all` | Run all 13 scenarios against a running instance |
| `pnpm trials <scenario> <n>` | Recovery-latency trials |
| `pnpm test` | The full test suite (about 3 minutes) |
| `pnpm typecheck && pnpm typecheck:dashboard` | Static checks |

## Documentation

[Architecture](docs/ARCHITECTURE.md) · [Reliability contract](docs/RELIABILITY_CONTRACT.md) · [Failure scenarios](docs/FAILURE_SCENARIOS.md) · [Validation](docs/VALIDATION.md) · [Upstream integration](docs/UPSTREAM_INTEGRATION.md) · [Engineering notes](docs/ENGINEERING_NOTES.md) · [Known limitations](docs/KNOWN_LIMITATIONS.md) · [Demo](docs/DEMO.md)

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
