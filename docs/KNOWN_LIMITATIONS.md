# Known limitations

Continuum is an MVP reference application. It is not production-ready.

## Reliability scope

- **At-least-once stages.** Interrupted stages re-run. Only the publish stage
  has reconciliation. The `process` stage re-executes its VM tool, which is
  harmless here because the tool is pure.
- **Durability is tested against process termination only,** not against
  operating-system crashes or power loss. The local engine's fsync behaviour
  has not been established.
- **Resumption needs a running worker and a wake-up.** The worker's startup
  recovery sweep wakes every indexed workflow. There is no periodic sweep, and
  an actor only resumes when something touches it.
- **Failover latency.** After a worker crash, an interrupted workflow resumed
  about 15 s after the new worker was ready (measured 14.5–15.1 s over 3 demo
  runs). The cause of the delay beyond the engine's 7 s node-lost threshold
  has not been established.
- **One worker at a time.** A worker that reuses another worker's engine loses
  that engine when the other worker shuts down. Running several workers
  against one long-lived engine (`startEngine: false` with a separately managed
  engine) has not been implemented or tested.
- **Retry backoff** is RivetKit's step backoff (base 50 ms, maximum 400 ms) for
  in-process retries. After a restart, the next attempt starts immediately.
- **The recovery sweep scales linearly** with the number of indexed workflows,
  and listing calls every workflow actor. That's fine for a laboratory, not for
  large volumes.
- **The workflow index is a single actor.** It is a deliberate bottleneck
  for simplicity.

## Simulated components

- **The model is a deterministic simulator.** No real LLM adapter exists yet.
  The provider interface (`src/model/provider.ts`) is the extension point.
- **The publisher runs in the worker process** with its own SQLite file. Its
  persistence boundary is separate from RivetKit's storage, but it is not a
  separate network service. Publisher fault injections (`fail_before_commit`,
  `fail_after_commit`) are queued in memory and are lost if the worker
  restarts.
- **Faults are attempt-scoped and stored with the workflow,** so they apply
  deterministically after restarts. They are accepted only when
  `CONTINUUM_ENABLE_FAULTS=1`, and never over HTTP.

## agentOS integration

- **One VM per tool call.** The first VM in a process takes about 1.4–1.8 s to
  create; later ones about 20–90 ms. VMs are not pooled or kept per actor.
- **The guest tool is a fixed script shipped with Continuum.** Arbitrary or
  model-generated code is never executed.
- **The `output: { capture: "all" }` option** used with
  `vm.javascript.execute` is accepted by agentOS 0.4.9 at runtime but is not in
  its TypeScript type, so Continuum casts the options.
- **Not covered by tests:** network permissions (the default agentOS policy
  denies external networking) and memory-limit exhaustion.

## Platform and environment

- Tested only on macOS arm64 with Node 26.15.0. Linux is supported by the
  upstream binaries but untested here. Windows is unsupported by RivetKit's
  native binaries.
- On macOS, killing a worker with SIGKILL leaves the Rivet Engine running
  (parent-death signals are Linux-only). The next worker reuses it. The test
  harness and demo kill leftover engines by port.
- `pnpm install` ignores `cbor-extract`'s build script, and `cbor-x` uses its
  JavaScript fallback.
- `node:sqlite` may print an experimental warning on older Node versions.
- Tests bind fixed local ports: engines on 6500 and 6520, APIs on 4591 and
  4592, and the demo on 6540 and 4599. Each engine also uses its port + 1 and
  port + 10. Tests fail if any of these ports is taken.

## Not yet built

- The web dashboard.
- An optional real-LLM adapter.
- Additional failure scenarios: engine-only restart while the worker keeps
  running, a crash during VM execution (rather than after it), clock and timeout
  faults, and concurrent duplicate submissions racing each other.
- Linux validation.
