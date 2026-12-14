import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import { type Api, type Context, Effort, type ImageContent, type Model } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { formatModelStringWithRouting, parseModelPattern } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { getRestorableSessionModels } from "@oh-my-pi/pi-coding-agent/session/session-context";
import {
	EPHEMERAL_MODEL_CHANGE_ROLE,
	PREWALK_MODEL_CHANGE_ROLE,
	TEMPORARY_MODEL_CHANGE_ROLE,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { AUTO_THINKING, resolveProvisionalAutoLevel } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import { encodeRawPng } from "@oh-my-pi/pi-coding-agent/utils/png-encode";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { createAssistantMessage } from "./helpers/agent-session-setup";

function anthropic(id: string): Model<Api> {
	const model = getBundledModel("anthropic", id);
	if (!model) throw new Error(`Expected anthropic model ${id} to exist`);
	return model;
}

const glm = getBundledModel("openrouter", "z-ai/glm-4.7")!;
const sonnet45 = anthropic("claude-sonnet-4-5");
const sonnet46 = anthropic("claude-sonnet-4-6");
const modelValue = (model: Model<Api>) => `${model.provider}/${model.id}`;
const routing = formatModelStringWithRouting;
const S45 = modelValue(sonnet45);
const S46 = modelValue(sonnet46);
const GLM = "openrouter/z-ai/glm-4.7";

function settingsWith(roles: Record<string, string> = {}, overrides: Record<string, unknown> = {}): Settings {
	const settings = Settings.isolated(overrides);
	for (const role in roles) settings.setModelRole(role, roles[role]!);
	return settings;
}

describe("AgentSession model persistence", () => {
	let tempDir: TempDir;
	let session: AgentSession | undefined;
	// Auth storage and the model registry are immutable across these tests.
	let sharedDir: TempDir;
	let sharedAuthStorage: AuthStorage;
	let sharedModelRegistry: ModelRegistry;

	beforeAll(async () => {
		sharedDir = TempDir.createSync("pi-model-persistence-shared-");
		sharedAuthStorage = await AuthStorage.create(path.join(sharedDir.path(), "auth.db"));
		sharedAuthStorage.keys.setRuntime("anthropic", "test-key");
		// Fork: storoslop is the only selectable provider. Configure it via
		// models.yml (with a key) so getAvailable()/role resolution resolve the
		// persistence scenarios below against the fork's actual provider.
		await Bun.write(
			path.join(sharedDir.path(), "models.yml"),
			JSON.stringify({
				providers: {
					storoslop: {
						baseUrl: "http://slop.storo.cloud/v1",
						apiKey: "TEST_KEY",
						api: "openai-completions",
						models: [
							{
								id: "slop-v3",
								name: "slop-v3",
								reasoning: true,
								thinking: {
									mode: "budget",
									efforts: [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max],
								},
								input: ["text"],
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
								contextWindow: 100000,
								maxTokens: 8000,
							},
							{
								id: "slop-v3-flash",
								name: "slop-v3-flash",
								reasoning: true,
								thinking: {
									mode: "budget",
									efforts: [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max],
								},
								input: ["text"],
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
								contextWindow: 60000,
								maxTokens: 4000,
							},
						],
					},
				},
			}),
		);
		sharedAuthStorage.keys.setRuntime("zai", "test-key");
		sharedModelRegistry = new ModelRegistry(sharedAuthStorage, path.join(sharedDir.path(), "models.yml"));
	});
	afterAll(() => {
		sharedAuthStorage.close();
		sharedDir.removeSync();
	});
	beforeEach(() => {
		tempDir = TempDir.createSync("pi-model-persistence-");
	});
	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		tempDir.removeSync();
	});

	function getSlopModelOrThrow(id: string): Model<Api> {
		const model = sharedModelRegistry.find("storoslop", id);
		if (!model) throw new Error(`Expected storoslop model ${id} to exist`);
		return model;
	}

	function getAnthropicModelOrThrow(id: string): Model<Api> {
		const model = getBundledModel("anthropic", id);
		if (!model) throw new Error(`Expected anthropic model ${id} to exist`);
		return model;
	}

	const modelChanges = (target: AgentSession) =>
		target.sessionManager.getEntries().filter(entry => entry.type === "model_change");

	function countModelChanged(target: AgentSession): { count: number } {
		const counter = { count: 0 };
		target.subscribe(event => {
			if (event.type === "model_changed") counter.count++;
		});
		return counter;
	}

	/** Writes a v3 session file whose entries chain parent → child. */
	async function writeSessionFile(...entries: object[]): Promise<string> {
		const timestamp = "2026-07-11T02:20:08.800Z";
		const lines = [
			{ type: "session", version: 3, id: "target-session", timestamp, cwd: tempDir.path() },
			...entries.map((entry, i) => ({ id: `e${i}`, parentId: i ? `e${i - 1}` : null, timestamp, ...entry })),
		];
		const file = path.join(tempDir.path(), `target-${Bun.nanoseconds()}.jsonl`);
		await Bun.write(file, `${lines.map(line => JSON.stringify(line)).join("\n")}\n`);
		return file;
	}
	async function createSession(options?: {
		initialModel?: Model<Api>;
		selectInitialModel?: (availableModels: Model<Api>[]) => Model<Api>;
		modelRoles?: Record<string, string>;
		persist?: boolean;
	}): Promise<{ modelRegistry: ModelRegistry; settings: Settings; session: AgentSession }> {
		const modelRegistry = sharedModelRegistry;
		const model =
			options?.initialModel ??
			options?.selectInitialModel?.(modelRegistry.getAvailable()) ??
			getSlopModelOrThrow("slop-v3");
		const agent = new Agent({
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
				thinkingLevel: Effort.Medium,
			},
		});

	const writeRoleModelSession = (defaultValue: string, lastValue: string, lastRole = "smol") =>
		writeSessionFile(
			{ type: "model_change", model: defaultValue, role: "default" },
			{ type: "model_change", model: lastValue, role: lastRole },
		);

	function createSession(
		options: {
			initialModel?: Model<Api>;
			modelRoles?: Record<string, string>;
			persist?: boolean;
			modelRegistry?: ModelRegistry;
		} = {},
	) {
		const modelRegistry = options.modelRegistry ?? sharedModelRegistry;
		const settings = settingsWith(options.modelRoles);
		const created = new AgentSession({
			agent: new Agent({
				initialState: {
					model: options.initialModel ?? sonnet45,
					systemPrompt: ["Test"],
					tools: [],
					messages: [],
					thinkingLevel: Effort.Medium,
				},
			}),
			sessionManager: options.persist
				? SessionManager.create(tempDir.path(), path.join(tempDir.path(), "active"))
				: SessionManager.inMemory(),
			settings,
			modelRegistry,
		});
		session = created;
		return { session: created, settings, modelRegistry };
	}

	async function sdkSession(sessionManager: SessionManager, settings = Settings.isolated()): Promise<AgentSession> {
		const result = await createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			authStorage: sharedAuthStorage,
			modelRegistry: sharedModelRegistry,
			sessionManager,
			settings,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
		});
		session = result.session;
		return result.session;
	}
	it("switches the active model without persisting by default", async () => {
		const defaultModel = getSlopModelOrThrow("slop-v3");
		const nextModel = getSlopModelOrThrow("slop-v3-flash");
		const defaultRoleValue = modelValue(defaultModel);

		const created = await createSession({
			initialModel: defaultModel,
			modelRoles: { default: defaultRoleValue },
		});
		let modelChangedCount = 0;
		created.session.subscribe(event => {
			if (event.type === "model_changed") modelChangedCount++;
		});

	const resumeFile = async (file: string, settings?: Settings) =>
		sdkSession(await SessionManager.open(file, path.join(tempDir.path(), "startup")), settings);

	it("switches the active model without persisting unless requested, announcing only real changes", async () => {
		const created = createSession({ modelRoles: { default: S45 } });
		const changed = countModelChanged(created.session);

		await created.session.setModel(nextModel);
		expect(modelChangedCount).toBe(1);
	});

	it("persists the default role when explicitly requested", async () => {
		const defaultModel = getSlopModelOrThrow("slop-v3");
		const nextModel = getSlopModelOrThrow("slop-v3-flash");

		const created = await createSession({
			initialModel: defaultModel,
			modelRoles: { default: modelValue(defaultModel) },
		});

		await created.session.setModel(nextModel, "default", { persist: true });

		expect(created.session.model?.id).toBe(nextModel.id);
		expect(created.settings.getModelRole("default")).toBe(modelValue(nextModel));
	});

	it("switches the active model even when the live context is over the target window", async () => {
		const defaultModel = getSlopModelOrThrow("slop-v3");
		const nextModel = getSlopModelOrThrow("slop-v3-flash");

		const created = await createSession({
			initialModel: defaultModel,
			modelRoles: { default: modelValue(defaultModel) },
		});

		const targetWindow = nextModel.contextWindow ?? 0;
		expect(targetWindow).toBeGreaterThan(0);

		expect(created.session.model?.id).toBe(sonnet46.id);
		expect(created.settings.getModelRole("default")).toBe(S45);
		expect(changed.count).toBe(1);
		expect(await created.session.setModel(sonnet46, "default", { persist: true })).toEqual({ switched: true });
		expect(created.settings.getModelRole("default")).toBe(S46);
	});

	it("cycles role models without rewriting configured roles", async () => {
		const defaultModel = getSlopModelOrThrow("slop-v3");
		const slowModel = getSlopModelOrThrow("slop-v3-flash");
		const defaultRoleValue = modelValue(defaultModel);
		const slowRoleValue = `${modelValue(slowModel)}:high`;

		const created = await createSession({
			initialModel: defaultModel,
			modelRoles: {
				default: defaultRoleValue,
				slow: slowRoleValue,
			},
		});

		const result = await created.session.cycleRoleModels(["default", "slow"]);

		expect(result?.role).toBe("slow");
		expect(result?.model.id).toBe(slowModel.id);
		expect(created.session.model?.id).toBe(slowModel.id);
		expect(created.settings.getModelRole("default")).toBe(defaultRoleValue);
		expect(created.settings.getModelRole("slow")).toBe(slowRoleValue);
	});

	it("cycles role models backward from the current role", async () => {
		const defaultModel = getSlopModelOrThrow("slop-v3");
		const slowModel = getSlopModelOrThrow("slop-v3-flash");
		const defaultRoleValue = modelValue(defaultModel);
		const slowRoleValue = modelValue(slowModel);

		const created = await createSession({
			initialModel: defaultModel,
			modelRoles: {
				default: defaultRoleValue,
				slow: slowRoleValue,
			},
		});

		await created.session.setModel(routed);

		expect(changedModels).toEqual([routed]);
	});

	it("cycles available models without persisting the default role", async () => {
		const available = sharedModelRegistry.getAvailable();
		expect(available.length).toBeGreaterThan(1);
		const created = createSession({ initialModel: available[0] });
		const defaultValue = modelValue(available[0]!);
		created.settings.setModelRole("default", defaultValue);

		const result = await created.session.cycleModel();

		expect(modelValue(result!.model)).not.toBe(defaultValue);
		expect(modelValue(created.session.model!)).toBe(modelValue(result!.model));
		expect(created.settings.getModelRole("default")).toBe(defaultValue);
	});

	it("restores the last active role model when switching sessions", async () => {
		const defaultModel = getSlopModelOrThrow("slop-v3");
		const smolModel = getSlopModelOrThrow("slop-v3-flash");
		const defaultRoleValue = modelValue(defaultModel);
		const smolRoleValue = modelValue(smolModel);

		await created.session.cycleModel();

		expect(created.session.model?.id).toBe(glm.id);
	});

	it("restores the last active role model during startup resume", async () => {
		const defaultModel = getSlopModelOrThrow("slop-v3");
		const smolModel = getSlopModelOrThrow("slop-v3-flash");
		const defaultRoleValue = modelValue(defaultModel);
		const smolRoleValue = modelValue(smolModel);
		const targetSessionFile = await writeRoleModelSession(defaultRoleValue, smolRoleValue);

	it.each([
		["models", { default: S45, smol: `${S46}:high` }, sonnet45, [S46, S45]],
		["routes of the same model", { default: `${GLM}@cerebras`, smol: `${GLM}@sambanova` }, undefined, undefined],
	] as const)(
		"cycles role %s both ways without rewriting the configured roles",
		async (_kind, roles, initial, active) => {
			const created = createSession({ initialModel: initial ?? routedModel("cerebras"), modelRoles: { ...roles } });
			const [smolActive, defaultActive] = active ?? [roles.smol, roles.default];

			expect((await created.session.cycleRoleModels(["default", "smol"]))?.role).toBe("smol");
			expect(routing(created.session.model!)).toBe(smolActive);
			expect((await created.session.cycleRoleModels(["default", "smol"], "backward"))?.role).toBe("default");
			expect(routing(created.session.model!)).toBe(defaultActive);
			expect(created.settings.getModelRole("default")).toBe(roles.default);
			expect(created.settings.getModelRole("smol")).toBe(roles.smol);
			expect(modelChanges(created.session)).toEqual([
				expect.objectContaining({ model: smolActive, role: "smol" }),
				expect.objectContaining({ model: defaultActive, role: "default" }),
			]);
		},
	);

	it.each([
		["test/model-5-1@cerebras", "slow"],
		["test/model-5-1@cerebras", undefined],
		["test/model-5.1@cerebras", "slow"],
	] as const)("cycles from a pin beside literal %s with role %s", async (literalId, recordedRole) => {
		const base = { ...glm, id: "test/model-5-1" };
		const selector = `${modelValue(base)}@cerebras`;
		const routed = parseModelPattern(selector, [base]).model!;
		const literal = { ...base, id: literalId };
		const created = createSession({ initialModel: routed, modelRoles: { slow: selector } });
		using _ = spyOn(created.modelRegistry, "getAvailable").mockReturnValue([base, literal]);
		if (recordedRole) created.session.sessionManager.appendModelChange(selector, recordedRole);
		expect(created.session.sessionManager.getLastModelChangeRole()).toBe(recordedRole);
		const order = ["slow", "default"];
		const cycle = created.session.getRoleModelCycle(order);
		expect(cycle?.models.map(entry => entry.model.id)).toEqual([literal.id, routed.id]);
		expect(routing(cycle!.models[1]!.model)).toBe(selector);

		expect((await created.session.cycleRoleModels(order))?.role).toBe("slow");
		expect(created.session.model?.id).toBe(literal.id);
	});

	it("falls back to the saved default model when switch-session role restore is unavailable", async () => {
		const defaultModel = getSlopModelOrThrow("slop-v3");
		const previousModel = getSlopModelOrThrow("slop-v3-flash");
		const defaultRoleValue = modelValue(defaultModel);
		const targetSessionFile = await writeRoleModelSession(defaultRoleValue, "storoslop/not-loaded-anymore");

		const created = await createSession({
			initialModel: previousModel,
			modelRoles: { default: defaultRoleValue },
			persist: true,
		});
		const refreshed = { ...glm, contextWindow: Math.floor(glm.contextWindow! / 2) };
		using _ = spyOn(created.modelRegistry, "getAvailable").mockReturnValue([refreshed]);
		const order = ["slow", "default"];
		const cycle = created.session.getRoleModelCycle(order);
		expect(cycle?.models.map(entry => [entry.role, routing(entry.model)])).toEqual([
			["slow", GLM],
			["default", selector],
		]);
		expect(cycle?.models[1]?.model.contextWindow).toBe(refreshed.contextWindow);

		expect((await created.session.cycleRoleModels(order))?.role).toBe("slow");
		expect(routing(created.session.model!)).toBe(GLM);
	});

	it("restores the saved default model when switch-session last role is fallback", async () => {
		const defaultModel = getSlopModelOrThrow("slop-v3");
		const fallbackModel = getSlopModelOrThrow("slop-v3-flash");
		const defaultRoleValue = modelValue(defaultModel);
		const targetSessionFile = await writeRoleModelSession(
			defaultRoleValue,
			modelValue(fallbackModel),
			EPHEMERAL_MODEL_CHANGE_ROLE,
		);

		const created = await createSession({
			initialModel: fallbackModel,
			modelRoles: { default: defaultRoleValue },
			persist: true,
		});
		const created = createSession({ initialModel: { ...logical, id: "kimi-k2-thinking" } });
		using _ = spyOn(created.modelRegistry, "getAvailable").mockReturnValue([logical]);

		const cycle = created.session.getRoleModelCycle(["default"]);

	it("falls back to the saved default model when startup role restore is unavailable", async () => {
		const defaultModel = getSlopModelOrThrow("slop-v3");
		const settingsFallbackModel = getSlopModelOrThrow("slop-v3-flash");
		const defaultRoleValue = modelValue(defaultModel);
		const targetSessionFile = await writeRoleModelSession(defaultRoleValue, "storoslop/not-loaded-anymore");
		const settings = Settings.isolated();
		settings.setModelRole("default", modelValue(settingsFallbackModel));

	it("omits the implicit default role when the active provider is no longer available", () => {
		const created = createSession({ modelRoles: { slow: GLM } });
		const available = created.modelRegistry.getAvailable().filter(model => model.provider !== "anthropic");
		using _ = spyOn(created.modelRegistry, "getAvailable").mockReturnValue(available);

		expect(created.session.getRoleModelCycle(["default", "slow"])?.models.map(entry => entry.role)).toEqual(["slow"]);
	});

	it("restores the saved default model when startup last role is fallback", async () => {
		const defaultModel = getSlopModelOrThrow("slop-v3");
		const fallbackModel = getSlopModelOrThrow("slop-v3-flash");
		const defaultRoleValue = modelValue(defaultModel);
		const targetSessionFile = await writeRoleModelSession(
			defaultRoleValue,
			modelValue(fallbackModel),
			EPHEMERAL_MODEL_CHANGE_ROLE,
		);
		const settings = Settings.isolated();
		settings.setModelRole("default", modelValue(fallbackModel));

		const result = await createStartupResumeSession(targetSessionFile, settings);

			expect(routing(session!.model!)).toBe(expected);
		});
	});

	it("restores a temporary model when switching sessions", async () => {
		const defaultModel = getSlopModelOrThrow("slop-v3");
		const temporaryModel = getSlopModelOrThrow("slop-v3-flash");
		const defaultRoleValue = modelValue(defaultModel);
		const targetSessionFile = await writeRoleModelSession(defaultRoleValue, modelValue(temporaryModel), "temporary");

		await expect(created.session.switchSession(targetSessionFile, { model: routeB })).resolves.toBe(true);
		expect(routing(created.session.model!)).toBe(routing(routeB));
		expect(modelChanges(created.session).at(-1)).toMatchObject({ model: routing(routeB) });

		await created.session.newSession();
		await created.session.setModel(routeA);
		await expect(created.session.switchSession(targetSessionFile)).resolves.toBe(true);
		expect(routing(created.session.model!)).toBe(routing(routeB));
	});

	it("restores a temporary model during startup resume", async () => {
		const defaultModel = getSlopModelOrThrow("slop-v3");
		const temporaryModel = getSlopModelOrThrow("slop-v3-flash");
		const defaultRoleValue = modelValue(defaultModel);
		const targetSessionFile = await writeRoleModelSession(defaultRoleValue, modelValue(temporaryModel), "temporary");
		const settings = Settings.isolated();
		settings.setModelRole("default", defaultRoleValue);

		const result = await createStartupResumeSession(targetSessionFile, settings);

		expect(changes).toEqual([selectorB, selectorA]);
		expect(routing(created.session.model!)).toBe(selectorA);
	});

	it("activates auto thinking on startup resume when modelRoles.default carries an explicit :auto suffix", async () => {
		const defaultModel = getSlopModelOrThrow("slop-v3");
		const targetSessionFile = await writeRoleModelSession(
			modelValue(defaultModel),
			modelValue(defaultModel),
			"default",
		);

		expect(resumed.model?.id).toBe(sonnet45.id);
		expect(resumed.configuredThinkingLevel()).toBe(AUTO_THINKING);
	});

	it("keeps DEFAULT-role auto thinking on a fresh session when the model declares defaultLevel (#16370)", async () => {
		// Fork: upstream's case used a bundled non-storoslop model (zai/glm-5.3), which the
		// single-provider runtime registry never admits for chat roles. The bundled
		// storoslop gateway model declares the same `thinking.defaultLevel` contract.
		const model = getSlopModelOrThrow("deepseek-v4.1-flash");
		expect(model.thinking?.defaultLevel).toBe(Effort.High);
		// The /model hub stores DEFAULT-role `auto` as a bare role plus `defaultThinkingLevel: auto`.
		const created = await sdkSession(
			SessionManager.create(tempDir.path(), path.join(tempDir.path(), "fresh-auto")),
			settingsWith({ default: modelValue(model) }, { defaultThinkingLevel: AUTO_THINKING }),
		);

		expect(created.model?.id).toBe(model.id);
		expect(created.configuredThinkingLevel()).toBe(AUTO_THINKING);
		expect(created.thinkingLevel).toBe(resolveProvisionalAutoLevel(model));
		expect(created.thinkingLevel).not.toBe(Effort.Max);
	});

	const userTail = [{ type: "message", message: { role: "user", content: "inspect state", timestamp: Date.now() } }];
	const toolResultTail = [
		...userTail,
		{
			type: "message",
			message: {
				...createAssistantMessage(""),
				model: sonnet45.id,
				content: [{ type: "toolCall", id: "call_read", name: "read", arguments: { path: "state.txt" } }],
				stopReason: "toolUse",
			},
			stopReason: "toolUse",
			timestamp: Date.now(),
		};
		sessionManager.appendMessage({ role: "user", content: "inspect state", timestamp: Date.now() });
		sessionManager.appendMessage(interruptedAssistant);
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "call_read",
			toolName: "read",
			content: [{ type: "text", text: "preserved partial result" }],
			isError: false,
			timestamp: Date.now(),
		});
		sessionManager.appendCustomEntry("session_exit", {
			reason: "exit",
			kind: "process_exit",
			recordedAt: "2026-07-11T02:20:08.800Z",
		});
		await sessionManager.flush();
		const sessionFile = sessionManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected interrupted session file");

		const result = await createStartupResumeSession(sessionFile);
		const messages = result.session.sessionManager.buildSessionContext({ transcript: true }).messages;
		expect(messages.at(-1)).toMatchObject({
			role: "assistant",
			content: [],
			stopReason: "aborted",
			errorMessage: "Previous storoslop process exited before completing the turn.",
		});
		expect(
			messages.some(
				message =>
					message.role === "toolResult" &&
					message.content.some(part => part.type === "text" && part.text === "preserved partial result"),
			),
		).toBe(true);
		expect(messages.filter(message => message.role === "assistant" && message.stopReason === "aborted")).toHaveLength(
			1,
		);
	});

	it("marks a first user-message process-exit tail aborted with the selected model", async () => {
		const defaultModel = getSlopModelOrThrow("slop-v3");
		const settings = Settings.isolated();
		settings.setModelRole("default", modelValue(defaultModel));
		const sessionManager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), "interrupted-user"));
		sessionManager.appendModelChange(modelValue(defaultModel));
		sessionManager.appendMessage({ role: "user", content: "inspect state", timestamp: Date.now() });
		sessionManager.appendCustomEntry("session_exit", {
			reason: "exit",
			kind: "process_exit",
			recordedAt: "2026-07-11T02:20:08.800Z",
		});
		const result = await createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			authStorage: sharedAuthStorage,
			modelRegistry: sharedModelRegistry,
			sessionManager,
			settings,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
		});
		session = result.session;
		expect(result.session.model?.id).toBe(defaultModel.id);
		expect(
			result.session.sessionManager
				.getBranch()
				.find(entry => entry.type === "message" && entry.message.role === "assistant"),
		).toMatchObject({
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: "call_read",
				toolName: "read",
				content: [{ type: "text", text: "preserved partial result" }],
				isError: false,
				timestamp: Date.now(),
			},
		},
	];
	describe.each(["startup resume", "switch session"] as const)("%s after a process exit", restorePath => {
		it.each([
			["a first user message", userTail],
			["a tool result", toolResultTail],
		])("marks the turn ending in %s aborted with the selected model, keeping history", async (_tail, tail) => {
			const file = await writeSessionFile({ type: "model_change", model: S45 }, ...tail, {
				type: "custom",
				customType: "session_exit",
				data: { reason: "exit", kind: "process_exit", recordedAt: "2026-07-11T02:20:08.800Z" },
			});
			if (restorePath === "startup resume") {
				await resumeFile(file, settingsWith({ default: S45 }));
			} else {
				await expect(createSession({ persist: true }).session.switchSession(file)).resolves.toBe(true);
			}

			expect(session!.model?.id).toBe(sonnet45.id);
			const messages = session!.sessionManager.buildSessionContext({ transcript: true }).messages;
			expect(messages.at(-1)).toMatchObject({
				role: "assistant",
				api: sonnet45.api,
				provider: sonnet45.provider,
				model: sonnet45.id,
				content: [],
				stopReason: "aborted",
				errorMessage: "Previous storoslop process exited before completing the turn.",
			});
			expect(
				messages.filter(message => message.role === "assistant" && message.stopReason === "aborted"),
			).toHaveLength(1);
			expect(messages.filter(message => message.role !== "assistant")).toHaveLength(tail.length === 1 ? 1 : 2);
		});
	});

	/** A valid 800x500 RGB PNG of noise deflate cannot shrink: ~1.6 MB of base64, decodable by the send path's image checks. */
	function framePng(seed: number): string {
		const pixels = new Uint32Array((800 * 500 * 3) / 4);
		let state = seed;
		for (let i = 0; i < pixels.length; i++) {
			// xorshift32, so every run encodes the same bytes.
			state ^= state << 13;
			state ^= state >>> 17;
			state ^= state << 5;
			pixels[i] = state;
		}
		return encodeRawPng(new Uint8Array(pixels.buffer), 800, 500, 3).toString("base64");
	}

	/** Appends a 4.8 MB three-frame archive: over the 3 MB default, inside half of Anthropic's 120 MB inline-image budget. */
	function appendFrameArchive(sessionManager: SessionManager, firstKeptEntryId: string): void {
		const frames = [0x40, 0x80, 0xc0].map(seed => ({
			data: framePng(seed),
			mimeType: "image/png",
			cols: 8,
			rows: 8,
			chars: 8,
		}));
		sessionManager.appendCompaction("Archived history.", "archive", firstKeptEntryId, 150_000, {
			preserveData: { [snapcompact.PRESERVE_KEY]: { frames, totalChars: 24, truncatedChars: 0 } },
		});
	}

	function archiveImages(messages: readonly AgentMessage[]): number {
		const summary = messages.find(message => message.role === "compactionSummary");
		if (summary?.role !== "compactionSummary") throw new Error("Expected a restored compaction summary");
		return summary.blocks?.filter(block => block.type === "image").length ?? 0;
	}

	/** Resumes a session whose archive was compacted on the official Anthropic API. */
	function resumeArchivedSession() {
		const sessionManager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), "archived"));
		sessionManager.appendModelChange(S45);
		appendFrameArchive(
			sessionManager,
			sessionManager.appendMessage({ role: "user", content: "continue", timestamp: Date.now() }),
		);
		return sdkSession(sessionManager, settingsWith({ default: S45 }));
	}

	it("restores a snapcompact archive at the resumed model's frame payload budget", async () => {
		expect(archiveImages((await resumeArchivedSession()).messages)).toBe(3);
	});

	/** Switches a session archived on the official Anthropic API to `target`, then returns the archive frames of its next request. */
	async function archiveFramesAfterSwitch(
		target: Model<Api>,
		switchModel: (active: AgentSession, target: Model<Api>) => Promise<unknown>,
	): Promise<ImageContent[]> {
		const active = await resumeArchivedSession();
		const summary = active.messages.find(message => message.role === "compactionSummary");

		await switchModel(active, target);
		let request: Context | undefined;
		active.agent.streamFn = (_model, context) => {
			request = context;
			const stream = new AssistantMessageEventStream();
			const message = createAssistantMessage("done");
			stream.push({ type: "done", reason: "stop", message });
			stream.end(message);
			return stream;
		};
		await active.agent.continue();

		// The agent keeps the archive it was built with; only the request is capped.
		expect(active.messages.find(message => message.role === "compactionSummary")).toBe(summary);
		const requestSummary = request?.messages.find(
			message => message.role === "user" && message.historyRewriteAt !== undefined,
		);
		if (requestSummary?.role !== "user" || !Array.isArray(requestSummary.content)) {
			throw new Error("Expected the archive summary in the request");
		}
		return requestSummary.content.filter((block): block is ImageContent => block.type === "image");
	}

	it.each([
		["setModel", 1, getBundledModel("openrouter", "anthropic/claude-sonnet-4.5")],
		["setModelTemporary", 1, getBundledModel("amazon-bedrock", "us.anthropic.claude-sonnet-4-5-20250929-v1:0")],
		// Between official Anthropic models the byte budget stays, so every frame is kept.
		["setModel", 3, anthropic("claude-sonnet-4-5-20250929")],
	] as const)(
		"after %s from the official Anthropic API the next request carries %d archive frame(s)",
		async (switchPath, count, target) => {
			const frames = await archiveFramesAfterSwitch(target!, (active, model) =>
				switchPath === "setModel"
					? active.setModel(model)
					: active.setModelTemporary(model, undefined, { ephemeral: true }),
			);

			expect(frames).toHaveLength(count);
			// A host without a byte budget gets only the newest frame, within the default budget.
			if (count === 1)
				expect(frames[0]!.data.length).toBeLessThanOrEqual(snapcompact.DEFAULT_FRAME_DATA_BYTES_BUDGET);
		},
	);

	it.each([
		["a proxy to the official Anthropic API", "anthropic-proxy", "anthropic", 3],
		["the official Anthropic API to a proxy", "anthropic", "anthropic-proxy", 1],
	] as const)(
		"switching sessions from %s installs the archive at the resumed model's frame payload budget",
		async (_, fromProvider, toProvider, frames) => {
			const modelsPath = path.join(tempDir.path(), "models.yml");
			await Bun.write(
				modelsPath,
				`providers:
  anthropic-proxy:
    api: anthropic-messages
    baseUrl: https://anthropic-proxy.example.com
    apiKey: test-key
    models:
      - id: claude-sonnet-4-5
        input: [text, image]
        contextWindow: 200000
        maxTokens: 64000
`,
			);
			const modelRegistry = new ModelRegistry(sharedAuthStorage, modelsPath);
			const targetModel = modelRegistry.find(toProvider, "claude-sonnet-4-5")!;
			const target = SessionManager.create(tempDir.path(), path.join(tempDir.path(), "target"));
			target.appendModelChange(modelValue(targetModel));
			const firstKeptEntryId = target.appendMessage({ role: "user", content: "continue", timestamp: Date.now() });
			target.appendMessage({
				...createAssistantMessage("done"),
				api: targetModel.api,
				provider: targetModel.provider,
				model: targetModel.id,
			});
			appendFrameArchive(target, firstKeptEntryId);
			await target.flush();
			const created = createSession({
				initialModel: modelRegistry.find(fromProvider, "claude-sonnet-4-5")!,
				persist: true,
				modelRegistry,
			}).session;

			await expect(created.switchSession(target.getSessionFile()!)).resolves.toBe(true);

			expect(created.model?.provider).toBe(toProvider);
			expect(archiveImages(created.messages)).toBe(frames);
		},
	);

	it("marks an interrupted first turn aborted when switching sessions", async () => {
		const defaultModel = getSlopModelOrThrow("slop-v3");
		const created = await createSession({ initialModel: defaultModel, persist: true });
		const targetFile = path.join(tempDir.path(), "switch-interrupted-user.jsonl");
		const timestamp = "2026-07-11T02:20:08.800Z";
		await Bun.write(
			targetFile,
			`${[
				{ type: "session", version: 3, id: "switch-target", timestamp, cwd: tempDir.path() },
				{
					type: "model_change",
					id: "model",
					parentId: null,
					timestamp,
					model: modelValue(defaultModel),
				},
				{
					type: "message",
					id: "user",
					parentId: "model",
					timestamp,
					message: { role: "user", content: "inspect state", timestamp: Date.parse(timestamp) },
				},
				{
					type: "custom",
					id: "exit",
					parentId: "user",
					timestamp,
					customType: "session_exit",
					data: { reason: "exit", kind: "process_exit", recordedAt: timestamp },
				},
			]
				.map(entry => JSON.stringify(entry))
				.join("\n")}\n`,
		);

		await expect(created.session.switchSession(targetFile)).resolves.toBe(true);

		expect(created.session.sessionManager.buildSessionContext({ transcript: true }).messages.at(-1)).toMatchObject({
			role: "assistant",
			api: defaultModel.api,
			provider: defaultModel.provider,
			model: defaultModel.id,
			stopReason: "aborted",
		});
	});

	it("lists restorable temporary model before the default fallback", () => {
		expect(
			getRestorableSessionModels(
				{
					default: "storoslop/slop-v3",
					temporary: "storoslop/slop-v3-flash",
				},
				"temporary",
			),
		).toEqual(["storoslop/slop-v3-flash", "storoslop/slop-v3"]);
	});

	it("lists only the default model for ephemeral fallback restores", () => {
		expect(
			getRestorableSessionModels(
				{
					default: "storoslop/slop-v3",
					[EPHEMERAL_MODEL_CHANGE_ROLE]: "storoslop/slop-v3-flash",
				},
				EPHEMERAL_MODEL_CHANGE_ROLE,
			),
		).toEqual(["storoslop/slop-v3"]);
	});

	it("lists a named role model before the default fallback", () => {
		expect(
			getRestorableSessionModels(
				{
					default: "storoslop/slop-v3",
					smol: "storoslop/slop-v3-flash",
				},
				"smol",
			),
		).toEqual(["storoslop/slop-v3-flash", "storoslop/slop-v3"]);
	});
});
