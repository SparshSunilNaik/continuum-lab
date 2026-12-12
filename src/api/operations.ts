import { createHash } from "node:crypto";
import { createClient } from "rivetkit/client";
import type { ContinuumConfig } from "../config.js";
import { log } from "../log.js";
import { PublisherClient } from "../publisher/client.js";
import type { ContinuumRegistry } from "../registry.js";
import { TaskSchema } from "../workflow/domain.js";
import { FaultPlanSchema, type FaultPlan } from "../workflow/faults.js";

export type ContinuumClient = ReturnType<typeof createClient<ContinuumRegistry>>;

export class ApiError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

const WORKFLOW_ID = /^[a-z0-9][a-z0-9-]{2,63}$/;

export function connect(config: ContinuumConfig): ContinuumClient {
	return createClient<ContinuumRegistry>(config.endpoint);
}

const index = (client: ContinuumClient) => client.workflowIndex.getOrCreate(["global"]);

export interface CreateRequest {
	task: unknown;
	workflowId?: string;
	faults?: unknown;
}

/**
 * Submits a workflow. Idempotent: resubmitting the same task under the same id
 * returns the existing workflow; the default id is derived from the task, so
 * resubmitting an identical task without an id is also deduplicated.
 */
export async function createWorkflow(client: ContinuumClient, request: CreateRequest, options: { faultsEnabled: boolean }) {
	const task = TaskSchema.safeParse(request.task);
	if (!task.success) throw new ApiError(400, `invalid task: ${task.error.issues.map((i) => `${i.path.join(".") || "task"}: ${i.message}`).join("; ")}`);
	let faults: FaultPlan | null = null;
	if (request.faults !== undefined) {
		if (!options.faultsEnabled) throw new ApiError(403, "failure injection is disabled (set CONTINUUM_ENABLE_FAULTS=1 for local testing)");
		const parsed = FaultPlanSchema.safeParse(request.faults);
		if (!parsed.success) throw new ApiError(400, `invalid fault plan: ${parsed.error.issues[0]?.message}`);
		faults = parsed.data;
	}
	const workflowId = request.workflowId ?? `wf-${createHash("sha256").update(JSON.stringify(task.data)).digest("hex").slice(0, 12)}`;
	if (!WORKFLOW_ID.test(workflowId)) throw new ApiError(400, "workflowId must be 3-64 lowercase letters, digits or hyphens");

	let registered: Awaited<ReturnType<ReturnType<typeof index>["register"]>>;
	try {
		registered = await index(client).register({ workflowId, task: task.data, faults });
	} catch (error) {
		if ((error as { code?: string }).code === "workflow_conflict") throw new ApiError(409, (error as Error).message);
		throw error;
	}
	const workflow = await ensureWorkflowActor(client, registered.workflow);
	return { outcome: registered.outcome, workflowId, status: await workflow.status() };
}

/** getOrCreate is idempotent; the input is used only if the actor does not exist yet. */
function ensureWorkflowActor(client: ContinuumClient, indexed: { workflowId: string; task: unknown; faults: FaultPlan | null }) {
	return client.researchWorkflow.getOrCreate([indexed.workflowId], {
		createWithInput: { workflowId: indexed.workflowId, task: indexed.task, faults: indexed.faults },
	});
}

export async function listWorkflows(client: ContinuumClient) {
	const entries = await index(client).list();
	return Promise.all(
		entries.map(async (entry) => {
			const status = await client.researchWorkflow.get([entry.workflowId]).status();
			return {
				workflowId: entry.workflowId,
				status: status.status,
				submittedAt: entry.submittedAt,
				stages: status.stages.map((s) => `${s.stage}:${s.status}`).join(" "),
			};
		}),
	);
}

async function knownWorkflow(client: ContinuumClient, workflowId: string) {
	const entries = await index(client).list();
	if (!entries.some((entry) => entry.workflowId === workflowId)) throw new ApiError(404, `unknown workflow ${workflowId}`);
	return client.researchWorkflow.get([workflowId]);
}

export async function getWorkflow(client: ContinuumClient, workflowId: string) {
	return (await knownWorkflow(client, workflowId)).status();
}

export async function getHistory(client: ContinuumClient, workflowId: string) {
	return (await knownWorkflow(client, workflowId)).history();
}

export async function getStageOutput(client: ContinuumClient, workflowId: string, stage: string) {
	return (await knownWorkflow(client, workflowId)).stageOutput(stage);
}

/** Asks the publisher process; its store is the source of truth for external effects. */
export async function getOperations(config: ContinuumConfig, idempotencyKey?: string) {
	const publisher = new PublisherClient(config.publisherUrl, config.publisherTimeoutMs);
	const [operations, requests] = await Promise.all([publisher.listOperations(), publisher.listRequests(idempotencyKey)]);
	return { operations, requests };
}

/**
 * Recovery sweep, run by a worker after it starts. RivetKit resumes an actor's
 * workflow when the actor wakes, and only a request wakes it: after a worker
 * crash the engine ends the dead worker's actor epochs (~12 s) but does not
 * restart an actor until a request arrives. A single attempt would time out
 * before that, so each workflow is retried until it answers (bounded), which
 * keeps a request outstanding and makes recovery independent of any client.
 * Creating a missing actor from the index covers a crash between registration
 * and actor creation.
 */
export async function recoverySweep(client: ContinuumClient, deadlineMs = 120_000) {
	const started = performance.now();
	let entries: Awaited<ReturnType<ReturnType<typeof index>["list"]>> = [];
	for (;;) {
		try {
			entries = await index(client).list();
			break;
		} catch (error) {
			if (performance.now() - started > deadlineMs) {
				log("recovery_sweep_failed", { stage: "index", error: String(error) });
				return [];
			}
			await new Promise((resolve) => setTimeout(resolve, 250));
		}
	}
	const results = await Promise.all(
		entries.map(async (entry) => {
			let attempts = 0;
			for (;;) {
				attempts++;
				try {
					const status = await ensureWorkflowActor(client, entry).status();
					return { workflowId: entry.workflowId, status: status.status, attempts, wakeMs: Math.round(performance.now() - started) };
				} catch (error) {
					if (performance.now() - started > deadlineMs) return { workflowId: entry.workflowId, status: "unreachable", attempts, error: String(error) };
					await new Promise((resolve) => setTimeout(resolve, 250));
				}
			}
		}),
	);
	log("recovery_sweep", { workflows: results.length, unfinished: results.filter((r) => r.status === "running").length, results });
	return results;
}

export async function health(config: ContinuumConfig, client: ContinuumClient) {
	const checks: Record<string, { ok: boolean; detail?: string }> = {};
	try {
		const response = await fetch(`${config.endpoint}/health`, { signal: AbortSignal.timeout(2_000) });
		checks.engine = { ok: response.ok, detail: `${config.endpoint}/health -> ${response.status}` };
	} catch (error) {
		checks.engine = { ok: false, detail: String(error) };
	}
	try {
		const workflows = await index(client).list();
		checks.workflowIndex = { ok: true, detail: `${workflows.length} workflows` };
	} catch (error) {
		checks.workflowIndex = { ok: false, detail: String(error) };
	}
	try {
		const publisher = await new PublisherClient(config.publisherUrl, config.publisherTimeoutMs).health();
		checks.publisher = { ok: publisher.ok, detail: `pid ${publisher.pid}, ${publisher.operations} operations at ${publisher.dbPath}` };
	} catch (error) {
		checks.publisher = { ok: false, detail: `${config.publisherUrl}: ${String(error)}` };
	}
	return { ok: Object.values(checks).every((check) => check.ok), checks };
}
