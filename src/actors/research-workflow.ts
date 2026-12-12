import { createHash } from "node:crypto";
import { CriticalError } from "@rivetkit/workflow-engine";
import { actor } from "rivetkit";
import { db } from "rivetkit/db";
import { workflow } from "rivetkit/workflow";
import { catalog } from "../fixtures/catalog.js";
import { log } from "../log.js";
import { DeterministicModelProvider } from "../model/deterministic.js";
import { payloadSha256 } from "../publisher/publisher.js";
import { services } from "../runtime/services.js";
import { runExtractFindings } from "../tools/sandbox.js";
import { PlanSchema, RESPONDERS, ReportSchema, type Plan, type Report, type Task } from "../workflow/domain.js";
import { classify, terminal, type ErrorCategory } from "../workflow/errors.js";
import type { FaultPlan } from "../workflow/faults.js";

/**
 * One actor per workflow, keyed by the workflow id.
 *
 * Durability layers (see docs/RELIABILITY_CONTRACT.md):
 * - RivetKit workflow history records each completed step's output; a restarted
 *   worker replays completed steps and re-runs the step that was in flight.
 * - The actor's SQLite database (`c.db`) holds the application's execution
 *   records: input, per-stage status and an append-only event log. Every write
 *   is durable once `execute` resolves. Attempt numbers are counted from these
 *   records, so retry budgets survive restarts.
 */

export interface WorkflowInput {
	workflowId: string;
	task: Task;
	faults: FaultPlan | null;
}

export type WorkflowStatus = "running" | "completed" | "failed";
export const STAGES = ["plan", "retrieve", "process", "report", "publish"] as const;
export type StageName = (typeof STAGES)[number];

export interface WorkflowEvent {
	seq: number;
	at: string;
	workflowId: string;
	stage: string | null;
	attempt: number | null;
	type: string;
	outcome: string | null;
	errorCategory: string | null;
	retryable: boolean | null;
	recovery: string | null;
	message: string | null;
	pid: number;
	data: unknown;
}

type Db = { execute: <R extends Record<string, unknown> = Record<string, unknown>>(sql: string, ...args: unknown[]) => Promise<R[]> };

const STAGE_POLICY: Record<StageName, { maxAttempts: number; timeoutMs: number; backoffBaseMs: number; backoffMaxMs: number }> = {
	plan: { maxAttempts: 3, timeoutMs: 30_000, backoffBaseMs: 50, backoffMaxMs: 400 },
	retrieve: { maxAttempts: 2, timeoutMs: 10_000, backoffBaseMs: 50, backoffMaxMs: 400 },
	process: { maxAttempts: 3, timeoutMs: 60_000, backoffBaseMs: 50, backoffMaxMs: 400 },
	report: { maxAttempts: 3, timeoutMs: 30_000, backoffBaseMs: 50, backoffMaxMs: 400 },
	// Publishing waits on another process, so it gets more attempts and a wider
	// backoff (about 7.75 s across 6 attempts) to ride out a publisher restart.
	publish: { maxAttempts: 6, timeoutMs: 30_000, backoffBaseMs: 250, backoffMaxMs: 2_000 },
};

export const PUBLISH_KEY_VERSION = "v1";
export const publishKey = (workflowId: string) => `continuum:${workflowId}:publish:${PUBLISH_KEY_VERSION}`;

async function recordEvent(
	database: Db,
	workflowId: string,
	event: {
		stage?: string;
		attempt?: number;
		type: string;
		outcome?: string;
		errorCategory?: ErrorCategory;
		retryable?: boolean;
		recovery?: string;
		message?: string;
		data?: unknown;
	},
): Promise<void> {
	await database.execute(
		"INSERT INTO events (at, stage, attempt, type, outcome, error_category, retryable, recovery, message, pid, data_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
		new Date().toISOString(),
		event.stage ?? null,
		event.attempt ?? null,
		event.type,
		event.outcome ?? null,
		event.errorCategory ?? null,
		event.retryable === undefined ? null : event.retryable ? 1 : 0,
		event.recovery ?? null,
		event.message ?? null,
		process.pid,
		event.data === undefined ? null : JSON.stringify(event.data),
	);
	log("workflow_event", { workflowId, ...event, data: undefined });
}

async function setMeta(database: Db, key: string, value: unknown): Promise<void> {
	await database.execute("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", key, JSON.stringify(value));
}

async function getMeta<T>(database: Db, key: string): Promise<T | undefined> {
	const rows = await database.execute<{ v: string }>("SELECT v FROM meta WHERE k = ?", key);
	return rows[0] ? (JSON.parse(rows[0].v) as T) : undefined;
}

async function setStage(database: Db, stage: string, fields: { status: string; attempts?: number; output?: unknown; error?: string }): Promise<void> {
	await database.execute(
		`INSERT INTO stages (stage, status, attempts, output_json, error, updated_at) VALUES (?, ?, ?, ?, ?, ?)
		 ON CONFLICT(stage) DO UPDATE SET status = excluded.status, attempts = COALESCE(excluded.attempts, stages.attempts),
		 output_json = COALESCE(excluded.output_json, stages.output_json), error = excluded.error, updated_at = excluded.updated_at`,
		stage,
		fields.status,
		fields.attempts ?? null,
		fields.output === undefined ? null : JSON.stringify(fields.output),
		fields.error ?? null,
		new Date().toISOString(),
	);
}

/** Real process termination for crash testing. Never returns. */
async function crashProcess(database: Db, workflowId: string, stage: string, attempt: number, point: string): Promise<never> {
	await recordEvent(database, workflowId, { stage, attempt, type: "injected_crash", message: `SIGKILL at ${point}` });
	process.kill(process.pid, "SIGKILL");
	return new Promise<never>(() => {});
}

interface AttemptContext {
	db: Db;
	workflowId: string;
	attempt: number;
	faults: FaultPlan;
}

/**
 * Runs one attempt of a stage inside a RivetKit workflow step. The attempt
 * number comes from durable event records, not from in-memory counters.
 */
async function runAttempt<T>(database: Db, workflowId: string, faults: FaultPlan, stage: StageName, body: (ctx: AttemptContext) => Promise<T>): Promise<T> {
	const policy = STAGE_POLICY[stage];
	const previous = await database.execute<{ attempt: number; type: string }>(
		"SELECT attempt, type FROM events WHERE stage = ? AND attempt IS NOT NULL ORDER BY seq",
		stage,
	);
	const started = previous.filter((event) => event.type === "attempt_started").length;
	const attempt = started + 1;
	// An earlier attempt with no recorded outcome was interrupted mid-flight (for
	// example by a worker crash); RivetKit is re-running the step.
	const lastStarted = previous.findLast((event) => event.type === "attempt_started")?.attempt;
	const lastHasOutcome = previous.some(
		(event) => event.attempt === lastStarted && (event.type === "attempt_succeeded" || event.type === "attempt_failed"),
	);
	const recovery =
		lastStarted !== undefined && !lastHasOutcome
			? `attempt ${lastStarted} has no recorded outcome; it was interrupted (for example by a worker crash) and is being re-executed`
			: undefined;

	// Mitigation for an upstream behaviour (docs/UPSTREAM_INTEGRATION.md, finding 1):
	// RivetKit 3.1.3 re-executes a step that failed with CriticalError when the
	// actor restarts, as long as its attempts have not exceeded maxRetries. A
	// stage recorded as failed is terminal here, so its body is never run again.
	const stored = await database.execute<{ status: string }>("SELECT status FROM stages WHERE stage = ?", stage);
	if (stored[0]?.status === "failed") {
		await recordEvent(database, workflowId, {
			stage,
			type: "terminal_failure_replay_blocked",
			outcome: "failed",
			message: "the workflow engine re-entered a terminally failed stage after a restart; the stage body was not re-executed",
		});
		throw new CriticalError(`stage ${stage} already failed terminally`);
	}

	if (attempt > policy.maxAttempts) {
		await recordEvent(database, workflowId, { stage, attempt, type: "attempt_budget_exhausted", outcome: "failed", errorCategory: "internal", retryable: false, recovery });
		throw new CriticalError(`stage ${stage} exhausted its durable budget of ${policy.maxAttempts} attempts`);
	}

	await recordEvent(database, workflowId, { stage, attempt, type: "attempt_started", recovery });
	await setStage(database, stage, { status: "running", attempts: attempt });
	try {
		const output = await body({ db: database, workflowId, attempt, faults });
		await recordEvent(database, workflowId, { stage, attempt, type: "attempt_succeeded", outcome: "succeeded" });
		await setStage(database, stage, { status: "completed", attempts: attempt, output });
		return output;
	} catch (error) {
		const failure = classify(error);
		const final = !failure.retryable || attempt >= policy.maxAttempts;
		await recordEvent(database, workflowId, {
			stage,
			attempt,
			type: "attempt_failed",
			outcome: final ? "failed" : "will_retry",
			errorCategory: failure.category,
			retryable: failure.retryable,
			message: failure.message,
		});
		await setStage(database, stage, { status: final ? "failed" : "retrying", attempts: attempt, error: `${failure.category}: ${failure.message}` });
		if (final) throw new CriticalError(`${failure.category}: ${failure.message}`);
		throw failure;
	}
}

function model(faults: FaultPlan): DeterministicModelProvider {
	return new DeterministicModelProvider({
		responders: RESPONDERS,
		faults: faults.model ?? [],
		delayMs: faults.modelDelayMs ?? services().config.modelDelayMs,
		chunkSize: 48,
	});
}

export const researchWorkflow = actor({
	options: { sleepTimeout: 60_000 },
	db: db({
		onMigrate: async (database) => {
			await database.execute("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
			await database.execute(
				"CREATE TABLE IF NOT EXISTS stages (stage TEXT PRIMARY KEY, status TEXT NOT NULL, attempts INTEGER, output_json TEXT, error TEXT, updated_at TEXT NOT NULL)",
			);
			await database.execute(
				`CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, stage TEXT, attempt INTEGER, type TEXT NOT NULL,
				 outcome TEXT, error_category TEXT, retryable INTEGER, recovery TEXT, message TEXT, pid INTEGER NOT NULL, data_json TEXT)`,
			);
		},
	}),

	onCreate: async (c, input: WorkflowInput) => {
		await setMeta(c.db, "input", input);
		await setMeta(c.db, "status", "running" satisfies WorkflowStatus);
		await setMeta(c.db, "createdAt", new Date().toISOString());
		await recordEvent(c.db, input.workflowId, { type: "workflow_created", data: { task: input.task, faultsInjected: input.faults !== null } });
	},

	// Every actor start (first start and every wake after a restart or sleep).
	// Recorded durably so recoveries are visible in the execution history.
	onWake: async (c) => {
		const input = await getMeta<WorkflowInput>(c.db, "input");
		if (input) await recordEvent(c.db, input.workflowId, { type: "actor_woken" });
	},

	run: workflow(async (ctx) => {
		// Runs on every (re)entry, including replays after a restart; not a step.
		log("workflow_run_entered", { actorKey: ctx.key });
		const input = await ctx.step("load-input", async (s) => {
			const stored = await getMeta<WorkflowInput>(s.db, "input");
			if (!stored) throw new CriticalError("workflow input missing");
			await recordEvent(s.db, stored.workflowId, { type: "workflow_started" });
			return stored;
		});
		const { workflowId, task } = input;
		const faults = input.faults ?? {};

		const stage = async <T>(name: StageName, body: (attempt: AttemptContext) => Promise<T>) => {
			const policy = STAGE_POLICY[name];
			return ctx.tryStep<T>({
				name,
				maxRetries: policy.maxAttempts - 1,
				retryBackoffBase: policy.backoffBaseMs,
				retryBackoffMax: policy.backoffMaxMs,
				timeout: policy.timeoutMs,
				run: async (s) => runAttempt(s.db as unknown as Db, workflowId, faults, name, body),
			} as Parameters<typeof ctx.tryStep<T>>[0]);
		};

		const fail = async (name: StageName, reason: string) => {
			await ctx.step("finalize-failed", async (s) => {
				await setMeta(s.db, "status", "failed" satisfies WorkflowStatus);
				await setMeta(s.db, "failure", { stage: name, reason });
				await recordEvent(s.db, workflowId, { stage: name, type: "workflow_failed", outcome: "failed", message: reason });
			});
		};

		const plan = await stage<Plan>("plan", async ({ attempt }) => {
			const response = await model(faults).generate({ operation: "plan", key: workflowId, attempt, input: task, schema: PlanSchema });
			return response.output;
		});
		if (!plan.ok) return fail("plan", plan.failure.error.message);

		const retrieved = await stage("retrieve", async () => {
			const entries = plan.value.sourceIds.map((id) => {
				const entry = catalog().find((candidate) => candidate.id === id);
				if (!entry) throw terminal("invalid_input", `plan referenced unknown source ${id}`);
				return { id: entry.id, title: entry.title };
			});
			return { sources: entries };
		});
		if (!retrieved.ok) return fail("retrieve", retrieved.failure.error.message);

		const processed = await stage("process", async ({ attempt, db: database }) => {
			const toolFault = faults.tool?.attempts.includes(attempt) ? faults.tool.kind : undefined;
			const crashPoint = faults.crash?.attempts.includes(attempt) ? faults.crash.point : undefined;
			const supplement = faults.toolInputPaddingBytes ? supplementText(faults.toolInputPaddingBytes) : undefined;
			const { findings, report } = await runExtractFindings(
				{ queries: plan.value.queries, sourceIds: retrieved.value.sources.map((source) => source.id), supplement },
				{
					fault: toolFault,
					onHostCall: async (count) => {
						// The guest is suspended inside the VM waiting for this call.
						if (count === 1 && crashPoint === "during_tool") {
							await crashProcess(database, workflowId, "process", attempt, "during_tool (agentOS VM active)");
						}
					},
				},
			);
			await recordEvent(database, workflowId, { stage: "process", attempt, type: "tool_executed", outcome: report.outcome, data: report });
			if (crashPoint === "after_tool_before_checkpoint") {
				await crashProcess(database, workflowId, "process", attempt, "after_tool_before_checkpoint");
			}
			return findings;
		});
		if (!processed.ok) return fail("process", processed.failure.error.message);

		const report = await stage<Report>("report", async ({ attempt }) => {
			const response = await model(faults).generate({ operation: "report", key: workflowId, attempt, input: { task, findings: processed.value }, schema: ReportSchema });
			return response.output;
		});
		if (!report.ok) return fail("report", report.failure.error.message);

		const published = await stage("publish", async ({ attempt, db: database }) => {
			const { publisher } = services();
			const key = publishKey(workflowId);
			const document = { workflowId, destination: task.destination, report: report.value };

			// Reconcile first: a previous attempt may have published and then lost the
			// answer (uncertain response, dropped connection, or a crash before the
			// step checkpoint). The publisher's record is the source of truth.
			const existing = await publisher.lookup(key);
			if (existing) {
				if (existing.payloadSha256 !== payloadSha256(document)) {
					throw terminal("publish_conflict", `operation ${key} exists with a different payload`);
				}
				await recordEvent(database, workflowId, {
					stage: "publish",
					attempt,
					type: "publish_reconciled",
					recovery: "existing operation record found in the publisher; reusing its receipt without a new publish request",
					data: { receiptId: existing.receiptId },
				});
				return { receiptId: existing.receiptId, reconciled: true, deduplicated: false };
			}

			if (attempt === 1 && faults.publisher?.length) await publisher.injectFaults(key, faults.publisher);
			await recordEvent(database, workflowId, { stage: "publish", attempt, type: "publish_requested", data: { idempotencyKey: key } });
			const result = await publisher.publish({ idempotencyKey: key, destination: task.destination, document });
			await recordEvent(database, workflowId, { stage: "publish", attempt, type: "publish_committed", data: { receiptId: result.record.receiptId, deduplicated: result.deduplicated } });
			if (faults.crash?.point === "after_publish_commit" && faults.crash.attempts.includes(attempt)) {
				await crashProcess(database, workflowId, "publish", attempt, "after_publish_commit");
			}
			return { receiptId: result.record.receiptId, reconciled: false, deduplicated: result.deduplicated };
		});
		if (!published.ok) return fail("publish", published.failure.error.message);

		await ctx.step("finalize-completed", async (s) => {
			const result = { receiptId: published.value.receiptId, reportSha256: report.value.contentSha256, title: report.value.title };
			await setMeta(s.db, "result", result);
			await setMeta(s.db, "status", "completed" satisfies WorkflowStatus);
			await recordEvent(s.db, workflowId, { type: "workflow_completed", outcome: "succeeded", data: result });
		});
	}),

	actions: {
		status: async (c) => {
			const input = await getMeta<WorkflowInput>(c.db, "input");
			const stages = await c.db.execute<{ stage: string; status: string; attempts: number | null; error: string | null; updated_at: string }>(
				"SELECT stage, status, attempts, error, updated_at FROM stages",
			);
			return {
				workflowId: input?.workflowId,
				task: input?.task,
				faults: input?.faults ?? null,
				status: (await getMeta<WorkflowStatus>(c.db, "status")) ?? "running",
				createdAt: await getMeta<string>(c.db, "createdAt"),
				result: (await getMeta<unknown>(c.db, "result")) ?? null,
				failure: (await getMeta<unknown>(c.db, "failure")) ?? null,
				stages: STAGES.map((name) => {
					const row = stages.find((candidate) => candidate.stage === name);
					return { stage: name, status: row?.status ?? "pending", attempts: row?.attempts ?? 0, error: row?.error ?? null, updatedAt: row?.updated_at ?? null };
				}),
			};
		},
		stageOutput: async (c, stage: string) => {
			const rows = await c.db.execute<{ output_json: string | null }>("SELECT output_json FROM stages WHERE stage = ?", stage);
			return rows[0]?.output_json ? JSON.parse(rows[0].output_json) : null;
		},
		history: async (c) => {
			const input = await getMeta<WorkflowInput>(c.db, "input");
			const rows = await c.db.execute<Record<string, unknown>>("SELECT * FROM events ORDER BY seq");
			return rows.map(
				(row): WorkflowEvent => ({
					seq: Number(row.seq),
					at: String(row.at),
					workflowId: input?.workflowId ?? "",
					stage: (row.stage as string | null) ?? null,
					attempt: row.attempt === null ? null : Number(row.attempt),
					type: String(row.type),
					outcome: (row.outcome as string | null) ?? null,
					errorCategory: (row.error_category as string | null) ?? null,
					retryable: row.retryable === null ? null : Number(row.retryable) === 1,
					recovery: (row.recovery as string | null) ?? null,
					message: (row.message as string | null) ?? null,
					pid: Number(row.pid),
					data: row.data_json ? JSON.parse(String(row.data_json)) : null,
				}),
			);
		},
	},
});

/** Deterministic filler built from the fixture corpus (large-argument scenario). */
function supplementText(bytes: number): string {
	const base = catalog().map((entry) => entry.title).join(". ") + ". ";
	return base.repeat(Math.ceil(bytes / base.length)).slice(0, bytes);
}

export const taskSha256 = (task: Task) => createHash("sha256").update(JSON.stringify(task)).digest("hex");
