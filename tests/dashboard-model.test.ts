import { describe, expect, test } from "vitest";
import type { WorkflowEvent } from "../src/actors/research-workflow.js";
import { recoveries, summarize } from "../src/api/dashboard.js";

const event = (seq: number, at: string, pid: number, type: string, extra: Partial<WorkflowEvent> = {}): WorkflowEvent => ({
	seq,
	at,
	workflowId: "wf",
	stage: null,
	attempt: null,
	type,
	outcome: null,
	errorCategory: null,
	retryable: null,
	recovery: null,
	message: null,
	pid,
	data: null,
	...extra,
});
const interrupted = { stage: "publish", attempt: 2, recovery: "attempt 1 has no recorded outcome; it was interrupted" };

describe("recovery instrumentation derived from durable records", () => {
	test("an injected crash marks the crash time; latency runs to the actor waking on the new worker", () => {
		const history = [
			event(1, "2026-01-01T00:00:00.000Z", 10, "publish_committed", { stage: "publish", attempt: 1 }),
			event(2, "2026-01-01T00:00:00.100Z", 10, "injected_crash", { stage: "publish", attempt: 1 }),
			event(3, "2026-01-01T00:00:12.600Z", 20, "actor_woken"),
			event(4, "2026-01-01T00:00:12.620Z", 20, "attempt_started", interrupted),
		];
		expect(recoveries(history)).toEqual([
			expect.objectContaining({ crashKind: "injected_crash", oldPid: 10, newPid: 20, latencyMs: 12_500, crashAtIsUpperBound: false }),
		]);
	});

	test("an external kill uses the supervisor's observed exit when available, else the last event (flagged)", () => {
		const history = [
			event(1, "2026-01-01T00:00:00.000Z", 10, "attempt_started", { stage: "plan", attempt: 1 }),
			event(2, "2026-01-01T00:00:15.000Z", 20, "actor_woken"),
			event(3, "2026-01-01T00:00:15.010Z", 20, "attempt_started", { ...interrupted, stage: "plan" }),
		];
		expect(recoveries(history)[0]).toMatchObject({ crashKind: "external_kill", latencyMs: 15_000, crashAtIsUpperBound: true });
		const exit = { tsMs: Date.parse("2026-01-01T00:00:02.000Z"), event: "worker_exited", pid: 10, signal: "SIGKILL" };
		expect(recoveries(history, [exit])[0]).toMatchObject({ latencyMs: 13_000, crashAtIsUpperBound: false });
	});

	test("a completed workflow read by a later worker is not a recovery", () => {
		const history = [
			event(1, "2026-01-01T00:00:00.000Z", 10, "workflow_completed"),
			event(2, "2026-01-01T00:01:00.000Z", 30, "actor_woken"),
		];
		expect(recoveries(history)).toEqual([]);
	});

	test("latency summaries report the distribution, not a best case", () => {
		expect(summarize([15_300, 12_400, 14_800])).toEqual({ count: 3, min: 12_400, median: 14_800, max: 15_300, values: [12_400, 14_800, 15_300] });
		expect(summarize([])).toMatchObject({ count: 0, median: null });
	});
});
