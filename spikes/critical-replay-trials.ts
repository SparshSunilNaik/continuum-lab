// Repeats the RivetKit-level reproduction (spikes/rivet-critical-replay.ts):
// worker 1 runs a workflow whose step throws CriticalError (tryStep, maxRetries 3)
// and records the failure; worker 1 then stops (SIGTERM = clean shutdown, or
// SIGKILL = process termination); worker 2 starts on the same storage; we count
// how many times the CriticalError step body executed in total.
//
//   node --import tsx spikes/critical-replay-trials.ts <sigterm|sigkill> [trials]
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const mode = (process.argv[2] ?? "sigterm") as "sigterm" | "sigkill";
const trials = Number(process.argv[3] ?? 5);
const ROOT = resolve(import.meta.dirname, "..");
const ENGINE_BINARY = join(ROOT, "node_modules/.pnpm/@rivetkit+engine-cli");

function startWorker(storage: string): Promise<{ child: ChildProcess; pid: number }> {
	const child = spawn(process.execPath, ["--import", "tsx", "spikes/rivet-critical-replay.ts", "worker"], {
		cwd: ROOT,
		env: { ...process.env, RIVETKIT_STORAGE_PATH: storage, RIVET_LOG_LEVEL: "error" },
		stdio: ["ignore", "pipe", "ignore"],
	});
	return new Promise((done, fail) => {
		let out = "";
		child.stdout!.on("data", (c: Buffer) => {
			out += c.toString();
			const m = out.match(/worker ready pid=(\d+)/);
			if (m) done({ child, pid: Number(m[1]) });
		});
		child.once("exit", () => fail(new Error("worker exited during startup")));
	});
}

async function runs(id: string): Promise<Array<{ what: string; pid: number }>> {
	const out = execFileSync(process.execPath, ["--import", "tsx", "spikes/rivet-critical-replay.ts", "count", id], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 30_000 });
	return JSON.parse(out.trim().split("\n").at(-1)!);
}

function stopOwnedEngine(): void {
	let pids: string[] = [];
	try {
		pids = execFileSync("lsof", ["-t", "-iTCP:6700", "-sTCP:LISTEN"], { encoding: "utf8" }).split("\n").filter(Boolean);
	} catch {}
	for (const pid of pids) {
		const command = execFileSync("ps", ["-o", "command=", "-p", pid], { encoding: "utf8" });
		if (command.includes(ENGINE_BINARY)) process.kill(Number(pid), "SIGTERM");
	}
}

const results = [];
for (let trial = 1; trial <= trials; trial++) {
	const storage = mkdtempSync(join(tmpdir(), "critical-replay-"));
	const id = `trial-${trial}`;
	try {
		const first = await startWorker(storage);
		let before: Awaited<ReturnType<typeof runs>> = [];
		for (let i = 0; i < 60 && !before.some((r) => r.what === "record-failure"); i++) {
			before = await runs(id).catch(() => []);
			if (!before.some((r) => r.what === "record-failure")) await sleep(250);
		}
		process.kill(first.pid, mode === "sigterm" ? "SIGTERM" : "SIGKILL");
		await new Promise((r) => first.child.once("exit", r));
		const restartedAt = Date.now();
		const second = await startWorker(storage);
		let after = before;
		// Wake the actor and wait until the new worker has replayed it (or 45 s pass).
		while (Date.now() - restartedAt < 45_000) {
			after = await runs(id).catch(() => after);
			if (after.some((r) => r.pid === second.pid)) break;
			await sleep(500);
		}
		await sleep(1_000);
		after = await runs(id).catch(() => after);
		const executions = after.filter((r) => r.what === "critical-step-body");
		results.push({
			trial,
			mode,
			bodyExecutionsBeforeRestart: before.filter((r) => r.what === "critical-step-body").length,
			bodyExecutionsTotal: executions.length,
			reExecutedByNewWorker: executions.some((r) => r.pid === second.pid),
			failureRecordedOnce: after.filter((r) => r.what === "record-failure").length === 1,
		});
		process.stdout.write(`${JSON.stringify(results.at(-1))}\n`);
		process.kill(second.pid, "SIGTERM");
		await new Promise((r) => second.child.once("exit", r));
	} finally {
		stopOwnedEngine();
		await sleep(1_500);
		rmSync(storage, { recursive: true, force: true });
	}
}
const reexecuted = results.filter((r) => r.reExecutedByNewWorker).length;
process.stdout.write(`${mode}: re-executed after restart in ${reexecuted}/${results.length} trials\n`);
