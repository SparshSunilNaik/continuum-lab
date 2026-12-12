import { AgentOs } from "@rivet-dev/agentos-core";
const vm = await AgentOs.create({ defaultSoftware: false, limits: { resources: { maxProcessEnvBytes: 1024 * 1024 } } });
for (const size of [256 * 1024, 900 * 1024, 2 * 1024 * 1024]) {
	const t = performance.now();
	const r = await vm.javascript.execute(`console.log(process.env.BIG.length)`, { env: { BIG: "a".repeat(size) }, timeoutMs: 10000, output: { capture: "all" } }).catch((e) => ({ thrown: String(e.message).slice(0, 200) }));
	console.log(JSON.stringify({ size, ms: Math.round(performance.now() - t), exit: r.exitCode, outcome: r.outcome, out: (r.stdout ?? "").trim(), err: (r.stderr ?? r.thrown ?? "").split("\n")[0].slice(0, 200), error: r.error?.message?.slice(0, 160) }));
}
await vm.dispose();
