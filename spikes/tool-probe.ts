import { runExtractFindings } from "../src/tools/sandbox.js";
for (const fault of [undefined, "throw", "hang", "bad_output"] as const) {
	try {
		const r = await runExtractFindings({ queries: ["idempotency keys recovery retries"], sourceIds: ["src-idempotency", "src-durable-exec"] }, { fault, limits: { timeoutMs: 1500, cpuTimeLimitMs: 1000, heapLimitMb: 64 } });
		console.log(fault ?? "ok", JSON.stringify(r.report), JSON.stringify(r.findings.findings.map((f) => ({ id: f.sourceId, terms: f.keyTerms.slice(0, 4), ev: f.evidence.length }))));
	} catch (e: any) { console.log(fault, "ERROR", e.name, e.category, e.message.slice(0, 140)); }
}
