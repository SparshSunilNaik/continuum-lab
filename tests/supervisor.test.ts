import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { processStartTime } from "../src/supervisor/ownership.js";
import { launchBrowser } from "./support/browser.js";
import { pidsListeningOn, waitFor } from "./support/harness.js";

/**
 * The supervisor end to end: process ownership and cleanup, the dashboard API
 * contract, and browser acceptance of the critical dashboard workflows.
 */
const ROOT = resolve(import.meta.dirname, "..");
const ports = { engine: 6760, api: 4596, publisher: 4696 };
const base = `http://127.0.0.1:${ports.api}`;
const dataDir = mkdtempSync(join(tmpdir(), "continuum-supervisor-"));
const env = (faults: boolean) => ({
	...process.env,
	CONTINUUM_DATA_DIR: dataDir,
	CONTINUUM_ENGINE_PORT: String(ports.engine),
	CONTINUUM_API_PORT: String(ports.api),
	CONTINUUM_PUBLISHER_PORT: String(ports.publisher),
	CONTINUUM_ENABLE_FAULTS: faults ? "1" : "0",
});
const runDir = join(dataDir, "run");

function cli(args: string[], faults = true): { child: ChildProcess; out: string[]; exited: Promise<number | null> } {
	const child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], { cwd: ROOT, env: env(faults), stdio: ["ignore", "pipe", "pipe"] });
	const out: string[] = [];
	child.stdout?.on("data", (c: Buffer) => out.push(c.toString()));
	child.stderr?.on("data", (c: Buffer) => out.push(c.toString()));
	return { child, out, exited: new Promise((done) => child.once("exit", (code) => done(code))) };
}

async function up(faults = true) {
	const running = cli(["up"], faults);
	await waitFor(async () => (running.out.join("").includes("Continuum is running") ? true : undefined), 120_000, "supervisor ready");
	return running;
}

const json = async (path: string, init?: RequestInit) => {
	const response = await fetch(`${base}${path}`, init);
	return { status: response.status, body: (await response.json()) as any };
};
const records = () =>
	["supervisor", "worker", "publisher", "engine"].flatMap((role) => {
		try {
			return [JSON.parse(readFileSync(join(runDir, `${role}.json`), "utf8")) as { role: string; pid: number }];
		} catch {
			return [];
		}
	});
const alive = (pid: number) => processStartTime(pid) !== undefined;

async function runScenario(scenario: string) {
	const started = await json("/api/lab/runs", { method: "POST", headers: { "x-continuum-lab": "1", "content-type": "application/json" }, body: JSON.stringify({ scenario }) });
	expect(started.status).toBe(202);
	return waitFor(async () => {
		const runs = (await json("/api/lab/runs")).body as any[];
		const run = runs.find((r) => r.runId === started.body.runId);
		return run?.settled ? run : undefined;
	}, 120_000, `${scenario} to settle`);
}

let supervisor: Awaited<ReturnType<typeof up>>;
let unrelated: ChildProcess;

beforeAll(async () => {
	// Stale metadata from a "previous run": one record of a dead process, and one
	// that names a live process Continuum does not own (identity must not match).
	mkdirSync(runDir, { recursive: true });
	unrelated = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
	await waitFor(async () => (processStartTime(unrelated.pid!) ? true : undefined), 5_000, "unrelated process");
	writeFileSync(join(runDir, "worker.json"), JSON.stringify({ role: "worker", pid: unrelated.pid, startTime: processStartTime(unrelated.pid!), commandMarker: "src/cli.ts worker", recordedAtMs: 0 }));
	writeFileSync(join(runDir, "publisher.json"), JSON.stringify({ role: "publisher", pid: 999_999, startTime: "Thu Jan  1 00:00:00 1970", commandMarker: "src/cli.ts publisher", recordedAtMs: 0 }));
	supervisor = await up();
}, 180_000);

afterAll(async () => {
	if (supervisor?.child.exitCode === null) supervisor.child.kill("SIGTERM");
	await supervisor?.exited;
	unrelated?.kill("SIGKILL");
	rmSync(dataDir, { recursive: true, force: true });
}, 120_000);

describe("supervisor: ownership, replacement and cleanup", () => {
	test("stale records are reclaimed without touching a process Continuum does not own", async () => {
		expect(alive(unrelated.pid!)).toBe(true);
		const lifecycle = readFileSync(join(runDir, "lifecycle.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
		const reclaimed = lifecycle.filter((e) => e.event === "stale_metadata_reclaimed");
		expect(reclaimed.map((e) => [e.role, e.outcome])).toEqual([
			["worker", "identity_mismatch"],
			["publisher", "not_running"],
		]);
	});

	test("records every owned process with a verifiable identity", async () => {
		const roles = records().map((r) => r.role).sort();
		expect(roles).toEqual(["engine", "publisher", "supervisor", "worker"]);
		for (const r of records()) expect(alive(r.pid)).toBe(true);
	});

	test("refuses to start a second instance", async () => {
		const second = cli(["up"]);
		expect(await second.exited).not.toBe(0);
		expect(second.out.join("")).toContain("already running");
	});

	test("dashboard API: overview, workflows, publisher and system follow their contract", async () => {
		const overview = await json("/api/overview");
		expect(overview.status).toBe(200);
		expect(Object.keys(overview.body).sort()).toEqual(["processes", "publisher", "recoveryLatencyMs", "workflows"]);
		const system = await json("/api/system");
		const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
		expect(system.body.versions.rivetkit).toBe(pkg.dependencies.rivetkit);
		expect(system.body.versions.agentosCore).toBe(pkg.dependencies["@rivet-dev/agentos-core"]);
		expect(system.body.faultsEnabled).toBe(true);
		expect((await json("/api/workflows")).status).toBe(200);
		expect((await json("/api/publisher")).body.available).toBe(true);
		expect((await json("/api/workflows/does-not-exist")).status).toBe(404);
	});

	test("lab requests need the local header and a same-origin caller", async () => {
		const body = JSON.stringify({ scenario: "normal" });
		expect((await json("/api/lab/runs", { method: "POST", body })).status).toBe(403);
		expect((await json("/api/lab/runs", { method: "POST", body, headers: { "x-continuum-lab": "1", origin: "http://evil.example" } })).status).toBe(403);
		expect((await json("/api/lab/runs", { method: "POST", body: JSON.stringify({ scenario: "rm -rf" }), headers: { "x-continuum-lab": "1" } })).status).toBe(400);
	});

	test("a crash scenario: the worker is replaced by the supervisor and the checks pass", async () => {
		const workerBefore = records().find((r) => r.role === "worker")!.pid;
		const run = await runScenario("crash-after-publish");
		expect(run.pass).toBe(true);
		const workerAfter = records().find((r) => r.role === "worker")!.pid;
		expect(workerAfter).not.toBe(workerBefore);
		expect(alive(workerBefore)).toBe(false);
		const detail = (await json(`/api/workflows/${run.workflowId}`)).body;
		expect(detail.recoveries).toHaveLength(1);
		expect(detail.recoveries[0]).toMatchObject({ crashKind: "injected_crash", oldPid: workerBefore, newPid: workerAfter });
		expect(detail.recoveries[0].latencyMs).toBeGreaterThan(10_000);
	}, 180_000);

	test("browser: run a scenario from the Laboratory and follow it to its evidence trace", async () => {
		const browser = await launchBrowser();
		try {
			const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
			await page.goto(`${base}/#/overview`);
			await page.getByRole("heading", { name: "Overview" }).waitFor();
			await page.getByRole("link", { name: "Laboratory" }).click();
			await page.getByRole("button", { name: "Run scenario C: Transient model failure, bounded retries" }).click();
			const run = page.locator(".table-wrap", { hasText: "transient-model" }).first();
			await run.getByText("matches expected").waitFor({ timeout: 60_000 });
			await run.locator("a.mono").click();
			await page.getByRole("heading", { name: "Evidence trace" }).waitFor();
			await page.locator(".trace").getByText("workflow_completed").waitFor({ timeout: 30_000 });
			expect(await page.locator(".trace .tag", { hasText: "simulated fault" }).count()).toBe(2);
			// Keyboard: the workflow list is reachable and opens a workflow with Enter.
			await page.getByRole("link", { name: "Workflows" }).click();
			const row = page.locator("tr[data-id]").first();
			await row.focus();
			await page.keyboard.press("Enter");
			await page.getByRole("heading", { name: "Stages" }).waitFor();
		} finally {
			await browser.close();
		}
	}, 180_000);

	test("`continuum down` stops every owned process, including an engine left by a killed worker, and frees the ports", async () => {
		const before = records();
		const down = cli(["down"]);
		expect(await down.exited).toBe(0);
		expect(await supervisor.exited).toBe(0);
		for (const r of before) expect(alive(r.pid)).toBe(false);
		expect(records()).toEqual([]);
		for (const port of Object.values(ports)) expect(pidsListeningOn(port)).toEqual([]);
	}, 120_000);

	test("restart without faults: data persists, the laboratory is disabled in the API and the UI", async () => {
		supervisor = await up(false);
		const workflows = (await json("/api/workflows")).body as any[];
		expect(workflows.length).toBeGreaterThanOrEqual(2);
		const scenarios = (await json("/api/lab/scenarios")).body;
		expect(scenarios.enabled).toBe(false);
		expect((await json("/api/lab/runs", { method: "POST", body: "{}", headers: { "x-continuum-lab": "1" } })).status).toBe(403);
		const browser = await launchBrowser();
		try {
			const page = await browser.newPage();
			await page.goto(`${base}/#/lab`);
			await page.getByRole("heading", { name: "Laboratory" }).waitFor();
			await page.getByText("CONTINUUM_ENABLE_FAULTS=1").waitFor();
			expect(await page.locator("button[data-run]:not([disabled])").count()).toBe(0);
		} finally {
			await browser.close();
		}
	}, 180_000);

	test("refuses to start when an unknown process holds one of its ports", async () => {
		supervisor.child.kill("SIGTERM");
		await supervisor.exited;
		const squatter = createServer().listen(ports.publisher, "127.0.0.1");
		try {
			const attempt = cli(["up"]);
			expect(await attempt.exited).not.toBe(0);
			expect(attempt.out.join("")).toContain("not owned by Continuum");
		} finally {
			squatter.close();
		}
	}, 120_000);
});
