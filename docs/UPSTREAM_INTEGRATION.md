# Upstream integration

Verified on 2026-12-12. All versions are pinned exactly in `package.json` and
`pnpm-lock.yaml`.

## Versions

| Component | Version | License | Notes |
|---|---|---|---|
| `rivetkit` | 3.1.3 (npm `latest`, published 2026-12-10) | Apache-2.0 | Source: rivet-dev/rivet tag `v3.1.3` (`b5cd937ba`); the published `src` is identical to the tag |
| `@rivetkit/workflow-engine` | 3.1.3 | Apache-2.0 | Direct dependency so `CriticalError` is the same class RivetKit checks |
| `@rivetkit/engine-cli` (transitive) | 3.1.3 | — | Supplies the `rivet-engine` binary (darwin and linux) |
| `@rivet-dev/agentos-core` | 0.4.9 (npm `latest`, published 2026-11-19) | Apache-2.0 | Embedded agentOS; the package RivetKit's official example uses |
| `@rivet-dev/agentos-runtime-sidecar-darwin-arm64` (transitive) | 0.4.9 | Apache-2.0 | Native sidecar binary `agentos-native-sidecar` |
| `zod` | 4.6.7 | MIT | |
| Node.js | 26.15.0 (tested); RivetKit requires `^22.20.0 \|\| >=24.5.0` | | `node:sqlite` is built in |
| Platform | macOS 27.2.1 arm64 (tested) | | |

### Package selection

- **`@rivet-dev/agentos` was not chosen.** Its npm `latest` (0.4.9) is the
  generated client for agentOS's *hosted* Rust actor. Its README states that the
  hosted actor "does not expose host functions, host paths, or local software
  sources". Its `0.5.0-rc.6` release candidate contains the embedded library. I
  evaluated it and it worked, but it is a pre-release that also pins
  `rivetkit@3.0.7`, which would install a second RivetKit copy.
- **`@rivet-dev/agentos-core` 0.4.9 is the stable embedded library.**
  RivetKit's `rivetkit/agent-os` export is now a stub that throws "removed. Use
  `@rivet-dev/agentos-core` … or `@rivet-dev/agentos`"
  (`rivetkit-typescript/packages/rivetkit/src/agent-os/index.ts`).
- **No unmerged patches are used.** Continuum doesn't depend on any of the
  author's open agentOS PRs (#2198, #2199, #2200).

## RivetKit contracts used (verified against source and by experiment)

Source paths are relative to `rivetkit-typescript/packages/` at `v3.1.3`.

| Contract | Source | Verified by |
|---|---|---|
| `actor({ db, onCreate, run, actions })`, `setup({ use, startEngine, engineHost, enginePort, startServices, shutdown })`, `registry.startAndWait()`, `registry.shutdown()` | `rivetkit/src/registry/index.ts`, `registry/config/index.ts` | running worker |
| Local mode spawns `rivet-engine` as a child process. Storage root is `RIVETKIT_STORAGE_PATH`; the gateway binds `engineHost:enginePort`; the engine also uses `enginePort + 1` (internal peer listener, always 127.0.0.1) and `enginePort + 10` (metrics) | `rivetkit-rust/packages/engine-process/src/lib.rs` | `lsof`: 127.0.0.1:6460 and 127.0.0.1:6461 |
| If an engine is already healthy on the endpoint, a new registry reuses it. `shutdown()` stops only an engine the registry spawned | engine-process `lib.rs` | e2e and probes |
| `onCreate(c, input)` receives `getOrCreate(key, { createWithInput })` | `rivetkit/src/actor/config.ts` | e2e |
| `c.db.execute(sql, ...args)`; durable once it resolves | `src/common/database/config.ts`; docs `actors/deprecated/state.mdx` | crash tests |
| `run: workflow(fn)`; `ctx.step` / `ctx.tryStep({ name, run, maxRetries, retryBackoffBase, retryBackoffMax, timeout })`; the step callback gets a context with `db` | `src/workflow/mod.ts`, `src/workflow/context.ts`, `workflow-engine/src/types.ts` | e2e |
| `tryStep` default catch: `critical`, `timeout`, `exhausted` | `workflow-engine/src/context.ts` | e2e (C, D) |
| `CriticalError` is not retried | `workflow-engine/src/errors.ts`, `context.ts` | e2e (C, D) |
| Step results are committed only after success. A step interrupted before commit re-runs on resume (at-least-once) | `workflow-engine/src/context.ts` | `spikes/rivet-probe.ts`; e2e (E, F) |
| The workflow resumes when the actor wakes; a request wakes it | `docs/actors/lifecycle.mdx` | probe, e2e (E) |
| `UserError` (from `rivetkit/errors`) is public and carries `code` to the client; a plain `Error` thrown in an action reaches the client as a non-public "An internal error occurred" | `src/actor/errors.ts` | e2e (B) |
| `c.state` and queues are deprecated in 3.x; state saves are throttled (`stateSaveInterval`, default 1 s) | `src/actor/config.ts`, `rivetkit-core/src/actor/state.rs`, docs `deprecated/state.mdx` | not used |

### Restart experiment (`spikes/rivet-probe.ts`)

A three-step workflow where step two waits 4 s:

- The worker was SIGKILLed during step two.
- A new worker process started. The engine had survived as an orphan and was
  reused.
- Step one was replayed from history: its database row was not duplicated, and
  its recorded output (`one-done`) reached step three.
- Step two ran again in the new process (`two:start` appears twice). That's
  at-least-once.
- The workflow completed about 11 s after the restart.
- After stopping the worker, killing the engine and starting a fresh engine on
  the same storage path, all rows and history were still present.

## agentOS contracts used (verified by experiment)

| Contract | Verified by |
|---|---|
| `AgentOs.create({ defaultSoftware, limits: { jsRuntime: { v8HeapLimitMb, cpuTimeLimitMs } }, hostFunctions })` | tool tests |
| Host functions: `{ collection: { fn: { inputSchema: zod, execute } } }`; guest JavaScript sees `collection.fn(input)` as an async global, and a schema violation rejects in the guest (`HostFunctionInputSchemaViolation`) | `spikes/agentos-probe.mjs` |
| `vm.javascript.execute(source, { timeoutMs, env, output: { capture: "all" } })` returns `{ exitCode, outcome, error?, stdout, stderr }`. Without `output.capture` the stdout field is empty. The `output` option is not in the 0.4.9 `CodeExecutionOptions` type, so Continuum casts it | probe |
| Wall-clock timeout gives `outcome: "timed_out"`, `exitCode: 137`, SIGKILL; the CPU budget gives exit 1 with "Script execution exceeded the CPU-time budget (limits.jsRuntime.cpuTimeLimitMs)" | tool tests |
| Guest isolation: no host paths (`/Users` invisible), `os.homedir()` is `/home/agentos` | probe |
| `vm.dispose()` returns in a few ms; no sidecar remains after the Node process exits | tool tests, e2e cleanup |
| VM creation: about 1.4–1.8 s cold (first VM in a process), about 20–90 ms warm with `defaultSoftware: false` | probes |

## Observations that are not defect reports

These were seen during integration and are recorded so they aren't
rediscovered. None has been reported upstream, and none is claimed as an
upstream defect.

1. **On macOS, SIGKILL of the Node process orphans the engine** (parent pid 1).
   The next registry reuses it. This is documented in engine-process source:
   the parent-death signal is Linux-only.
2. **The engine's lifetime belongs to the process that spawned it.** A second
   worker that reused the engine loses it when the first worker shuts down
   cleanly. This follows from the documented reuse rule (Continuum: run one
   worker at a time).
3. **Orphaned "Services" process.** Once, an orphaned `rivet-services` process
   (fixed port 127.0.0.1:8642), left by a SIGKILLed worker whose temporary
   storage directory had since been deleted, made the next worker fail with
   `Services failed to start: process exited with status 1`. A minimal
   reproduction where the storage directory still existed did **not** fail;
   the new worker started normally. Not reproduced minimally; mitigated by
   `startServices: false`.
4. **Default signal handlers.** One early probe appeared to leave a spawned
   engine running after SIGTERM. Two clean trials with fresh storage stopped
   both the engine and services. Not reproduced, so not a finding.
5. **agentOS sidecar orphan.** One trial appeared to show an
   `agentos-native-sidecar` surviving its parent's SIGKILL. Six repeated trials
   showed none, and the end-to-end cleanup check passes. Not reproduced, so
   not a finding.
