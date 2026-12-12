import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { ContinuumConfig } from "../../src/config.js";
import { loadConfig } from "../../src/config.js";

/**
 * Runs real Continuum worker processes for end-to-end and recovery tests.
 * Workers are started as `node --import tsx src/cli.ts worker`, so the pid the
 * harness kills is the worker itself, not a wrapper process.
 */

const ROOT = resolve(import.meta.dirname, "../..");

export interface ChildHandle {
	pid: number;
	child: ChildProcess;
	logs: string[];
	exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}
export type WorkerHandle = ChildHandle;

export class Lab {
	readonly dataDir = mkdtempSync(join(tmpdir(), "continuum-lab-"));
	readonly env: NodeJS.ProcessEnv;
	readonly config: ContinuumConfig;
	readonly workers: WorkerHandle[] = [];

	publisher: ChildHandle | undefined;

	constructor(options: { enginePort: number; apiPort: number; publisherPort?: number; extraEnv?: Record<string, string> }) {
		this.env = {
			...process.env,
			CONTINUUM_DATA_DIR: this.dataDir,
			CONTINUUM_ENGINE_PORT: String(options.enginePort),
			CONTINUUM_API_PORT: String(options.apiPort),
			CONTINUUM_PUBLISHER_PORT: String(options.publisherPort ?? options.apiPort + 100),
			CONTINUUM_ENABLE_FAULTS: "1",
			...options.extraEnv,
		};
		const saved = { ...process.env };
		Object.assign(process.env, this.env);
		this.config = loadConfig();
		process.env = saved;
	}

	/** The publisher is a separate process with its own lifecycle and SQLite file. */
	async startPublisher(): Promise<ChildHandle> {
		this.publisher = await this.#spawn(["publisher"], {}, "publisher_ready");
		return this.publisher;
	}

	async startWorker(options: { api?: boolean; env?: Record<string, string> } = {}): Promise<WorkerHandle> {
		if (!this.publisher || this.publisher.child.exitCode !== null || this.publisher.child.signalCode !== null) {
			if (!this.publisher) await this.startPublisher();
		}
		const handle = await this.#spawn(["worker", ...(options.api ? ["--api"] : [])], options.env ?? {}, "worker_ready");
		this.workers.push(handle);
		return handle;
	}

	async #spawn(args: string[], env: Record<string, string>, readyEvent: string): Promise<ChildHandle> {
		const child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], {
			cwd: ROOT,
			env: { ...this.env, ...env },
			stdio: ["ignore", "pipe", "pipe"],
		});
		const logs: string[] = [];
		const collect = (chunk: Buffer) => logs.push(...chunk.toString("utf8").split("\n").filter(Boolean));
		child.stdout?.on("data", collect);
		child.stderr?.on("data", collect);
		const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) =>
			child.once("exit", (code, signal) => done({ code, signal })),
		);
		const deadline = Date.now() + 120_000;
		while (!logs.some((line) => line.includes(`"event":"${readyEvent}"`))) {
			if (child.exitCode !== null || child.signalCode !== null) throw new Error(`${args[0]} exited during startup:\n${logs.join("\n")}`);
			if (Date.now() > deadline) throw new Error(`${args[0]} not ready in time:\n${logs.join("\n")}`);
			await sleep(100);
		}
		return { pid: child.pid!, child, logs, exited };
	}

	/** Real process termination: SIGKILL, no shutdown hooks run. */
	async kill(worker: ChildHandle): Promise<void> {
		process.kill(worker.pid, "SIGKILL");
		await worker.exited;
	}

	async stop(worker: ChildHandle): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
		if (worker.child.exitCode === null && worker.child.signalCode === null) worker.child.kill("SIGTERM");
		return worker.exited;
	}

	/** Stops all workers, any engine left on this lab's port, and removes the data directory. */
	async cleanup(): Promise<void> {
		for (const worker of this.workers) await this.stop(worker);
		if (this.publisher) await this.stop(this.publisher);
		for (const pid of pidsListeningOn(this.config.enginePort)) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {}
		}
		rmSync(this.dataDir, { recursive: true, force: true });
	}
}

export function pidsListeningOn(port: number): number[] {
	try {
		return execFileSync("lsof", ["-t", `-iTCP:${port}`, "-sTCP:LISTEN"], { encoding: "utf8" })
			.split("\n")
			.filter(Boolean)
			.map(Number);
	} catch {
		return [];
	}
}

/** agentOS sidecar processes whose parent is gone or one of the given pids. */
export function sidecarProcesses(): string[] {
	try {
		const pids = execFileSync("pgrep", ["-f", "agentos-native-sidecar"], { encoding: "utf8" }).split("\n").filter(Boolean);
		return pids.map((pid) => execFileSync("ps", ["-o", "pid=,ppid=,etime=", "-p", pid], { encoding: "utf8" }).trim());
	} catch {
		return [];
	}
}

export async function waitFor<T>(probe: () => Promise<T | undefined>, timeoutMs: number, what: string): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	let lastError: unknown;
	while (Date.now() < deadline) {
		try {
			const value = await probe();
			if (value !== undefined) return value;
		} catch (error) {
			lastError = error;
		}
		await sleep(200);
	}
	throw new Error(`timed out waiting for ${what}${lastError ? `: ${String(lastError)}` : ""}`);
}
