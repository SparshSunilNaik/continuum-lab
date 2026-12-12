import { resolve } from "node:path";

/**
 * Process configuration. Everything binds to 127.0.0.1 and lives under one
 * data directory; nothing needs credentials or network access.
 */
export interface ContinuumConfig {
	dataDir: string;
	/** RivetKit stores its engine data here (RIVETKIT_STORAGE_PATH). */
	rivetStoragePath: string;
	publisherDbPath: string;
	publisherPort: number;
	publisherUrl: string;
	/** How long the worker waits for a publisher response before treating the outcome as uncertain. */
	publisherTimeoutMs: number;
	/** Run metadata (pids, ownership records, lifecycle log) for the supervisor. */
	runDir: string;
	engineHost: string;
	enginePort: number;
	endpoint: string;
	apiHost: string;
	apiPort: number;
	/** Failure injection is accepted only when this is set, and never over HTTP. */
	faultsEnabled: boolean;
	modelDelayMs: number;
}

function int(name: string, fallback: number, min = 1): number {
	const raw = process.env[name];
	if (raw === undefined || raw === "") return fallback;
	const value = Number(raw);
	if (!Number.isInteger(value) || value < min) throw new Error(`${name} must be an integer >= ${min}, got ${raw}`);
	return value;
}

export function loadConfig(): ContinuumConfig {
	const dataDir = resolve(process.env.CONTINUUM_DATA_DIR ?? ".continuum/data");
	const engineHost = "127.0.0.1";
	const enginePort = int("CONTINUUM_ENGINE_PORT", 6460);
	const publisherPort = int("CONTINUUM_PUBLISHER_PORT", 4581);
	return {
		dataDir,
		rivetStoragePath: resolve(dataDir, "rivet"),
		publisherDbPath: resolve(dataDir, "publisher.sqlite"),
		publisherPort,
		publisherUrl: `http://127.0.0.1:${publisherPort}`,
		publisherTimeoutMs: int("CONTINUUM_PUBLISHER_TIMEOUT_MS", 3_000),
		runDir: resolve(dataDir, "run"),
		engineHost,
		enginePort,
		endpoint: `http://${engineHost}:${enginePort}`,
		apiHost: "127.0.0.1",
		apiPort: int("CONTINUUM_API_PORT", 4580),
		faultsEnabled: process.env.CONTINUUM_ENABLE_FAULTS === "1",
		modelDelayMs: int("CONTINUUM_MODEL_DELAY_MS", 0, 0),
	};
}

/**
 * RivetKit reads its storage root from the environment when the registry
 * starts, so this must run before `registry.startAndWait()`.
 */
export function applyRivetEnvironment(config: ContinuumConfig): void {
	process.env.RIVETKIT_STORAGE_PATH = config.rivetStoragePath;
	process.env.RIVET_LOG_LEVEL ??= "warn";
}
