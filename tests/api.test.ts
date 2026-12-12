import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { Lab, waitFor } from "./support/harness.js";

/** The local HTTP API against a real worker. */
const lab = new Lab({ enginePort: 6520, apiPort: 4592 });
const base = `http://127.0.0.1:4592`;
const call = async (method: string, path: string, body?: unknown) => {
	const response = await fetch(`${base}${path}`, { method, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
	return { status: response.status, body: await response.json() };
};
const task = { topic: "actor model", question: "Why do actors need durable state to restart?", destination: "notes" };

beforeAll(async () => {
	await lab.startWorker({ api: true });
}, 180_000);
afterAll(async () => lab.cleanup(), 60_000);

describe("local HTTP API", () => {
	test("health reports the engine, index and publisher", async () => {
		const health = await call("GET", "/health");
		expect(health.status).toBe(200);
		expect(health.body).toMatchObject({ ok: true, checks: { engine: { ok: true }, workflowIndex: { ok: true }, publisher: { ok: true } } });
	});

	test("creates, deduplicates, lists and inspects workflows", async () => {
		const created = await call("POST", "/workflows", { task, workflowId: "wf-api-1" });
		expect(created.status).toBe(201);
		expect((await call("POST", "/workflows", { task, workflowId: "wf-api-1" })).status).toBe(200);
		expect((await call("POST", "/workflows", { task: { ...task, topic: "other topic" }, workflowId: "wf-api-1" })).status).toBe(409);
		await waitFor(async () => ((await call("GET", "/workflows/wf-api-1")).body.status === "completed" ? true : undefined), 90_000, "completion");
		expect((await call("GET", "/workflows")).body).toEqual([expect.objectContaining({ workflowId: "wf-api-1", status: "completed" })]);
		const history = await call("GET", "/workflows/wf-api-1/history");
		expect(history.body.at(-1)).toMatchObject({ type: "workflow_completed" });
		const report = await call("GET", "/workflows/wf-api-1/stages/report");
		expect(report.body.title).toBe("Research report: actor model");
		const ops = await call("GET", "/operations?key=continuum:wf-api-1:publish:v1");
		expect(ops.body.requests.map((r: { outcome: string }) => r.outcome)).toEqual(["created"]);
	}, 120_000);

	test("rejects invalid input, fault plans, oversized bodies and unknown routes", async () => {
		expect((await call("POST", "/workflows", { task: { topic: "x" } })).status).toBe(400);
		expect((await call("POST", "/workflows", "{not json")).status).toBe(400);
		expect((await call("POST", "/workflows", { task, faults: { tool: { attempts: [1], kind: "throw" } } })).status).toBe(403);
		expect((await call("POST", "/workflows", { task, pad: "x".repeat(70_000) })).status).toBe(413);
		expect((await call("GET", "/workflows/wf-missing")).status).toBe(404);
		expect((await call("DELETE", "/workflows")).status).toBe(404);
	});
});
