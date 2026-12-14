/**
 * `RULES.md` is a sticky always-apply rule rendered into the system prompt. Creating or editing it while storoslop
 * runs and then resetting the context (`/clear`) or starting a new session (`/new`) MUST make the next prompt
 * observe the current file, not the rule set frozen at session creation (issue #10940).
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getConfigRootDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";

function buildLocalModel(api: string): Model<Api> {
	return buildModel({
		id: "rules-reload-model",
		name: "Rules Reload Model",
		api,
		provider: "managed-primary",
		baseUrl: "http://127.0.0.1:8080/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 4096,
		maxTokens: 1024,
	} as ModelSpec<Api>) as Model<Api>;
}

// User-scope `RULES.md` resolves through the process-global agent dir (getAgentDir()),
// not the createAgentSession `agentDir` option, so a user-scope case must redirect it.
const originalAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
const fallbackAgentDir = path.join(getConfigRootDir(), "agent");

function restoreAgentDir(): void {
	if (originalAgentDirEnv) {
		setAgentDir(originalAgentDirEnv);
	} else {
		setAgentDir(fallbackAgentDir);
		delete process.env.PI_CODING_AGENT_DIR;
	}
}

async function createReloadSession(tempDir: TempDir): Promise<{ session: AgentSession; authStorage: AuthStorage }> {
	const marker = Bun.nanoseconds().toString(36);
	const authStorage = await AuthStorage.create(tempDir.join("auth.db"));
	authStorage.keys.setRuntime("managed-primary", "test-key");
	const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
	const { session } = await createAgentSession({
		cwd: tempDir.path(),
		agentDir: tempDir.path(),
		sessionManager: SessionManager.inMemory(tempDir.path()),
		authStorage,
		modelRegistry,
		settings: Settings.isolated({ "compaction.enabled": false }),
		model: buildLocalModel(`rules-reload-${marker}`),
		disableExtensionDiscovery: true,
		skills: [],
		// rules intentionally omitted so discovery runs against disk.
		promptTemplates: [],
		slashCommands: [],
		enableMCP: false,
		enableLsp: false,
		skipPythonPreflight: true,
	});
	return { session, authStorage };
}

async function expectStickyRuleReload(
	reset: (session: AgentSession) => Promise<unknown>,
	opts: { seedInitial: boolean; scope: "user" | "project" },
): Promise<void> {
	using tempDir = TempDir.createSync("@pi-rules-reload-");
	const marker = Bun.nanoseconds().toString(36);
	const original = `ORIGINAL_STICKY_${marker}`;
	const updated = `UPDATED_STICKY_${marker}`;
	// User scope: `<agentDir>/RULES.md` via the process-global getAgentDir().
	// Project scope: nearest `.storoslop/RULES.md` walking up from cwd.
	if (opts.scope === "user") setAgentDir(tempDir.path());
	const rulesMd =
		opts.scope === "user"
			? path.join(tempDir.path(), "RULES.md")
			: path.join(tempDir.path(), ".storoslop", "RULES.md");
	if (opts.seedInitial) {
		await fs.mkdir(path.dirname(rulesMd), { recursive: true });
		await fs.writeFile(rulesMd, original);
	}

	const { session, authStorage } = await createReloadSession(tempDir);

	try {
		await session.refreshBaseSystemPrompt();
		if (opts.seedInitial) {
			expect(session.systemPrompt.join("\n")).toContain(original);
		} else {
			expect(session.systemPrompt.join("\n")).not.toContain(updated);
		}

		await fs.mkdir(path.dirname(rulesMd), { recursive: true });
		await fs.writeFile(rulesMd, updated);
		expect(await reset(session)).toBeTruthy();

		const rebuilt = session.systemPrompt.join("\n");
		expect(rebuilt).toContain(updated);
		if (opts.seedInitial) expect(rebuilt).not.toContain(original);
	} finally {
		await session.dispose();
		authStorage.close();
		if (opts.scope === "user") restoreAgentDir();
	}
}

describe("AgentSession sticky RULES.md reload on session reset", () => {
	it.each([
		["edited project", "resetSessionContext", "project", true],
		["edited project", "newSession", "project", true],
		["new project", "resetSessionContext", "project", false],
		["edited user", "resetSessionContext", "user", true],
		["new user", "resetSessionContext", "user", false],
	] as const)("picks up an %s RULES.md on %s()", async (_label, reset, scope, seedInitial) => {
		await using kit = newKit();
		// User scope: `<agentDir>/RULES.md`; project scope: nearest `.storoslop/RULES.md` walking up from cwd.
		using _agentDir = scope === "user" ? redirectAgentDir(kit.dir.path()) : undefined;
		const rulesMd = scope === "user" ? kit.dir.join("RULES.md") : kit.dir.join(".storoslop", "RULES.md");
		if (seedInitial) await Bun.write(rulesMd, "ORIGINAL_STICKY");
		const session = await kit.start();
		await session.refreshBaseSystemPrompt();
		expect(session.systemPrompt.join("\n").includes("ORIGINAL_STICKY")).toBe(seedInitial);

		await Bun.write(rulesMd, "UPDATED_STICKY");
		expect(await session[reset]()).toBeTruthy();
		expect(session.systemPrompt.join("\n")).toContain("UPDATED_STICKY");
		expect(session.systemPrompt.join("\n")).not.toContain("ORIGINAL_STICKY");
	});
});

it("resolves rule://<name> for a rulebook rule created after startup once the context resets", async () => {
	await using kit = newKit();
	// Empty `.storoslop/rules/` keeps the project config scope present without any rulebook rule yet.
	const rulesDir = kit.dir.join(".storoslop", "rules");
	await fs.mkdir(rulesDir, { recursive: true });
	const session = await kit.start();
	const readRule = () =>
		session
			.getToolByName("read")!
			.execute("read-rule", { path: "rule://reload-book" }, new AbortController().signal)
			.then(result => JSON.stringify(result.content), String);
	await session.refreshBaseSystemPrompt();
	expect(await readRule()).not.toContain("RULEBOOK_BODY");

	await Bun.write(
		path.join(rulesDir, "reload-book.md"),
		"---\ndescription: reloaded rulebook rule\n---\nRULEBOOK_BODY\n",
	);
	expect(await session.resetSessionContext()).toBeTruthy();
	// `toolSession.activeRules` reflects the new snapshot, so `rule://` resolves.
	expect(await readRule()).toContain("RULEBOOK_BODY");
});

it("re-arms once-mode TTSR rules for a new session but not when clearing the same session", async () => {
	await using kit = newKit();
	await Bun.write(
		kit.dir.join(".storoslop", "rules", "new-session-probe.md"),
		"---\ndescription: New session probe\ncondition: zzprobe\nscope: tool:read\ninterruptMode: never\n---\nReview the probe.\n",
	);
	await Bun.write(kit.dir.join("zzprobe.txt"), "Probe file");
	const session = await kit.start();
	session.agent.streamFn = createMockModel({
		handler: ({ messages }) => ({
			content:
				messages.at(-1)?.role === "user"
					? [{ type: "toolCall", name: "read", arguments: { path: "zzprobe.txt" } }]
					: ["Done"],
		}),
	}).stream;
	const triggered: string[] = [];
	session.subscribe(event => {
		if (event.type === "ttsr_triggered" && event.rules.some(rule => rule.name === "new-session-probe")) {
			triggered.push(session.sessionManager.getSessionId());
		}
	});
	const runProbe = async () => {
		await session.prompt("Read the probe file");
		await session.waitForIdle();
		expect(JSON.stringify(session.messages.findLast(message => message.role === "toolResult"))).toContain(
			"Probe file",
		);
	};

	const firstId = session.sessionManager.getSessionId();
	await runProbe();
	expect(triggered).toEqual([firstId]);

	await session.resetSessionContext();
	expect(session.sessionManager.getSessionId()).toBe(firstId);
	await runProbe();
	expect(triggered).toEqual([firstId]);

	expect(await session.newSession()).toBe(true);
	const newId = session.sessionManager.getSessionId();
	expect(newId).not.toBe(firstId);
	await runProbe();
	expect(triggered).toEqual([firstId, newId]);
});

it("keeps a Settings-only extension rule across rebuilds only in the session that enables it", async () => {
	await using disabledKit = newKit();
	await using enabledKit = newKit();
	// The package is named only by the merged `Settings` (as a PI_CONFIG_FILES overlay would), never by an
	// on-disk config.yml the scopeless discovery fallback could read.
	const pkgDir = disabledKit.dir.join("kept");
	await Bun.write(
		path.join(pkgDir, "rules", "overlay.md"),
		"---\ndescription: overlay rule\nalwaysApply: true\n---\nOVERLAY_EXT_RULE\n",
	);
	const disabled = await disabledKit.start({
		settings: Settings.isolated({ extensions: [pkgDir], disabledExtensions: ["rule:overlay"] }),
		disableExtensionDiscovery: false,
	});
	const enabled = await enabledKit.start({
		settings: Settings.isolated({ extensions: [pkgDir] }),
		disableExtensionDiscovery: false,
	});

	await enabled.refreshBaseSystemPrompt();
	expect(enabled.systemPrompt.join("\n")).toContain("OVERLAY_EXT_RULE");
	expect(await enabled.resetSessionContext()).toBeTruthy();
	expect(enabled.systemPrompt.join("\n")).toContain("OVERLAY_EXT_RULE");

	// The newer, enabled session still owns the process binding.
	await disabled.refreshBaseSystemPrompt();
	expect(disabled.systemPrompt.join("\n")).not.toContain("OVERLAY_EXT_RULE");
});
