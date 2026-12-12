import { describe, expect, test } from "vitest";
import { planResponder, reportResponder, TaskSchema } from "../src/workflow/domain.js";
import { FaultPlanSchema } from "../src/workflow/faults.js";
import { classify, retryable } from "../src/workflow/errors.js";

describe("workflow domain", () => {
	test("task validation rejects missing fields, bad destinations and unknown keys", () => {
		expect(TaskSchema.safeParse({ topic: "abc", question: "abc", destination: "team-wiki" }).success).toBe(true);
		expect(TaskSchema.safeParse({ topic: "abc", question: "abc" }).success).toBe(false);
		expect(TaskSchema.safeParse({ topic: "abc", question: "abc", destination: "Team Wiki" }).success).toBe(false);
		expect(TaskSchema.safeParse({ topic: "abc", question: "abc", destination: "d", extra: 1 }).success).toBe(false);
	});

	test("planning is deterministic and only references bundled sources", () => {
		const task = { topic: "isolation of tools", question: "How should untrusted tools be limited?", destination: "d" };
		const plan = planResponder(task);
		expect(planResponder(task)).toEqual(plan);
		expect(plan.sourceIds[0]).toBe("src-isolation");
		expect(plan.sourceIds.length).toBeLessThanOrEqual(3);
	});

	test("reports are content-addressed by a hash of their body", () => {
		const findings = { findings: [{ sourceId: "s", title: "T", keyTerms: ["alpha"], evidence: ["E."], wordCount: 3 }] };
		const task = { topic: "abc", question: "abc", destination: "d" };
		const a = reportResponder({ task, findings });
		expect(reportResponder({ task, findings }).contentSha256).toBe(a.contentSha256);
		expect(reportResponder({ task: { ...task, topic: "xyz" }, findings }).contentSha256).not.toBe(a.contentSha256);
	});

	test("unknown errors are classified as terminal; stage errors keep their classification", () => {
		expect(classify(new Error("boom"))).toMatchObject({ category: "internal", retryable: false });
		expect(classify(retryable("tool_failed", "x"))).toMatchObject({ category: "tool_failed", retryable: true });
	});

	test("fault plans are strictly validated", () => {
		expect(FaultPlanSchema.safeParse({ crash: { point: "after_publish_commit", attempts: [1] } }).success).toBe(true);
		expect(FaultPlanSchema.safeParse({ crash: { point: "anywhere", attempts: [1] } }).success).toBe(false);
		expect(FaultPlanSchema.safeParse({ shell: "rm -rf /" }).success).toBe(false);
	});
});
