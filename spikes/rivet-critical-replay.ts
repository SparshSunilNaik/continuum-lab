// Minimal reproduction (independent of Continuum's code): does a step that failed with
// CriticalError run again when the actor restarts?
//
//   tsx spikes/rivet-critical-replay.ts worker      # terminal 1
//   tsx spikes/rivet-critical-replay.ts count <id>  # terminal 2: creates/wakes the actor, prints executions
//
// Expected (CriticalError "is not retried"): the step body runs once in total.
import { CriticalError } from "@rivetkit/workflow-engine";
import { actor, setup } from "rivetkit";
import { createClient } from "rivetkit/client";
import { db } from "rivetkit/db";
import { workflow } from "rivetkit/workflow";

const probe = actor({
	db: db({
		onMigrate: async (d) => {
			await d.execute("CREATE TABLE IF NOT EXISTS runs (seq INTEGER PRIMARY KEY AUTOINCREMENT, what TEXT NOT NULL, pid INTEGER NOT NULL)");
		},
	}),
	run: workflow(async (ctx) => {
		const result = await ctx.tryStep({
			name: "always-critical",
			maxRetries: 3,
			run: async (s) => {
				await s.db.execute("INSERT INTO runs (what, pid) VALUES ('critical-step-body', ?)", process.pid);
				throw new CriticalError("terminal failure");
			},
		} as Parameters<typeof ctx.tryStep>[0]);
		if (!result.ok) {
			await ctx.step("record-failure", async (s) => {
				await s.db.execute("INSERT INTO runs (what, pid) VALUES ('record-failure', ?)", process.pid);
			});
		}
	}),
	actions: {
		runs: async (c) => c.db.execute("SELECT what, pid FROM runs ORDER BY seq"),
	},
});

export const registry = setup({ use: { probe }, startEngine: true, engineHost: "127.0.0.1", enginePort: 6700, startServices: false });

const [mode, id] = process.argv.slice(2);
if (mode === "worker") {
	await registry.startAndWait();
	console.log(`worker ready pid=${process.pid}`);
} else {
	const client = createClient<typeof registry>("http://127.0.0.1:6700");
	console.log(JSON.stringify(await client.probe.getOrCreate([id!]).runs()));
	await client.dispose();
}
