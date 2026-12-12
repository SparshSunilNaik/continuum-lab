import { loadConfig, type ContinuumConfig } from "../config.js";
import { PublisherService } from "../publisher/publisher.js";

/**
 * Process-wide services used by workflow steps running in this worker.
 * The publisher is opened lazily and owns its own SQLite file.
 */
let config: ContinuumConfig | undefined;
let publisher: PublisherService | undefined;

export function services(): { config: ContinuumConfig; publisher: PublisherService } {
	config ??= loadConfig();
	publisher ??= new PublisherService(config.publisherDbPath);
	return { config, publisher };
}

export function closeServices(): void {
	publisher?.close();
	publisher = undefined;
}
