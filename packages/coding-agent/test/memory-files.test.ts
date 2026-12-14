import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { parseGitHubSlug } from "@oh-my-pi/pi-coding-agent/memory-files/paths";
import {
	forgetMemory,
	forgetTopicMemory,
	GLOBAL_ENTRY_MAX_CHARS,
	GLOBAL_MEMORY_MAX_ENTRIES,
	listTopicMemories,
	readMemory,
	readTopicMemory,
	writeMemory,
	writeTopicMemory,
} from "@oh-my-pi/pi-coding-agent/memory-files/store";

const tempRoots: string[] = [];

function tempEnv(): NodeJS.ProcessEnv {
	const dir = awaitTemp();
	return { STOROSLOP_MEMORY_DIR: dir } as NodeJS.ProcessEnv;
}

function awaitTemp(): string {
	const dir = path.join(os.tmpdir(), `storoslop-mem-test-${Math.random().toString(36).slice(2)}`);
	tempRoots.push(dir);
	return dir;
}

afterEach(async () => {
	await Promise.all(tempRoots.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

const project = { owner: "Zanooda", repo: "storoslop" };

describe("memory-files project key parsing", () => {
	it("parses owner/repo from ssh, https, and .git-suffixed github remotes", () => {
		expect(parseGitHubSlug("git@github.com:Zanooda/storoslop.git")).toEqual({ owner: "Zanooda", repo: "storoslop" });
		expect(parseGitHubSlug("https://github.com/Zanooda/storoslop.git")).toEqual({
			owner: "Zanooda",
			repo: "storoslop",
		});
		expect(parseGitHubSlug("ssh://git@github.com/Zanooda/storoslop")).toEqual({
			owner: "Zanooda",
			repo: "storoslop",
		});
	});

	it("returns null for non-github or absent urls", () => {
		expect(parseGitHubSlug(undefined)).toBeNull();
		expect(parseGitHubSlug("https://gitlab.com/a/b.git")).toBeNull();
	});
});

describe("memory-files store (global stays under ~/.storoslop, never in the project)", () => {
	it("write -> read -> forget round-trips and drops only matching entries", async () => {
		const env = tempEnv();
		await writeMemory(null, "Global rule one", env);
		await writeMemory(null, "Global rule two", env);

		const text = await readMemory(null, env);
		expect(text).toContain("Global rule one");
		expect(text).toContain("Global rule two");

		const removed = await forgetMemory(null, "rule one", env);
		expect(removed).toBe(1);
		const after = await readMemory(null, env);
		expect(after).toContain("rule two");
		expect(after).not.toContain("rule one");
	});

	it("writes project memory under the projects/<owner>/<repo> path, never the repo root", async () => {
		const env = tempEnv();
		await writeMemory(project, "Project convention", env);
		expect(await readMemory(project, env)).toContain("Project convention");
		// The file must live under the memory root, never alongside the source.
		const file = path.join(env.STOROSLOP_MEMORY_DIR!, "projects", "Zanooda", "storoslop", "MEMORY.md");
		expect(await fs.readFile(file, "utf8")).toContain("Project convention");
	});

	it("readMemory returns undefined with no memory, and forget on empty is a no-op", async () => {
		const env = tempEnv();
		expect(await readMemory(project, env)).toBeUndefined();
		expect(await forgetMemory(null, "anything", env)).toBe(0);
	});

	it("upserts keyed entries in place instead of appending duplicates", async () => {
		const env = tempEnv();
		await writeMemory(null, "Use bun for builds", env, { key: "pkg-mgr" });
		await writeMemory(null, "Use pnpm for builds", env, { key: "pkg-mgr" });
		const text = (await readMemory(null, env))!;
		expect(text).toContain("[pkg-mgr] Use pnpm for builds");
		expect(text).not.toContain("Use bun for builds");
		expect(text.trim().split("\n")).toHaveLength(1);
	});

	it("enforces single-line length, entry count, and secret guards on global memory", async () => {
		const env = tempEnv();
		await expect(writeMemory(null, "x".repeat(GLOBAL_ENTRY_MAX_CHARS + 1), env)).rejects.toThrow(/<= 240 chars/);
		await expect(writeMemory(null, "line 1\nline 2", env)).rejects.toThrow(/single line/);
		await expect(writeMemory(null, "api key sk-1234567890abcdef123456", env)).rejects.toThrow(/API key/);
		await expect(writeMemory(null, "the admin password is SuperSecretValue99", env)).rejects.toThrow(/password/);
		// Non-secret preference mentioning auth stays allowed.
		await writeMemory(null, "Disable SSH password authentication on new hosts.", env, { key: "ssh-auth" });

		for (let i = 1; i < GLOBAL_MEMORY_MAX_ENTRIES; i++) {
			await writeMemory(null, `Rule ${i}`, env, { key: `rule-${i}` });
		}
		await expect(writeMemory(null, "Overflow rule", env, { key: "overflow" })).rejects.toThrow(
			/Global memory budget exceeded/,
		);
	});

	it("stores detailed topic runbooks separately and maintains a 1-line global index pointer", async () => {
		const env = tempEnv();
		const res = await writeTopicMemory(
			"mail-infra",
			"Caddy certs sync via stalwart-cert-sync.service to /etc/stalwart/cert/.",
			{ key: "tls", summary: "mail.storo.cloud Stalwart/Caddy TLS sync" },
			env,
		);
		expect(res.topic).toBe("mail-infra");
		expect(await listTopicMemories(env)).toEqual(["mail-infra"]);
		expect(await readTopicMemory("mail-infra", env)).toContain("stalwart-cert-sync.service");

		const globalIndex = (await readMemory(null, env))!;
		expect(globalIndex).toContain("[topic:mail-infra]");
		expect(globalIndex).toContain("-> topics/mail-infra.md");

		await forgetTopicMemory("mail-infra", undefined, env);
		expect(await listTopicMemories(env)).toEqual([]);
		expect(await readTopicMemory("mail-infra", env)).toBeUndefined();
		expect(await readMemory(null, env)).toBeUndefined();
	});
});
