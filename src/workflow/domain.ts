import { createHash } from "node:crypto";
import { z } from "zod";
import { catalog } from "../fixtures/catalog.js";
import type { Findings } from "../tools/sandbox.js";

/** Input accepted by `createWorkflow`. Invalid input fails before any stage runs. */
export const TaskSchema = z
	.object({
		topic: z.string().trim().min(3).max(200),
		question: z.string().trim().min(3).max(500),
		destination: z
			.string()
			.regex(/^[a-z0-9][a-z0-9-]{0,62}$/, "destination must be a lowercase slug"),
	})
	.strict();
export type Task = z.infer<typeof TaskSchema>;

export const PlanSchema = z.object({
	queries: z.array(z.string().min(1)).min(1).max(5),
	sourceIds: z.array(z.string()).min(1).max(3),
	rationale: z.string(),
});
export type Plan = z.infer<typeof PlanSchema>;

export const ReportSchema = z.object({
	title: z.string(),
	summary: z.string(),
	sections: z
		.array(z.object({ heading: z.string(), body: z.string(), sourceIds: z.array(z.string()).min(1) }))
		.min(1),
	citations: z.array(z.object({ sourceId: z.string(), title: z.string() })).min(1),
	contentSha256: z.string(),
});
export type Report = z.infer<typeof ReportSchema>;

const tokens = (text: string) =>
	text
		.toLowerCase()
		.split(/[^a-z-]+/)
		.filter((word) => word.length > 3);

/** Deterministic "plan" responder: rank catalog entries by term overlap with the task. */
export function planResponder(input: unknown): Plan {
	const task = input as Task;
	const wanted = new Set([...tokens(task.topic), ...tokens(task.question)]);
	const ranked = catalog()
		.map((entry) => {
			const words = [...entry.tags, ...tokens(entry.title)];
			const score = words.filter((word) => wanted.has(word) || [...wanted].some((w) => word.startsWith(w.slice(0, 5)))).length;
			return { entry, score };
		})
		.sort((a, b) => b.score - a.score || a.entry.id.localeCompare(b.entry.id));
	const chosen = ranked.filter((item) => item.score > 0).slice(0, 3);
	const selected = (chosen.length > 0 ? chosen : ranked.slice(0, 2)).map((item) => item.entry);
	return {
		queries: [task.question, task.topic],
		sourceIds: selected.map((entry) => entry.id),
		rationale: `selected ${selected.length} sources by term overlap with the topic and question`,
	};
}

/** Deterministic "report" responder: assemble a structured report from tool findings. */
export function reportResponder(input: unknown): Report {
	const { task, findings } = input as { task: Task; findings: Findings };
	const sections = findings.findings.map((finding) => ({
		heading: finding.title,
		body: `${finding.evidence.join(" ")} Key terms: ${finding.keyTerms.slice(0, 5).join(", ")}.`,
		sourceIds: [finding.sourceId],
	}));
	const summary = `${task.question} The ${sections.length} reviewed sources point to: ${findings.findings
		.map((finding) => finding.keyTerms[0])
		.join(", ")}.`;
	const body = { title: `Research report: ${task.topic}`, summary, sections };
	return {
		...body,
		citations: findings.findings.map((finding) => ({ sourceId: finding.sourceId, title: finding.title })),
		contentSha256: createHash("sha256").update(JSON.stringify(body)).digest("hex"),
	};
}

export const RESPONDERS = { plan: planResponder, report: reportResponder };
