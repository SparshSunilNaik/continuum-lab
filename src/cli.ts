#!/usr/bin/env node
import { parseArgs } from "node:util";
import { connect, createWorkflow, getHistory, getOperations, getStageOutput, getWorkflow, health, listWorkflows } from "./api/operations.js";
import { loadConfig } from "./config.js";
import { runWorker } from "./worker.js";

const usage = `continuum <command>

  worker [--api]                     start the worker (and the local HTTP API)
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
	const config = loadConfig();
	if (command === "worker") {
		const { values } = parseArgs({ args: rest, options: { api: { type: "boolean", default: false } } });
		await runWorker({ api: values.api ?? false });
		return;
	}
	if (command === "operations") {
		const { values } = parseArgs({ args: rest, options: { key: { type: "string" } } });
		return print(getOperations(config, values.key));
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

function required(value: string | undefined, name: string): string {
	if (!value) throw new Error(`missing <${name}>`);
	return value;
}

main().catch((error) => {
	process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
	process.exitCode = 1;
});
