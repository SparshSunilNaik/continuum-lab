import type { WorkflowEvent } from "../actors/research-workflow.js";
import type { OperationRecord, RequestLogEntry } from "../publisher/publisher.js";
import type { FaultPlan } from "../workflow/faults.js";

/**
 * Reliability-laboratory scenario catalog (A–L). Each scenario states what is
 * expected, whether the failure is simulated or a real process crash, the fault
 * plan stored with the workflow, and any supervisor action (terminating an
 * owned process at an observed point). `evaluate` compares expected and
 * observed behaviour using only recorded execution data.
 */

export type FailureKind = "none" | "simulated" | "real_crash";
export type SupervisorAction = "none" | "kill_worker_and_engine_during_plan" | "restart_publisher_around_publish";

export interface Evidence {
	status: string;
	stages: Array<{ stage: string; status: string; attempts: number; error: string | null }>;
	history: WorkflowEvent[];
	operations: OperationRecord[];
	requests: RequestLogEntry[];
}

export interface Check {
	name: string;
	expected: string;
	observed: string;
	pass: boolean;
}

export interface Scenario {
	id: string;
	letter: string;
	title: string;
	failure: FailureKind;
	expected: string;
	faults: FaultPlan;
	action: SupervisorAction;
	/** For concurrent duplicate submission: how many identical submissions to send at once. */
	concurrentSubmissions?: number;
	evaluate(evidence: Evidence): Check[];
}

const attempts = (e: Evidence, stage: string) => e.stages.find((s) => s.stage === stage)?.attempts ?? 0;
const count = (e: Evidence, type: string) => e.history.filter((event) => event.type === type).length;
const pids = (e: Evidence) => [...new Set(e.history.map((event) => event.pid))];
const check = (name: string, expected: unknown, observed: unknown): Check => ({
	name,
	expected: String(expected),
	observed: String(observed),
	pass: String(expected) === String(observed),
});
const completedOnce = (e: Evidence): Check[] => [
	check("final status", "completed", e.status),
	check("publisher operation records", 1, e.operations.length),
	check("publish requests that created an effect", 1, e.requests.filter((r) => r.outcome === "created").length),
];

export const SCENARIOS: Scenario[] = [
	{
		id: "normal",
		letter: "A",
		title: "Normal execution",
		failure: "none",
		expected: "Every stage runs once; one publish request creates one operation record.",
		faults: {},
		action: "none",
		evaluate: (e) => [...completedOnce(e), check("attempts per stage", "1,1,1,1,1", e.stages.map((s) => s.attempts).join(","))],
	},
	{
		id: "concurrent-duplicates",
		letter: "B",
		title: "Concurrent duplicate submissions",
		failure: "none",
		expected: "Five identical submissions sent at once resolve to one workflow, one execution and one publish.",
		faults: {},
		action: "none",
		concurrentSubmissions: 5,
		evaluate: (e) => [...completedOnce(e), check("workflow_created events", 1, count(e, "workflow_created")), check("plan attempts", 1, attempts(e, "plan"))],
	},
	{
		id: "transient-model",
		letter: "C",
		title: "Transient model failure, bounded retries",
		failure: "simulated",
		expected: "Plan attempts 1 and 2 fail as retryable; attempt 3 succeeds; the workflow completes.",
		faults: { model: [{ operation: "plan", attempts: [1, 2], kind: "transient" }] },
		action: "none",
		evaluate: (e) => [...completedOnce(e), check("plan attempts", 3, attempts(e, "plan"))],
	},
	{
		id: "stream-interrupt",
		letter: "D",
		title: "Interrupted model stream",
		failure: "simulated",
		expected: "The report stream breaks mid-way on attempt 1; the partial output is discarded and attempt 2 produces the report.",
		faults: { model: [{ operation: "report", attempts: [1], kind: "stream_interrupt" }] },
		action: "none",
		evaluate: (e) => [
			...completedOnce(e),
			check("report attempts", 2, attempts(e, "report")),
			check("interruption recorded", true, e.history.some((x) => x.type === "attempt_failed" && (x.message ?? "").includes("stream interrupted"))),
		],
	},
	{
		id: "crash-during-tool",
		letter: "E",
		title: "Worker SIGKILL during an active agentOS VM tool",
		failure: "real_crash",
		expected: "The worker kills itself while the guest waits on a host call; the supervisor starts a new worker; only the process stage re-runs.",
		faults: { crash: { point: "during_tool", attempts: [1] } },
		action: "none",
		evaluate: (e) => [
			...completedOnce(e),
			check("worker processes involved", 2, pids(e).length),
			check("process attempts", 2, attempts(e, "process")),
			check("plan attempts (not repeated)", 1, attempts(e, "plan")),
		],
	},
	{
		id: "crash-after-tool",
		letter: "F",
		title: "Worker SIGKILL after the tool, before its checkpoint",
		failure: "real_crash",
		expected: "The tool's result is lost with the worker; the process stage re-runs once on the new worker.",
		faults: { crash: { point: "after_tool_before_checkpoint", attempts: [1] } },
		action: "none",
		evaluate: (e) => [...completedOnce(e), check("process attempts", 2, attempts(e, "process")), check("tool executions", 2, count(e, "tool_executed"))],
	},
	{
		id: "worker-and-engine",
		letter: "G",
		title: "Worker and engine terminated, recovered from the same storage",
		failure: "real_crash",
		expected: "The supervisor SIGKILLs the worker and its engine during planning; a new worker starts a new engine on the same storage and resumes.",
		faults: { modelDelayMs: 3_000 },
		action: "kill_worker_and_engine_during_plan",
		evaluate: (e) => [...completedOnce(e), check("worker processes involved", 2, pids(e).length), check("plan attempts", 2, attempts(e, "plan"))],
	},
	{
		id: "crash-after-publish",
		letter: "H",
		title: "Worker SIGKILL after the publisher commits",
		failure: "real_crash",
		expected: "The publish commits, the worker dies before its checkpoint, and the new worker reconciles the existing receipt without a second publish request.",
		faults: { crash: { point: "after_publish_commit", attempts: [1] } },
		action: "none",
		evaluate: (e) => [
			...completedOnce(e),
			check("publish requests (no second request)", 1, e.requests.length),
			check("reconciled", 1, count(e, "publish_reconciled")),
		],
	},
	{
		id: "lost-response",
		letter: "I",
		title: "Publisher commits, response lost",
		failure: "simulated",
		expected: "The publisher commits and drops the connection; the worker treats the outcome as uncertain, looks the key up, and reuses the receipt.",
		faults: { publisher: ["drop_response_after_commit"] },
		action: "none",
		evaluate: (e) => [
			...completedOnce(e),
			check("uncertain outcome recorded", true, e.history.some((x) => x.errorCategory === "publish_uncertain")),
			check("reconciled", 1, count(e, "publish_reconciled")),
			check("publish requests", 1, e.requests.length),
		],
	},
	{
		id: "publisher-restart",
		letter: "J",
		title: "Publisher process restart",
		failure: "real_crash",
		expected: "The supervisor SIGKILLs the publisher before publishing and restarts it after the first failed attempt; records persist and the workflow publishes once.",
		faults: {},
		action: "restart_publisher_around_publish",
		evaluate: (e) => [
			...completedOnce(e),
			check("publish attempts > 1", true, attempts(e, "publish") > 1),
			check("unreachable publisher recorded", true, e.history.some((x) => x.errorCategory === "publish_unavailable")),
		],
	},
	{
		id: "terminal-tool",
		letter: "K",
		title: "Terminal guest tool failure",
		failure: "simulated",
		expected: "The guest exhausts its CPU budget in the VM; the failure is terminal, the workflow fails, and nothing is published.",
		faults: { tool: { attempts: [1, 2, 3], kind: "hang" } },
		action: "none",
		evaluate: (e) => [
			check("final status", "failed", e.status),
			check("process attempts", 1, attempts(e, "process")),
			check("publisher operation records", 0, e.operations.length),
		],
	},
	{
		id: "large-tool-input",
		letter: "L",
		title: "Large tool arguments within the limit",
		failure: "none",
		expected: "768 KiB of fixture text is passed into the VM tool and the workflow completes.",
		faults: { toolInputPaddingBytes: 768 * 1024 },
		action: "none",
		evaluate: (e) => {
			const tool = e.history.find((x) => x.type === "tool_executed")?.data as { inputBytes?: number } | undefined;
			return [...completedOnce(e), check("tool input over 768 KiB", true, (tool?.inputBytes ?? 0) > 768 * 1024)];
		},
	},
	{
		id: "oversized-tool-input",
		letter: "L",
		title: "Tool input over the limit is rejected",
		failure: "none",
		expected: "2 MiB of tool input exceeds the 1 MiB tool-input limit; the process stage fails terminally before any VM is created; nothing is published.",
		faults: { toolInputPaddingBytes: 2 * 1024 * 1024 },
		action: "none",
		evaluate: (e) => [
			check("final status", "failed", e.status),
			check("rejected as invalid input", true, e.history.some((x) => x.errorCategory === "invalid_input" && (x.message ?? "").includes("tool input limit"))),
			check("tool executions", 0, count(e, "tool_executed")),
			check("publisher operation records", 0, e.operations.length),
		],
	},
];

export const scenarioById = (id: string) => SCENARIOS.find((scenario) => scenario.id === id);
