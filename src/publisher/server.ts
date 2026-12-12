import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { ContinuumConfig } from "../config.js";
import { log } from "../log.js";
import { StageError } from "../workflow/errors.js";
import { PublisherService } from "./publisher.js";

/**
 * The simulated external publisher as its own process: a localhost HTTP
 * service over its own SQLite file. It shares nothing with the worker except
 * the wire protocol below.
 *
 *   POST /operations            publish (idempotent by key)     201 created | 200 deduplicated | 409 | 400 | 503
 *   GET  /operations/:key       lookup for reconciliation       200 | 404
 *   GET  /operations            all operation records
 *   GET  /requests[?key=]       request log
 *   GET  /health
 *   POST /faults                queue faults for a key (only with CONTINUUM_ENABLE_FAULTS=1)
 */

export const PublisherFaultSchema = z.enum([
	// Refuse before touching the store (nothing committed).
	"fail_before_commit",
	// Commit, then answer 503: the caller is told it failed although it happened.
	"fail_after_commit",
	// Commit, then destroy the connection without any response.
	"drop_response_after_commit",
	// Commit, then answer only after the caller's timeout has expired.
	"delay_response_after_commit",
]);
export type PublisherFault = z.infer<typeof PublisherFaultSchema>;

const PublishBody = z.object({ idempotencyKey: z.string().min(1).max(200), destination: z.string().min(1).max(64), document: z.unknown() });
const FaultsBody = z.object({ idempotencyKey: z.string().min(1), faults: z.array(PublisherFaultSchema).max(10) });
const MAX_BODY_BYTES = 1024 * 1024;
export const DELAYED_RESPONSE_MS = 15_000;

async function readJson(request: IncomingMessage): Promise<unknown> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of request) {
		size += (chunk as Buffer).length;
		if (size > MAX_BODY_BYTES) throw new HttpError(413, "body too large");
		chunks.push(chunk as Buffer);
	}
	try {
		return JSON.parse(Buffer.concat(chunks).toString("utf8"));
	} catch {
		throw new HttpError(400, "invalid JSON");
	}
}

class HttpError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

function send(response: ServerResponse, status: number, body: unknown) {
	response.writeHead(status, { "content-type": "application/json" });
	response.end(JSON.stringify(body));
}

export async function runPublisher(config: ContinuumConfig): Promise<void> {
	const store = new PublisherService(config.publisherDbPath);
	const faults = new Map<string, PublisherFault[]>();
	const server = createServer(async (request, response) => {
		const url = new URL(request.url ?? "/", "http://127.0.0.1");
		const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
		try {
			if (request.method === "GET" && url.pathname === "/health") {
				return send(response, 200, { ok: true, pid: process.pid, dbPath: config.publisherDbPath, operations: store.listOperations().length });
			}
			if (request.method === "POST" && url.pathname === "/operations") {
				const body = PublishBody.safeParse(await readJson(request));
				if (!body.success) throw new HttpError(400, body.error.issues[0]?.message ?? "invalid request");
				const fault = faults.get(body.data.idempotencyKey)?.shift();
				if (fault === "fail_before_commit") {
					store.recordUnavailable(body.data.idempotencyKey);
					log("publisher_fault", { fault, key: body.data.idempotencyKey });
					return send(response, 503, { error: { category: "publish_unavailable", retryable: true, message: "injected outage before commit" } });
				}
				const result = store.publish(body.data);
				log("publisher_request", { key: body.data.idempotencyKey, deduplicated: result.deduplicated, receiptId: result.record.receiptId });
				if (fault === "fail_after_commit") {
					log("publisher_fault", { fault, key: body.data.idempotencyKey });
					return send(response, 503, { error: { category: "publish_unavailable", retryable: true, message: "injected failure after commit" } });
				}
				if (fault === "drop_response_after_commit") {
					log("publisher_fault", { fault, key: body.data.idempotencyKey });
					request.socket.destroy();
					return;
				}
				if (fault === "delay_response_after_commit") {
					log("publisher_fault", { fault, key: body.data.idempotencyKey, delayMs: DELAYED_RESPONSE_MS });
					await sleep(DELAYED_RESPONSE_MS);
				}
				return send(response, result.deduplicated ? 200 : 201, result);
			}
			if (request.method === "GET" && parts[0] === "operations" && parts.length === 2) {
				const record = store.lookup(parts[1]!);
				return record ? send(response, 200, record) : send(response, 404, { error: { message: "no operation for key" } });
			}
			if (request.method === "GET" && url.pathname === "/operations") return send(response, 200, store.listOperations());
			if (request.method === "GET" && url.pathname === "/requests") return send(response, 200, store.listRequests(url.searchParams.get("key") ?? undefined));
			if (request.method === "POST" && url.pathname === "/faults") {
				if (!config.faultsEnabled) throw new HttpError(403, "fault injection is disabled");
				const body = FaultsBody.safeParse(await readJson(request));
				if (!body.success) throw new HttpError(400, body.error.issues[0]?.message ?? "invalid faults");
				faults.set(body.data.idempotencyKey, [...body.data.faults]);
				return send(response, 204, null);
			}
			throw new HttpError(404, `no route for ${request.method} ${url.pathname}`);
		} catch (error) {
			if (error instanceof StageError) {
				const status = error.category === "publish_conflict" ? 409 : error.category === "invalid_input" ? 400 : 500;
				return send(response, status, { error: { category: error.category, retryable: error.retryable, message: error.message } });
			}
			const status = error instanceof HttpError ? error.status : 500;
			if (status === 500) log("publisher_error", { error: String(error) });
			if (!response.headersSent) send(response, status, { error: { message: error instanceof Error ? error.message : String(error) } });
		}
	});

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(config.publisherPort, "127.0.0.1", () => resolve());
	});
	log("publisher_ready", { url: config.publisherUrl, dbPath: config.publisherDbPath, faultsEnabled: config.faultsEnabled });

	const stop = (signal: string) => {
		log("publisher_stopping", { signal });
		server.close();
		server.closeAllConnections();
		store.close();
		log("publisher_stopped", { signal });
		process.exit(0);
	};
	process.on("SIGINT", () => stop("SIGINT"));
	process.on("SIGTERM", () => stop("SIGTERM"));
}
