// Engine-level reproduction, no RivetKit actors, processes or restarts:
// run a workflow, then run it again on the same persisted driver state, the way
// workflow-engine's own "should not re-report exhausted step failures on rerun"
// test does. Count how many times the failing step body executes.
//
//   node spikes/workflow-engine-critical-rerun.mjs
//
// Expected per docs/retries.md ("Use CriticalError ... for failures that should
// not retry"): a CriticalError step body runs once in total, however many reruns.
import { CriticalError, InMemoryDriver, runWorkflow } from "@rivetkit/workflow-engine/testing";

async function trial({ kind, maxRetries, api }) {
	const driver = new InMemoryDriver();
	driver.latency = 0;
	let executions = 0;
	const config = {
		name: "failing-step",
		...(maxRetries === undefined ? {} : { maxRetries }),
		retryBackoffBase: 0,
		retryBackoffMax: 0,
		run: async () => {
			executions++;
			throw kind === "critical" ? new CriticalError("terminal") : new Error("ordinary");
		},
	};
	const workflow = async (ctx) => (api === "tryStep" ? ctx.tryStep(config) : ctx.step(config));
	const outcomes = [];
	for (let run = 1; run <= 3; run++) {
		const result = await runWorkflow("wf-1", workflow, undefined, driver, { mode: "yield" }).result.then(
			(value) => (value && value.ok === false ? `returned failure (${value.failure.kind})` : "returned"),
			(error) => `threw ${error.name}`,
		);
		outcomes.push(`run ${run}: ${result}, executions so far ${executions}`);
	}
	return { kind, api, maxRetries: maxRetries ?? "default (3)", executions, outcomes };
}

const cases = [
	{ kind: "critical", api: "step", maxRetries: undefined },
	{ kind: "critical", api: "step", maxRetries: 0 },
	{ kind: "critical", api: "tryStep", maxRetries: 3 },
	{ kind: "critical", api: "tryStep", maxRetries: 0 },
	{ kind: "ordinary", api: "step", maxRetries: 0 },
];
for (const c of cases) {
	const r = await trial(c);
	console.log(JSON.stringify({ kind: r.kind, api: r.api, maxRetries: r.maxRetries, totalExecutions: r.executions }));
	for (const line of r.outcomes) console.log(`    ${line}`);
}
