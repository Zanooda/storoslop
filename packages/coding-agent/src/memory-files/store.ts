import * as fs from "node:fs/promises";
import * as path from "node:path";

import { isEnoent, logger } from "@oh-my-pi/pi-utils";

import {
	globalMemoryPath,
	normalizeTopicSlug,
	type ProjectKey,
	projectMemoryDir,
	projectMemoryPath,
	topicMemoryPath,
	topicsMemoryDir,
} from "./paths";

/** Cap applied to project/topic memory text handed to the model / listed to the user. */
export const MEMORY_EXCERPT_CHARS = 4000;

/** Hard cap for a single global MEMORY.md bullet (keeps global memory concise and scannable). */
export const GLOBAL_ENTRY_MAX_CHARS = 240;

/** Hard total byte/char cap for global MEMORY.md so it never silently truncates at prompt time. */
export const GLOBAL_MEMORY_MAX_CHARS = 3500;

/** Hard entry count cap for global MEMORY.md. */
export const GLOBAL_MEMORY_MAX_ENTRIES = 25;

/** Max summary chars kept in a global 1-line topic index pointer. */
export const TOPIC_POINTER_MAX_CHARS = 140;

export type MemoryScope = "global" | "project";

export interface WriteMemoryOptions {
	/** Optional slug key; replaces any existing entry with `[key]` instead of appending. */
	key?: string;
}

export interface WriteTopicMemoryOptions {
	/** Optional slug key inside the topic file for in-place replacement. */
	key?: string;
	/** Optional 1-line summary placed in the global MEMORY.md index pointer. */
	summary?: string;
}

export interface TopicWriteResult {
	topic: string;
	topicPath: string;
	text: string;
	pointer: string;
}

const SECRET_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
	{ label: "private key block", regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
	{ label: "API key token", regex: /\b(?:sk|rk|pk)-[A-Za-z0-9_-]{16,}\b/ },
	{ label: "GitHub token", regex: /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{16,}\b/ },
	{ label: "Bearer token", regex: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/ },
	{
		label: "inline password or secret value",
		regex: /\b(?:password|passwords|passwd|api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token)\b(?:\s+(?:is|are|all))?\s*(?:[:=]\s*|\s+)(?!<(?:redacted|secret|placeholder)>)(?!\$[A-Z_])(?!\/etc\/|\/root\/|~\/|\$\{)(?!env\b|unset\b|none\b|empty\b|required\b|optional\b|stored\b|lives?\b|in\b|from\b|via\b|auth\b|authentication\b)["']?([A-Za-z0-9!@#$%^&*()_+\-=[\]{};:,./?~]{8,})["']?/i,
	},
];

/**
 * Inspect text for obvious credential material that must never be persisted to MEMORY.md.
 * Returns a human-readable reason when matched, or `null` when clean.
 */
export function findSecretReason(text: string): string | null {
	for (const { label, regex } of SECRET_PATTERNS) {
		if (regex.test(text)) return label;
	}
	return null;
}

/** Normalize an entry upsert key into a compact slug (`[a-z0-9._:-]`). */
export function normalizeMemoryKey(raw: string): string {
	const key = raw
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9._:-]+/g, "-")
		.replace(/^[._:-]+|[._:-]+$/g, "")
		.slice(0, 48);
	if (!key) {
		throw new Error(`Invalid memory key: ${JSON.stringify(raw)}`);
	}
	return key;
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function truncateExcerpt(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	// Middle-truncate so the tail (recent) survives for prompts.
	const head = `…\n${text.slice(0, Math.floor(maxChars / 2))}\n…`;
	return head + text.slice(-Math.ceil(maxChars / 2));
}

function upsertEntryLine(existing: string, formattedLine: string, key?: string): string {
	const lines = existing
		.split("\n")
		.map(line => line.trimEnd())
		.filter(line => line.length > 0);
	if (key) {
		const keyPattern = new RegExp(`^-\\s*(?:<!--[^>]*-->\\s*)?\\[${escapeRegExp(key)}\\]\\s`);
		const idx = lines.findIndex(line => keyPattern.test(line));
		if (idx >= 0) {
			lines[idx] = formattedLine;
			return `${lines.join("\n")}\n`;
		}
	}
	lines.push(formattedLine);
	return `${lines.join("\n")}\n`;
}

function countEntries(text: string): number {
	return text.split("\n").filter(line => line.trim().length > 0).length;
}

/** Resolve the on-disk file backing a scope. */
export function fileFor(project: ProjectKey | null, env?: NodeJS.ProcessEnv): string {
	return project ? projectMemoryPath(project, env) : globalMemoryPath(env);
}

/** Directory for a scope (used to show the user where memory lives). */
export function dirFor(project: ProjectKey | null, env?: NodeJS.ProcessEnv): string {
	return project ? projectMemoryDir(project, env) : path.dirname(globalMemoryPath(env));
}

/**
 * Read a scope's memory, middle-truncated to {@link MEMORY_EXCERPT_CHARS}.
 * Returns `undefined` when no memory has been written yet.
 */
export async function readMemory(
	project: ProjectKey | null,
	env?: NodeJS.ProcessEnv,
	maxChars: number = MEMORY_EXCERPT_CHARS,
): Promise<string | undefined> {
	try {
		const text = await Bun.file(fileFor(project, env)).text();
		if (text.trim().length === 0) return undefined;
		return truncateExcerpt(text, maxChars);
	} catch (err) {
		if (isEnoent(err)) return undefined;
		logger.warn("memory read failed", { path: fileFor(project, env), error: err });
		return undefined;
	}
}

/**
 * Append or keyed-upsert a dated entry to a scope's memory.
 * Global memory enforces single-line length, entry count, and total char caps
 * plus a secret guard so MEMORY.md never bloats or leaks credentials.
 */
export async function writeMemory(
	project: ProjectKey | null,
	entry: string,
	env?: NodeJS.ProcessEnv,
	options?: WriteMemoryOptions,
): Promise<string> {
	const trimmed = entry.trim();
	if (!trimmed) {
		throw new Error("memory write requires a non-empty `entry`");
	}
	const secretReason = findSecretReason(trimmed);
	if (secretReason) {
		throw new Error(
			`Refused to save memory entry: detected ${secretReason}. Never store passwords, API keys, or tokens in memory.`,
		);
	}

	const isGlobal = project === null;
	if (isGlobal && (trimmed.includes("\n") || trimmed.length > GLOBAL_ENTRY_MAX_CHARS)) {
		throw new Error(
			`Global memory entries must be a single line <= ${GLOBAL_ENTRY_MAX_CHARS} chars (got ${trimmed.length}). Shorten to one durable preference/rule, or store detailed notes in scope="project" or a topic file (topic="<slug>").`,
		);
	}

	const normalizedKey = options?.key ? normalizeMemoryKey(options.key) : undefined;
	const file = fileFor(project, env);
	const marker = `<!-- ${new Date().toISOString()} -->`;
	const line = normalizedKey ? `- ${marker} [${normalizedKey}] ${trimmed}` : `- ${marker} ${trimmed}`;

	let existing = "";
	try {
		existing = await Bun.file(file).text();
	} catch (err) {
		if (!isEnoent(err)) throw err;
	}

	const nextText = upsertEntryLine(existing, line, normalizedKey);
	if (isGlobal) {
		const nextEntries = countEntries(nextText);
		if (nextEntries > GLOBAL_MEMORY_MAX_ENTRIES || nextText.length > GLOBAL_MEMORY_MAX_CHARS) {
			throw new Error(
				`Global memory budget exceeded (${nextEntries}/${GLOBAL_MEMORY_MAX_ENTRIES} entries, ${nextText.length}/${GLOBAL_MEMORY_MAX_CHARS} chars). Forget or consolidate stale entries before adding more, or move multi-fact runbooks into a topic file (topic="<slug>").\n\nCurrent global memory:\n${existing.trim()}`,
			);
		}
	}

	await Bun.write(file, nextText);
	return nextText;
}

/**
 * Remove entries containing `pattern` (substring) from a scope's memory.
 * Returns how many lines were removed.
 */
export async function forgetMemory(
	project: ProjectKey | null,
	pattern: string,
	env?: NodeJS.ProcessEnv,
): Promise<number> {
	const file = fileFor(project, env);
	try {
		const text = await Bun.file(file).text();
		const lines = text.split("\n");
		const needle = pattern.toLowerCase();
		const kept = lines.filter(line => !line.toLowerCase().includes(needle));
		const removed = lines.length - kept.length;
		if (removed > 0) await Bun.write(file, kept.join("\n"));
		return removed;
	} catch (err) {
		if (isEnoent(err)) return 0;
		throw err;
	}
}

/** Read an on-demand topic memory file (`~/.storoslop/memory/topics/<slug>.md`). */
export async function readTopicMemory(
	topic: string,
	env?: NodeJS.ProcessEnv,
	maxChars: number = MEMORY_EXCERPT_CHARS,
): Promise<string | undefined> {
	const file = topicMemoryPath(topic, env);
	try {
		const text = await Bun.file(file).text();
		if (text.trim().length === 0) return undefined;
		return truncateExcerpt(text, maxChars);
	} catch (err) {
		if (isEnoent(err)) return undefined;
		logger.warn("topic memory read failed", { path: file, error: err });
		return undefined;
	}
}

/** List all saved topic slugs under `~/.storoslop/memory/topics/`. */
export async function listTopicMemories(env?: NodeJS.ProcessEnv): Promise<string[]> {
	try {
		const entries = await fs.readdir(topicsMemoryDir(env));
		return entries
			.filter(name => name.endsWith(".md"))
			.map(name => name.slice(0, -3))
			.sort();
	} catch (err) {
		if (isEnoent(err)) return [];
		throw err;
	}
}

function buildTopicPointerSummary(entry: string, summary?: string): string {
	const raw = (summary?.trim() || entry.trim().split("\n")[0] || "").replace(/\s+/g, " ").trim();
	if (raw.length <= TOPIC_POINTER_MAX_CHARS) return raw;
	return `${raw.slice(0, TOPIC_POINTER_MAX_CHARS - 1).trimEnd()}…`;
}

/**
 * Write or keyed-upsert an entry into `~/.storoslop/memory/topics/<slug>.md`
 * and upsert a compact 1-line index pointer in global MEMORY.md.
 */
export async function writeTopicMemory(
	topic: string,
	entry: string,
	options?: WriteTopicMemoryOptions,
	env?: NodeJS.ProcessEnv,
): Promise<TopicWriteResult> {
	const trimmed = entry.trim();
	if (!trimmed) {
		throw new Error("memory write requires a non-empty `entry`");
	}
	const secretReason = findSecretReason(trimmed) ?? (options?.summary ? findSecretReason(options.summary) : null);
	if (secretReason) {
		throw new Error(
			`Refused to save topic memory: detected ${secretReason}. Never store passwords, API keys, or tokens in memory.`,
		);
	}

	const slug = normalizeTopicSlug(topic);
	const file = topicMemoryPath(slug, env);
	const normalizedKey = options?.key ? normalizeMemoryKey(options.key) : undefined;
	const marker = `<!-- ${new Date().toISOString()} -->`;
	const compactEntry = trimmed.replace(/\n+/g, " ");
	const line = normalizedKey ? `- ${marker} [${normalizedKey}] ${compactEntry}` : `- ${marker} ${compactEntry}`;

	let existing = "";
	try {
		existing = await Bun.file(file).text();
	} catch (err) {
		if (!isEnoent(err)) throw err;
	}
	const nextText = upsertEntryLine(existing, line, normalizedKey);
	await Bun.write(file, nextText);

	const summary = buildTopicPointerSummary(trimmed, options?.summary);
	const pointer = `${summary} -> topics/${slug}.md`;
	await writeMemory(null, pointer, env, { key: `topic:${slug}` });

	return { topic: slug, topicPath: file, text: nextText, pointer };
}

/**
 * Remove matching entries from a topic file, or remove the whole topic file and
 * its global MEMORY.md pointer when `pattern` is omitted or empties the topic.
 */
export async function forgetTopicMemory(topic: string, pattern?: string, env?: NodeJS.ProcessEnv): Promise<number> {
	const slug = normalizeTopicSlug(topic);
	const file = topicMemoryPath(slug, env);
	if (!pattern?.trim()) {
		let removed = 0;
		try {
			const text = await Bun.file(file).text();
			removed = countEntries(text);
			await fs.rm(file, { force: true });
		} catch (err) {
			if (!isEnoent(err)) throw err;
		}
		await forgetMemory(null, `[topic:${slug}]`, env);
		return removed;
	}

	try {
		const text = await Bun.file(file).text();
		const lines = text.split("\n");
		const needle = pattern.toLowerCase();
		const kept = lines.filter(line => !line.toLowerCase().includes(needle));
		const removed = lines.length - kept.length;
		if (removed > 0) {
			const remaining = kept.filter(line => line.trim().length > 0);
			if (remaining.length === 0) {
				await fs.rm(file, { force: true });
				await forgetMemory(null, `[topic:${slug}]`, env);
			} else {
				await Bun.write(file, `${remaining.join("\n")}\n`);
			}
		}
		return removed;
	} catch (err) {
		if (isEnoent(err)) return 0;
		throw err;
	}
}
