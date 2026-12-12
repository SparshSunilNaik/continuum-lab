/**
 * Captures the dashboard at 1440, 834 and 390 px in dark and light against a
 * running supervisor, and reports whether both fonts actually loaded.
 *
 *   node --import tsx scripts/screenshots.ts <outDir> [baseUrl]
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { launchBrowser } from "../tests/support/browser.js";

const out = process.argv[2] ?? "screenshots";
const base = process.argv[3] ?? "http://127.0.0.1:4580";
mkdirSync(out, { recursive: true });

const workflows = (await (await fetch(`${base}/api/workflows`)).json()) as Array<{ workflowId: string; recovered: boolean }>;
const recovered = workflows.find((w) => w.workflowId.includes("worker-and-engine")) ?? workflows.find((w) => w.recovered) ?? workflows[0];
const views: Array<[string, string]> = [
	["overview", "#/overview"],
	["workflows", "#/workflows"],
	["workflow-detail", `#/workflows/${encodeURIComponent(recovered?.workflowId ?? "")}`],
	["laboratory", "#/lab"],
	["publisher", "#/publisher"],
	["system", "#/system"],
];

const browser = await launchBrowser();
try {
	for (const theme of ["dark", "light"]) {
		for (const width of [1440, 834, 390]) {
			const page = await browser.newPage({ viewport: { width, height: width === 390 ? 844 : 900 } });
			await page.addInitScript((t) => localStorage.setItem("continuum-theme", t), theme);
			for (const [name, hash] of views) {
				await page.goto(`${base}/${hash}`);
				await page.waitForSelector(".page-head", { timeout: 15_000 });
				await page.waitForTimeout(2500);
				await page.screenshot({ path: join(out, `${name}-${theme}-${width}.png`), fullPage: name !== "workflow-detail" || width !== 1440 });
			}
			if (theme === "dark" && width === 1440) {
				const fonts = await page.evaluate(async () => {
					await document.fonts.ready;
					return {
						sans: document.fonts.check('500 14px "Plus Jakarta Sans Variable"'),
						mono: document.fonts.check('400 12px "Geist Mono Variable"'),
						body: getComputedStyle(document.body).fontFamily,
					};
				});
				process.stdout.write(`fonts: ${JSON.stringify(fonts)}\n`);
			}
			await page.close();
		}
	}
} finally {
	await browser.close();
}
process.stdout.write(`screenshots written to ${out}\n`);
