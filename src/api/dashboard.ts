import { readFileSync } from "node:fs";
import { arch, platform, release } from "node:os";
import type { WorkflowEvent } from "../actors/research-workflow.js";
import type { ContinuumConfig } from "../config.js";
import { SCENARIOS, type Evidence } from "../lab/scenarios.js";
import { PublisherClient } from "../publisher/client.js";
import type { OperationRecord, RequestLogEntry } from "../publisher/publisher.js";
import type { RunDirectory } from "../supervisor/ownership.js";
import type { ContinuumClient } from "./operations.js";

/**
 * Read model for the dashboard. Every figure is derived from durable records:
 * workflow actor histories (RivetKit actor SQLite), the publisher's store, and
 * the supervisor's lifecycle log. Nothing is synthesized.
 *
 * Actor reads are bounded by a timeout. While a worker is being replaced, the
 * engine holds requests for the dead worker's actors (about 15 s, see
 * RELIABILITY_CONTRACT.md); the last good snapshot is served, marked stale.
 */

const ACTOR_READ_TIMEOUT_MS = 2_500;

interface WorkflowSnapshot {
	workflowId: string;
	submittedAt: string;
	status: string;
	stages: Array<{ stage: string; status: string; attempts: number; error: string | null; updatedAt: string | null }>;
	result: unknown;
	failure: unknown;
	task: unknown;
	faults: unknown;
	history: WorkflowEvent[];
	fetchedAtMs: number;
	stale: boolean;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
	return Promise.race([promise, new Promise<T>((_, reject) => setTimeout(() => reject(new Error("actor read timed out")), ms))]);
}

export interface Recovery {
	stage: string;
	attempt: number;
	crashKind: "injected_crash" | "external_kill";
	crashAt: string;
	/** Upper bound when only the old worker's last recorded event is known. */
	crashAtIsUpperBound: boolean;
	oldPid: number;
	newPid: number;
	actorWokenAt: string | null;
	resumedAt: string;
	latencyMs: number | null;
}

/**
 * Recoveries derived from the persisted history: interrupted attempts resumed by
 * another worker. When the supervisor observed the old worker's SIGKILL exit,
 * that time is the crash time; otherwise the old worker's last event is used,
 * which overstates the gap.
 */
export function recoveries(history: WorkflowEvent[], lifecycle: Array<{ tsMs: number; event: string; pid?: unknown; signal?: unknown }> = []): Recovery[] {
	const found: Recovery[] = [];
	history.forEach((event, index) => {
		if (event.type !== "attempt_started" || !event.recovery?.includes("no recorded outcome")) return;
		const before = history.slice(0, index);
		const oldEvents = before.filter((e) => e.pid !== event.pid);
		const last = oldEvents.at(-1);
		if (!last) return;
		const injected = [...before].reverse().find((e) => e.type === "injected_crash" && e.pid === last.pid);
		const observedExit = lifecycle.find((l) => l.event === "worker_exited" && l.pid === last.pid && l.signal === "SIGKILL");
		const crash = injected ?? (observedExit ? { at: new Date(observedExit.tsMs).toISOString() } : last);
		const woken = history.slice(0, index).reverse().find((e) => e.type === "actor_woken" && e.pid === event.pid) ?? history.slice(0, index + 1).find((e) => e.type === "actor_woken" && e.pid === event.pid);
		const wokenAt = woken?.at ?? null;
		found.push({
			stage: event.stage ?? "",
			attempt: event.attempt ?? 0,
			crashKind: injected ? "injected_crash" : "external_kill",
			crashAt: crash.at,
			crashAtIsUpperBound: !injected && !observedExit,
			oldPid: last.pid,
			newPid: event.pid,
			actorWokenAt: wokenAt,
			resumedAt: event.at,
			latencyMs: wokenAt ? Date.parse(wokenAt) - Date.parse(crash.at) : null,
		});
	});
	return found;
}

export class DashboardModel {
	readonly #cache = new Map<string, WorkflowSnapshot>();
	readonly #publisher: PublisherClient;

	constructor(
		readonly config: ContinuumConfig,
		readonly client: ContinuumClient,
		readonly run: RunDirectory,
	) {
		this.#publisher = new PublisherClient(config.publisherUrl, 2_000);
	}

	async #index(): Promise<Array<{ workflowId: string; submittedAt: string }>> {
		const key = "__index__";
		try {
			const list = await withTimeout(this.client.workflowIndex.getOrCreate(["global"]).list(), ACTOR_READ_TIMEOUT_MS);
			const entries = list.map((e) => ({ workflowId: e.workflowId, submittedAt: e.submittedAt }));
			this.#cache.set(key, { history: [], fetchedAtMs: Date.now(), stale: false, workflowId: key, submittedAt: "", status: "", stages: [], result: null, failure: null, faults: null, task: entries });
			return entries;
		} catch {
			return (this.#cache.get(key)?.task as Array<{ workflowId: string; submittedAt: string }>) ?? [];
		}
	}

	async workflow(workflowId: string, submittedAt = ""): Promise<WorkflowSnapshot | undefined> {
		const handle = this.client.researchWorkflow.get([workflowId]);
		try {
			const [status, history] = await withTimeout(Promise.all([handle.status(), handle.history()]), ACTOR_READ_TIMEOUT_MS);
			const snapshot: WorkflowSnapshot = {
				workflowId,
				submittedAt: submittedAt || (this.#cache.get(workflowId)?.submittedAt ?? ""),
				status: status.status,
				stages: status.stages,
				result: status.result,
				failure: status.failure,
				task: status.task,
				faults: status.faults,
				history,
				fetchedAtMs: Date.now(),
				stale: false,
			};
			this.#cache.set(workflowId, snapshot);
			return snapshot;
		} catch {
			const cached = this.#cache.get(workflowId);
			return cached ? { ...cached, stale: true } : undefined;
		}
	}

	async workflows() {
		const index = await this.#index();
		const snapshots = await Promise.all(index.map((entry) => this.workflow(entry.workflowId, entry.submittedAt)));
		return index.map((entry, i) => {
			const s = snapshots[i];
			if (!s) return { workflowId: entry.workflowId, submittedAt: entry.submittedAt, status: "unavailable", currentStage: null, attempts: 0, recovered: false, errorCategories: [], stale: true };
			const current = s.stages.find((stage) => stage.status !== "completed") ?? null;
			return {
				workflowId: s.workflowId,
				submittedAt: entry.submittedAt,
				status: s.status,
				currentStage: s.status === "running" ? (current?.stage ?? null) : null,
				attempts: s.stages.reduce((sum, stage) => sum + stage.attempts, 0),
				recovered: recoveries(s.history).length > 0,
				workers: new Set(s.history.map((e) => e.pid)).size,
				errorCategories: [...new Set(s.history.map((e) => e.errorCategory).filter(Boolean))],
				faultsInjected: s.history.some((e) => e.type === "workflow_created" && (e.data as { faultsInjected?: boolean })?.faultsInjected),
				stale: s.stale,
				fetchedAtMs: s.fetchedAtMs,
			};
		});
	}

	async publisher(): Promise<{ available: boolean; operations: OperationRecord[]; requests: RequestLogEntry[]; error?: string }> {
		try {
			const [operations, requests] = await Promise.all([this.#publisher.listOperations(), this.#publisher.listRequests()]);
			return { available: true, operations, requests };
		} catch (error) {
			return { available: false, operations: [], requests: [], error: String(error) };
		}
	}

	async overview(processes: unknown) {
		const workflows = await this.workflows();
		const latencies: number[] = [];
		const lifecycle = this.run.readLifecycle();
		for (const w of workflows) {
			const s = this.#cache.get(w.workflowId);
			for (const r of s ? recoveries(s.history, lifecycle) : []) if (r.latencyMs !== null) latencies.push(r.latencyMs);
		}
		const publisher = await this.publisher();
		const byOutcome = (outcome: string) => publisher.requests.filter((r) => r.outcome === outcome).length;
		return {
			workflows: {
				total: workflows.length,
				running: workflows.filter((w) => w.status === "running").length,
				completed: workflows.filter((w) => w.status === "completed").length,
				failed: workflows.filter((w) => w.status === "failed").length,
				recovered: workflows.filter((w) => w.recovered).length,
				stale: workflows.filter((w) => w.stale).length,
			},
			recoveryLatencyMs: summarize(latencies),
			publisher: {
				available: publisher.available,
				operations: publisher.operations.length,
				requests: publisher.requests.length,
				created: byOutcome("created"),
				deduplicated: byOutcome("deduplicated"),
				conflicts: byOutcome("conflict"),
				unavailable: byOutcome("unavailable"),
			},
			processes,
		};
	}

	async detail(workflowId: string) {
		const index = await this.#index();
		const entry = index.find((e) => e.workflowId === workflowId);
		if (!entry) return undefined;
		const snapshot = await this.workflow(workflowId, entry.submittedAt);
		if (!snapshot) return { workflowId, unavailable: true };
		const key = `continuum:${workflowId}:publish:v1`;
		const publisher = await this.publisher();
		const first = snapshot.history[0] ? Date.parse(snapshot.history[0].at) : 0;
		const last = snapshot.history.at(-1) ? Date.parse(snapshot.history.at(-1)!.at) : Date.now();
		const lifecycle = this.run.readLifecycle().filter((e) => e.tsMs >= first - 2_000 && e.tsMs <= last + 2_000);
		const outputs: Record<string, unknown> = {};
		for (const stage of snapshot.stages) {
			if (stage.status !== "completed") continue;
			try {
				outputs[stage.stage] = await withTimeout(this.client.researchWorkflow.get([workflowId]).stageOutput(stage.stage), ACTOR_READ_TIMEOUT_MS);
			} catch {
				outputs[stage.stage] = null;
			}
		}
		return {
			...snapshot,
			stageOutputs: outputs,
			recoveries: recoveries(snapshot.history, this.run.readLifecycle()),
			lifecycle,
			publisher: {
				idempotencyKey: key,
				operations: publisher.operations.filter((o) => o.idempotencyKey === key),
				requests: publisher.requests.filter((r) => r.idempotencyKey === key),
			},
		};
	}

	/** Evidence for a lab scenario check, from the same records the dashboard shows. */
	async evidence(workflowId: string): Promise<Evidence | undefined> {
		const snapshot = await this.workflow(workflowId);
		if (!snapshot) return undefined;
		const key = `continuum:${workflowId}:publish:v1`;
		const publisher = await this.publisher();
		return {
			status: snapshot.status,
			stages: snapshot.stages,
			history: snapshot.history,
			operations: publisher.operations.filter((o) => o.idempotencyKey === key),
			requests: publisher.requests.filter((r) => r.idempotencyKey === key),
		};
	}

	system(processes: unknown) {
		const version = (name: string) => {
			try {
				return JSON.parse(readFileSync(new URL(`../../node_modules/${name}/package.json`, import.meta.url), "utf8")).version as string;
			} catch {
				return "unknown";
			}
		};
		return {
			versions: {
				continuum: version("../"),
				rivetkit: version("rivetkit"),
				workflowEngine: version("@rivetkit/workflow-engine"),
				agentosCore: version("@rivet-dev/agentos-core"),
				zod: version("zod"),
				node: process.version,
			},
			platform: { os: platform(), release: release(), arch: arch(), supported: "Tested on macOS arm64 only. Linux is not yet validated (upstream binaries exist); Windows is unsupported by upstream binaries" },
			persistence: {
				dataDir: this.config.dataDir,
				rivetStorage: this.config.rivetStoragePath,
				publisherDb: this.config.publisherDbPath,
				runDir: this.config.runDir,
			},
			endpoints: { dashboard: `http://${this.config.apiHost}:${this.config.apiPort}`, engine: this.config.endpoint, publisher: this.config.publisherUrl },
			faultsEnabled: this.config.faultsEnabled,
			processes,
			scenarios: SCENARIOS.length,
		};
	}
}

export function summarize(values: number[]) {
	if (values.length === 0) return { count: 0, min: null, median: null, max: null, values: [] };
	const sorted = [...values].sort((a, b) => a - b);
	const median = sorted.length % 2 ? sorted[(sorted.length - 1) / 2]! : (sorted[sorted.length / 2 - 1]! + sorted[sorted.length / 2]!) / 2;
	return { count: sorted.length, min: sorted[0]!, median, max: sorted.at(-1)!, values: sorted };
}
