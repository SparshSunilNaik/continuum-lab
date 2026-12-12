/**
 * Recovery-latency trials. Each trial terminates the worker for real (SIGKILL),
 * starts a replacement immediately, and builds a timeline from three sources:
 * the harness (process exit, spawn), worker JSON logs (wall-clock ms), and the
 * workflow's durable event history. Engine log lines in the same window are
 * saved for analysis.
 *
 *   node --import tsx scripts/recovery-trials.ts [scenario] [trials]
 *   scenario: self_crash_after_publish | external_kill_mid_stage | full_restart
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect, createWorkflow, getHistory, getWorkflow } from "../src/api/operations.js";
import { Lab, pidsListeningOn, type WorkerHandle, waitFor } from "../tests/support/harness.js";

type Scenario = "self_crash_after_publish" | "external_kill_mid_stage" | "full_restart";
const scenario = (process.argv[2] ?? "self_crash_after_publish") as Scenario;
const trials = Number(process.argv[3] ?? 5);
const out = process.env.TRIALS_OUT ?? "recovery-trials.jsonl";

const parseLogs = (worker: WorkerHandle) =>
	worker.logs.flatMap((line) => {
		try {
			return [JSON.parse(line) as Record<string, unknown>];
		} catch {
			return [];
		}
	});

function engineLogLines(lab: Lab, fromMs: number, toMs: number): string[] {
	const dir = join(lab.config.rivetStoragePath, ".rivetkit", "var", "logs", "rivet-engine");
	const lines: string[] = [];
	for (const file of readdirSync(dir, { recursive: true }) as string[]) {
		const path = join(dir, file);
		let text: string;
		try {
			text = readFileSync(path, "utf8");
		} catch {
			continue;
		}
		for (const line of text.split("\n")) {
			const match = line.match(/(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z)/);
			if (!match) continue;
			const at = Date.parse(match[1]!);
			if (at >= fromMs - 1000 && at <= toMs + 1000) lines.push(line);
		}
	}
	return lines;
}

async function trial(index: number) {
	const lab = new Lab({ enginePort: 6600 + index * 20, apiPort: 4700 + index });
	const client = connect(lab.config);
	const id = `trial-${scenario.replaceAll("_", "-")}-${index}`;
	try {
		let worker = await lab.startWorker(scenario === "self_crash_after_publish" ? {} : { env: { CONTINUUM_MODEL_DELAY_MS: "3000" } });
		const faults = scenario === "self_crash_after_publish" ? { crash: { point: "after_publish_commit" as const, attempts: [1] } } : undefined;
		await createWorkflow(client, { task: { topic: `recovery trial ${index}`, question: "What survives a worker crash?", destination: "trials" }, workflowId: id, faults }, { faultsEnabled: true });

		const crashed = worker;
		let killWallMs: number;
		if (scenario === "self_crash_after_publish") {
			await crashed.exited;
			killWallMs = Date.now();
		} else {
			await waitFor(async () => ((await getHistory(client, id)).some((e) => e.type === "attempt_started" && e.stage === "plan") ? true : undefined), 60_000, "plan start");
			killWallMs = Date.now();
			await lab.kill(crashed);
			if (scenario === "full_restart") {
				for (const pid of pidsListeningOn(lab.config.enginePort)) process.kill(pid, "SIGKILL");
				await waitFor(async () => (pidsListeningOn(lab.config.enginePort).length === 0 ? true : undefined), 10_000, "engine exit");
			}
		}
		const exitObservedMs = Date.now();
		const spawnMs = Date.now();
		worker = await lab.startWorker();
		const readyObservedMs = Date.now();
		await waitFor(async () => ((await getWorkflow(client, id)).status === "completed" ? true : undefined), 120_000, "completion");
		const doneObservedMs = Date.now();

		const history = await getHistory(client, id);
		const logs = parseLogs(worker);
		const at = (predicate: (e: (typeof history)[number]) => boolean) => {
			const event = history.find((e) => e.pid === worker.pid && predicate(e));
			return event ? Date.parse(event.at) : undefined;
		};
		const injected = history.find((e) => e.type === "injected_crash");
		const marks = {
			kill: injected ? Date.parse(injected.at) : killWallMs,
			exitObserved: exitObservedMs,
			replacementSpawned: spawnMs,
			replacementProcessStarted: (logs.find((l) => l.event === "worker_ready")?.processStartedAtMs as number | undefined) ?? undefined,
			replacementReady: (logs.find((l) => l.event === "worker_ready")?.tsMs as number | undefined) ?? readyObservedMs,
			actorWoken: at((e) => e.type === "actor_woken"),
			workflowRunEntered: logs.find((l) => l.event === "workflow_run_entered" && JSON.stringify(l.actorKey) === JSON.stringify([id]))?.tsMs as number | undefined,
			interruptedStepRestarted: at((e) => e.type === "attempt_started"),
			firstRecoveredProgress: at((e) => e.type === "attempt_succeeded" || e.type === "publish_reconciled"),
			completed: at((e) => e.type === "workflow_completed"),
			completionObserved: doneObservedMs,
		};
		const engineLines = engineLogLines(lab, marks.kill, doneObservedMs);
		const engineAt = (pattern: RegExp) => {
			const line = engineLines.find((l) => pattern.test(l));
			const match = line?.match(/ts=(\S+Z)/);
			return match ? Date.parse(match[1]!) : undefined;
		};
		Object.assign(marks, {
			engineSawDisconnect: engineAt(/Envoy connection closed/),
			engineDeclaredWorkerGone: engineAt(/envoy is gone past its lost threshold/),
		});
		const rel = Object.fromEntries(Object.entries(marks).map(([k, v]) => [k, v === undefined ? null : v - marks.kill]));
		writeFileSync(`${out}.engine-${scenario}-${index}.log`, engineLines.join("\n"));
		const sweep = logs.find((l) => l.event === "recovery_sweep");
		if (process.env.TRIALS_DETAIL) {
			writeFileSync(`${out}.detail-${scenario}-${index}.json`, JSON.stringify({ killWallMs: marks.kill, history, logs: logs.filter((l) => l.event !== "workflow_event" || (l as { workflowId?: string }).workflowId === id) }, null, 1));
		}
		return { scenario, trial: index, msSinceKill: rel, sweep: sweep?.results, oldPid: crashed.pid, newPid: worker.pid };
	} finally {
		await client.dispose();
		await lab.cleanup();
	}
}

const results = [];
for (let i = 0; i < trials; i++) {
	const result = await trial(i);
	results.push(result);
	process.stdout.write(`${JSON.stringify(result)}\n`);
	writeFileSync(out, `${results.map((r) => JSON.stringify(r)).join("\n")}\n`);
}
