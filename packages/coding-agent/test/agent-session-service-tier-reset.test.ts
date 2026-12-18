import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { ServiceTier } from "@oh-my-pi/pi-ai";
import { RESET_PROVIDERS } from "@oh-my-pi/pi-ai/auth/resets";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

interface SessionModelOptions {
	provider?: string;
	providerType?: string;
	serviceTiers?: ServiceTier[];
}

describe("AgentSession catalog-driven service tiers and resets", () => {
	const cleanups: Array<() => void | Promise<void>> = [];

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0)) await cleanup();
	});

	function createSession(options: SessionModelOptions = {}) {
		const tempDir = TempDir.createSync("agent-session-service-tier-reset-");
		const authStorage = createInMemoryAuthStorage();
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
		const model = buildModel({
			id: "openai/gpt-6.2-sol",
			name: "test-model",
			api: "openai-responses",
			provider: options.provider ?? "openai",
			providerType: options.providerType,
			baseUrl: "https://example.invalid",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 8192,
			maxTokens: 2048,
			serviceTiers: options.serviceTiers,
		});
		const session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["test"], tools: [] } }),
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings: Settings.isolated(),
			modelRegistry,
		});
		cleanups.push(async () => {
			try {
				await session.dispose();
			} finally {
				authStorage.close();
				tempDir.removeSync();
			}
		});
		return { session, modelRegistry };
	}

	it("derives flex eligibility from catalog policy instead of provider id", () => {
		const restricted = createSession({ provider: "openai", providerType: "stencil" }).session;
		const allowed = createSession({ provider: "stencil", providerType: "openai" }).session;

		expect(restricted.isSlowModeSupported()).toBe(false);
		expect(allowed.isSlowModeSupported()).toBe(true);
	});

	it("refreshes every advertised tier change for catalog-policy models", async () => {
		const { session, modelRegistry } = createSession({
			provider: "openai",
			providerType: "stencil",
			serviceTiers: ["priority", "ultrafast", "scale"],
		});
		vi.spyOn(modelRegistry, "find").mockReturnValue({
			...session.model!,
			serviceTiers: ["priority", "ultrafast"],
		});
		const events: string[] = [];
		session.subscribe(event => events.push(event.type));
		session.setScopedModelsRefresher(async () => {});

		await session.refreshScopedModels();

		expect(events).toContain("model_changed");
		expect(session.model?.serviceTiers).toEqual(["priority", "ultrafast"]);
	});

	it("does not refresh advertised tiers solely because the provider id matches", async () => {
		const { session, modelRegistry } = createSession({
			provider: "stencil",
			providerType: "openai",
			serviceTiers: ["priority", "ultrafast"],
		});
		const find = vi.spyOn(modelRegistry, "find").mockReturnValue({
			...session.model!,
			serviceTiers: ["priority"],
		});
		const events: string[] = [];
		session.subscribe(event => events.push(event.type));
		session.setScopedModelsRefresher(async () => {});

		await session.refreshScopedModels();

		expect(find).not.toHaveBeenCalled();
		expect(events).not.toContain("model_changed");
		expect(session.model?.serviceTiers).toEqual(["priority", "ultrafast"]);
	});

	it("aggregates reset providers from the shared registry", async () => {
		const { session, modelRegistry } = createSession();
		const list = vi.spyOn(modelRegistry.authStorage.resets, "list").mockResolvedValue([]);
		const provider = "service-tier-reset-test";
		RESET_PROVIDERS[provider] = true;
		try {
			await session.listResetCredits();
			expect(list.mock.calls.map(([options]) => options?.provider)).toEqual(Object.keys(RESET_PROVIDERS));
		} finally {
			delete RESET_PROVIDERS[provider];
		}
	});
});
