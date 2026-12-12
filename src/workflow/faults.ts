import { z } from "zod";
import { PublisherFaultSchema } from "../publisher/server.js";

/**
 * Failure-injection plan stored with a workflow so it applies deterministically,
 * including after a restart. Accepted only when CONTINUUM_ENABLE_FAULTS=1.
 */
export const FaultPlanSchema = z
	.object({
		/** Model calls that fail before producing output, per stage attempt. */
		model: z
			.array(
				z.object({
					operation: z.enum(["plan", "report"]),
					attempts: z.array(z.number().int().positive()),
					// stream_interrupt: the stream stops after some chunks; the partial output is discarded.
					kind: z.enum(["transient", "invalid_output", "stream_interrupt"]),
				}),
			)
			.optional(),
		/** Guest-side failures inside the agentOS VM, per attempt of the process stage. */
		tool: z.object({ attempts: z.array(z.number().int().positive()), kind: z.enum(["throw", "hang", "bad_output"]) }).optional(),
		/** Artificial latency per model call for this workflow (opens a window for external kills). */
		modelDelayMs: z.number().int().min(0).max(10_000).optional(),
		/** Publisher faults queued in the publisher process for this workflow's key. */
		publisher: z.array(PublisherFaultSchema).max(10).optional(),
		/**
		 * Extra bytes of fixture text passed to the VM tool as input, to exercise
		 * large tool arguments and the tool-input limit (labelled demo fixture).
		 */
		toolInputPaddingBytes: z.number().int().min(0).max(8 * 1024 * 1024).optional(),
		/**
		 * Real process termination: the worker sends itself SIGKILL at this point
		 * on the listed attempts. This is a crash, not a thrown exception.
		 */
		crash: z
			.object({
				point: z.enum(["during_tool", "after_tool_before_checkpoint", "after_publish_commit"]),
				attempts: z.array(z.number().int().positive()),
			})
			.optional(),
	})
	.strict();
export type FaultPlan = z.infer<typeof FaultPlanSchema>;
