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

## Final local acceptance (Session 08)

Performed from a **fresh clone** of the repository with `pnpm install
--frozen-lockfile`:

| Check | Result |
|---|---|
| `pnpm demo` starts supervisor, publisher, worker and engine | pass (`pnpm status` lists all four, alive) |
| Dashboard loads; empty states on a fresh data directory | pass: overview, workflows, laboratory and publisher each show their empty state |
| Normal workflow completes | pass (0.5 s) |
| Post-publish worker crash recovers | pass: the worker was SIGKILLed at +1.6 s, replaced at +2.0 s, and the workflow completed at +14.6 s; 5/5 checks |
| The publisher keeps its operation record; the recovered workflow reuses the receipt | pass: the workflow's `receiptId` equals the publisher's single record (`request_count` 1, requests `["created"]`); history shows `publish_committed` and `injected_crash` in worker 12565, then `publish_reconciled` in worker 13109 |
| Dashboard metrics match persisted records | pass: the dashboard, the CLI's actor reads and a direct read of `publisher.sqlite` agree (2 workflows, 2 operations, 2 `created`) |
| All 13 scenarios | 13/13 matched |
| `pnpm down` stops only owned processes and frees the ports | pass: all 4 owned pids gone, an unrelated process left running, ports 4580/4581/6460/6461/6470 free, no Continuum process remaining |
| Recovery with no dashboard or client polling | pass (`chaos: recovery needs no client`) |
| Keyboard and accessibility review | pass: skip link first and visible on focus; Tab order is skip link, five navigation links, appearance toggle; 2 px focus ring with a 2 px gap; no unlabelled controls; every status has a word; `lang="en"`; one `h1` per view |
| Responsive layout | 1440, 834 and 390 px inspected in dark and light (Session 07, unchanged code) |

## Linux (CI)

`.github/workflows/ci.yml` uses Actions pinned to full commit SHAs,
`contents: read` permissions, `persist-credentials: false` and a manual
trigger. It runs on `ubuntu-latest` with Node 24 and pnpm 10.13.1, with a
40-minute bound, and covers:
- recording the environment;
- a frozen install;
- static and type checks;
- installing Playwright's Chromium;
- unit, integration, end-to-end, chaos, supervisor and browser tests;
- 5 recovery trials per scenario;
- a check that fails if any Continuum-owned process survives;
- an artefact upload.

**Status: not run. Linux is not validated.** The account's Actions usage could
not be checked (the gh token lacks the `user` scope), and the owner chose not to
start a run, to avoid any cost uncertainty. No local Linux environment
(container runtime) was available either. To run it:
`gh workflow run ci -R SparshSunilNaik/continuum-lab`.

The lockfile resolves the Linux native packages (x64 and arm64) for the engine
CLI, RivetKit's native module and the agentOS sidecar. **Expected difference,
to verify:** the engine's parent-death signal is Linux-only, so a SIGKILLed
worker may not leave an orphaned engine on Linux. The supervisor handles both
cases.
