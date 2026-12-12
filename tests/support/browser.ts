import { existsSync } from "node:fs";
import { chromium, type Browser } from "playwright";

/**
 * Playwright's bundled Chromium when it is installed (CI runs
 * `playwright install chromium`), otherwise the locally installed Chrome.
 */
export async function launchBrowser(): Promise<Browser> {
	if (existsSync(chromium.executablePath())) return chromium.launch();
	return chromium.launch({ channel: "chrome" });
}
