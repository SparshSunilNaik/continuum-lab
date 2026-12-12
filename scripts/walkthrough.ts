/**
 * Demonstration: runs the reference workflow against real RivetKit and agentOS
 * processes in a temporary data directory, then cleans up.
 *
 *   pnpm demo
 *
 * Scenarios: normal completion, duplicate submission, transient model failure,
 * isolated tool failure, and a real worker crash after publishing (SIGKILL)
 * followed by recovery and reconciliation.
 */
import { connect, createWorkflow, getHistory, getOperations, getWorkflow } from "../src/api/operations.js";
import { publishKey } from "../src/actors/research-workflow.js";
import type { FaultPlan } from "../src/workflow/faults.js";
import { Lab, waitFor } from "../tests/support/harness.js";

const lab = new Lab({ enginePort: Number(process.env.DEMO_ENGINE_PORT ?? 6740), apiPort: Number(process.env.DEMO_API_PORT ?? 4599) });
const say = (line = "") => process.stdout.write(`${line}\n`);
const task = (topic: string) => ({ topic, question: "How do idempotency keys keep retries safe after a crash?", destination: "team-wiki" });

async function main() {
	say(`data dir: ${lab.dataDir}`);
	let worker = await lab.startWorker();
	say(`worker started (pid ${worker.pid}); RivetKit engine at ${lab.config.endpoint}\n`);
	const client = connect(lab.config);

	const submit = (id: string, topic: string, faults?: FaultPlan) => createWorkflow(client, { task: task(topic), workflowId: id, faults }, { faultsEnabled: true });
	const settle = (id: string) =>
		waitFor(async () => {
			const status = await getWorkflow(client, id);
			return status.status === "running" ? undefined : status;
		}, 120_000, id);
	const timeline = async (id: string) => {
		for (const e of await getHistory(client, id)) {
			if (e.type === "workflow_created" || e.type === "workflow_started") continue;
			const where = e.stage ? `${e.stage}#${e.attempt ?? "-"}` : "workflow";
			const extra = [e.errorCategory && `${e.errorCategory}${e.retryable ? " (retryable)" : ""}`, e.recovery && `recovery: ${e.recovery}`].filter(Boolean).join("; ");
			say(`    pid ${e.pid}  ${where.padEnd(11)} ${e.type}${extra ? `  [${extra}]` : ""}`);
		}
	};

	try {
		say("A. normal completion");
		await submit("demo-normal", "idempotency and recovery");
		const a = await settle("demo-normal");
		say(`  status=${a.status} result=${JSON.stringify(a.result)}`);
		await timeline("demo-normal");

		say("\nB. duplicate submission");
		const again = await submit("demo-normal", "idempotency and recovery");
		say(`  resubmitted demo-normal -> outcome=${again.outcome}, status=${again.status.status}`);
		const conflict = await submit("demo-normal", "something else").catch((e) => e);
		say(`  same id, different task -> HTTP-equivalent status ${conflict.status}: ${conflict.message}`);

		say("\nC. transient model failure (plan attempts 1-2 fail)");
		await submit("demo-transient", "retry budgets", { model: [{ operation: "plan", attempts: [1, 2], kind: "transient" }] });
		say(`  status=${(await settle("demo-transient")).status}`);
		await timeline("demo-transient");

		say("\nD. isolated tool failure inside the agentOS VM (attempt 1 throws)");
		await submit("demo-tool", "tool isolation", { tool: { attempts: [1], kind: "throw" } });
		say(`  status=${(await settle("demo-tool")).status}`);
		await timeline("demo-tool");

		say("\nF. publish commits, then the worker is killed before the checkpoint");
		const crashing = worker;
		await submit("demo-crash", "crash after publish", { crash: { point: "after_publish_commit", attempts: [1] } });
		const exit = await crashing.exited;
		say(`  worker pid ${crashing.pid} exited with signal ${exit.signal}`);
		const key = publishKey("demo-crash");
		say(`  publisher record for ${key} before restart: ${JSON.stringify((await getOperations(lab.config, key)).operations.filter((o) => o.idempotencyKey === key).map((o) => o.receiptId))}`);
		worker = await lab.startWorker();
		const readyAt = performance.now();
		say(`  new worker started (pid ${worker.pid}); recovery sweep wakes unfinished workflows`);
		const f = await settle("demo-crash");
		say(`  workflow completed ${Math.round(performance.now() - readyAt)} ms after the new worker was ready`);
		const restarted = worker;
		const sweep = await waitFor(
			async () => restarted.logs.map((line) => { try { return JSON.parse(line); } catch { return undefined; } }).find((e) => e?.event === "recovery_sweep"),
			60_000,
			"recovery sweep",
		);
		say(`  recovery sweep: ${JSON.stringify(sweep?.results?.map((r: { workflowId: string; status: string; wakeMs: number }) => `${r.workflowId}=${r.status}@${r.wakeMs}ms`))}`);
		say(`  status=${f.status} receipt=${(f.result as { receiptId: string }).receiptId}`);
		await timeline("demo-crash");
		const ops = (await getOperations(lab.config, key));
		say(`  publisher requests for ${key}: ${JSON.stringify(ops.requests.map((r) => r.outcome))}, requestCount=${ops.operations.find((o) => o.idempotencyKey === key)?.requestCount}`);

		say("\npublisher operation records:");
		for (const op of (await getOperations(lab.config)).operations) say(`  ${op.idempotencyKey} -> ${op.receiptId} (requests: ${op.requestCount})`);
	} finally {
		await client.dispose();
		await lab.cleanup();
		say("\ncleaned up workers, engine and data directory");
	}
}

main().catch((error) => {
	process.stderr.write(`demo failed: ${error instanceof Error ? error.stack : String(error)}\n`);
	void lab.cleanup().finally(() => process.exit(1));
});
