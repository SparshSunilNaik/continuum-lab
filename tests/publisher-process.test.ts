import { createServer } from "node:http";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { PublisherClient } from "../src/publisher/client.js";
import { Lab } from "./support/harness.js";

/** The publisher as an independent process: concurrency, persistence, lifecycle and transport semantics. */
const lab = new Lab({ enginePort: 6560, apiPort: 4594, publisherPort: 4694 });
let publisher: PublisherClient;
const doc = { title: "t", body: "b" };

beforeAll(async () => {
	await lab.startPublisher();
	publisher = new PublisherClient(lab.config.publisherUrl, 2_000);
}, 60_000);
afterAll(async () => lab.cleanup(), 60_000);

describe("publisher process", () => {
	test("runs with its own pid, data file and health endpoint", async () => {
		const health = await publisher.health();
		expect(health.pid).toBe(lab.publisher!.pid);
		expect(health.pid).not.toBe(process.pid);
		expect(health.dbPath).toBe(lab.config.publisherDbPath);
	});

	test("20 concurrent requests with one idempotency key create exactly one operation", async () => {
		const key = "concurrent:key";
		const results = await Promise.all(Array.from({ length: 20 }, () => publisher.publish({ idempotencyKey: key, destination: "d", document: doc })));
		expect(results.filter((r) => !r.deduplicated)).toHaveLength(1);
		expect(new Set(results.map((r) => r.record.receiptId)).size).toBe(1);
		const requests = await publisher.listRequests(key);
		expect(requests.filter((r) => r.outcome === "created")).toHaveLength(1);
		expect(requests.filter((r) => r.outcome === "deduplicated")).toHaveLength(19);
		expect((await publisher.lookup(key))?.requestCount).toBe(20);
	});

	test("concurrent requests reusing a key with different payloads: one wins, the rest conflict", async () => {
		const key = "conflict:key";
		const outcomes = await Promise.all(
			Array.from({ length: 6 }, (_, i) =>
				publisher.publish({ idempotencyKey: key, destination: "d", document: { n: i } }).then(
					() => "ok",
					(e) => e.category,
				),
			),
		);
		expect(outcomes.filter((o) => o === "ok")).toHaveLength(1);
		expect(outcomes.filter((o) => o === "publish_conflict")).toHaveLength(5);
	});

	test("records survive a SIGKILL of the publisher and a restart", async () => {
		const committed = await publisher.publish({ idempotencyKey: "persist:key", destination: "d", document: doc });
		const oldPid = lab.publisher!.pid;
		await lab.kill(lab.publisher!);
		await expect(publisher.lookup("persist:key")).rejects.toMatchObject({ category: "publish_unavailable" });
		await lab.startPublisher();
		expect(lab.publisher!.pid).not.toBe(oldPid);
		expect((await publisher.lookup("persist:key"))?.receiptId).toBe(committed.record.receiptId);
		const again = await publisher.publish({ idempotencyKey: "persist:key", destination: "d", document: doc });
		expect(again).toMatchObject({ deduplicated: true, record: { receiptId: committed.record.receiptId } });
	});

	test("a refused connection is 'not delivered'; a dropped response is 'uncertain' even though it committed", async () => {
		// An ephemeral port that was bound and released: nothing listens there.
		const probe = createServer().listen(0, "127.0.0.1");
		await new Promise((r) => probe.once("listening", r));
		const freePort = (probe.address() as { port: number }).port;
		await new Promise((r) => probe.close(r));
		const down = new PublisherClient(`http://127.0.0.1:${freePort}`, 1_000);
		await expect(down.publish({ idempotencyKey: "k", destination: "d", document: doc })).rejects.toMatchObject({ category: "publish_unavailable", retryable: true });

		await publisher.injectFaults("dropped:key", ["drop_response_after_commit"]);
		await expect(publisher.publish({ idempotencyKey: "dropped:key", destination: "d", document: doc })).rejects.toMatchObject({ category: "publish_uncertain", retryable: true });
		expect(await publisher.lookup("dropped:key")).toBeDefined();
	});

	test("fault injection is refused unless enabled", async () => {
		const locked = new Lab({ enginePort: 6580, apiPort: 4595, publisherPort: 4695, extraEnv: { CONTINUUM_ENABLE_FAULTS: "0" } });
		try {
			await locked.startPublisher();
			await expect(new PublisherClient(locked.config.publisherUrl).injectFaults("k", ["fail_before_commit"])).rejects.toThrow(/403/);
		} finally {
			await locked.cleanup();
		}
	});
});
