/** Structured JSON-lines logging to stderr; stdout stays free for command output. */
export function log(event: string, fields: Record<string, unknown> = {}): void {
	process.stderr.write(`${JSON.stringify({ ts: new Date().toISOString(), tsMs: Date.now(), pid: process.pid, event, ...fields })}\n`);
}
