# Continuum

Continuum is a local reliability laboratory for durable agent execution. A
research agent runs as a [RivetKit](https://rivet.dev) workflow actor and
executes its processing tool inside an [agentOS](https://rivet.dev/agentos) VM.
It publishes its report through an independent simulated service that
deduplicates by durable idempotency key. A supervisor, a dashboard and
13 failure scenarios show what survives real process crashes, what re-runs, what
is reconciled, and how long recovery takes.

It is a reference application and test bed, **not** a production system. See
[docs/KNOWN_LIMITATIONS.md](docs/KNOWN_LIMITATIONS.md). Continuum is
independent and not affiliated with Rivet.

## Quick start

```sh
pnpm install --frozen-lockfile
pnpm demo        # starts everything, opens nothing, prints http://127.0.0.1:4580
# Ctrl-C (or `pnpm down` from another terminal) stops every process it started
```

`pnpm demo` runs the deterministic crash-after-publish scenario and prints the
evidence. The walkthrough is in [docs/DEMO.md](docs/DEMO.md). No credentials,
network access or paid services are needed.

## What runs

| Process | Role |
|---|---|
| Supervisor (`pnpm up`) | Owns the other processes and replaces a crashed worker. Serves the dashboard and API on 127.0.0.1:4580 and runs lab scenarios. |
| Worker | RivetKit 3.1.3 registry. Hosts the `researchWorkflow` and `workflowIndex` actors and creates agentOS VMs (`@rivet-dev/agentos-core` 0.4.9). |
| Rivet Engine | Spawned by RivetKit on 127.0.0.1:6460. Places actors and stores actor SQLite and workflow history. |
| Publisher | The simulated external service: an HTTP process on 127.0.0.1:4581 with its own SQLite file. |

The workflow has five stages: `plan` (deterministic model), `retrieve`
(bundled fixtures), `process` (agentOS VM), `report` (deterministic model) and
`publish` (independent publisher). Each stage is a RivetKit workflow step.
Completed steps replay after a restart; the interrupted one re-runs.

## Guarantees in one paragraph

Workflow progress is durable at step granularity, and stages run at least
once. The simulated publishing service deduplicates supported operations using
durable idempotency keys. That does not imply exactly-once execution for
arbitrary external services. An uncertain publish (timeout, dropped response,
or a crash after commit) is resolved by looking up the key, never by assuming
failure. After a worker crash, recovery takes about 15 s, measured and
explained. Details: [docs/RELIABILITY_CONTRACT.md](docs/RELIABILITY_CONTRACT.md).

## Commands

| Command | Purpose |
|---|---|
| `pnpm demo` | Supervisor with the lab enabled, plus the scenario H demonstration |
| `pnpm up` / `pnpm down` / `pnpm status` | Start, stop (identity-verified) and inspect the owned processes |
| `pnpm cli create --topic … --question … --destination …` | Submit a workflow |
| `pnpm cli list \| show <id> \| history <id> \| operations \| health` | Inspect |
| `pnpm lab:all` | Run all 13 scenarios against a running supervisor and print the checks |
| `pnpm trials <scenario> <n>` | Recovery-latency trials (`self_crash_after_publish`, `external_kill_mid_stage`, `full_restart`) |
| `pnpm test` | All tests: unit, integration, end-to-end, chaos, supervisor and browser |
| `pnpm typecheck && pnpm typecheck:dashboard` | Static checks |

Configuration is read from environment variables. Every default is listed in
[.env.example](.env.example), and every service binds to 127.0.0.1.

## Requirements

- Node.js `^22.20.0 || >=24.5.0`. Tested with 26.15.0 on macOS and 24.x on
  Linux CI.
- pnpm 10.
- macOS (arm64 or x64) or Linux (x64 or arm64).
- The browser tests use Playwright's Chromium (`pnpm exec playwright install
  chromium`), or a locally installed Chrome.

## Documentation

- [Architecture](docs/ARCHITECTURE.md): processes, ownership, actors, publisher, dashboard
- [Reliability contract](docs/RELIABILITY_CONTRACT.md): persistence boundaries, guarantees and recovery latency
- [Failure scenarios](docs/FAILURE_SCENARIOS.md): A–L, expected versus observed
- [Validation](docs/VALIDATION.md): tests, macOS and Linux results, CI
- [Upstream integration](docs/UPSTREAM_INTEGRATION.md): verified RivetKit and agentOS contracts, findings
- [Known limitations](docs/KNOWN_LIMITATIONS.md)
- [Demo](docs/DEMO.md)

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
