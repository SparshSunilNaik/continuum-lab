// Probe: does a RivetKit 3.1.3 workflow resume after the worker process is SIGKILLed mid-step?
// Usage: tsx spikes/rivet-probe.ts worker | client <id> | rows <id>
import { actor, setup } from "rivetkit";
import { createClient } from "rivetkit/client";
import { db } from "rivetkit/db";
import { workflow } from "rivetkit/workflow";

const probe = actor({
	db: db({
		onMigrate: async (d) => {
			await d.execute("CREATE TABLE IF NOT EXISTS log (seq INTEGER PRIMARY KEY AUTOINCREMENT, what TEXT NOT NULL, pid INTEGER NOT NULL, at TEXT NOT NULL)");
		},
	}),
	onCreate: async (c, input: { label: string }) => {
		await c.db.execute("INSERT INTO log (what, pid, at) VALUES (?, ?, ?)", `created:${input.label}`, process.pid, new Date().toISOString());
	},
	run: workflow(async (ctx) => {
		const one = await ctx.step("one", async (s) => {
			await s.db.execute("INSERT INTO log (what, pid, at) VALUES ('one', ?, ?)", process.pid, new Date().toISOString());
			return "one-done";
		});
		await ctx.step({
			name: "two",
			timeout: 60_000,
			run: async (s) => {
				await s.db.execute("INSERT INTO log (what, pid, at) VALUES ('two:start', ?, ?)", process.pid, new Date().toISOString());
				await new Promise((r) => setTimeout(r, 4000));
				await s.db.execute("INSERT INTO log (what, pid, at) VALUES ('two:end', ?, ?)", process.pid, new Date().toISOString());
			},
		});
		await ctx.step("three", async (s) => {
			await s.db.execute("INSERT INTO log (what, pid, at) VALUES (?, ?, ?)", `three(after ${one})`, process.pid, new Date().toISOString());
		});
	}),
	actions: {
		rows: async (c) => c.db.execute("SELECT seq, what, pid FROM log ORDER BY seq"),
	},
});

export const registry = setup({
	use: { probe },
	startEngine: true,
	engineHost: "127.0.0.1",
	enginePort: 6460,
	shutdown: { gracePeriodMs: 2000 },
});

const [mode, id] = process.argv.slice(2);
if (mode === "worker") {
	await registry.startAndWait();
	console.log(`worker ready pid=${process.pid}`);
} else {
	const client = createClient<typeof registry>("http://127.0.0.1:6460");
	const handle = client.probe.getOrCreate([id!], { createWithInput: { label: id! } });
	console.log(JSON.stringify(await handle.rows()));
	await client.dispose();
}
