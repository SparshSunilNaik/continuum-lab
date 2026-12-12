import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { ContinuumConfig } from "../config.js";
import { log } from "../log.js";
import { ApiError, type ContinuumClient, createWorkflow, getHistory, getOperations, getStageOutput, getWorkflow, health, listWorkflows } from "./operations.js";

/**
 * Minimal local development API, bound to 127.0.0.1. It never accepts fault
 * plans: failure injection is available only through the local CLI.
 */
const MAX_BODY_BYTES = 64 * 1024;

async function readJson(request: IncomingMessage): Promise<unknown> {
	let size = 0;
	const chunks: Buffer[] = [];
	for await (const chunk of request) {
		size += (chunk as Buffer).length;
		if (size > MAX_BODY_BYTES) throw new ApiError(413, `request body exceeds ${MAX_BODY_BYTES} bytes`);
		chunks.push(chunk as Buffer);
	}
	try {
		return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
	} catch {
		throw new ApiError(400, "request body is not valid JSON");
	}
}

function send(response: ServerResponse, status: number, body: unknown): void {
	response.writeHead(status, { "content-type": "application/json" });
	response.end(`${JSON.stringify(body, null, 2)}\n`);
}

export function sendJson(response: ServerResponse, status: number, body: unknown): void {
	send(response, status, body);
}
export { readJson };

/**
 * The JSON routes of the local API. Returns false when the path is not one of
 * them, so a caller (the supervisor) can add more routes around it.
 */
export function createApiHandler(config: ContinuumConfig, client: ContinuumClient) {
	return async (request: IncomingMessage, response: ServerResponse): Promise<boolean> => {
		const url = new URL(request.url ?? "/", `http://${config.apiHost}`);
		const parts = url.pathname.split("/").filter(Boolean);
		try {
			if (request.method === "GET" && url.pathname === "/health") {
				const result = await health(config, client);
				send(response, result.ok ? 200 : 503, result);
				return true;
			}
			if (parts[0] === "workflows" && parts.length === 1) {
				if (request.method === "GET") {
					send(response, 200, await listWorkflows(client));
					return true;
				}
				if (request.method === "POST") {
					const body = (await readJson(request)) as Record<string, unknown>;
					if ("faults" in body) throw new ApiError(403, "fault plans are not accepted over HTTP");
					const created = await createWorkflow(client, { task: body.task, workflowId: body.workflowId as string | undefined }, { faultsEnabled: false });
					send(response, created.outcome === "created" ? 201 : 200, created);
					return true;
				}
			}
			if (request.method === "GET" && parts[0] === "workflows" && parts[1]) {
				if (parts.length === 2) {
					send(response, 200, await getWorkflow(client, parts[1]));
					return true;
				}
				if (parts[2] === "history" && parts.length === 3) {
					send(response, 200, await getHistory(client, parts[1]));
					return true;
				}
				if (parts[2] === "stages" && parts[3] && parts.length === 4) {
					send(response, 200, await getStageOutput(client, parts[1], parts[3]));
					return true;
				}
			}
			if (request.method === "GET" && url.pathname === "/operations") {
				send(response, 200, await getOperations(config, url.searchParams.get("key") ?? undefined));
				return true;
			}
			return false;
		} catch (error) {
			const status = error instanceof ApiError ? error.status : 500;
			if (status === 500) log("api_error", { path: url.pathname, error: String(error) });
			send(response, status, { error: error instanceof Error ? error.message : String(error) });
		}
		return true;
	};
}

export function startApi(config: ContinuumConfig, client: ContinuumClient): Promise<Server> {
	const handle = createApiHandler(config, client);
	const server = createServer(async (request, response) => {
		if (!(await handle(request, response))) send(response, 404, { error: `no route for ${request.method} ${request.url}` });
	});
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(config.apiPort, config.apiHost, () => {
			log("api_listening", { url: `http://${config.apiHost}:${config.apiPort}` });
			resolve(server);
		});
	});
}
