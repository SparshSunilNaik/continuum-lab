import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { publishKey } from "../src/actors/research-workflow.js";
import { type ContinuumClient, connect, createWorkflow, getHistory, getOperations, getWorkflow } from "../src/api/operations.js";
import { PublisherClient } from "../src/publisher/client.js";
import type { FaultPlan } from "../src/workflow/faults.js";
import { Lab, sidecarProcesses, type WorkerHandle, waitFor } from "./support/harness.js";

/**
 * Session 07 scenarios: real worker, engine, publisher and VM processes.
 * Barriers wait on recorded events, never on fixed sleeps.
 */
const lab = new Lab({ enginePort: 6540, apiPort: 4593, publisherPort: 4693 });
let client: ContinuumClient;
let worker: WorkerHandle;
const task = (topic: string) => ({ topic, question: "How do idempotency keys keep retries safe after a crash?", destination: "chaos" });
const submit = (id: string, topic: string, faults?: FaultPlan) => createWorkflow(client, { task: task(topic), workflowId: id, faults }, { faultsEnabled: true });
const settled = (id: string, timeoutMs = 90_000) =>
	waitFor(async () => {
		const s = await getWorkflow(client, id);
		return s.status === "running" ? undefined : s;
	}, timeoutMs, `${id} to settle`);
const events = (id: string) => getHistory(client, id);
const seen = (id: string, predicate: (e: Awaited<ReturnType<typeof events>>[number]) => boolean) =>
	waitFor(async () => ((await events(id)).some(predicate) ? true : undefined), 90_000, `event in ${id}`);
const requestsFor = async (id: string) => (await getOperations(lab.config, publishKey(id))).requests.map((r) => r.outcome);

beforeAll(async () => {
	worker = await lab.startWorker();
	client = connect(lab.config);
}, 180_000);
afterAll(async () => {
	await client?.dispose();
	await lab.cleanup();
}, 60_000);

describe("Session 07 failure scenarios", () => {
	test("B: concurrent duplicate submissions create one workflow and one publish", async () => {
		const results = await Promise.all(Array.from({ length: 8 }, () => createWorkflow(client, { task: task("concurrent duplicates") }, { faultsEnabled: false })));
		expect(new Set(results.map((r) => r.workflowId)).size).toBe(1);
		expect(results.filter((r) => r.outcome === "created")).toHaveLength(1);
		const id = results[0]!.workflowId;
		expect((await settled(id)).status).toBe("completed");
		expect((await events(id)).filter((e) => e.type === "workflow_created")).toHaveLength(1);
		expect(await requestsFor(id)).toEqual(["created"]);
	}, 120_000);

	test("D: an interrupted model stream discards the partial output and retries", async () => {
		await submit("chaos-stream", "stream interrupt", { model: [{ operation: "report", attempts: [1], kind: "stream_interrupt" }] });
		const status = await settled("chaos-stream");
		expect(status.status).toBe("completed");
		const failed = (await events("chaos-stream")).find((e) => e.stage === "report" && e.type === "attempt_failed");
		expect(failed).toMatchObject({ attempt: 1, errorCategory: "model_unavailable", retryable: true });
		expect(failed?.message).toMatch(/stream interrupted after \d+ chunks .*partial output discarded/);
		expect(status.stages.find((s) => s.stage === "report")?.attempts).toBe(2);
	}, 120_000);

	test("E: worker SIGKILL while an agentOS VM is executing; the stage re-runs on a new worker and no sidecar is orphaned", async () => {
		const crashing = worker;
		await submit("chaos-mid-vm", "crash during VM", { crash: { point: "during_tool", attempts: [1] } });
		expect((await crashing.exited).signal).toBe("SIGKILL");
		// Start the replacement before reading: the actor is held on the dead worker until the engine moves it.
		worker = await lab.startWorker();
		const status = await settled("chaos-mid-vm");
		const crashMark = (await events("chaos-mid-vm")).find((e) => e.type === "injected_crash");
		expect(crashMark?.message).toContain("during_tool");
		expect(status.status).toBe("completed");
		const process = (await events("chaos-mid-vm")).filter((e) => e.stage === "process" && e.type === "attempt_started");
		expect(process.map((e) => e.pid)).toEqual([crashing.pid, worker.pid]);
		expect(process[1]?.recovery).toContain("no recorded outcome");
		// The killed worker's VM sidecar must not outlive it.
		const orphans = sidecarProcesses().filter((line) => line.trim().split(/\s+/)[1] === "1");
		expect(orphans).toEqual([]);
	}, 240_000);

	test("I: the publisher commits but drops the response; the worker reconciles instead of assuming failure", async () => {
		await submit("chaos-dropped", "dropped response", { publisher: ["drop_response_after_commit"] });
		const status = await settled("chaos-dropped");
		expect(status.status).toBe("completed");
		const history = await events("chaos-dropped");
		expect(history.find((e) => e.stage === "publish" && e.type === "attempt_failed")).toMatchObject({ errorCategory: "publish_uncertain", retryable: true });
		expect(history.find((e) => e.type === "publish_reconciled")).toBeDefined();
		expect(await requestsFor("chaos-dropped")).toEqual(["created"]);
	}, 120_000);

	test("I: a response delayed past the client timeout is treated as uncertain and reconciled", async () => {
		await submit("chaos-delayed", "delayed response", { publisher: ["delay_response_after_commit"] });
		const status = await settled("chaos-delayed");
		expect(status.status).toBe("completed");
		const failed = (await events("chaos-delayed")).find((e) => e.stage === "publish" && e.type === "attempt_failed");
		expect(failed?.errorCategory).toBe("publish_uncertain");
		expect(failed?.message).toContain("timed out");
		expect(await requestsFor("chaos-delayed")).toEqual(["created"]);
	}, 120_000);

	test("J: the publisher process is SIGKILLed and restarted; its records persist and the workflow publishes once", async () => {
		const before = await new PublisherClient(lab.config.publisherUrl).listOperations();
		await submit("chaos-publisher-restart", "publisher restart", { modelDelayMs: 1_500 });
		await seen("chaos-publisher-restart", (e) => e.stage === "report" && e.type === "attempt_started");
		await lab.kill(lab.publisher!);
		await seen("chaos-publisher-restart", (e) => e.stage === "publish" && e.type === "attempt_failed");
		await lab.startPublisher();
		const status = await settled("chaos-publisher-restart");
		expect(status.status).toBe("completed");
		const failed = (await events("chaos-publisher-restart")).find((e) => e.stage === "publish" && e.type === "attempt_failed");
		expect(failed?.errorCategory).toBe("publish_unavailable");
		const after = await new PublisherClient(lab.config.publisherUrl).listOperations();
		expect(after.length).toBe(before.length + 1);
		for (const op of before) expect(after.find((o) => o.idempotencyKey === op.idempotencyKey)?.receiptId).toBe(op.receiptId);
		expect(await requestsFor("chaos-publisher-restart")).toEqual(["created"]);
	}, 180_000);

	test("L: 768 KiB of tool input passes into the VM; 2 MiB is rejected before any VM is created", async () => {
		await submit("chaos-large", "large input", { toolInputPaddingBytes: 768 * 1024 });
		expect((await settled("chaos-large")).status).toBe("completed");
		const tool = (await events("chaos-large")).find((e) => e.type === "tool_executed")?.data as { inputBytes: number };
		expect(tool.inputBytes).toBeGreaterThan(768 * 1024);

		await submit("chaos-oversized", "oversized input", { toolInputPaddingBytes: 2 * 1024 * 1024 });
		const status = await settled("chaos-oversized");
		expect(status.status).toBe("failed");
		const history = await events("chaos-oversized");
		expect(history.find((e) => e.type === "attempt_failed")).toMatchObject({ errorCategory: "invalid_input", retryable: false });
		expect(history.some((e) => e.type === "tool_executed")).toBe(false);
		expect(await requestsFor("chaos-oversized")).toEqual([]);
	}, 120_000);

	test("a terminally failed stage is not re-executed when the actor restarts (guards an upstream replay behaviour)", async () => {
		await submit("chaos-terminal", "terminal replay", { model: [{ operation: "plan", attempts: [1, 2, 3], kind: "invalid_output" }] });
		expect((await settled("chaos-terminal")).status).toBe("failed");
		await lab.stop(worker);
		worker = await lab.startWorker();
		// The engine re-enters the failed step on wake; the guard records it instead of re-running it.
		await seen("chaos-terminal", (e) => e.type === "terminal_failure_replay_blocked");
		const status = await getWorkflow(client, "chaos-terminal");
		expect(status.status).toBe("failed");
		expect(status.stages.find((s) => s.stage === "plan")?.attempts).toBe(1);
		expect((await events("chaos-terminal")).filter((e) => e.stage === "plan" && e.type === "attempt_started")).toHaveLength(1);
	}, 180_000);

	test("recovery needs no client: the new worker's own sweep resumes the workflow", async () => {
		const crashing = worker;
		await submit("chaos-unobserved", "unobserved recovery", { crash: { point: "after_publish_commit", attempts: [1] } });
		await crashing.exited;
		worker = await lab.startWorker();
		// No requests from the test until the worker reports its sweep.
		const sweep = await waitFor(
			async () =>
				worker.logs
					.map((line) => {
						try {
							return JSON.parse(line);
						} catch {
							return undefined;
						}
					})
					.find((e) => e?.event === "recovery_sweep"),
			120_000,
			"recovery sweep",
		);
		const entry = sweep.results.find((r: { workflowId: string }) => r.workflowId === "chaos-unobserved");
		expect(entry.status).not.toBe("unreachable");
		expect((await settled("chaos-unobserved")).status).toBe("completed");
		expect(await requestsFor("chaos-unobserved")).toEqual(["created"]);
	}, 240_000);

	test("the worker records the actor wake and the interrupted attempt needed for recovery instrumentation", async () => {
		const crashing = worker;
		await submit("chaos-instrumented", "instrumented recovery", { crash: { point: "after_tool_before_checkpoint", attempts: [1] } });
		await crashing.exited;
		worker = await lab.startWorker();
		await settled("chaos-instrumented");
		const history = await events("chaos-instrumented");
		const woken = history.filter((e) => e.type === "actor_woken").map((e) => e.pid);
		expect(woken).toEqual([crashing.pid, worker.pid]);
		const crash = Date.parse(history.find((e) => e.type === "injected_crash")!.at);
		const wake = Date.parse(history.find((e) => e.type === "actor_woken" && e.pid === worker.pid)!.at);
		// The engine judges the dead worker gone after node_lost_threshold (7 s) + a fixed 5 s margin.
		expect(wake - crash).toBeGreaterThanOrEqual(12_000);
		expect(wake - crash).toBeLessThan(25_000);
	}, 240_000);
});
