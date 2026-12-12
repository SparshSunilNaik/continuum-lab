import { describe, expect, test } from "vitest";
import { z } from "zod";
import { DeterministicModelProvider } from "../src/model/deterministic.js";
import { RESPONDERS, PlanSchema, type Task } from "../src/workflow/domain.js";
import { StageError } from "../src/workflow/errors.js";

const task: Task = { topic: "idempotency and recovery", question: "How do idempotency keys make retries safe?", destination: "team-wiki" };
const request = (attempt = 1) => ({ operation: "plan", key: "wf-1", attempt, input: task, schema: PlanSchema });

describe("deterministic model provider", () => {
	test("returns identical structured output for identical input", async () => {
		const model = new DeterministicModelProvider({ responders: RESPONDERS });
		const a = await model.generate(request());
		const b = await model.generate(request());
		expect(a.output).toEqual(b.output);
		expect(a.output.sourceIds).toContain("src-idempotency");
	});

	test("streams fixed-size chunks with the configured delay", async () => {
		const model = new DeterministicModelProvider({ responders: RESPONDERS, chunkSize: 16, chunkDelayMs: 2 });
		const chunks: string[] = [];
		const response = await model.generate({ ...request(), onChunk: (c) => chunks.push(c) });
		expect(chunks.length).toBe(response.chunks);
		expect(chunks.length).toBeGreaterThan(3);
		expect(JSON.parse(chunks.join(""))).toEqual(response.output);
		expect(response.latencyMs).toBeGreaterThanOrEqual((chunks.length - 1) * 2);
	});

	test("injected transient faults are retryable and scoped to attempts", async () => {
		const model = new DeterministicModelProvider({ responders: RESPONDERS, faults: [{ operation: "plan", attempts: [1, 2], kind: "transient" }] });
		for (const attempt of [1, 2]) {
			const error = await model.generate(request(attempt)).catch((e) => e);
			expect(error).toBeInstanceOf(StageError);
			expect(error).toMatchObject({ category: "model_unavailable", retryable: true });
		}
		await expect(model.generate(request(3))).resolves.toBeDefined();
	});

	test("output that fails the schema is a terminal error", async () => {
		const invalid = new DeterministicModelProvider({ responders: RESPONDERS, faults: [{ operation: "plan", attempts: [1], kind: "invalid_output" }] });
		await expect(invalid.generate(request())).rejects.toMatchObject({ category: "model_invalid_output", retryable: false });
		const strict = new DeterministicModelProvider({ responders: { plan: () => ({ queries: [] }) } });
		await expect(strict.generate({ ...request(), schema: z.object({ queries: z.array(z.string()).min(1) }) })).rejects.toMatchObject({ retryable: false });
	});

	test("unknown operations fail terminally", async () => {
		const model = new DeterministicModelProvider({ responders: {} });
		await expect(model.generate(request())).rejects.toMatchObject({ retryable: false });
	});
});
