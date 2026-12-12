# Demo

Everything runs locally on 127.0.0.1 and needs no credentials, network access or
paid service.

## Start

```sh
pnpm install --frozen-lockfile
pnpm demo
```

`pnpm demo` runs `continuum up --demo`, which does the following:

1. Starts the **supervisor**, a long-lived process that owns everything else and
   serves the dashboard at <http://127.0.0.1:4580>.
2. Starts the **publisher**, the simulated external service. It is its own
   process with its own SQLite file, at `127.0.0.1:4581`.
3. Starts the **worker**. The worker starts RivetKit, which spawns the Rivet
   Engine on `127.0.0.1:6460`. The worker then hosts the workflow actors and
   creates agentOS VMs for the processing tool.
4. Enables the reliability laboratory. Failure injection is local only.
5. Runs the deterministic demonstration, scenario **H**:
   1. a research workflow completes its first stages, including the agentOS VM
      tool;
   2. it publishes through the independent publisher, which commits the
      operation;
   3. the worker sends itself `SIGKILL` at the post-commit fault point, before
      the workflow records the result: a real process termination;
   4. the supervisor starts a replacement worker;
   5. RivetKit moves the workflow actor to the new worker. The interrupted
      publish attempt re-runs, looks the idempotency key up in the publisher,
      and **reconciles** the existing receipt without sending a second publish
      request;
   6. the workflow completes;
   7. the terminal prints the lifecycle events and the expected-versus-observed
      checks, all computed from recorded data.

Example output (macOS, 2026-12-12):

```
Continuum is running. Dashboard: http://127.0.0.1:4580
Demo: H. Worker SIGKILL after the publisher commits
Workflow lab-crash-after-publish-mxk7m60r started; follow it at http://127.0.0.1:4580/#/workflows/lab-crash-after-publish-mxk7m60r
  +0.7s worker_exited {"pid":14501,"signal":"SIGKILL"}
  +0.7s engine_survived_worker_exit {"pid":14503}
  +1.2s worker_ready {"pid":14649}
  +1.2s engine_observed {"pid":14503}
  +1.2s worker_replaced {"pid":14649}
  +13.6s workflow completed
  PASS final status: expected completed, observed completed
  PASS publisher operation records: expected 1, observed 1
  PASS publish requests that created an effect: expected 1, observed 1
  PASS publish requests (no second request): expected 1, observed 1
  PASS reconciled: expected 1, observed 1
```

The 12–13 s between the replacement worker being ready and the workflow
completing is real. It is the Rivet Engine deciding that the killed worker is
gone, and Continuum does not shorten or hide it. See
[RELIABILITY_CONTRACT.md](RELIABILITY_CONTRACT.md#recovery-latency).

## Explore

- **Overview:** workflow counts, recovered workflows, recovery latency from
  recorded events, publisher counts, and the processes that are running.
- **Workflows:** search and filter, then open a workflow to see its stages,
  recovery history, the evidence trace (one column per worker process, with
  real crashes and simulated faults labelled separately), its publisher records
  and its stage outputs.
- **Laboratory:** run any of the 13 scenarios (A–L), each with live progress
  and expected-versus-observed checks. `pnpm lab:all` runs all of them from
  the command line.
- **Publisher:** operation records, idempotency keys, the request log, and
  duplicate requests.
- **System:** dependency versions, process state, persistence locations and
  limitations.

## Stop

Use `Ctrl-C` in the demo terminal, or run `pnpm down` from another terminal.
The supervisor stops the worker, the publisher and the Rivet Engine. It
terminates only processes whose ownership record still matches: same pid, same
OS start time and same command. It never kills by process name. `pnpm status`
shows the owned processes.

Data persists in `.continuum/data/`. To start from scratch, stop Continuum and
delete that directory.

## Without the laboratory

`pnpm up` starts the same processes with failure injection disabled. The
dashboard then shows the laboratory controls as disabled, with the reason.
