import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: ["tests/**/*.test.ts"],
		// Test files share local ports and spawn real engine and VM processes.
		fileParallelism: false,
		testTimeout: 60_000,
		hookTimeout: 180_000,
	},
});
