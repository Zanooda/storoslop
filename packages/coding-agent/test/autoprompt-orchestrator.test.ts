import { describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { loadBundledAgents } from "@oh-my-pi/pi-coding-agent/task/agents";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task/index";
import { effectiveMaxRecursionDepth, spawnDenial } from "@oh-my-pi/pi-coding-agent/task/spawn-policy";
import {
	AUTOPROMPT_MAX_RECURSION_DEPTH,
	type AutopromptRunState,
	isAutopromptAgentName,
	PROMPTS_FILE,
} from "../src/autoprompt/governance";
import { buildAutopromptSeed, buildMissionPointerBlock } from "../src/autoprompt/orchestrator";
import { headlessToolSession as toolSession } from "./helpers/ucodingagen7";

const state: AutopromptRunState = {
	root: "/tmp/autoprompt-run-root",
	promptsHash: "0".repeat(64),
	promptsBytes: 17,
	nonce: "0000000000000000",
};

describe("buildAutopromptSeed", () => {
	it("embeds the real skill.md doctrine text in memory (no filesystem path) and uses absolute mission pointer", () => {
		const seed = buildAutopromptSeed({ state, mode: "tokensaver", maxSubs: 6 }, "mission");

		// The doctrine is carried in the seed itself, not referenced by a path the
		// conductor would have to read from disk (unreachable inside bun --compile).
		expect(seed).toContain("Useful-first orchestration loop");
		expect(seed).not.toMatch(/prompts\/autoprompt\/skill\.md/);
		expect(seed).not.toContain("$bunfs");
		expect(buildMissionPointerBlock(state)).toContain(`path=${state.root}/${PROMPTS_FILE}`);
	});
});

describe("autoprompt personas and TaskTool visibility", () => {
	const apAgents = loadBundledAgents().filter(agent => isAutopromptAgentName(agent.name));

	it("configures tools, mcp: none, and coordinator spawns on all 25 ap-* personas", () => {
		expect(apAgents.length).toBe(25);
		const coordinators = new Set([
			"ap-scope-coordinator",
			"ap-feature-coordinator",
			"ap-manager",
			"ap-sweep-coordinator",
		]);
		const readOnlyVerifiers = new Set(["ap-reviewer", "ap-fresh-verifier", "ap-verifier", "ap-goal-checker"]);

		for (const agent of apAgents) {
			expect(agent.tools?.length, `${agent.name} must declare tools`).toBeGreaterThan(0);
			expect(agent.mcp, `${agent.name} must declare mcp: none`).toEqual([]);
			if (coordinators.has(agent.name)) {
				expect(Array.isArray(agent.spawns) && agent.spawns.length > 0, `${agent.name} must declare spawns`).toBe(
					true,
				);
			} else {
				expect(agent.spawns, `${agent.name} must not declare spawns`).toBeUndefined();
			}
			if (readOnlyVerifiers.has(agent.name)) {
				expect(agent.tools).not.toContain("edit");
				expect(agent.tools).not.toContain("write");
			}
		}
	});

	it("hides ap-* agents from TaskTool description and blocks spawning unless /autoprompt is active", async () => {
		const settings = Settings.isolated({});
		const inactiveSession = toolSession({
			settings,
			getSessionSpawns: () => "*",
			getAutopromptState: () => undefined,
		});
		const inactiveTask = await TaskTool.create(inactiveSession);
		expect(inactiveTask.description).not.toContain("ap-scope-coordinator");
		expect(inactiveTask.description).not.toContain("ap-implementer");
		expect(spawnDenial(inactiveSession, "ap-scope-coordinator")).toContain("active /autoprompt run");

		const activeSession = toolSession({
			settings,
			getSessionSpawns: () => "*",
			getAutopromptState: () => ({ enabled: true, run: state, mode: "tokensaver", maxSubs: 6 }),
		});
		const activeTask = await TaskTool.create(activeSession);
		expect(activeTask.description).toContain("ap-scope-coordinator");
		expect(spawnDenial(activeSession, "ap-scope-coordinator")).toBeUndefined();
	});

	it("lifts effective recursion depth to 3 during /autoprompt while keeping normal default at 1", () => {
		expect(effectiveMaxRecursionDepth(1, false)).toBe(1);
		expect(effectiveMaxRecursionDepth(1, true)).toBe(AUTOPROMPT_MAX_RECURSION_DEPTH);
		expect(effectiveMaxRecursionDepth(0, true)).toBe(0);
		expect(effectiveMaxRecursionDepth(-1, true)).toBe(-1);

		const settings = Settings.isolated({ "task.maxRecursionDepth": 1 });
		const coordinatorSession = {
			settings,
			taskDepth: 2,
			getSessionSpawns: () => "ap-implementer,ap-reviewer",
			getAutopromptState: () => undefined,
		};
		expect(spawnDenial(coordinatorSession, "ap-implementer")).toBeUndefined();

		const normalChildSession = {
			settings,
			taskDepth: 1,
			getSessionSpawns: () => "scout",
			getAutopromptState: () => undefined,
		};
		expect(spawnDenial(normalChildSession, "scout")).toContain("maximum depth is 1");
	});

	it("aligns task-async-contract guidance with interactive end-turn auto-delivery", async () => {
		const settings = Settings.isolated({});
		const tuiTask = await TaskTool.create(
			toolSession({
				settings,
				tuiTranscript: true,
				getSessionSpawns: () => "*",
				isToolActive: name => name === "wait",
			}),
		);
		expect(tuiTask.delegationGuidance).toContain("End your turn; results auto-deliver and wake you");

		const nonTuiTask = await TaskTool.create(
			toolSession({
				settings,
				tuiTranscript: false,
				getSessionSpawns: () => "*",
				isToolActive: name => name === "wait",
			}),
		);
		expect(nonTuiTask.delegationGuidance).toContain("Completely blocked? Call `wait`");
	});
});
