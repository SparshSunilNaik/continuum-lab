import { AgentOs } from "@rivet-dev/agentos-core";
import { z } from "zod";
const t0 = performance.now();
let calls = 0;
const vm = await AgentOs.create({
	limits: { jsRuntime: { v8HeapLimitMb: 64, cpuTimeLimitMs: 2000 } },
	hostFunctions: {
		sources: {
			read: {
				inputSchema: z.object({ id: z.string() }).describe("Read a fixture document"),
				execute: ({ id }) => { calls++; return { id, text: `doc ${id}: alpha beta beta gamma` }; },
			},
		},
	},
});
const t1 = performance.now();
const ok = await vm.javascript.execute(`const d = await sources.read({ id: "s1" }); const words = d.text.split(/\\s+/); console.log(JSON.stringify({ id: d.id, words: words.length }));`, { timeoutMs: 5000, output: { capture: "all" } });
const t2 = performance.now();
const bad = await vm.javascript.execute(`throw new Error("tool exploded")`, { timeoutMs: 5000, output: { capture: "all" } });
const badHost = await vm.javascript.execute(`await sources.read({ id: 42 })`, { timeoutMs: 5000, output: { capture: "all" } });
const loop = await vm.javascript.execute(`while (true) {}`, { timeoutMs: 1000, output: { capture: "all" } }).catch((e) => ({ thrown: String(e.message).slice(0, 160) }));
const hostFs = await vm.javascript.execute(`const fs = require("node:fs"); console.log(fs.existsSync("/Users"), require("node:os").homedir())`, { timeoutMs: 5000, output: { capture: "all" } });
const pick = (r) => r.thrown ? r : { exitCode: r.exitCode, stdout: (r.stdout ?? "").trim().slice(0, 160), stderr: (r.stderr ?? "").trim().split("\n")[0].slice(0, 160), outcome: r.outcome, error: r.error, exitSignal: r.exitSignal };
console.log(JSON.stringify({ createMs: Math.round(t1 - t0), execMs: Math.round(t2 - t1), ok: pick(ok), bad: pick(bad), badHost: pick(badHost), loop: pick(loop), hostFs: pick(hostFs), calls }, null, 1));
const t3 = performance.now(); await vm.dispose(); console.log("disposeMs", Math.round(performance.now() - t3));
