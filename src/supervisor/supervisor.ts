import { type ChildProcess, spawn } from "node:child_process";
import { createWriteStream, existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { DashboardModel } from "../api/dashboard.js";
import { createApiHandler, readJson, sendJson } from "../api/http.js";
import { connect, createWorkflow } from "../api/operations.js";
import type { ContinuumConfig } from "../config.js";
import { scenarioById, SCENARIOS, type Scenario } from "../lab/scenarios.js";
import { log } from "../log.js";
import { findOwnedEngine, isSameProcess, listeningPids, type OwnedProcess, processCommand, recordFor, type Role, RunDirectory, terminateOwned } from "./ownership.js";

/**
 * Local supervisor: owns the publisher and worker processes, replaces a worker
 * that exits unexpectedly, records process lifecycle events, runs lab
 * scenarios, and serves the dashboard and API on 127.0.0.1.
 *
 * It does not coordinate workflows: RivetKit's workflow durability and actor
 * placement do that. Exactly one worker runs at a time.
 */

const ROOT = resolve(new URL("../..", import.meta.url).pathname);
const DASHBOARD_DIR = join(ROOT, "dashboard");
const RESTART_BUDGET = { max: 6, windowMs: 120_000 };

interface Child {
	role: "publisher" | "worker";
	process: ChildProcess;
	record: OwnedProcess;
	exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

export interface LabRun {
	runId: string;
	scenario: string;
	workflowId: string;
	startedAtMs: number;
	submissions?: Array<{ outcome: string; workflowId: string }>;
	actions: Array<{ tsMs: number; action: string; detail?: unknown }>;
	error?: string;
}

export class Supervisor {
	readonly run: RunDirectory;
	readonly #children = new Map<Child["role"], Child>();
	readonly #restarts: number[] = [];
	readonly #labRuns: LabRun[] = [];
	#stopping = false;
	/** True once this process has written its supervisor record (it owns the run directory). */
	#ownsRun = false;
	#holdPublisherRestart = false;
	// Created after the worker (and so the engine) is up: the RivetKit client starts
	// fetching engine metadata as soon as it exists and retries indefinitely.
	#client!: ReturnType<typeof connect>;
	#model!: DashboardModel;
	#server = createServer((request, response) => void this.#route(request, response));

	constructor(readonly config: ContinuumConfig) {
		this.run = new RunDirectory(config.runDir);
		const saved = join(config.runDir, "lab-runs.json");
		if (existsSync(saved)) {
			try {
				this.#labRuns.push(...(JSON.parse(readFileSync(saved, "utf8")) as LabRun[]));
			} catch {}
		}
	}

	async start(): Promise<void> {
		await this.#reclaimStaleState();
		this.run.write(recordFor("supervisor", process.pid, "src/cli.ts up"));
		this.#ownsRun = true;
		this.run.lifecycle("supervisor_started", { pid: process.pid, dataDir: this.config.dataDir, faultsEnabled: this.config.faultsEnabled });
		await this.#startChild("publisher");
		await this.#startChild("worker");
		this.#client = connect(this.config);
		this.#model = new DashboardModel(this.config, this.#client, this.run);
		await new Promise<void>((done, fail) => {
			this.#server.once("error", fail);
			this.#server.listen(this.config.apiPort, this.config.apiHost, () => done());
		});
		log("supervisor_ready", { dashboard: `http://${this.config.apiHost}:${this.config.apiPort}` });
		process.on("SIGINT", () => void this.stop("SIGINT"));
		process.on("SIGTERM", () => void this.stop("SIGTERM"));
	}

	/** Previous runs that died without cleaning up: stop only processes whose identity still matches our records. */
	async #reclaimStaleState(): Promise<void> {
		const previous = this.run.read("supervisor");
		if (previous && isSameProcess(previous)) throw new Error(`Continuum is already running (supervisor pid ${previous.pid}); use \`continuum down\``);
		for (const role of ["worker", "publisher", "engine"] as Role[]) {
			const record = this.run.read(role);
			if (!record) continue;
			const outcome = await terminateOwned(record, 5_000);
			this.run.lifecycle("stale_metadata_reclaimed", { role, pid: record.pid, outcome });
			this.run.remove(role);
		}
		if (previous) this.run.remove("supervisor");
		// An engine of this checkout still on our port (for example after a worker SIGKILL
		// with no record written) is ours; anything else on our ports blocks startup.
		const strayEngine = findOwnedEngine(this.config.enginePort);
		if (strayEngine) {
			const outcome = await terminateOwned(strayEngine, 5_000);
			this.run.lifecycle("orphaned_engine_stopped", { pid: strayEngine.pid, outcome });
		}
		for (const port of [this.config.apiPort, this.config.publisherPort, this.config.enginePort]) {
			const pids = listeningPids(port);
			if (pids.length > 0) throw new Error(`port ${port} is in use by pid ${pids.join(", ")} (${processCommand(pids[0]!)?.slice(0, 80)}); not owned by Continuum, refusing to start`);
		}
	}

	async #startChild(role: Child["role"]): Promise<Child> {
		const child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", role], { cwd: ROOT, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
		const logFile = createWriteStream(join(this.config.runDir, `${role}.log`), { flags: "a" });
		let ready = false;
		const readyEvent = role === "worker" ? "worker_ready" : "publisher_ready";
		const onData = (chunk: Buffer) => {
			logFile.write(chunk);
			if (!ready && chunk.toString("utf8").includes(`"event":"${readyEvent}"`)) ready = true;
		};
		child.stdout?.on("data", onData);
		child.stderr?.on("data", onData);
		const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) => child.once("exit", (code, signal) => done({ code, signal })));
		const startedMs = Date.now();
		this.run.lifecycle(`${role}_starting`, { pid: child.pid });
		const deadline = Date.now() + 120_000;
		while (!ready) {
			if (child.exitCode !== null || child.signalCode !== null) throw new Error(`${role} exited during startup; see ${join(this.config.runDir, `${role}.log`)}`);
			if (Date.now() > deadline) throw new Error(`${role} did not become ready`);
			await sleep(50);
		}
		const record = recordFor(role, child.pid!, `src/cli.ts ${role}`, role === "publisher" ? this.config.publisherPort : undefined);
		this.run.write(record);
		this.run.lifecycle(`${role}_ready`, { pid: child.pid, startupMs: Date.now() - startedMs });
		const entry: Child = { role, process: child, record, exited };
		this.#children.set(role, entry);
		if (role === "worker") this.#observeEngine(child.pid!);
		void exited.then((exit) => this.#onExit(entry, exit));
		return entry;
	}

	#observeEngine(workerPid: number): void {
		const engine = findOwnedEngine(this.config.enginePort);
		if (!engine) return;
		const previous = this.run.read("engine");
		this.run.write(engine);
		this.run.lifecycle("engine_observed", { pid: engine.pid, workerPid, reused: previous?.pid === engine.pid });
	}

	async #onExit(child: Child, exit: { code: number | null; signal: NodeJS.Signals | null }): Promise<void> {
		if (this.#children.get(child.role) !== child) return;
		this.#children.delete(child.role);
		this.run.remove(child.role);
		const expected = this.#stopping;
		this.run.lifecycle(`${child.role}_exited`, { pid: child.record.pid, code: exit.code, signal: exit.signal, expected });
		if (expected) return;
		if (child.role === "worker") {
			const engine = this.run.read("engine");
			if (engine && isSameProcess(engine)) this.run.lifecycle("engine_survived_worker_exit", { pid: engine.pid });
		}
		if (child.role === "publisher" && this.#holdPublisherRestart) return;
		const now = Date.now();
		while (this.#restarts.length && now - this.#restarts[0]! > RESTART_BUDGET.windowMs) this.#restarts.shift();
		if (this.#restarts.length >= RESTART_BUDGET.max) {
			this.run.lifecycle("restart_budget_exhausted", { role: child.role, restarts: this.#restarts.length, windowMs: RESTART_BUDGET.windowMs });
			return;
		}
		this.#restarts.push(now);
		try {
			const replacement = await this.#startChild(child.role);
			this.run.lifecycle(`${child.role}_replaced`, { oldPid: child.record.pid, newPid: replacement.record.pid, gapMs: Date.now() - now });
		} catch (error) {
			this.run.lifecycle(`${child.role}_restart_failed`, { error: String(error) });
		}
	}

	processes() {
		const describe = (role: Role) => {
			const record = this.run.read(role);
			return record ? { pid: record.pid, alive: isSameProcess(record), since: record.recordedAtMs } : { pid: null, alive: false, since: null };
		};
		return { supervisor: describe("supervisor"), worker: describe("worker"), publisher: describe("publisher"), engine: describe("engine") };
	}

	/**
	 * Startup failed. Stop only the children this process started; records and
	 * processes belonging to another (running) instance are never touched.
	 */
	async abortStartup(reason: string): Promise<void> {
		this.#stopping = true;
		for (const child of this.#children.values()) {
			await terminateOwned(child.record, 10_000);
			this.run.remove(child.role);
		}
		if (this.#ownsRun) {
			const engine = findOwnedEngine(this.config.enginePort);
			if (engine) await terminateOwned(engine, 10_000);
			this.run.remove("engine");
			this.run.remove("supervisor");
			this.run.lifecycle("supervisor_startup_failed", { reason });
		}
	}

	async stop(signal: string): Promise<void> {
		if (this.#stopping) return;
		this.#stopping = true;
		this.run.lifecycle("supervisor_stopping", { signal });
		this.#server.close();
		this.#server.closeAllConnections();
		for (const role of ["worker", "publisher"] as const) {
			const child = this.#children.get(role);
			if (!child) continue;
			const outcome = await terminateOwned(child.record, 15_000);
			this.run.lifecycle(`${role}_stopped`, { pid: child.record.pid, outcome });
			this.run.remove(role);
		}
		// A worker that reused an engine spawned by an earlier (killed) worker does not stop it.
		const engine = this.run.read("engine") ?? findOwnedEngine(this.config.enginePort);
		if (engine) {
			const outcome = await terminateOwned(engine, 10_000);
			this.run.lifecycle("engine_stopped", { pid: engine.pid, outcome });
			this.run.remove("engine");
		}
		await this.#client?.dispose().catch(() => {});
		this.run.lifecycle("supervisor_stopped", { signal });
		this.run.remove("supervisor");
		process.exit(0);
	}

	// ---- lab ----------------------------------------------------------------

	async #until<T>(what: string, probe: () => Promise<T | undefined>, timeoutMs = 90_000): Promise<T> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			const value = await probe().catch(() => undefined);
			if (value !== undefined) return value;
			await sleep(150);
		}
		throw new Error(`lab barrier timed out: ${what}`);
	}

	#eventSeen(workflowId: string, predicate: (e: { type: string; stage: string | null }) => boolean) {
		return async () => {
			const snapshot = await this.#model.workflow(workflowId);
			return snapshot && !snapshot.stale && snapshot.history.some(predicate) ? true : undefined;
		};
	}

	async runScenario(scenario: Scenario): Promise<LabRun> {
		const runId = `lab-${scenario.id}-${Date.now().toString(36)}`;
		const run: LabRun = { runId, scenario: scenario.id, workflowId: runId, startedAtMs: Date.now(), actions: [] };
		this.#labRuns.unshift(run);
		const act = (action: string, detail?: unknown) => {
			run.actions.push({ tsMs: Date.now(), action, detail });
			this.run.lifecycle(`lab_${action}`, { runId, ...((detail as object) ?? {}) });
		};
		const task = { topic: `${scenario.title} (${runId})`, question: "How do idempotency keys keep retries safe after a crash?", destination: "lab" };
		void (async () => {
			try {
				act("scenario_started", { scenario: scenario.id, failure: scenario.failure });
				if (scenario.concurrentSubmissions) {
					const results = await Promise.all(
						Array.from({ length: scenario.concurrentSubmissions }, () => createWorkflow(this.#client, { task }, { faultsEnabled: true })),
					);
					run.workflowId = results[0]!.workflowId;
					run.submissions = results.map((r) => ({ outcome: r.outcome, workflowId: r.workflowId }));
					act("concurrent_submissions", { outcomes: run.submissions.map((s) => s.outcome) });
				} else {
					const faults = scenario.action === "restart_publisher_around_publish" ? { ...scenario.faults, modelDelayMs: 1_500 } : scenario.faults;
					await createWorkflow(this.#client, { task, workflowId: runId, faults }, { faultsEnabled: true });
				}
				if (scenario.action === "kill_worker_and_engine_during_plan") {
					await this.#until("plan attempt started", this.#eventSeen(run.workflowId, (e) => e.type === "attempt_started" && e.stage === "plan"));
					const engine = findOwnedEngine(this.config.enginePort);
					const worker = this.#children.get("worker");
					act("sigkill_engine_and_worker", { enginePid: engine?.pid, workerPid: worker?.record.pid });
					if (engine && isSameProcess(engine)) process.kill(engine.pid, "SIGKILL");
					if (worker && isSameProcess(worker.record)) process.kill(worker.record.pid, "SIGKILL");
				}
				if (scenario.action === "restart_publisher_around_publish") {
					await this.#until("report attempt started", this.#eventSeen(run.workflowId, (e) => e.type === "attempt_started" && e.stage === "report"));
					const publisher = this.#children.get("publisher");
					this.#holdPublisherRestart = true;
					act("sigkill_publisher", { pid: publisher?.record.pid });
					if (publisher && isSameProcess(publisher.record)) process.kill(publisher.record.pid, "SIGKILL");
					await this.#until("publish attempt failed", this.#eventSeen(run.workflowId, (e) => e.type === "attempt_failed" && e.stage === "publish"));
					this.#holdPublisherRestart = false;
					const replacement = await this.#startChild("publisher");
					act("publisher_restarted", { pid: replacement.record.pid });
				}
			} catch (error) {
				run.error = String(error);
				act("scenario_error", { error: String(error) });
			} finally {
				this.#holdPublisherRestart = false;
				this.#saveLabRuns();
			}
		})();
		return run;
	}

	#saveLabRuns(): void {
		import("node:fs").then(({ writeFileSync }) => writeFileSync(join(this.config.runDir, "lab-runs.json"), JSON.stringify(this.#labRuns.slice(0, 100), null, 1)));
	}

	async labRuns() {
		return Promise.all(
			this.#labRuns.slice(0, 50).map(async (run) => {
				const scenario = scenarioById(run.scenario);
				const evidence = await this.#model.evidence(run.workflowId).catch(() => undefined);
				const checks = scenario && evidence ? scenario.evaluate(evidence) : [];
				const settled = evidence ? evidence.status !== "running" : false;
				return { ...run, status: evidence?.status ?? "pending", settled, checks, pass: settled && checks.length > 0 && checks.every((c) => c.pass) };
			}),
		);
	}

	// ---- http ---------------------------------------------------------------

	async #route(request: IncomingMessage, response: ServerResponse): Promise<void> {
		const url = new URL(request.url ?? "/", `http://${this.config.apiHost}`);
		try {
			if (url.pathname.startsWith("/api/")) return await this.#api(request, response, url);
			if (await createApiHandler(this.config, this.#client)(request, response)) return;
			return this.#static(url.pathname, response);
		} catch (error) {
			sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) });
		}
	}

	async #api(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
		const parts = url.pathname.split("/").filter(Boolean).slice(1);
		const get = request.method === "GET";
		if (get && parts[0] === "overview") return sendJson(response, 200, await this.#model.overview(this.processes()));
		if (get && parts[0] === "workflows" && parts.length === 1) return sendJson(response, 200, await this.#model.workflows());
		if (get && parts[0] === "workflows" && parts.length === 2) {
			const detail = await this.#model.detail(decodeURIComponent(parts[1]!));
			return detail ? sendJson(response, 200, detail) : sendJson(response, 404, { error: "unknown workflow" });
		}
		if (get && parts[0] === "publisher") return sendJson(response, 200, await this.#model.publisher());
		if (get && parts[0] === "lifecycle") return sendJson(response, 200, this.run.readLifecycle().slice(-500));
		if (get && parts[0] === "system") return sendJson(response, 200, this.#model.system(this.processes()));
		if (get && parts[0] === "lab" && parts[1] === "scenarios") {
			return sendJson(response, 200, {
				enabled: this.config.faultsEnabled,
				reason: this.config.faultsEnabled ? null : "Start Continuum with CONTINUUM_ENABLE_FAULTS=1 (pnpm demo does) to enable the laboratory.",
				scenarios: SCENARIOS.map(({ evaluate: _e, ...rest }) => rest),
			});
		}
		if (get && parts[0] === "lab" && parts[1] === "runs") return sendJson(response, 200, await this.labRuns());
		if (request.method === "POST" && parts[0] === "lab" && parts[1] === "runs") {
			if (!this.config.faultsEnabled) return sendJson(response, 403, { error: "the laboratory is disabled; start with CONTINUUM_ENABLE_FAULTS=1" });
			if (request.headers["x-continuum-lab"] !== "1") return sendJson(response, 403, { error: "missing x-continuum-lab header" });
			const origin = request.headers.origin;
			if (origin && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)) return sendJson(response, 403, { error: "cross-origin lab requests are refused" });
			const body = (await readJson(request)) as { scenario?: string };
			const scenario = scenarioById(String(body.scenario));
			if (!scenario) return sendJson(response, 400, { error: "unknown scenario" });
			if (!this.#children.get("worker")) return sendJson(response, 409, { error: "no worker is running yet; wait for the replacement worker" });
			return sendJson(response, 202, await this.runScenario(scenario));
		}
		if (request.method === "POST" && parts[0] === "workflows") {
			if (request.headers["x-continuum-lab"] !== "1") return sendJson(response, 403, { error: "missing x-continuum-lab header" });
			const body = (await readJson(request)) as { task?: unknown };
			const created = await createWorkflow(this.#client, { task: body.task }, { faultsEnabled: false }).catch((error) => ({ error: String(error.message ?? error), status: error.status ?? 500 }));
			return "error" in created ? sendJson(response, created.status, { error: created.error }) : sendJson(response, 201, created);
		}
		sendJson(response, 404, { error: `no route for ${request.method} ${url.pathname}` });
	}

	#static(pathname: string, response: ServerResponse): void {
		// Fonts are served from their npm packages (OFL-1.1), so the dashboard works offline.
		const fonts: Record<string, string> = {
			"plus-jakarta-sans": join(ROOT, "node_modules/@fontsource-variable/plus-jakarta-sans"),
			"geist-mono": join(ROOT, "node_modules/@fontsource-variable/geist-mono"),
		};
		const fontMatch = pathname.match(/^\/vendor\/fonts\/([a-z-]+)\/(.+)$/);
		let base = DASHBOARD_DIR;
		let file = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
		if (fontMatch) {
			base = fonts[fontMatch[1]!] ?? "";
			file = fontMatch[2]!;
		}
		const full = resolve(base, file);
		if (!base || !full.startsWith(base) || !existsSync(full)) return sendJson(response, 404, { error: "not found" });
		const types: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".woff2": "font/woff2" };
		response.writeHead(200, { "content-type": types[extname(full)] ?? "application/octet-stream", "cache-control": "no-store" });
		response.end(readFileSync(full));
	}
}

/** `continuum down`: stops a running supervisor after verifying its identity. */
export async function stopRunning(config: ContinuumConfig): Promise<string> {
	const run = new RunDirectory(config.runDir);
	const record = run.read("supervisor");
	if (!record) return "Continuum is not running (no supervisor record).";
	if (!isSameProcess(record)) {
		run.remove("supervisor");
		return `Removed stale supervisor record (pid ${record.pid} is no longer the supervisor).`;
	}
	process.kill(record.pid, "SIGTERM");
	const deadline = Date.now() + 60_000;
	while (Date.now() < deadline && isSameProcess(record)) await sleep(200);
	return isSameProcess(record) ? `Supervisor pid ${record.pid} did not stop within 60 s.` : `Stopped Continuum (supervisor pid ${record.pid}).`;
}
