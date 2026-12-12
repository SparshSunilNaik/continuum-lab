# Known limitations

Continuum is a local reliability laboratory. It is not production-ready.

## Reliability scope

- **At-least-once stages.** An interrupted stage re-runs. Only the publish
  stage reconciles. The `process` stage re-executes its VM tool, which is
  harmless here because the tool is pure.
- **Deduplication is local to the publisher.** It deduplicates by idempotency
  key within itself. It is not exactly-once execution in general, and the
  pattern only works for services that expose lookups or idempotency.
- **Tested against process termination only.** Not against OS crashes or power
  loss; the engine's fsync behaviour has not been established.
- **Recovery takes about 15 s after a worker crash.** That is the engine's 12 s
  loss decision plus actor restart (RELIABILITY_CONTRACT.md). There is no
  supported setting to shorten it safely, and Continuum does not try.
- **One worker at a time.** There is no multi-worker coordination. A second
  worker that reused another worker's engine would lose it when that worker
  stopped.
- **Restart budget.** The supervisor replaces a crashed worker at most 6 times
  in 120 s, then stops replacing it and records `restart_budget_exhausted`.
- **Recovery needs a running worker.** The sweep runs at worker start. It is
  bounded at 120 s and scales linearly with the number of indexed workflows.
- **The upstream replay behaviour is guarded at stage level.** Continuum blocks
  re-execution of a stage already recorded as failed (UPSTREAM_INTEGRATION.md,
  finding 1). A step that fails terminally *before* its failure is recorded
  (for example, the worker dies in between) can still be re-run once.

## Simulated components

- **The model is a deterministic simulator.** Its outputs are labelled as such
  in the dashboard. There is no real LLM adapter.
- **Simulated faults are labelled.** Publisher faults are queued in the
  publisher process's memory and lost if it restarts. Model, tool and crash
  faults are stored with the workflow.
- **Research sources are bundled demo fixtures.**

## agentOS integration

- **One VM per tool call.** The first VM in a worker takes about 1.4–1.8 s to
  create, later ones 20–90 ms.
- **The guest tool is a fixed script shipped with Continuum.** Model-generated
  code is never executed.
- **The tool-input limit (1 MiB) is Continuum's own.** agentOS 0.4.9 did not
  apply `maxProcessEnvBytes` to a top-level `execute` environment.
- **Not tested:** memory-limit exhaustion and network-permission denials.

## Dashboard

- **Polling, not streaming.** It polls every 2 s.
- **Stale data while a worker is replaced.** Actor reads wait for the engine to
  move the actor, so until then the last snapshot is shown, marked stale.
- **Only catalogued scenarios.** The lab offers the 13 scenarios and no
  arbitrary process controls.
- **Not built for remote access or authentication.** Everything binds to
  127.0.0.1.

## Platform and environment

- **Only macOS arm64 is tested** (Node 26.15.0). **Linux is not validated:**
  the CI workflow exists but has not been run (VALIDATION.md). The upstream
  native binaries exist for Linux x64 and arm64. Windows is unsupported by
  RivetKit's native binaries.
- **Orphaned engine on macOS.** A worker SIGKILL leaves the engine running; the
  supervisor records and reuses or stops it.
- **Fixed ports.** Development uses 4580, 4581 and 6460–6470. Each test suite
  uses its own block. Startup refuses if an unknown process holds a port.
- **`pnpm install` warning.** It ignores `cbor-extract`'s build script, and
  `cbor-x` uses its JavaScript fallback.
