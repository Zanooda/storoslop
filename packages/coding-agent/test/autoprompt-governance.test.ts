import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { setAgentDir } from "@oh-my-pi/pi-utils";
import {
	createRunState,
	evaluateAutopromptCompletion,
	GATELOG_FILE,
	isAutopromptTerminalFailureText,
	missionPointer,
	parseAutopromptModeData,
	PROMPTS_FILE,
	ROADMAP_FILE,
} from "../src/autoprompt/governance";

const tempDirs: string[] = [];

async function tmpAgentDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "autoprompt-gov-"));
	tempDirs.push(dir);
	setAgentDir(dir);
	return dir;
}

async function sha256File(filePath: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", await Bun.file(filePath).arrayBuffer());
	return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
}

afterEach(async () => {
	for (const dir of tempDirs.splice(0)) {
		await fs.rm(dir, { recursive: true, force: true });
	}
});

describe("createRunState PROMPTS.txt", () => {
	it("persists the canonical single mission line matching its own pointer (no double-entry section)", async () => {
		await tmpAgentDir();
		const mission = "make the git wrapper unit-tested and document the retry contract";

		const state = await createRunState(mission);
		const promptsPath = path.join(state.root, PROMPTS_FILE);

		const bytes = await Bun.file(promptsPath).arrayBuffer();
		const content = Buffer.from(bytes).toString("utf8");

		// The file a verifier hashes must be exactly the mission line — the byte/hash
		// in the pointer are what every brief checks, so a mismatched file is INVALID-BRIEF.
		expect(content).toBe(`${mission}\n`);
		expect(content).not.toContain("=== PROMPT 1 ===");

		expect((await fs.stat(promptsPath)).size).toBe(state.promptsBytes);
		expect(state.promptsBytes).toBe(Buffer.byteLength(`${mission}\n`));
		expect(await sha256File(promptsPath)).toBe(state.promptsHash);

		// The pointer carries the absolute path under the governance root and matching digest.
		expect(missionPointer(state)).toContain(`path=${promptsPath}`);
		expect(missionPointer(state)).toContain(`hash=sha256:${state.promptsHash}`);
	});
});

describe("evaluateAutopromptCompletion", () => {
	it("stays open until ROADMAP.md has zero open items and GATELOG.md records ap-goal-checker PASS", async () => {
		await tmpAgentDir();
		const state = await createRunState("ship feature end-to-end");

		const empty = await evaluateAutopromptCompletion(state);
		expect(empty.done).toBe(false);
		expect(empty.hasRoadmap).toBe(false);

		await Bun.write(path.join(state.root, ROADMAP_FILE), "- [x] L1 done\n- [ ] L2 remaining\n");
		const partial = await evaluateAutopromptCompletion(state);
		expect(partial.done).toBe(false);
		expect(partial.openItems).toBe(1);
		expect(partial.hasGoalCheckPass).toBe(false);

		await Bun.write(path.join(state.root, ROADMAP_FILE), "- [x] L1 done\n- [x] L2 done\n");
		const missingGoalCheck = await evaluateAutopromptCompletion(state);
		expect(missingGoalCheck.done).toBe(false);
		expect(missingGoalCheck.openItems).toBe(0);
		expect(missingGoalCheck.hasGoalCheckPass).toBe(false);

		await Bun.write(path.join(state.root, GATELOG_FILE), "[2026-12-14] ap-goal-checker PASS — all criteria met\n");
		const passed = await evaluateAutopromptCompletion(state);
		expect(passed.done).toBe(true);
		expect(passed.reasons).toEqual([]);
	});

	it("detects terminal FAILED verdicts and round-trips persisted mode data", () => {
		expect(isAutopromptTerminalFailureText("FAILED: 1. upstream API offline")).toBe(true);
		expect(isAutopromptTerminalFailureText("Autoprompt DONE: 4 lanes delivered")).toBe(false);

		const restored = parseAutopromptModeData({
			root: "/tmp/run",
			promptsHash: "a".repeat(64),
			promptsBytes: 12,
			nonce: "12345678",
			mode: "tokensaver",
			maxSubs: 6,
		});
		expect(restored).toEqual({
			enabled: true,
			run: { root: "/tmp/run", promptsHash: "a".repeat(64), promptsBytes: 12, nonce: "12345678" },
			mode: "tokensaver",
			maxSubs: 6,
		});
	});
});
