import { retryable, terminal } from "../workflow/errors.js";
import type { OperationRecord, PublishRequest, PublishResult, RequestLogEntry } from "./publisher.js";
import type { PublisherFault } from "./server.js";

/**
 * Worker-side client for the publisher process.
 *
 * The important distinction is between "the request was not delivered"
 * (connection refused: nothing can have happened) and "the request may have been
 * delivered but no answer arrived" (timeout, reset, dropped connection). The
 * second is `publish_uncertain`: it is never treated as a failure of the
 * effect. The publish stage resolves it by looking the key up.
 */
export class PublisherClient {
	constructor(
		readonly baseUrl: string,
		readonly timeoutMs = 3_000,
	) {}

	async publish(request: PublishRequest): Promise<PublishResult> {
		let response: Response;
		try {
			response = await fetch(`${this.baseUrl}/operations`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(request),
				signal: AbortSignal.timeout(this.timeoutMs),
			});
		} catch (error) {
			if (notDelivered(error)) throw retryable("publish_unavailable", `publisher unreachable: ${describe(error)}`);
			throw retryable("publish_uncertain", `no response from publisher (${describe(error)}); the operation may or may not have been committed`);
		}
		const body = (await response.json().catch(() => ({}))) as { error?: { category?: string; message?: string } } & PublishResult;
		if (response.status === 200 || response.status === 201) return body;
		const message = body.error?.message ?? `publisher answered ${response.status}`;
		if (response.status === 409) throw terminal("publish_conflict", message);
		if (response.status === 400) throw terminal("invalid_input", message);
		// A 503 from this publisher can follow a commit ("fail_after_commit"), so it is
		// handled like any other unconfirmed outcome: retry, which reconciles first.
		throw retryable("publish_unavailable", `${message} (status ${response.status})`);
	}

	/** Reconciliation read. Throws if the publisher cannot be asked. */
	async lookup(idempotencyKey: string): Promise<OperationRecord | undefined> {
		let response: Response;
		try {
			response = await fetch(`${this.baseUrl}/operations/${encodeURIComponent(idempotencyKey)}`, { signal: AbortSignal.timeout(this.timeoutMs) });
		} catch (error) {
			throw retryable("publish_unavailable", `cannot reconcile, publisher unreachable: ${describe(error)}`);
		}
		if (response.status === 404) return undefined;
		if (!response.ok) throw retryable("publish_unavailable", `lookup failed with status ${response.status}`);
		return (await response.json()) as OperationRecord;
	}

	async listOperations(): Promise<OperationRecord[]> {
		return this.#get("/operations");
	}

	async listRequests(idempotencyKey?: string): Promise<RequestLogEntry[]> {
		return this.#get(`/requests${idempotencyKey ? `?key=${encodeURIComponent(idempotencyKey)}` : ""}`);
	}

	async health(): Promise<{ ok: boolean; pid: number; dbPath: string; operations: number }> {
		return this.#get("/health");
	}

	async injectFaults(idempotencyKey: string, faults: PublisherFault[]): Promise<void> {
		const response = await fetch(`${this.baseUrl}/faults`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ idempotencyKey, faults }),
			signal: AbortSignal.timeout(this.timeoutMs),
		});
		if (response.status !== 204) throw new Error(`publisher refused faults: ${response.status}`);
	}

	async #get<T>(path: string): Promise<T> {
		const response = await fetch(`${this.baseUrl}${path}`, { signal: AbortSignal.timeout(this.timeoutMs) });
		if (!response.ok) throw new Error(`publisher ${path} -> ${response.status}`);
		return (await response.json()) as T;
	}
}

/** True only when the request certainly never reached the publisher. */
function notDelivered(error: unknown): boolean {
	const code = (error as { cause?: { code?: string } })?.cause?.code;
	return code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "EADDRNOTAVAIL";
}

function describe(error: unknown): string {
	const cause = (error as { cause?: { code?: string; message?: string } })?.cause;
	if (error instanceof Error && error.name === "TimeoutError") return "timed out";
	return cause?.code ?? cause?.message ?? (error instanceof Error ? error.message : String(error));
}
