import { actor } from "rivetkit";
import { db } from "rivetkit/db";
import { UserError } from "rivetkit/errors";
import { TaskSchema, type Task } from "../workflow/domain.js";
import type { FaultPlan } from "../workflow/faults.js";
import { taskSha256 } from "./research-workflow.js";

/**
 * Durable registry of submitted workflows (a single actor keyed ["global"]).
 * It makes submission idempotent and lets a restarted worker find every
 * workflow that may still have unfinished work.
 */
export type RegisterOutcome = "created" | "existing";

export interface IndexedWorkflow {
	workflowId: string;
	task: Task;
	faults: FaultPlan | null;
	taskSha256: string;
	submittedAt: string;
}

export const workflowIndex = actor({
	db: db({
		onMigrate: async (database) => {
			await database.execute(
				"CREATE TABLE IF NOT EXISTS workflows (workflow_id TEXT PRIMARY KEY, task_json TEXT NOT NULL, faults_json TEXT, task_sha256 TEXT NOT NULL, submitted_at TEXT NOT NULL)",
			);
		},
	}),
	actions: {
		/**
		 * Idempotent: the same id with the same task returns "existing"; the same
		 * id with a different task is rejected.
		 */
		register: async (c, request: { workflowId: string; task: Task; faults: FaultPlan | null }): Promise<{ outcome: RegisterOutcome; workflow: IndexedWorkflow }> => {
			const task = TaskSchema.parse(request.task);
			const sha = taskSha256(task);
			// Insert-if-absent in one statement, then read back: concurrent register calls
			// for the same id cannot both create it, whatever their interleaving.
			const submittedAt = new Date().toISOString();
			// RETURNING yields a row only if this call inserted it.
			const inserted = await c.db.execute(
				"INSERT INTO workflows (workflow_id, task_json, faults_json, task_sha256, submitted_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(workflow_id) DO NOTHING RETURNING workflow_id",
				request.workflowId,
				JSON.stringify(task),
				request.faults ? JSON.stringify(request.faults) : null,
				sha,
				submittedAt,
			);
			const rows = await c.db.execute<Record<string, string>>("SELECT * FROM workflows WHERE workflow_id = ?", request.workflowId);
			const stored = rows[0];
			if (!stored) throw new Error(`workflow ${request.workflowId} was not stored`);
			if (stored.task_sha256 !== sha) {
				throw new UserError(`workflow ${request.workflowId} already exists with a different task`, { code: "workflow_conflict" });
			}
			return { outcome: inserted.length === 1 ? "created" : "existing", workflow: toIndexed(stored) };
		},
		list: async (c): Promise<IndexedWorkflow[]> => {
			const rows = await c.db.execute<Record<string, string>>("SELECT * FROM workflows ORDER BY submitted_at, workflow_id");
			return rows.map(toIndexed);
		},
	},
});

function toIndexed(row: Record<string, string>): IndexedWorkflow {
	return {
		workflowId: row.workflow_id!,
		task: JSON.parse(row.task_json!),
		faults: row.faults_json ? JSON.parse(row.faults_json) : null,
		taskSha256: row.task_sha256!,
		submittedAt: row.submitted_at!,
	};
}
