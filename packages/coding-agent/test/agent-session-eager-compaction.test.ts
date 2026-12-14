import { afterEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import * as codexResponses from "@oh-my-pi/pi-ai/providers/openai-codex-state";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { TodoTool, USER_TODO_EDIT_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/tools";
import { cfgTodoEnabled } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import {
	createTestSession,
	disposeTestSessions,
	harnessDir,
	sonnet,
	type TestSession,
} from "./helpers/t-agent-session-7";

// Re-injecting eager preludes after compaction: the first-message preludes are the
// oldest messages, so compaction summarizes them away and the agent silently loses
// the delegate-via-tasks / phased-todo guidance. The post-compaction auto-continuation
// turn must carry the gated reminders again (reminder-only — never a forced tool_choice).

const TASK_DELEGATION_MARKER = "Task delegation enabled";

type Continuation = { texts: string[]; options?: SimpleStreamOptions };

afterEach(async () => {
	await disposeTestSessions();
	vi.restoreAllMocks();
});

function mockTool(name: string): AgentTool {
	return {
		name,
		label: name,
		description: `Mock ${name} tool`,
		parameters: type({}),
		execute: async () => ({ content: [{ type: "text" as const, text: "ok" }] }),
	};
}

function createHarness(overrides: Record<string, unknown> = {}, opts: { sub?: boolean; model?: Model } = {}) {
	const continuation = Promise.withResolvers<Continuation>();
	const settings = Settings.isolated({
		"compaction.enabled": true,
		// Assert the blocking threshold pass itself; keep the speculation grace band from deferring it.
		"compaction.asyncEnabled": false,
		"compaction.autoContinue": true,
		"compaction.methodOrder": ["soft"],
		"task.eager": "always",
		"todo.enabled": false,
		"todo.eager": "default",
		"todo.reminders": false,
		...overrides,
	});
	const tools = [mockTool("task"), mockTool("bash")];
	if (cfgTodoEnabled.get(settings)) {
		const todo = new TodoTool({
			cwd: harnessDir().path(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings,
		});
		tools.unshift(todo as unknown as AgentTool);
	}
	let calls = 0;
	const harness: TestSession = createTestSession({
		// Pin the window and output reservation: the high-usage turn trips the context-full
		// strategy at a 200k/64k threshold; catalog regeneration must not shift the headroom math.
		model: { ...(opts.model ?? sonnet()), contextWindow: 200_000, maxTokens: 64_000 },
		tools,
		settings,
		mock: {
			handler: (context, options) => {
				if (calls++ > 0)
					continuation.resolve({
						texts: context.messages.map(message => JSON.stringify(message.content)),
						options,
					});
				return { content: ["done"] };
			},
		},
		agent: { convertToLlm, getToolChoice: () => harness.session.nextToolChoiceDirective() },
		config: {
			toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
			agentId: opts.sub ? "SubAgent" : undefined,
			agentKind: opts.sub ? "sub" : undefined,
		},
	});
	return { ...harness, continuation: continuation.promise };
}

/** Prompt under an active goal, then emit a high-usage turn to drive threshold auto-compaction. */
async function runToContinuation(
	{ session, continuation }: { session: AgentSession; continuation: Promise<Continuation> },
	firstKeptEntryId?: () => string,
): Promise<Continuation> {
	await session.prompt("refactor the parser across modules");
	session.setGoalModeState({
		enabled: true,
		mode: "active",
		goal: {
			id: "eager-prelude-compaction",
			objective: "finish the parser refactor",
			status: "active",
			tokensUsed: 0,
			timeUsedSeconds: 0,
			createdAt: Date.now(),
			updatedAt: Date.now(),
		},
	});
	const keptId = firstKeptEntryId?.();
	// Short-circuit the LLM summary so compaction completes without a network call.
	vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
		summary: "compacted",
		shortSummary: undefined,
		firstKeptEntryId: keptId ?? preparation.firstKeptEntryId,
		tokensBefore: preparation.tokensBefore,
		details: {},
	}));
	const message = {
		...createAssistantMessage("Done."),
		usage: { ...createAssistantMessage("").usage, input: 190_000, output: 1_000, totalTokens: 191_000 },
	};
	session.agent.emitExternalEvent({ type: "message_end", message });
	session.agent.emitExternalEvent({ type: "agent_end", messages: [message] });
	return continuation;
}

describe.skip("AgentSession eager prelude re-injection after compaction", () => {
	let tempDir: TempDir;
	let sharedDir: TempDir;
	let sharedAuthStorage: AuthStorage;
	let sharedModelRegistry: ModelRegistry;
	const cleanups: Array<() => Promise<void>> = [];

	beforeAll(async () => {
		sharedDir = TempDir.createSync("@pi-agent-session-eager-compaction-shared-");
		sharedAuthStorage = await AuthStorage.create(path.join(sharedDir.path(), "auth.db"));
		sharedAuthStorage.keys.setRuntime("anthropic", "test-key");
		sharedAuthStorage.keys.setRuntime("openai-codex", "test-key");
		sharedModelRegistry = new ModelRegistry(sharedAuthStorage, path.join(sharedDir.path(), "models.yml"));
	});

	afterAll(() => {
		sharedAuthStorage.close();
		sharedDir.removeSync();
	});

	beforeEach(() => {
		tempDir = TempDir.createSync("@pi-agent-session-eager-compaction-");
		cleanups.length = 0;
	});

	afterEach(async () => {
		for (const cleanup of cleanups) await cleanup();
		cleanups.length = 0;
		tempDir.removeSync();
		vi.restoreAllMocks();
	});

	async function createHarness(
		settingsOverride: Record<string, unknown> = {},
		opts: { agentId?: string; agentKind?: "main" | "sub"; model?: Model } = {},
	): Promise<Harness> {
		const observedCalls: ObservedPromptCall[] = [];
		const waiters: Array<{
			predicate: (call: ObservedPromptCall) => boolean;
			resolve: (call: ObservedPromptCall) => void;
		}> = [];
		const defaultModel = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!defaultModel) throw new Error("Expected claude-sonnet-4-5 model to exist");
		const selectedModel = opts.model ?? defaultModel;
		// Pin the window and output reservation: usage figures below trip the
		// context-full strategy at a 200k/64k threshold; catalog regeneration must
		// not shift the headroom math.
		const model = { ...selectedModel, contextWindow: 200_000, maxTokens: 64_000 };

		const modelRegistry = sharedModelRegistry;
		const settings = Settings.isolated({
			"compaction.enabled": true,
			// These suites assert the blocking threshold pass itself; keep the
			// speculation grace band from deferring it.
			"compaction.asyncEnabled": false,
			"compaction.autoContinue": true,
			"compaction.methodOrder": ["soft"],
			"task.eager": "always",
			"todo.enabled": false,
			"todo.eager": "default",
			"todo.reminders": false,
			...settingsOverride,
		});
		const sessionManager = SessionManager.inMemory(tempDir.path());

		const mockTaskTool: AgentTool = {
			name: "task",
			label: "Task",
			description: "Mock task tool",
			parameters: type({}),
			execute: async () => ({ content: [{ type: "text" as const, text: "ok" }] }),
		};
		const mockBashTool: AgentTool = {
			name: "bash",
			label: "Bash",
			description: "Mock bash tool",
			parameters: type({}),
			execute: async () => ({ content: [{ type: "text" as const, text: "ok" }] }),
		};
		const todoEnabled = cfgTodoEnabled.get(settings) === true;
		const toolSession: ToolSession = {
			cwd: tempDir.path(),
			hasUI: false,
			getSessionFile: () => sessionManager.getSessionFile() ?? null,
			getSessionSpawns: () => "*",
			settings,
		};
		const todoTool = todoEnabled ? new TodoTool(toolSession) : undefined;
		const tools: AgentTool[] = todoTool
			? [todoTool as unknown as AgentTool, mockTaskTool, mockBashTool]
			: [mockTaskTool, mockBashTool];

		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools, messages: [] },
			convertToLlm,
			getToolChoice: () => session?.nextToolChoiceDirective(),
			streamFn: (_model, context, options) => {
				const call: ObservedPromptCall = {
					callIndex: observedCalls.length,
					toolChoice: getToolChoiceName(options?.toolChoice),
					messageTexts: context.messages.map(message => getMessageText(message)),
				};
				observedCalls.push(call);
				for (let i = waiters.length - 1; i >= 0; i--) {
					const waiter = waiters[i];
					if (waiter?.predicate(call)) {
						waiter.resolve(call);
						waiters.splice(i, 1);
					}
				}
				const response = createAssistantResponse("done");
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					stream.push({ type: "start", partial: response });
					stream.push({ type: "done", reason: "stop", message: response });
				});
				return stream;
			},
		});

		const toolRegistry = new Map<string, AgentTool>([
			[mockTaskTool.name, mockTaskTool],
			[mockBashTool.name, mockBashTool],
		]);
		if (todoTool) toolRegistry.set(todoTool.name, todoTool as unknown as AgentTool);

		const session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
			toolRegistry,
			agentId: opts.agentId,
			agentKind: opts.agentKind,
		});

		const waitForCall: WaitForCall = predicate => {
			const existing = observedCalls.find(predicate);
			if (existing) return Promise.resolve(existing);
			const { promise, resolve } = Promise.withResolvers<ObservedPromptCall>();
			waiters.push({ predicate, resolve });
			return promise;
		};

		cleanups.push(() => session.dispose());
		return { session, observedCalls, sessionManager, waitForCall };
	}

	function activateOngoingGoal(session: AgentSession): void {
		const now = Date.now();
		session.setGoalModeState({
			enabled: true,
			mode: "active",
			goal: {
				id: "eager-prelude-compaction",
				objective: "finish the parser refactor",
				status: "active",
				tokensUsed: 0,
				timeUsedSeconds: 0,
				createdAt: now,
				updatedAt: now,
			},
		});
	}

	/** Run the first prompt, drive a compaction, and resolve with the auto-continuation provider call. */
	async function runToContinuation(session: AgentSession, waitForCall: WaitForCall): Promise<ObservedPromptCall> {
		activateOngoingGoal(session);
		await session.prompt("refactor the parser across modules");
		emitHighUsageTurn(session);
		return waitForCall(call => call.callIndex > 0);
	}

	it("re-injects the eager task reminder on the auto-continuation turn (task.eager always)", async () => {
		const continuation = await runToContinuation(createHarness());

		expect(continuation.texts.find(text => text.includes(TASK_DELEGATION_MARKER))).toContain("`task`");
		// Reminder-only: the post-compaction nudge never forces a tool on the resumed turn.
		expect(continuation.options?.toolChoice).toBeUndefined();
	});

	it.each([
		["task.eager is default", () => createHarness({ "task.eager": "default" })],
		["task.eager is preferred", () => createHarness({ "task.eager": "preferred" })],
		["subagent sessions", () => createHarness({}, { sub: true })],
		[
			"plan mode",
			() => {
				const harness = createHarness();
				harness.session.setPlanModeState({ enabled: true, planFilePath: harnessDir().join("plan.md") });
				return harness;
			},
		],
	])("does not re-inject the eager task reminder for %s", async (_, build) => {
		const continuation = await runToContinuation(build());

		expect(continuation.texts.some(text => text.includes(TASK_DELEGATION_MARKER))).toBe(false);
	});

	// `always` keeps the strong forced wording in the reminder text, but post-compaction
	// never attaches the forced todo tool_choice.
	it.each([
		["preferred", "Consider calling"],
		["always", "You MUST call"],
	])("re-injects the eager todo reminder reminder-only (todo.eager %s)", async (eager, wording) => {
		const harness = createHarness({ "task.eager": "default", "todo.enabled": true, "todo.eager": eager });
		const continuation = await runToContinuation(harness);

		expect(continuation.texts.some(text => text.includes(wording))).toBe(true);
		expect(continuation.options?.toolChoice).toBeUndefined();
	});

	it("does not re-inject the eager todo reminder when todos survived compaction", async () => {
		const harness = createHarness({ "task.eager": "default", "todo.enabled": true, "todo.eager": "preferred" });
		// A surviving todo entry; pin firstKeptEntryId so compaction preserves it in the branch.
		const continuation = await runToContinuation(harness, () =>
			harness.sessionManager.appendCustomEntry(USER_TODO_EDIT_CUSTOM_TYPE, {
				phases: [{ name: "Work", tasks: [{ content: "do the thing", status: "pending" }] }],
			}),
		);

		expect(harness.session.getTodoPhases().length).toBeGreaterThan(0);
		expect(continuation.texts.some(text => text.includes("Consider calling") || text.includes("You MUST call"))).toBe(
			false,
		);
	});

	it("resets Codex provider history after successful auto-compaction", async () => {
		const resetSpy = vi.spyOn(codexResponses, "resetOpenAICodexHistoryAfterCompaction");
		const harness = createHarness({}, { model: getBundledModel("openai-codex", "gpt-5.6-terra") });
		const { session } = harness;

		await runToContinuation(harness);

		expect(resetSpy).toHaveBeenCalledTimes(1);
		expect(resetSpy.mock.calls[0]?.[0]).toMatchObject({
			providerSessionState: session.providerSessionState,
			sessionId: session.sessionId,
			compaction: { trigger: "auto", reason: "context_limit", phase: "pre_turn" },
		});
	});
});
