import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

/**
 * Process ownership records. Continuum only ever terminates a process whose
 * record it wrote and whose identity still matches: same pid, same OS-reported
 * start time (defeats pid reuse), and the expected command line. Nothing is
 * killed by name.
 */

export type Role = "supervisor" | "publisher" | "worker" | "engine";

export interface OwnedProcess {
	role: Role;
	pid: number;
	/** `ps -o lstart=` at the time the record was written. */
	startTime: string;
	/** Substring that must appear in the process command line. */
	commandMarker: string;
	recordedAtMs: number;
	port?: number;
}

export function processStartTime(pid: number): string | undefined {
	try {
		const out = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8" }).trim();
		return out || undefined;
	} catch {
		return undefined;
	}
}

export function processCommand(pid: number): string | undefined {
	try {
		const out = execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" }).trim();
		return out || undefined;
	} catch {
		return undefined;
	}
}

/** True if the recorded process is still the same running process. */
export function isSameProcess(record: OwnedProcess): boolean {
	const start = processStartTime(record.pid);
	if (!start || start !== record.startTime) return false;
	return processCommand(record.pid)?.includes(record.commandMarker) ?? false;
}

export function recordFor(role: Role, pid: number, commandMarker: string, port?: number): OwnedProcess {
	const startTime = processStartTime(pid);
	if (!startTime) throw new Error(`cannot read start time of ${role} pid ${pid}`);
	return { role, pid, startTime, commandMarker, recordedAtMs: Date.now(), port };
}

export class RunDirectory {
	constructor(readonly dir: string) {
		mkdirSync(dir, { recursive: true });
	}

	write(record: OwnedProcess): void {
		writeFileSync(join(this.dir, `${record.role}.json`), `${JSON.stringify(record, null, 2)}\n`);
	}

	read(role: Role): OwnedProcess | undefined {
		const path = join(this.dir, `${role}.json`);
		if (!existsSync(path)) return undefined;
		try {
			return JSON.parse(readFileSync(path, "utf8")) as OwnedProcess;
		} catch {
			return undefined;
		}
	}

	remove(role: Role): void {
		rmSync(join(this.dir, `${role}.json`), { force: true });
	}

	all(): OwnedProcess[] {
		return readdirSync(this.dir)
			.filter((name) => name.endsWith(".json") && !name.startsWith("lab"))
			.map((name) => this.read(name.replace(/\.json$/, "") as Role))
			.filter((record): record is OwnedProcess => record !== undefined);
	}

	lifecycle(event: string, fields: Record<string, unknown> = {}): void {
		appendFileSync(join(this.dir, "lifecycle.jsonl"), `${JSON.stringify({ tsMs: Date.now(), ts: new Date().toISOString(), event, ...fields })}\n`);
	}

	readLifecycle(): Array<Record<string, unknown> & { tsMs: number; event: string }> {
		const path = join(this.dir, "lifecycle.jsonl");
		if (!existsSync(path)) return [];
		return readFileSync(path, "utf8")
			.split("\n")
			.filter(Boolean)
			.flatMap((line) => {
				try {
					return [JSON.parse(line)];
				} catch {
					return [];
				}
			});
	}
}

/** Terminates an owned process: SIGTERM, then SIGKILL after the grace period. Returns how it ended. */
export async function terminateOwned(record: OwnedProcess, graceMs = 10_000): Promise<"not_running" | "identity_mismatch" | "terminated" | "killed"> {
	if (!processStartTime(record.pid)) return "not_running";
	if (!isSameProcess(record)) return "identity_mismatch";
	process.kill(record.pid, "SIGTERM");
	const deadline = Date.now() + graceMs;
	while (Date.now() < deadline) {
		if (!processStartTime(record.pid)) return "terminated";
		await sleep(100);
	}
	if (isSameProcess(record)) process.kill(record.pid, "SIGKILL");
	return "killed";
}

export function listeningPids(port: number): number[] {
	try {
		return execFileSync("lsof", ["-t", `-iTCP:${port}`, "-sTCP:LISTEN"], { encoding: "utf8" })
			.split("\n")
			.filter(Boolean)
			.map(Number);
	} catch {
		return [];
	}
}

/** The engine binary that this checkout's RivetKit installation spawns. */
export const ENGINE_MARKER = `${resolve(new URL("../../node_modules/.pnpm", import.meta.url).pathname)}/@rivetkit+engine-cli`;

/**
 * Finds the Rivet Engine serving this Continuum instance: it must listen on
 * our configured port AND run this checkout's engine binary.
 */
export function findOwnedEngine(port: number): OwnedProcess | undefined {
	for (const pid of listeningPids(port)) {
		const command = processCommand(pid);
		if (command?.includes(ENGINE_MARKER)) return recordFor("engine", pid, ENGINE_MARKER, port);
	}
	return undefined;
}
