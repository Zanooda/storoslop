import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { cfgAdvisorEnabled } from "@oh-my-pi/pi-coding-agent/advisor/settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { initializeWithSettings } from "@oh-my-pi/pi-coding-agent/discovery";
import { cfgDisabledExtensionList } from "@oh-my-pi/pi-coding-agent/extensibility/settings";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

const INITIAL_CONTEXT = "reload-context-initial-marker";
const UPDATED_CONTEXT = "reload-context-updated-marker";
const PROJECT_CONTEXT_EXTENSION_ID = "context-file:project:AGENTS.md";

async function createContextSession(
	cwd: string,
	settings: Settings,
	options: { advisor?: boolean } = {},
): Promise<{ session: AgentSession; authStorage: AuthStorage; sessionManager: SessionManager }> {
	const authStorage = await AuthStorage.create(`${cwd}/auth.db`);
	const model = getBundledModel("openai", "gpt-4o-mini");
	if (options.advisor) {
		// Fork: getAvailable() is scoped to the storoslop provider, so the
		// advisor role must resolve against a configured storoslop model. Seed the
		// models config with a storoslop provider (key + model) the way `storoslop
		// setup` does.
		authStorage.keys.setRuntime("openai", "test-key");
		cfgAdvisorEnabled.set(settings, true);
		settings.setModelRole("advisor", "storoslop/deepseek-v4-flash");
		await Bun.write(
			`${cwd}/models.json`,
			JSON.stringify({
				providers: {
					storoslop: {
						baseUrl: "http://slop.storo.cloud:4000/v1",
						apiKey: "test-key",
						api: "openai-completions",
						models: [
							{
								id: "deepseek-v4-flash",
								name: "deepseek-v4-flash",
								input: ["text"],
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
								contextWindow: 1048576,
								maxTokens: 32768,
							},
						],
					},
				},
			}),
		);
	}
	const modelRegistry = new ModelRegistry(authStorage, `${cwd}/models.json`);
	const sessionManager = SessionManager.inMemory(cwd);
	const { session } = await createAgentSession({
		cwd,
		agentDir: cwd,
		modelRegistry,
		sessionManager,
		settings,
		model,
		disableExtensionDiscovery: true,
		promptTemplates: [],
		slashCommands: [],
		enableMCP: false,
		enableLsp: false,
		toolNames: [],
		restrictToolNames: true,
		skipPythonPreflight: true,
	});
	return { session, authStorage, sessionManager };
}

describe("context-file prompt refresh", () => {
	let kit: LeanSessionKit;
	beforeEach(() => {
		kit = new LeanSessionKit("storoslop-context-refresh-", { keys: ["openai"] });
	});
	afterEach(() => kit[Symbol.asyncDispose]());

	/** A session that discovers context files and skills under its session manager's cwd. */
	const start = (settings = Settings.isolated({}), sessionManager = SessionManager.inMemory(kit.dir.path())) =>
		kit.start({
			cwd: sessionManager.getCwd(),
			sessionManager,
			settings,
			skills: undefined,
			contextFiles: undefined,
			toolNames: [],
			restrictToolNames: true,
		});

	it("replaces edited context-file content in the system prompt and the advisor prompt", async () => {
		await Bun.write(kit.dir.join("AGENTS.md"), INITIAL_CONTEXT);
		const settings = Settings.isolated({});
		cfgAdvisorEnabled.set(settings, true);
		settings.setModelRole("advisor", "storoslop/deepseek-v4-flash");
		const session = await start(settings);
		const advisorPrompt = () => session.getAdvisorAgent()?.state.systemPrompt.join("\n") ?? "";
		expect(session.isAdvisorActive()).toBe(true);
		expect(prompt(session)).toContain(INITIAL_CONTEXT);
		expect(advisorPrompt()).toContain(INITIAL_CONTEXT);

		await Bun.write(kit.dir.join("AGENTS.md"), UPDATED_CONTEXT);
		await session.refreshSkills();

		for (const refreshed of [prompt(session), advisorPrompt()]) {
			expect(refreshed).toContain(UPDATED_CONTEXT);
			expect(refreshed).not.toContain(INITIAL_CONTEXT);
		}
	});

	it("removes a context file disabled in the session's own settings, ignoring the process-global ones", async () => {
		await Bun.write(kit.dir.join("AGENTS.md"), INITIAL_CONTEXT);
		const settings = Settings.isolated({});
		const session = await start(settings);
		expect(prompt(session)).toContain(INITIAL_CONTEXT);

		// A concurrently-created session installs global settings that disable this session's context file.
		try {
			initializeWithSettings(Settings.isolated({ disabledExtensions: [PROJECT_CONTEXT_EXTENSION_ID] }));
			await session.refreshSkills();
			expect(prompt(session)).toContain(INITIAL_CONTEXT);
		} finally {
			initializeWithSettings(settings);
		}

		cfgDisabledExtensionList.set(settings, [PROJECT_CONTEXT_EXTENSION_ID]);
		await session.refreshSkills();
		expect(prompt(session)).not.toContain(INITIAL_CONTEXT);
	});

	it("recomputes active repo context after the session cwd changes", async () => {
		for (const repo of ["cwd-a/old-repo", "cwd-b/new-repo"]) {
			fs.mkdirSync(kit.dir.join(repo, ".git"), { recursive: true });
			fs.writeFileSync(path.join(kit.dir.join(repo, ".git"), "HEAD"), "ref: refs/heads/main\n");
		}
		const sessionManager = SessionManager.inMemory(kit.dir.join("cwd-a"));
		const session = await start(undefined, sessionManager);
		expect(prompt(session)).toContain("old-repo");

		await sessionManager.moveTo(kit.dir.join("cwd-b"));
		await session.refreshSkills();
		expect(prompt(session)).toContain("new-repo");
		expect(prompt(session)).not.toContain("old-repo");
	});
});
