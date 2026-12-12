import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { retryable, terminal } from "../workflow/errors.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "./provider.js";

/** Pure function from request input to model output. */
export type Responder = (input: unknown, key: string) => unknown;

/**
 * Deterministic failure injection. A rule matches an operation and a set of
 * stage attempts; matching calls fail before producing output.
 */
export interface ModelFaultRule {
	operation: string;
	attempts: number[];
	kind: "transient" | "invalid_output" | "stream_interrupt";
}

export interface DeterministicModelOptions {
	responders: Record<string, Responder>;
	/** Artificial latency per call, in milliseconds. */
	delayMs?: number;
	/** Bytes per streamed chunk. */
	chunkSize?: number;
	/** Delay between streamed chunks, in milliseconds. */
	chunkDelayMs?: number;
	faults?: ModelFaultRule[];
}

/**
 * Local model simulator: no network, no credentials, and the same input always
 * yields the same output. Outputs are produced by registered responders,
 * serialized, streamed in fixed-size chunks, parsed back and validated against
 * the caller's schema, so the same validation path a real provider would need
 * is exercised.
 */
export class DeterministicModelProvider implements ModelProvider {
	readonly name = "deterministic";
	readonly #options: Required<Omit<DeterministicModelOptions, "faults">> & {
		faults: ModelFaultRule[];
	};

	constructor(options: DeterministicModelOptions) {
		this.#options = {
			delayMs: 0,
			chunkSize: 64,
			chunkDelayMs: 0,
			faults: [],
			...options,
		};
	}

	async generate<T>(request: ModelRequest<T>): Promise<ModelResponse<T>> {
		const started = performance.now();
		const responder = this.#options.responders[request.operation];
		if (!responder) {
			throw terminal(
				"model_invalid_output",
				`no deterministic responder for operation ${request.operation}`,
			);
		}
		if (this.#options.delayMs > 0) await sleep(this.#options.delayMs);

		const fault = this.#options.faults.find(
			(rule) =>
				rule.operation === request.operation &&
				rule.attempts.includes(request.attempt),
		);
		if (fault?.kind === "transient") {
			throw retryable(
				"model_unavailable",
				`injected transient model failure (operation=${request.operation}, attempt=${request.attempt})`,
			);
		}

		const raw =
			fault?.kind === "invalid_output"
				? JSON.stringify({ unexpected: true })
				: JSON.stringify(responder(request.input, request.key));

		let chunks = 0;
		let text = "";
		const interruptAfter = fault?.kind === "stream_interrupt" ? Math.max(1, Math.floor(raw.length / this.#options.chunkSize / 2)) : Number.POSITIVE_INFINITY;
		for (let offset = 0; offset < raw.length; offset += this.#options.chunkSize) {
			if (chunks >= interruptAfter) {
				// The partial text is discarded: a broken stream never yields output.
				throw retryable(
					"model_unavailable",
					`model stream interrupted after ${chunks} chunks (${text.length} of ${raw.length} bytes); partial output discarded`,
				);
			}
			const chunk = raw.slice(offset, offset + this.#options.chunkSize);
			text += chunk;
			chunks++;
			request.onChunk?.(chunk);
			if (this.#options.chunkDelayMs > 0) await sleep(this.#options.chunkDelayMs);
		}

		const parsed = request.schema.safeParse(JSON.parse(text));
		if (!parsed.success) {
			throw terminal(
				"model_invalid_output",
				`model output for ${request.operation} failed validation: ${parsed.error.issues[0]?.message ?? "invalid"}`,
			);
		}
		return {
			output: parsed.data,
			provider: this.name,
			chunks,
			latencyMs: Math.round(performance.now() - started),
		};
	}
}

/** Stable short digest used to make deterministic outputs depend on their input. */
export function digest(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 12);
}
