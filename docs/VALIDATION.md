# Validation

## Test suite

71 tests in 10 files. None are mocked. Integration tests run real worker,
publisher and supervisor processes, the Rivet Engine spawned by RivetKit 3.1.3,
real agentOS 0.4.9 VMs, and a real browser.

| File | Tests | What it exercises |
|---|---|---|
| `model.test.ts` | 5 | deterministic outputs, streaming, retryable and terminal model faults |
| `publisher.test.ts` | 5 | publisher store: dedup, persistence across reopen, conflict, request log |
| `domain.test.ts` | 5 | input validation, deterministic planning, report hashing, error classes, fault-plan validation |
| `dashboard-model.test.ts` | 4 | recovery-latency derivation from durable records; distribution summaries |
| `tool.test.ts` | 6 | real agentOS VMs: host function, guest exception, CPU budget, wall-clock timeout, invalid output, unknown source |
| `publisher-process.test.ts` | 6 | the publisher as its own process: 20 concurrent same-key requests, concurrent conflicts, SIGKILL and restart persistence, "not delivered" versus "uncertain", fault injection locked |
| `api.test.ts` | 3 | worker HTTP API: health, create, dedup, 409, inspect, 400/403/404/413 |
| `e2e.test.ts` | 17 | Session 06 scenarios A–F, full restart, cleanup |
| `chaos.test.ts` | 10 | B concurrent duplicates, D stream interrupt, E SIGKILL during an active VM (with orphan-sidecar check), I dropped and delayed responses, J publisher restart, L large and oversized input, the terminal-failure replay guard, recovery with no client, recovery instrumentation |
| `supervisor.test.ts` | 10 | ownership records, stale-metadata reclaim without touching an unowned process, single instance, port-conflict refusal, dashboard API contract, lab request protection, supervisor-driven crash recovery, **browser** (run a scenario from the Laboratory, follow it to the trace, keyboard navigation), `down` cleanup and freed ports, restart persistence, lab disabled in the API and the UI |

Barriers wait on recorded events (`waitFor` on history, lifecycle or log
events), never on fixed sleeps. The crash-sensitive scenarios ran in every full
run, in three standalone chaos runs, in two `pnpm lab:all` runs and in 15
recovery trials.

## macOS results (local)

Environment: macOS 27.2.1 (Darwin 27.2.0) arm64, Node 26.15.0, pnpm 10.13.1,
2026-12-12.

| Run | Result | Duration |
|---|---|---|
| Full suite, run 1 | 70/71. The one failure was the Session 06 cleanup test asserting that *no* agentOS sidecar existed machine-wide while the demo supervisor (another Continuum instance) legitimately held one. The test was narrowed to sidecars of the stopped worker plus orphans; it is not a product defect. | 185 s |
| Full suite, run 2 | **71/71** | 179 s |
| Full suite, run 3 | **71/71** | 174 s |
| `pnpm typecheck`, `pnpm typecheck:dashboard`, `node --check dashboard/app.js` | pass | — |
| `pnpm lab:all` (final code) | 13/13 scenarios matched their expected behaviour | — |
| Recovery trials (final code) | 15/15 completed; distributions in RELIABILITY_CONTRACT.md | — |

**Defects found and fixed during validation** (in Continuum unless stated):
- **Upstream:** a terminally failed step re-executes after a restart. The
  dashboard's K check caught it; it is now guarded.
- **Recovery depended on client polling.** The sweep made one attempt per
  workflow; it now retries.
- **Supervisor startup failure handling.** A RivetKit client created too early
  kept a failed `up` alive. A naive fix would have stopped another instance's
  engine; startup failure now cleans up only what the process itself started.
- **Dashboard.** Scroll position leaked across routes; the trace was clipped at
  narrow widths; a misleading "recovery gap" appeared after completion; the
  latency source and caption were wrong for external kills.

## Browser and visual acceptance

- **Automated** (`supervisor.test.ts`, Playwright 1.66.0). Locally with Chrome
  through `channel: "chrome"`; in CI with Playwright's Chromium.
- **Visual inspection.** The dashboard was rendered at 1440, 834 and 390 px in
  dark and light, and the screenshots were inspected. Both fonts loaded
  (`document.fonts.check` true for Plus Jakarta Sans Variable and Geist Mono
  Variable). Screenshots are in `docs/screenshots/`.
- **Not verified:** reduced-motion behaviour beyond the token stylesheet's
  global rule (the dashboard has no decorative motion); forced-colours mode;
  screen-reader announcements.

## Linux (CI)

`.github/workflows/ci.yml` runs on `ubuntu-latest` with Node 24 and pnpm
10.13.1, with a 40-minute bound. It covers:
- recording the environment;
- a frozen install;
- static and type checks of the server and dashboard;
- installing Playwright's Chromium;
- unit tests;
- integration, end-to-end, chaos, supervisor and browser tests;
- 5 recovery trials per scenario;
- a check that fails the job if any Continuum-owned process
  (`rivet-engine`, `agentos-native-sidecar`, `rivet-services`, `src/cli.ts`)
  survives;
- an artefact upload of the evidence.

**Status: not run.** The repository is private, and the account's Actions usage
couldn't be read (the gh token lacks the `user` scope). The owner chose not to
start a run in Session 07, so the workflow is `workflow_dispatch` only and
nothing triggers automatically. To run it: `gh workflow run ci -R
SparshSunilNaik/continuum-lab`. The lockfile already resolves the Linux native
packages (`@rivetkit/engine-cli-linux-x64-musl`,
`@rivet-dev/agentos-runtime-sidecar-linux-x64-gnu`).

**Expected Linux differences, to verify when it runs.** The engine's
parent-death signal is Linux-only, so a SIGKILLed worker may not leave an
orphaned engine on Linux the way it does on macOS. The supervisor handles both
cases.
