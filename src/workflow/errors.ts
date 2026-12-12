/**
 * Error taxonomy shared by every stage. A stage either succeeds, fails with a
 * retryable error (the coordinator may run it again within its attempt
 * budget), or fails terminally (the workflow stops in `failed`).
 */
export type ErrorCategory =
	| "model_unavailable"
	| "model_invalid_output"
	| "tool_failed"
	| "tool_timeout"
	| "invalid_input"
	| "publish_unavailable"
	| "publish_uncertain"
	| "publish_conflict"
	| "internal";

export class StageError extends Error {
	constructor(
		readonly category: ErrorCategory,
		message: string,
		readonly retryable: boolean,
	) {
		super(message);
		this.name = retryable ? "RetryableStageError" : "TerminalStageError";
	}
}

export const retryable = (category: ErrorCategory, message: string) =>
	new StageError(category, message, true);
export const terminal = (category: ErrorCategory, message: string) =>
	new StageError(category, message, false);

/** Normalizes anything thrown inside a stage. Unknown errors are terminal. */
export function classify(error: unknown): StageError {
	if (error instanceof StageError) return error;
	const message = error instanceof Error ? error.message : String(error);
	return terminal("internal", message);
}
