import { describe, expect, test } from "vitest";
import { runExtractFindings } from "../src/tools/sandbox.js";
import { StageError } from "../src/workflow/errors.js";

/** Real agentOS VMs (no mocks): normal execution, failure propagation, limits and validation. */
const input = { queries: ["How do idempotency keys make retries safe?"], sourceIds: ["src-idempotency", "src-durable-exec"] };
const fast = { timeoutMs: 5_000, cpuTimeLimitMs: 1_000, heapLimitMb: 64 };

describe("agentOS tool execution", () => {
	test("extracts deterministic findings through the typed host function", async () => {
		const first = await runExtractFindings(input, { limits: fast });
		const second = await runExtractFindings(input, { limits: fast });
		expect(first.report).toMatchObject({ outcome: "succeeded", exitCode: 0, hostCalls: 2 });
		expect(first.findings.findings.map((f) => f.sourceId)).toEqual(input.sourceIds);
		expect(first.findings.findings[0]?.evidence.join(" ")).toMatch(/idempotency key/i);
		expect(second.findings).toEqual(first.findings);
	}, 60_000);

	test("a guest exception is a retryable tool failure carrying the guest error", async () => {
		const error = await runExtractFindings(input, { limits: fast, fault: "throw" }).catch((e) => e);
		expect(error).toBeInstanceOf(StageError);
		expect(error).toMatchObject({ category: "tool_failed", retryable: true });
		expect(error.message).toContain("injected tool failure");
	}, 60_000);

	test("an infinite loop is stopped by the CPU budget and reported as a terminal timeout", async () => {
		const started = performance.now();
		const error = await runExtractFindings(input, { limits: fast, fault: "hang" }).catch((e) => e);
		expect(error).toMatchObject({ category: "tool_timeout", retryable: false });
		expect(performance.now() - started).toBeLessThan(15_000);
	}, 60_000);

	test("the wall-clock timeout stops a guest when the CPU budget is not reached first", async () => {
		const error = await runExtractFindings(input, { limits: { timeoutMs: 1_000, cpuTimeLimitMs: 30_000, heapLimitMb: 64 }, fault: "hang" }).catch((e) => e);
		expect(error).toMatchObject({ category: "tool_timeout", retryable: true });
	}, 60_000);

	test("output that fails schema validation is never accepted", async () => {
		await expect(runExtractFindings(input, { limits: fast, fault: "bad_output" })).rejects.toMatchObject({ category: "tool_failed", retryable: false });
	}, 60_000);

	test("unknown sources are rejected before a VM is created", async () => {
		await expect(runExtractFindings({ queries: ["q"], sourceIds: ["../../etc/passwd"] }, { limits: fast })).rejects.toMatchObject({ category: "invalid_input", retryable: false });
	});
});
