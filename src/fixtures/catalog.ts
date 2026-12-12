import { readFileSync } from "node:fs";

/** Bundled, read-only research sources. The only data guests can reach. */
export interface SourceEntry {
	id: string;
	title: string;
	tags: string[];
	file: string;
}

const dir = new URL("./sources/", import.meta.url);
let cache: SourceEntry[] | undefined;

export function catalog(): SourceEntry[] {
	cache ??= JSON.parse(readFileSync(new URL("index.json", dir), "utf8")) as SourceEntry[];
	return cache;
}

export function sourceIds(): string[] {
	return catalog().map((entry) => entry.id);
}

export function readSource(id: string): { id: string; title: string; text: string } | undefined {
	const entry = catalog().find((candidate) => candidate.id === id);
	if (!entry) return undefined;
	return { id: entry.id, title: entry.title, text: readFileSync(new URL(entry.file, dir), "utf8") };
}
