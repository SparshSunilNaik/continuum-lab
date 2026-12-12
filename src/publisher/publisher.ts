import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { retryable, terminal } from "../workflow/errors.js";

/**
 * Simulated external report-publishing service.
 *
 * Its persistence boundary is its own SQLite file, separate from RivetKit's
 * actor storage. Operation records are written in a single transaction with
 * `synchronous=FULL`, so a committed publish survives the worker process being
 * killed immediately afterwards.
 *
 * Guarantee: requests that carry the same idempotency key and the same payload
 * produce one operation record and return the same receipt. This is
 * deduplication within this service only; it does not make arbitrary external
 * services exactly-once.
 */

export interface PublishRequest {
	idempotencyKey: string;
	destination: string;
	document: unknown;
}

export interface OperationRecord {
	idempotencyKey: string;
	receiptId: string;
	destination: string;
	payloadSha256: string;
	createdAt: string;
	requestCount: number;
}

export interface PublishResult {
	record: OperationRecord;
	/** True when the key already existed and no new effect was performed. */
	deduplicated: boolean;
}

export interface RequestLogEntry {
	seq: number;
	idempotencyKey: string;
	receivedAt: string;
	outcome: "created" | "deduplicated" | "conflict" | "unavailable";
}

/**
 * Publisher fault points. `fail_before_commit` makes no change and reports
 * the service as unavailable. `fail_after_commit` commits the record and then
 * reports failure, so the caller cannot tell whether the effect happened.
 */
export type PublisherFault = "fail_before_commit" | "fail_after_commit";

/** Hash of the canonical JSON payload; used to detect key reuse with a different payload. */
export function payloadSha256(document: unknown): string {
	return createHash("sha256").update(JSON.stringify(document)).digest("hex");
}

export class PublisherService {
	readonly #db: DatabaseSync;
	readonly #faults = new Map<string, PublisherFault[]>();

	constructor(readonly path: string) {
		if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
		this.#db = new DatabaseSync(path);
		this.#db.exec(`
			PRAGMA journal_mode = WAL;
			PRAGMA synchronous = FULL;
			CREATE TABLE IF NOT EXISTS operations (
				idempotency_key TEXT PRIMARY KEY,
				receipt_id TEXT NOT NULL,
				destination TEXT NOT NULL,
				payload_sha256 TEXT NOT NULL,
				payload_json TEXT NOT NULL,
				created_at TEXT NOT NULL,
				request_count INTEGER NOT NULL
			) STRICT;
			CREATE TABLE IF NOT EXISTS requests (
				seq INTEGER PRIMARY KEY AUTOINCREMENT,
				idempotency_key TEXT NOT NULL,
				received_at TEXT NOT NULL,
				outcome TEXT NOT NULL
			) STRICT;
		`);
	}

	/** Queue faults for the next requests that carry `idempotencyKey`. */
	injectFaults(idempotencyKey: string, faults: PublisherFault[]): void {
		this.#faults.set(idempotencyKey, [...faults]);
	}

	publish(request: PublishRequest): PublishResult {
		if (!request.idempotencyKey || !request.destination) {
			throw terminal("invalid_input", "publish requires an idempotency key and a destination");
		}
		const payloadJson = JSON.stringify(request.document);
		const payloadHash = payloadSha256(request.document);
		const fault = this.#faults.get(request.idempotencyKey)?.shift();
		const now = new Date().toISOString();

		if (fault === "fail_before_commit") {
			this.#log(request.idempotencyKey, now, "unavailable");
			throw retryable("publish_unavailable", "injected publisher outage before commit");
		}

		this.#db.exec("BEGIN IMMEDIATE");
		let result: PublishResult;
		try {
			const existing = this.#select(request.idempotencyKey);
			if (existing) {
				if (existing.payloadSha256 !== payloadHash) {
					this.#insertLog(request.idempotencyKey, now, "conflict");
					this.#db.exec("COMMIT");
					throw terminal(
						"publish_conflict",
						`idempotency key ${request.idempotencyKey} was already used with a different payload`,
					);
				}
				this.#db
					.prepare("UPDATE operations SET request_count = request_count + 1 WHERE idempotency_key = ?")
					.run(request.idempotencyKey);
				this.#insertLog(request.idempotencyKey, now, "deduplicated");
				result = { record: this.#select(request.idempotencyKey)!, deduplicated: true };
			} else {
				const receiptId = `rcpt-${createHash("sha256").update(request.idempotencyKey).digest("hex").slice(0, 16)}`;
				this.#db
					.prepare(
						"INSERT INTO operations (idempotency_key, receipt_id, destination, payload_sha256, payload_json, created_at, request_count) VALUES (?, ?, ?, ?, ?, ?, 1)",
					)
					.run(request.idempotencyKey, receiptId, request.destination, payloadHash, payloadJson, now);
				this.#insertLog(request.idempotencyKey, now, "created");
				result = { record: this.#select(request.idempotencyKey)!, deduplicated: false };
			}
			this.#db.exec("COMMIT");
		} catch (error) {
			if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
			throw error;
		}

		if (fault === "fail_after_commit") {
			throw retryable("publish_unavailable", "injected publisher failure after commit (result uncertain)");
		}
		return result;
	}

	/** Reconciliation read: what, if anything, was recorded for this key. */
	lookup(idempotencyKey: string): OperationRecord | undefined {
		return this.#select(idempotencyKey);
	}

	listOperations(): OperationRecord[] {
		return this.#db
			.prepare("SELECT * FROM operations ORDER BY created_at, idempotency_key")
			.all()
			.map((row) => toRecord(row as Row));
	}

	listRequests(idempotencyKey?: string): RequestLogEntry[] {
		const rows = idempotencyKey
			? this.#db.prepare("SELECT * FROM requests WHERE idempotency_key = ? ORDER BY seq").all(idempotencyKey)
			: this.#db.prepare("SELECT * FROM requests ORDER BY seq").all();
		return rows.map((row) => {
			const r = row as Record<string, unknown>;
			return {
				seq: Number(r.seq),
				idempotencyKey: String(r.idempotency_key),
				receivedAt: String(r.received_at),
				outcome: r.outcome as RequestLogEntry["outcome"],
			};
		});
	}

	close(): void {
		if (this.#db.isOpen) this.#db.close();
	}

	#select(idempotencyKey: string): OperationRecord | undefined {
		const row = this.#db.prepare("SELECT * FROM operations WHERE idempotency_key = ?").get(idempotencyKey);
		return row ? toRecord(row as Row) : undefined;
	}

	#insertLog(key: string, at: string, outcome: RequestLogEntry["outcome"]): void {
		this.#db.prepare("INSERT INTO requests (idempotency_key, received_at, outcome) VALUES (?, ?, ?)").run(key, at, outcome);
	}

	#log(key: string, at: string, outcome: RequestLogEntry["outcome"]): void {
		this.#insertLog(key, at, outcome);
	}
}

type Row = Record<string, unknown>;
function toRecord(row: Row): OperationRecord {
	return {
		idempotencyKey: String(row.idempotency_key),
		receiptId: String(row.receipt_id),
		destination: String(row.destination),
		payloadSha256: String(row.payload_sha256),
		createdAt: String(row.created_at),
		requestCount: Number(row.request_count),
	};
}
