#!/usr/bin/env node
const processStartedAtMs = Date.now();
import { parseArgs } from "node:util";
import { connect, createWorkflow, getHistory, getOperations, getStageOutput, getWorkflow, health, listWorkflows } from "./api/operations.js";
import { loadConfig } from "./config.js";
import { runPublisher } from "./publisher/server.js";
import { RunDirectory, isSameProcess } from "./supervisor/ownership.js";
import { stopRunning, Supervisor } from "./supervisor/supervisor.js";
import { scenarioById } from "./lab/scenarios.js";
import { runWorker } from "./worker.js";

const usage = `continuum <command>

  up [--demo]                        start publisher, worker and dashboard under the supervisor
  down                               stop a running Continuum (verified by process identity)
  status                             show owned processes

  worker [--api]                     start the worker (and the local HTTP API)
  publisher                          start the simulated publisher process
  create --topic T --question Q --destination D [--id ID] [--faults JSON]
  list                               list workflows
  show <id>                          workflow status and stages
  history <id>                       execution events
  stage <id> <stage>                 recorded output of a stage
  operations [--key K]               simulated publisher records
  health                             engine, index and publisher checks`;

const print = (value: unknown) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);

async function main() {
	const [command, ...rest] = process.argv.slice(2);
	if (command === "up" && rest.includes("--demo")) process.env.CONTINUUM_ENABLE_FAULTS = "1";
	const config = loadConfig();
	if (command === "up") {
		const supervisor = new Supervisor(config);
		try {
			await supervisor.start();
		} catch (error) {
			process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
			await supervisor.abortStartup(error instanceof Error ? error.message : String(error)).catch(() => {});
			process.exit(1);
		}
		const url = `http://${config.apiHost}:${config.apiPort}`;
		process.stdout.write(`Continuum is running. Dashboard: ${url}\nStop with Ctrl-C or \`pnpm down\`.\n`);
		if (rest.includes("--demo")) await runDemoScenario(supervisor, url);
		return;
	}
	if (command === "down") {
		process.stdout.write(`${await stopRunning(config)}\n`);
		return;
	}
	if (command === "status") {
		const run = new RunDirectory(config.runDir);
		return print(run.all().map((record) => ({ role: record.role, pid: record.pid, alive: isSameProcess(record), port: record.port ?? null })));
	}
	if (command === "worker") {
		const { values } = parseArgs({ args: rest, options: { api: { type: "boolean", default: false } } });
		await runWorker({ api: values.api ?? false, processStartedAtMs });
		return;
	}
	if (command === "publisher") {
		await runPublisher(config);
		return;
	}
	if (command === "operations") {
		const { values } = parseArgs({ args: rest, options: { key: { type: "string" } } });
		return print(await getOperations(config, values.key));
	}
	const client = connect(config);
	try {
		switch (command) {
			case "create": {
				const { values } = parseArgs({
					args: rest,
					options: { topic: { type: "string" }, question: { type: "string" }, destination: { type: "string" }, id: { type: "string" }, faults: { type: "string" } },
				});
				return print(
					await createWorkflow(
						client,
						{
							task: { topic: values.topic, question: values.question, destination: values.destination },
							workflowId: values.id,
							faults: values.faults === undefined ? undefined : JSON.parse(values.faults),
						},
						{ faultsEnabled: config.faultsEnabled },
					),
				);
			}
			case "list":
				return print(await listWorkflows(client));
			case "show":
				return print(await getWorkflow(client, required(rest[0], "id")));
			case "history":
				return print(await getHistory(client, required(rest[0], "id")));
			case "stage":
				return print(await getStageOutput(client, required(rest[0], "id"), required(rest[1], "stage")));
			case "health":
				return print(await health(config, client));
			default:
				process.stdout.write(`${usage}\n`);
				process.exitCode = command ? 1 : 0;
		}
	} finally {
		await client.dispose();
	}
}

/** The deterministic demonstration: crash after the publisher commits, then recovery. */
async function runDemoScenario(supervisor: Supervisor, url: string): Promise<void> {
	const scenario = scenarioById("crash-after-publish")!;
	const say = (line: string) => process.stdout.write(`${line}\n`);
	say(`\nDemo: ${scenario.letter}. ${scenario.title}`);
	say(`Expected: ${scenario.expected}`);
	const run = await supervisor.runScenario(scenario);
	say(`Workflow ${run.workflowId} started; follow it at ${url}/#/workflows/${run.workflowId}`);
	const started = Date.now();
	let seen = 0;
	for (;;) {
		await new Promise((r) => setTimeout(r, 500));
		const lifecycle = supervisor.run.readLifecycle().filter((e) => e.tsMs >= run.startedAtMs);
		for (const e of lifecycle.slice(seen)) {
			if (/worker_exited|worker_ready|worker_replaced|engine_/.test(e.event)) say(`  +${((e.tsMs - started) / 1000).toFixed(1)}s ${e.event} ${JSON.stringify({ pid: e.pid ?? e.newPid, signal: e.signal })}`);
		}
		seen = lifecycle.length;
		const [current] = (await supervisor.labRuns()).filter((r) => r.runId === run.runId);
		if (current?.settled) {
			say(`  +${((Date.now() - started) / 1000).toFixed(1)}s workflow ${current.status}`);
			for (const c of current.checks) say(`  ${c.pass ? "PASS" : "FAIL"} ${c.name}: expected ${c.expected}, observed ${c.observed}`);
			say(`\nRecovery evidence is in the dashboard: ${url}/#/workflows/${run.workflowId}`);
			return;
		}
		if (Date.now() - started > 180_000) {
			say("  demo scenario did not settle within 180 s; see the dashboard");
			return;
		}
	}
}

function required(value: string | undefined, name: string): string {
	if (!value) throw new Error(`missing <${name}>`);
	return value;
}

main().catch((error) => {
	process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
	process.exitCode = 1;
});
