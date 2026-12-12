/**
 * Runs every laboratory scenario against a running supervisor (`pnpm demo` or
 * `CONTINUUM_ENABLE_FAULTS=1 pnpm up`), one at a time, through the same HTTP
 * API the dashboard uses, and prints the expected-versus-observed checks.
 *
 *   node --import tsx scripts/lab-run-all.ts [baseUrl] [scenario ...]
 */
const base = process.argv[2] ?? "http://127.0.0.1:4580";
const only = process.argv.slice(3);

type Run = { runId: string; scenario: string; workflowId: string; settled: boolean; pass: boolean; status: string; error?: string; checks: Array<{ name: string; expected: string; observed: string; pass: boolean }> };

async function json<T>(path: string, init?: RequestInit): Promise<T> {
	const response = await fetch(`${base}${path}`, init);
	const body = await response.json();
	if (!response.ok) throw new Error(`${path}: ${response.status} ${JSON.stringify(body)}`);
	return body as T;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const { scenarios } = await json<{ scenarios: Array<{ id: string; letter: string; title: string; failure: string }> }>("/api/lab/scenarios");
const results = [];
for (const scenario of scenarios.filter((s) => only.length === 0 || only.includes(s.id))) {
	// Wait for a worker before each run (crash scenarios replace it).
	for (;;) {
		const sys = await json<{ processes: { worker: { alive: boolean } } }>("/api/system");
		if (sys.processes.worker.alive) break;
		await sleep(250);
	}
	const started = Date.now();
	const run = await json<Run>("/api/lab/runs", { method: "POST", headers: { "content-type": "application/json", "x-continuum-lab": "1" }, body: JSON.stringify({ scenario: scenario.id }) });
	let current: Run | undefined;
	while (Date.now() - started < 180_000) {
		await sleep(500);
		current = (await json<Run[]>("/api/lab/runs")).find((r) => r.runId === run.runId);
		if (current?.settled || current?.error) break;
	}
	const ms = Date.now() - started;
	const line = { letter: scenario.letter, scenario: scenario.id, failure: scenario.failure, workflowId: current?.workflowId, status: current?.status, pass: current?.pass ?? false, settleMs: ms, error: current?.error, failedChecks: current?.checks.filter((c) => !c.pass) };
	results.push(line);
	process.stdout.write(`${JSON.stringify(line)}\n`);
}
const failed = results.filter((r) => !r.pass);
process.stdout.write(`\n${results.length - failed.length}/${results.length} scenarios matched their expected behaviour\n`);
process.exitCode = failed.length ? 1 : 0;
