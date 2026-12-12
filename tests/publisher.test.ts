import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { PublisherService } from "../src/publisher/publisher.js";

const dirs: string[] = [];
const freshPath = () => {
	const dir = mkdtempSync(join(tmpdir(), "continuum-pub-"));
	dirs.push(dir);
	return join(dir, "publisher.sqlite");
};
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const req = { idempotencyKey: "wf-1:publish", destination: "team-wiki", document: { title: "t", body: "b" } };

describe("simulated publisher", () => {
	test("duplicate requests return the original receipt without a second effect", () => {
		const pub = new PublisherService(freshPath());
		const first = pub.publish(req);
		const second = pub.publish(req);
		expect(first.deduplicated).toBe(false);
		expect(second.deduplicated).toBe(true);
		expect(second.record.receiptId).toBe(first.record.receiptId);
		expect(pub.listOperations()).toHaveLength(1);
		expect(pub.listOperations()[0]?.requestCount).toBe(2);
		expect(pub.listRequests().map((r) => r.outcome)).toEqual(["created", "deduplicated"]);
		pub.close();
	});

	test("records survive closing and reopening the store (separate persistence boundary)", () => {
		const path = freshPath();
		const a = new PublisherService(path);
		const receipt = a.publish(req).record.receiptId;
		a.close();
		const b = new PublisherService(path);
		expect(b.lookup(req.idempotencyKey)?.receiptId).toBe(receipt);
		expect(b.publish(req).deduplicated).toBe(true);
		b.close();
	});

	test("reusing a key with a different payload is a terminal conflict", () => {
		const pub = new PublisherService(freshPath());
		pub.publish(req);
		expect(() => pub.publish({ ...req, document: { title: "other" } })).toThrow(expect.objectContaining({ category: "publish_conflict", retryable: false }));
		expect(pub.listOperations()).toHaveLength(1);
		pub.close();
	});

	test("an unavailable request is logged without creating an operation record", () => {
		const pub = new PublisherService(freshPath());
		pub.recordUnavailable(req.idempotencyKey);
		expect(pub.lookup(req.idempotencyKey)).toBeUndefined();
		expect(pub.listRequests(req.idempotencyKey).map((r) => r.outcome)).toEqual(["unavailable"]);
		pub.close();
	});

	test("rejects requests without an idempotency key", () => {
		const pub = new PublisherService(freshPath());
		expect(() => pub.publish({ ...req, idempotencyKey: "" })).toThrow(expect.objectContaining({ category: "invalid_input" }));
		pub.close();
	});
});
