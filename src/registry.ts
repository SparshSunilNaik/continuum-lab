import { setup } from "rivetkit";
import type { ContinuumConfig } from "./config.js";
import { researchWorkflow } from "./actors/research-workflow.js";
import { workflowIndex } from "./actors/workflow-index.js";

export function createRegistry(config: ContinuumConfig) {
	return setup({
		use: { researchWorkflow, workflowIndex },
		startEngine: true,
		engineHost: config.engineHost,
		enginePort: config.enginePort,
		// Continuum does not use RivetKit's first-party Services actor host. Left on,
		// it is one more child process (fixed port 8642) that a SIGKILL can orphan.
		startServices: false,
		// Continuum installs its own signal handlers so it can close the publisher too.
		shutdown: { disableSignalHandlers: true, gracePeriodMs: 5_000 },
	});
}

export type ContinuumRegistry = ReturnType<typeof createRegistry>;
