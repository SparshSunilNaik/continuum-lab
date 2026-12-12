import { z } from "zod";

/**
 * Failure-injection plan stored with a workflow so it applies deterministically,
 * including after a restart. Accepted only when CONTINUUM_ENABLE_FAULTS=1.
 */
export const FaultPlanSchema = z
	.object({
		/** Model calls that fail before producing output, per stage attempt. */
		model: z
			.array(z.object({ operation: z.enum(["plan", "report"]), attempts: z.array(z.number().int().positive()), kind: z.enum(["transient", "invalid_output"]) }))
			.optional(),
		/** Guest-side failures inside the agentOS VM, per attempt of the process stage. */
		tool: z.object({ attempts: z.array(z.number().int().positive()), kind: z.enum(["throw", "hang", "bad_output"]) }).optional(),
		/** Publisher faults applied to the first publish requests of this workflow. */
		publisher: z.array(z.enum(["fail_before_commit", "fail_after_commit"])).optional(),
		/**
		 * Real process termination: the worker sends itself SIGKILL at this point
		 * on the listed attempts. This is a crash, not a thrown exception.
		 */
		crash: z
			.object({ point: z.enum(["after_publish_commit", "after_tool_before_checkpoint"]), attempts: z.array(z.number().int().positive()) })
			.optional(),
	})
	.strict();
export type FaultPlan = z.infer<typeof FaultPlanSchema>;
