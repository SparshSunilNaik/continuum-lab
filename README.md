# Continuum

Continuum is a local-first laboratory for durable agent execution. A research
agent runs as a [RivetKit](https://rivet.dev) workflow actor, executes its
processing tool inside an [agentOS](https://rivet.dev/agentos) VM, and publishes
its report through a simulated external service with durable idempotency keys.
Failure injection and real process crashes show what survives, what re-runs and
what is reconciled.

It is a reference application and test bed, **not** a production system. See
[docs/KNOWN_LIMITATIONS.md](docs/KNOWN_LIMITATIONS.md).

## What it demonstrates

- A RivetKit 3.1.3 actor coordinates a five-stage workflow (`plan`, `retrieve`,
  `process`, `report`, `publish`). Each stage is a RivetKit workflow step whose
  result is persisted. A restarted worker replays completed steps and re-runs
  the interrupted one.
- `process` runs in a fresh agentOS VM (`@rivet-dev/agentos-core` 0.4.9). The VM
  has CPU, heap and wall-clock limits, and its only host access is one typed
  host function that reads bundled fixtures.
- A deterministic model simulator gives the same output for the same task, with
  structured validation, simulated streaming and injected failures. It needs no
  network and no credentials.
- A simulated publisher stores operation records in its own SQLite file. It
  deduplicates by idempotency key and supports reconciliation after an
  uncertain result or a crash.
- An append-only execution history per workflow records stage, attempt, pid,
  outcome, error category and recovery notes.

## Requirements

- Node.js `^22.20.0 || >=24.5.0`. Developed and tested on Node 26.15.0. The
  publisher uses the built-in `node:sqlite`.
- pnpm 10.
- macOS (arm64 or x64) or Linux (x64 or arm64 glibc). RivetKit's engine and the
  agentOS sidecar ship native binaries only for these platforms. Only macOS
  arm64 has been tested.

## Setup

```sh
pnpm install --frozen-lockfile
cp .env.example .env   # optional; every value shown is already the default
```

`pnpm install` prints a warning that it ignored the `cbor-extract` build script.
That's expected: `cbor-x` falls back to its JavaScript implementation.

## Run

```sh
pnpm dev        # worker + local HTTP API on 127.0.0.1:4580 (spawns the Rivet Engine on 127.0.0.1:6460)
```

In another terminal:

```sh
pnpm cli create --topic "idempotency and recovery" \
  --question "How do idempotency keys make retries safe after a crash?" \
  --destination team-wiki
pnpm cli list
pnpm cli show <workflowId>
pnpm cli history <workflowId>
pnpm cli stage <workflowId> report
pnpm cli operations
pnpm cli health
```

The same data is available over HTTP:

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/health` | Checks the engine, the workflow index and the publisher store |
| `GET` | `/workflows` | Lists workflows with their stage summary |
| `POST` | `/workflows` | Submits a workflow: `{"task": {...}, "workflowId"?: "..."}` (idempotent) |
| `GET` | `/workflows/:id` | Status, stages and result |
| `GET` | `/workflows/:id/history` | Execution events |
| `GET` | `/workflows/:id/stages/:stage` | Recorded output of a stage |
| `GET` | `/operations[?key=...]` | Publisher operation records and request log |

`Ctrl-C` stops the worker cleanly. It shuts down the RivetKit registry, which
stops an engine the worker started, and then closes the publisher store.

### Failure injection (local only)

With `CONTINUUM_ENABLE_FAULTS=1` set for both the worker and the CLI,
`create --faults '<json>'` attaches a fault plan to a workflow. The HTTP API
never accepts fault plans. For example:

```sh
CONTINUUM_ENABLE_FAULTS=1 pnpm cli create --topic "crash test" --question "What survives a crash?" \
  --destination wiki --faults '{"crash":{"point":"after_publish_commit","attempts":[1]}}'
# the worker SIGKILLs itself after publishing; start it again with `pnpm dev`
```

The fault schema is in [src/workflow/faults.ts](src/workflow/faults.ts).

## Demo

```sh
pnpm demo
```

The demo starts real worker processes in a temporary directory with its engine on port 6540.
It runs a normal workflow, a duplicate submission, a transient model failure, a
tool failure inside the VM, and a crash after publish (a real SIGKILL followed
by restart and reconciliation). It prints each workflow's timeline and then
removes everything it created.

## Tests

```sh
pnpm test              # all 41 tests (about 90 s; starts real engines, workers and VMs)
pnpm test:unit         # model, publisher and domain tests (under a second)
pnpm test:integration  # agentOS tool, HTTP API and end-to-end scenarios
pnpm typecheck
```

The tests start real processes and use ports 6500–6510, 6520–6530, 4591 and 4592 on
127.0.0.1. Test files run one at a time.

## Layout

```
src/
  actors/research-workflow.ts   workflow actor: stages, retries, crash points, execution records
  actors/workflow-index.ts      durable registry of submitted workflows (idempotent submission)
  api/operations.ts             client operations shared by the CLI and HTTP API; recovery sweep
  api/http.ts                   local HTTP API (127.0.0.1 only)
  model/                        model-provider interface and deterministic simulator
  tools/sandbox.ts              agentOS VM tool runner
  publisher/publisher.ts        simulated external publisher (own SQLite store)
  fixtures/                     bundled research sources
  workflow/                     task, plan and report schemas; error taxonomy; fault plans
  worker.ts, cli.ts, registry.ts, config.ts
tests/                          unit, integration and end-to-end tests; process harness
scripts/demo.ts                 demonstration
spikes/                         probes used to verify upstream behaviour (see docs/UPSTREAM_INTEGRATION.md)
docs/                           architecture, reliability contract, upstream integration, limitations
```

## Documentation

- [Architecture](docs/ARCHITECTURE.md)
- [Reliability contract](docs/RELIABILITY_CONTRACT.md): what is guaranteed, where, and how it was tested
- [Upstream integration](docs/UPSTREAM_INTEGRATION.md): verified RivetKit and agentOS contracts and versions
- [Known limitations](docs/KNOWN_LIMITATIONS.md)
