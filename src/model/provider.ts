import { z } from "zod";

/** A structured-output model call. The schema validates whatever the provider returns. */
export interface ModelRequest<T> {
	/** Stable operation name, e.g. "plan" or "report". */
	operation: string;
	/** Workflow-scoped key used for deterministic output and failure injection. */
	key: string;
	/** Attempt number of the enclosing stage (1-based). */
	attempt: number;
	input: unknown;
	schema: z.ZodType<T>;
	/** Called with each streamed chunk, if the provider streams. */
	onChunk?: (chunk: string) => void;
}

export interface ModelResponse<T> {
	output: T;
	provider: string;
	chunks: number;
	latencyMs: number;
}

export interface ModelProvider {
	readonly name: string;
	generate<T>(request: ModelRequest<T>): Promise<ModelResponse<T>>;
}
