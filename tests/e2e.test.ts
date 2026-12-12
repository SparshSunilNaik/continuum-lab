import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { type ContinuumClient, connect, createWorkflow, getHistory, getOperations, getWorkflow } from "../src/api/operations.js";
import { publishKey } from "../src/actors/research-workflow.js";
import type { FaultPlan } from "../src/workflow/faults.js";
import { Lab, pidsListeningOn, sidecarProcesses, type WorkerHandle, waitFor } from "./support/harness.js";

/**
 * End-to-end scenarios against real worker processes, the real Rivet Engine
 * spawned by RivetKit 3.1.3, and real agentOS VMs. Nothing here is mocked.
 */

const lab = new Lab({ enginePort: 6500, apiPort: 4591 });
let client: ContinuumClient;
let worker: WorkerHandle;

const task = (topic: string) => ({
	topic,
	question: "How do idempotency keys keep retries safe after a crash?",
	destination: "team-wiki",
});

async function submit(workflowId: string, topic: string, faults?: FaultPlan) {
	return createWorkflow(client, { task: task(topic), workflowId, faults }, { faultsEnabled: true });
}

async function settled(workflowId: string, timeoutMs = 90_000) {
	return waitFor(
		async () => {
			const status = await getWorkflow(client, workflowId);
			return status.status === "running" ? undefined : status;
		},
		timeoutMs,
		`${workflowId} to settle`,
	);
}

const events = async (workflowId: string) => getHistory(client, workflowId);
const attempts = async (workflowId: string, stage: string) =>
	(await events(workflowId)).filter((event) => event.stage === stage && event.type === "attempt_started");

beforeAll(async () => {
	worker = await lab.startWorker();
	client = connect(lab.config);
}, 180_000);

afterAll(async () => {
	await client?.dispose();
	await lab.cleanup();
}, 60_000);

describe("Continuum end to end", () => {
	test("A: a workflow completes every stage once, using a real agentOS VM", async () => {
		const created = await submit("wf-a-normal", "idempotency and recovery");
		expect(created.outcome).toBe("created");
		const status = await settled("wf-a-normal");
		expect(status.status).toBe("completed");
		expect(status.stages.map((s) => [s.stage, s.status, s.attempts])).toEqual([
			["plan", "completed", 1],
			["retrieve", "completed", 1],
			["process", "completed", 1],
			["report", "completed", 1],
			["publish", "completed", 1],
		]);
		const tool = (await events("wf-a-normal")).find((event) => event.type === "tool_executed");
		expect(tool?.data).toMatchObject({ outcome: "succeeded", exitCode: 0 });
		expect((tool?.data as { hostCalls: number }).hostCalls).toBeGreaterThan(0);

		const { operations } = (await getOperations(lab.config));
		const op = operations.find((o) => o.idempotencyKey === publishKey("wf-a-normal"));
		expect(op).toMatchObject({ requestCount: 1, receiptId: (status.result as { receiptId: string }).receiptId });
	}, 120_000);

	test("A: the deterministic provider makes the same task produce the same report", async () => {
		await submit("wf-a-repeat", "idempotency and recovery");
		const [first, second] = [await settled("wf-a-normal"), await settled("wf-a-repeat")];
		expect((second.result as { reportSha256: string }).reportSha256).toBe((first.result as { reportSha256: string }).reportSha256);
	}, 120_000);

	test("B: duplicate submission returns the existing workflow; a conflicting task is rejected", async () => {
		const again = await submit("wf-a-normal", "idempotency and recovery");
		expect(again.outcome).toBe("existing");
		expect(again.status.status).toBe("completed");
		await expect(submit("wf-a-normal", "a different topic")).rejects.toMatchObject({ status: 409 });

		const withoutId1 = await createWorkflow(client, { task: task("dedupe by content") }, { faultsEnabled: false });
		const withoutId2 = await createWorkflow(client, { task: task("dedupe by content") }, { faultsEnabled: false });
		expect(withoutId2.workflowId).toBe(withoutId1.workflowId);
		expect(withoutId2.outcome).toBe("existing");
		await settled(withoutId1.workflowId);
		const ops = (await getOperations(lab.config)).operations.filter((o) => o.idempotencyKey === publishKey(withoutId1.workflowId));
		expect(ops).toHaveLength(1);
		expect(ops[0]?.requestCount).toBe(1);
	}, 120_000);

	test("B: invalid input and disabled fault injection are rejected before any actor is created", async () => {
		await expect(createWorkflow(client, { task: { topic: "x" } }, { faultsEnabled: true })).rejects.toMatchObject({ status: 400 });
		await expect(createWorkflow(client, { task: task("faults off"), faults: {} }, { faultsEnabled: false })).rejects.toMatchObject({ status: 403 });
		await expect(createWorkflow(client, { task: task("bad id"), workflowId: "Bad ID" }, { faultsEnabled: false })).rejects.toMatchObject({ status: 400 });
	});

	test("C: a transient model failure is retried within the stage budget", async () => {
		await submit("wf-c-transient", "transient model", { model: [{ operation: "plan", attempts: [1, 2], kind: "transient" }] });
		const status = await settled("wf-c-transient");
		expect(status.status).toBe("completed");
		const failures = (await events("wf-c-transient")).filter((e) => e.stage === "plan" && e.type === "attempt_failed");
		expect(failures.map((e) => [e.attempt, e.errorCategory, e.retryable, e.outcome])).toEqual([
			[1, "model_unavailable", true, "will_retry"],
			[2, "model_unavailable", true, "will_retry"],
		]);
		expect(await attempts("wf-c-transient", "plan")).toHaveLength(3);
	}, 120_000);

	test("C: retries are bounded; an exhausted stage fails the workflow and nothing is published", async () => {
		await submit("wf-c-exhausted", "exhausted model", { model: [{ operation: "plan", attempts: [1, 2, 3], kind: "transient" }] });
		const status = await settled("wf-c-exhausted");
		expect(status.status).toBe("failed");
		expect(status.failure).toMatchObject({ stage: "plan" });
		expect(await attempts("wf-c-exhausted", "plan")).toHaveLength(3);
		expect(status.stages.find((s) => s.stage === "process")?.status).toBe("pending");
		expect((await getOperations(lab.config)).operations.some((o) => o.idempotencyKey === publishKey("wf-c-exhausted"))).toBe(false);
	}, 120_000);

	test("C: invalid model output is terminal and not retried", async () => {
		await submit("wf-c-invalid", "invalid output", { model: [{ operation: "report", attempts: [1], kind: "invalid_output" }] });
		const status = await settled("wf-c-invalid");
		expect(status.status).toBe("failed");
		expect(await attempts("wf-c-invalid", "report")).toHaveLength(1);
		const failed = (await events("wf-c-invalid")).find((e) => e.type === "attempt_failed");
		expect(failed).toMatchObject({ errorCategory: "model_invalid_output", retryable: false });
	}, 120_000);

	test("D: a guest exception in the agentOS VM fails the attempt; the retry succeeds", async () => {
		await submit("wf-d-throw", "tool throws", { tool: { attempts: [1], kind: "throw" } });
		const status = await settled("wf-d-throw");
		expect(status.status).toBe("completed");
		const failed = (await events("wf-d-throw")).find((e) => e.stage === "process" && e.type === "attempt_failed");
		expect(failed).toMatchObject({ attempt: 1, errorCategory: "tool_failed", retryable: true });
		expect(failed?.message).toContain("injected tool failure");
	}, 120_000);

	test("D: a guest that exhausts its CPU budget fails the workflow terminally; later stages never run", async () => {
		await submit("wf-d-hang", "tool hangs", { tool: { attempts: [1, 2, 3], kind: "hang" } });
		const status = await settled("wf-d-hang");
		expect(status.status).toBe("failed");
		expect(await attempts("wf-d-hang", "process")).toHaveLength(1);
		const failed = (await events("wf-d-hang")).find((e) => e.type === "attempt_failed");
		expect(failed).toMatchObject({ errorCategory: "tool_timeout", retryable: false });
		expect(status.stages.find((s) => s.stage === "report")?.status).toBe("pending");
	}, 120_000);

	test("D: tool output that fails validation never marks the stage successful", async () => {
		await submit("wf-d-bad", "tool bad output", { tool: { attempts: [1], kind: "bad_output" } });
		const status = await settled("wf-d-bad");
		expect(status.status).toBe("failed");
		expect(status.stages.find((s) => s.stage === "process")).toMatchObject({ status: "failed" });
	}, 120_000);

	test("E: the worker process is SIGKILLed mid-stage by the harness; a new worker resumes the workflow", async () => {
		// One worker at a time: a worker that reuses another worker's engine loses it
		// when that worker shuts down (see docs/KNOWN_LIMITATIONS.md).
		await lab.stop(worker);
		const slow = await lab.startWorker({ env: { CONTINUUM_MODEL_DELAY_MS: "4000" } });
		await submit("wf-e-external", "external kill");
		await waitFor(async () => ((await attempts("wf-e-external", "plan")).length > 0 ? true : undefined), 60_000, "plan to start");
		await lab.kill(slow);
		expect(slow.child.signalCode).toBe("SIGKILL");

		worker = await lab.startWorker();
		const status = await settled("wf-e-external");
		expect(status.status).toBe("completed");
		const plan = await attempts("wf-e-external", "plan");
		expect(plan.map((e) => e.pid)).toEqual([slow.pid, worker.pid]);
		expect(plan[1]?.recovery).toContain("interrupted");
	}, 240_000);

	test("E: a worker crash after a tool ran but before its checkpoint re-runs only that stage", async () => {
		const crashing = worker;
		await submit("wf-e-crash", "crash after tool", { crash: { point: "after_tool_before_checkpoint", attempts: [1] } });
		const exit = await crashing.exited;
		expect(exit.signal).toBe("SIGKILL");

		worker = await lab.startWorker();
		const status = await settled("wf-e-crash");
		expect(status.status).toBe("completed");
		const history = await events("wf-e-crash");
		expect(history.filter((e) => e.type === "injected_crash")).toHaveLength(1);
		expect((await attempts("wf-e-crash", "plan")).map((e) => e.pid)).toEqual([crashing.pid]);
		expect((await attempts("wf-e-crash", "retrieve")).map((e) => e.pid)).toEqual([crashing.pid]);
		const process = await attempts("wf-e-crash", "process");
		expect(process.map((e) => e.pid)).toEqual([crashing.pid, worker.pid]);
		expect(process[1]?.recovery).toContain("attempt 1 has no recorded outcome");
		expect(history.filter((e) => e.type === "tool_executed")).toHaveLength(2);
	}, 240_000);

	test("E: full local restart (worker and engine killed) resumes from persisted state", async () => {
		await lab.stop(worker);
		const slow = await lab.startWorker({ env: { CONTINUUM_MODEL_DELAY_MS: "4000" } });
		await submit("wf-e-full", "full restart");
		await waitFor(async () => ((await attempts("wf-e-full", "plan")).length > 0 ? true : undefined), 60_000, "plan to start");
		const engines = pidsListeningOn(lab.config.enginePort);
		expect(engines.length).toBeGreaterThan(0);
		await lab.kill(slow);
		for (const pid of engines) process.kill(pid, "SIGKILL");
		await waitFor(async () => (pidsListeningOn(lab.config.enginePort).length === 0 ? true : undefined), 10_000, "engine to exit");

		worker = await lab.startWorker();
		const status = await settled("wf-e-full");
		expect(status.status).toBe("completed");
		expect((await attempts("wf-e-full", "plan")).map((e) => e.pid)).toEqual([slow.pid, worker.pid]);
		// Earlier workflows survived the engine restart too.
		expect((await getWorkflow(client, "wf-a-normal")).status).toBe("completed");
	}, 240_000);

	test("F: publish commits, the worker dies before the checkpoint, and recovery reconciles without a second publish", async () => {
		const crashing = worker;
		await submit("wf-f-crash", "publish then crash", { crash: { point: "after_publish_commit", attempts: [1] } });
		expect((await crashing.exited).signal).toBe("SIGKILL");
		const key = publishKey("wf-f-crash");
		const committed = (await getOperations(lab.config, key));
		expect(committed.operations.filter((o) => o.idempotencyKey === key)).toHaveLength(1);

		worker = await lab.startWorker();
		const status = await settled("wf-f-crash");
		expect(status.status).toBe("completed");
		const history = await events("wf-f-crash");
		expect(history.filter((e) => e.type === "publish_committed")).toHaveLength(1);
		const reconciled = history.find((e) => e.type === "publish_reconciled");
		expect(reconciled).toMatchObject({ stage: "publish", attempt: 2, pid: worker.pid });
		expect((await attempts("wf-f-crash", "publish"))[1]?.recovery).toContain("attempt 1 has no recorded outcome");
		const after = (await getOperations(lab.config, key));
		const op = after.operations.find((o) => o.idempotencyKey === key);
		expect(op?.requestCount).toBe(1);
		expect(after.requests.map((r) => r.outcome)).toEqual(["created"]);
		expect((status.result as { receiptId: string }).receiptId).toBe(op?.receiptId);
	}, 240_000);

	test("F: an uncertain publish result (failure reported after commit) is reconciled on retry", async () => {
		await submit("wf-f-uncertain", "uncertain publish", { publisher: ["fail_after_commit"] });
		const status = await settled("wf-f-uncertain");
		expect(status.status).toBe("completed");
		const history = await events("wf-f-uncertain");
		expect(history.find((e) => e.stage === "publish" && e.type === "attempt_failed")).toMatchObject({ attempt: 1, errorCategory: "publish_unavailable", retryable: true });
		expect(history.find((e) => e.type === "publish_reconciled")).toMatchObject({ attempt: 2 });
		const key = publishKey("wf-f-uncertain");
		expect((await getOperations(lab.config, key)).requests.map((r) => r.outcome)).toEqual(["created"]);
	}, 120_000);

	test("F: a publisher outage before commit is retried and publishes once", async () => {
		await submit("wf-f-outage", "publisher outage", { publisher: ["fail_before_commit"] });
		const status = await settled("wf-f-outage");
		expect(status.status).toBe("completed");
		const key = publishKey("wf-f-outage");
		expect((await getOperations(lab.config, key)).requests.map((r) => r.outcome)).toEqual(["unavailable", "created"]);
	}, 120_000);

	test("cleanup: stopping the worker gracefully exits 0 and leaves no agentOS sidecar running", async () => {
		const exit = await lab.stop(worker);
		expect(exit.code).toBe(0);
		expect(worker.logs.some((line) => line.includes('"event":"worker_stopped"'))).toBe(true);
		// Sidecars are listed as "pid ppid etime". None may belong to the stopped worker
		// or be orphaned (re-parented to pid 1); other Continuum instances may run their own.
		const leftover = () =>
			sidecarProcesses().filter((line) => {
				const ppid = line.trim().split(/\s+/)[1];
				return ppid === String(worker.pid) || ppid === "1";
			});
		await waitFor(async () => (leftover().length === 0 ? true : undefined), 10_000, `sidecars of worker ${worker.pid} to exit (${leftover().join("; ")})`);
	}, 60_000);
});
