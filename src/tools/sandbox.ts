import { AgentOs } from "@rivet-dev/agentos-core";
import { z } from "zod";
import { readSource, sourceIds } from "../fixtures/catalog.js";
import { retryable, terminal } from "../workflow/errors.js";

/**
 * Isolated tool execution on agentOS.
 *
 * Every invocation runs in a fresh VM that is disposed before the call
 * returns, whatever the outcome. The guest sees no host files, receives no
 * credentials, and reaches the host only through one typed host function,
 * `sources.read`, which can read the bundled fixture documents and nothing
 * else. CPU time, heap and wall-clock time are bounded.
 */

export const FindingsSchema = z.object({
	findings: z
		.array(
			z.object({
				sourceId: z.string(),
				title: z.string(),
				keyTerms: z.array(z.string()).max(8),
				evidence: z.array(z.string()).max(3),
				wordCount: z.number().int().nonnegative(),
			}),
		)
		.min(1),
});
export type Findings = z.infer<typeof FindingsSchema>;

/** Guest-side fault points, injected into the real VM for failure testing. */
export type ToolFault = "throw" | "hang" | "bad_output";

export interface ToolLimits {
	timeoutMs: number;
	cpuTimeLimitMs: number;
	heapLimitMb: number;
}

export const DEFAULT_TOOL_LIMITS: ToolLimits = {
	timeoutMs: 10_000,
	cpuTimeLimitMs: 5_000,
	heapLimitMb: 64,
};

/**
 * Continuum's own bound on the serialized tool input. Enforced before a VM is
 * created. (agentOS-core 0.4.9 did not apply limits.resources.maxProcessEnvBytes
 * to the environment of a top-level javascript.execute; see UPSTREAM_INTEGRATION.md.)
 */
export const MAX_TOOL_INPUT_BYTES = 1024 * 1024;

export interface ToolRunReport {
	inputBytes: number;
	vmCreateMs: number;
	executionMs: number;
	hostCalls: number;
	outcome: string;
	exitCode: number;
}

const RESULT_MARKER = "CONTINUUM_RESULT ";

// Runs inside the VM. Reads each requested source through the host function
// and extracts deterministic findings. Plain string so it ships as-is.
const EXTRACT_FINDINGS_SOURCE = String.raw`
const input = JSON.parse(process.env.CONTINUUM_TOOL_INPUT);
const fault = process.env.CONTINUUM_TOOL_FAULT || "";
if (fault === "throw") throw new Error("injected tool failure");
if (fault === "hang") { for (;;) {} }
const STOP = new Set("a an and are as be by can for from has in is it its must not of on or only so such that the their them then there these this to was when which will with without".split(" "));
const queryTerms = new Set(input.queries.flatMap((q) => q.toLowerCase().split(/[^a-z-]+/)).filter((w) => w.length > 3 && !STOP.has(w)));
const findings = [];
for (const id of input.sourceIds) {
	const doc = await sources.read({ id });
	const body = doc.text.replace(/^#.*\n/, "");
	const words = body.toLowerCase().split(/[^a-z-]+/).filter(Boolean);
	const counts = new Map();
	for (const w of words) if (w.length > 3 && !STOP.has(w)) counts.set(w, (counts.get(w) || 0) + 1);
	const keyTerms = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 8).map(([w]) => w);
	const sentences = body.split(/(?<=\.)\s+/).map((s) => s.trim()).filter(Boolean);
	const scored = sentences.map((s, i) => ({ s, i, score: s.toLowerCase().split(/[^a-z-]+/).filter((w) => queryTerms.has(w)).length }));
	const evidence = scored.filter((x) => x.score > 0).sort((a, b) => b.score - a.score || a.i - b.i).slice(0, 3).map((x) => x.s);
	findings.push({ sourceId: doc.id, title: doc.title, keyTerms, evidence: evidence.length ? evidence : sentences.slice(0, 1), wordCount: words.length });
}
const result = fault === "bad_output" ? { findings: "not-an-array" } : { findings };
console.log(${JSON.stringify(RESULT_MARKER)} + JSON.stringify(result));
`;

export interface ExtractFindingsInput {
	queries: string[];
	sourceIds: string[];
	/** Supplementary fixture text (large-argument scenario); counted, not analysed. */
	supplement?: string;
}

export async function runExtractFindings(
	input: ExtractFindingsInput,
	options: {
		limits?: ToolLimits;
		fault?: ToolFault;
		/** Called on the host while the guest is waiting on `sources.read` (VM active). */
		onHostCall?: (count: number) => Promise<void>;
	} = {},
): Promise<{ findings: Findings; report: ToolRunReport }> {
	const limits = options.limits ?? DEFAULT_TOOL_LIMITS;
	const unknown = input.sourceIds.filter((id) => !sourceIds().includes(id));
	if (unknown.length > 0) {
		throw terminal("invalid_input", `unknown source ids: ${unknown.join(", ")}`);
	}

	const serialized = JSON.stringify(input);
	const inputBytes = Buffer.byteLength(serialized);
	if (inputBytes > MAX_TOOL_INPUT_BYTES) {
		throw terminal("invalid_input", `tool input is ${inputBytes} bytes, over the ${MAX_TOOL_INPUT_BYTES}-byte tool input limit`);
	}

	let hostCalls = 0;
	const createStarted = performance.now();
	const vm = await AgentOs.create({
		defaultSoftware: false,
		limits: {
			jsRuntime: {
				v8HeapLimitMb: limits.heapLimitMb,
				cpuTimeLimitMs: limits.cpuTimeLimitMs,
			},
		},
		hostFunctions: {
			sources: {
				read: {
					inputSchema: z.object({ id: z.string() }).describe("Read one bundled fixture document by id"),
					execute: async ({ id }: { id: string }) => {
						hostCalls++;
						await options.onHostCall?.(hostCalls);
						const doc = readSource(id);
						if (!doc) throw new Error(`unknown source ${id}`);
						return doc;
					},
				},
			},
		},
	});
	const vmCreateMs = performance.now() - createStarted;

	try {
		const execStarted = performance.now();
		const result = await vm.javascript.execute(EXTRACT_FINDINGS_SOURCE, {
			timeoutMs: limits.timeoutMs,
			env: {
				CONTINUUM_TOOL_INPUT: serialized,
				CONTINUUM_TOOL_FAULT: options.fault ?? "",
			},
			output: { capture: "all" },
		} as Parameters<typeof vm.javascript.execute>[1]);
		const executionMs = performance.now() - execStarted;
		const raw = result as typeof result & { outcome?: string; error?: { code?: string; message?: string } };
		const report: ToolRunReport = {
			inputBytes,
			vmCreateMs: Math.round(vmCreateMs),
			executionMs: Math.round(executionMs),
			hostCalls,
			outcome: raw.outcome ?? (result.exitCode === 0 ? "succeeded" : "failed"),
			exitCode: result.exitCode ?? -1,
		};

		if (report.outcome === "timed_out") {
			throw retryable("tool_timeout", `extract_findings timed out after ${limits.timeoutMs} ms`);
		}
		if (result.exitCode !== 0 || report.outcome !== "succeeded") {
			const detail = (result.stderr ?? "").trim().split("\n")[0] || raw.error?.message || "no stderr";
			// Exhausting the CPU budget is deterministic for a deterministic tool; retrying cannot help.
			if (detail.includes("limits.jsRuntime.cpuTimeLimitMs")) {
				throw terminal("tool_timeout", `extract_findings exceeded its CPU budget: ${detail}`);
			}
			throw retryable("tool_failed", `extract_findings exited ${result.exitCode} (${report.outcome}): ${detail}`);
		}
		const line = (result.stdout ?? "").split("\n").find((l) => l.startsWith(RESULT_MARKER));
		if (!line) throw terminal("tool_failed", "extract_findings produced no result line");
		const parsed = FindingsSchema.safeParse(JSON.parse(line.slice(RESULT_MARKER.length)));
		if (!parsed.success) {
			throw terminal("tool_failed", `extract_findings output failed validation: ${parsed.error.issues[0]?.message}`);
		}
		return { findings: parsed.data, report };
	} finally {
		// Disposal is unconditional; a failure here propagates rather than leaking a VM.
		await vm.dispose();
	}
}
