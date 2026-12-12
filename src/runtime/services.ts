import { loadConfig, type ContinuumConfig } from "../config.js";
import { PublisherClient } from "../publisher/client.js";

/** Process-wide services used by workflow steps running in this worker. */
let config: ContinuumConfig | undefined;
let publisher: PublisherClient | undefined;

export function services(): { config: ContinuumConfig; publisher: PublisherClient } {
	config ??= loadConfig();
	publisher ??= new PublisherClient(config.publisherUrl, config.publisherTimeoutMs);
	return { config, publisher };
}
