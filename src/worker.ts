import type { Server } from "node:http";
import { startApi } from "./api/http.js";
import { connect, recoverySweep } from "./api/operations.js";
import { applyRivetEnvironment, loadConfig } from "./config.js";
import { log } from "./log.js";
import { createRegistry } from "./registry.js";
import { services } from "./runtime/services.js";

/**
 * Worker process: starts the RivetKit registry (which spawns or reuses the
 * local Rivet Engine), hosts the actors, runs the recovery sweep, and
 * optionally serves the local HTTP API.
 */
export async function runWorker(options: { api: boolean; processStartedAtMs?: number }): Promise<void> {
	const config = loadConfig();
	applyRivetEnvironment(config);
	services();
	const registry = createRegistry(config);
	const startedAt = performance.now();
	await registry.startAndWait();
	log("worker_ready", { processStartedAtMs: options.processStartedAtMs, endpoint: config.endpoint, dataDir: config.dataDir, startMs: Math.round(performance.now() - startedAt), faultsEnabled: config.faultsEnabled });

	const client = connect(config);
	let api: Server | undefined;
	if (options.api) api = await startApi(config, client);

	let stopping = false;
	const stop = async (signal: string) => {
		if (stopping) return;
		stopping = true;
		log("worker_stopping", { signal });
		api?.close();
		await client.dispose().catch((error) => log("client_dispose_failed", { error: String(error) }));
		await registry.shutdown();
		log("worker_stopped", { signal });
		process.exit(0);
	};
	process.on("SIGINT", () => void stop("SIGINT"));
	process.on("SIGTERM", () => void stop("SIGTERM"));

	// Wakes every indexed workflow so unfinished ones resume on this worker.
	await recoverySweep(client).catch((error) => log("recovery_sweep_failed", { error: String(error) }));
}
