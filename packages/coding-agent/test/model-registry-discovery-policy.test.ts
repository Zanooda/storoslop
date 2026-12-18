import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import {
	enforceChatProviderRestrictionForTest,
	ModelRegistry,
	resetChatProviderRestrictionForTest,
} from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { roleCandidatePool } from "@oh-my-pi/pi-coding-agent/config/model-roles";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";

const DEFAULT_MODEL = "deepseek-v4.1-flash";
const STOROSLOP_URL = "https://storoslop.example.test/v1";
const STENCIL_URL = "https://stencil.example.test";
const TYPESAFE_URL = "https://typesafe.example.test";
const GATEWAY_URL = "https://gateway.example.test";

const EXCLUDED_PROVIDERS: Readonly<Record<string, true>> = Object.freeze({
	"amazon-bedrock": true,
	stencil: true,
});
const ENV_KEYS = [
	"AWS_ACCESS_KEY_ID",
	"AWS_SECRET_ACCESS_KEY",
	"AWS_SESSION_TOKEN",
	"AWS_PROFILE",
	"AWS_REGION",
	"AWS_BEARER_TOKEN_BEDROCK",
	"STENCIL_API_KEY",
	"STENCIL_CLOUD_URL",
	"KIMI_CODE_BASE_URL",
	"TYPESAFE_API_KEY",
	"TYPESAFE_BASE_URL",
	"PI_TEST_UNRESTRICTED_CHAT",
] as const;

beforeAll(enforceChatProviderRestrictionForTest);
afterAll(resetChatProviderRestrictionForTest);

describe("restricted model discovery policy", () => {
	let tempDir: string;
	let modelsPath: string;
	let authStorage: AuthStorage;
	let requests: string[];
	let fetchImpl: FetchImpl;
	let savedEnv: Array<readonly [string, string | undefined]>;

	beforeEach(async () => {
		savedEnv = ENV_KEYS.map(key => [key, Bun.env[key]] as const);
		for (const key of ENV_KEYS) delete Bun.env[key];
		Bun.env.AWS_ACCESS_KEY_ID = "test-ambient-access";
		Bun.env.AWS_SECRET_ACCESS_KEY = "test-ambient-secret";
		Bun.env.AWS_REGION = "us-east-1";
		Bun.env.STENCIL_API_KEY = "test-ambient-stencil";
		Bun.env.STENCIL_CLOUD_URL = STENCIL_URL;
		Bun.env.TYPESAFE_BASE_URL = TYPESAFE_URL;

		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "storoslop-discovery-policy-"));
		modelsPath = path.join(tempDir, "models.json");
		fs.writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					storoslop: {
						api: "openai-completions",
						baseUrl: STOROSLOP_URL,
						apiKey: "storoslop-test-key",
						models: [{ id: DEFAULT_MODEL }],
					},
					openrouter: {
						baseUrl: GATEWAY_URL,
						apiKey: "gateway-test-key",
						transport: "pi-native",
					},
				},
			}),
		);
		authStorage = await AuthStorage.create(":memory:", { copilotBillingProbe: false });
		requests = [];
		fetchImpl = async input => {
			requests.push(input instanceof Request ? input.url : String(input));
			return new Response("Not Found", { status: 404 });
		};
	});

	afterEach(() => {
		vi.restoreAllMocks();
		authStorage.close();
		fs.rmSync(tempDir, { recursive: true, force: true });
		for (const [key, value] of savedEnv) {
			if (value === undefined) delete Bun.env[key];
			else Bun.env[key] = value;
		}
	});

	function createRegistry(settings = Settings.isolated()): ModelRegistry {
		return new ModelRegistry(authStorage, modelsPath, {
			fetch: fetchImpl,
			settings,
			cacheDbPath: path.join(tempDir, "models.db"),
		});
	}

	const runtimeImage = {
		id: "runtime-image",
		name: "Runtime Image",
		api: "openai-images" as const,
		kind: "image" as const,
		input: ["text"] as ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8192,
	};
	const runtimeChat = (id: string) => ({
		id,
		name: id,
		input: ["text"] as ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8192,
	});

	test("cold startup injects only catalog deployment origins", () => {
		Bun.env.STENCIL_CLOUD_URL = `${STENCIL_URL}/gateway/v1/`;
		Bun.env.KIMI_CODE_BASE_URL = "https://kimi.example.test/coding/v1/";
		const registry = createRegistry();

		expect(registry.find("stencil", "deepseek/deepseek-v4.1-flash")?.baseUrl).toBe(`${STENCIL_URL}/gateway/v1`);
		expect(registry.find("stencil", "anthropic/claude-opus-5-5")?.baseUrl).toBe(`${STENCIL_URL}/gateway`);
		expect(registry.find("kimi-code", "k3")?.baseUrl).toBe("https://api.kimi.com/coding/v1");
	});

	test("startup skips excluded chat discovery before credentials and preserves allowed runners", async () => {
		const registry = createRegistry();
		const peek = vi.spyOn(authStorage.keys, "peek");
		authStorage.keys.setRuntime("typesafe", "typesafe-test-key");

		registry.refreshInBackgroundAfterStartup(() => registry.hydrateCredentialScopedModelCaches());
		await registry.awaitInitialBackgroundRefresh();

		expect(requests.filter(url => url.startsWith(STENCIL_URL) || url.includes("amazonaws.com"))).toEqual([]);
		expect(peek.mock.calls.filter(([provider]) => EXCLUDED_PROVIDERS[provider] === true)).toEqual([]);
		expect(requests.some(url => url.startsWith(TYPESAFE_URL))).toBe(true);
		expect(requests).toContain(`${GATEWAY_URL}/v1/pi/models`);
		expect(registry.getAvailable("judge").some(model => model.provider === "typesafe")).toBe(true);

		const chat = registry.getAvailable("chat");
		expect(chat.some(model => model.provider === "storoslop" && model.id === DEFAULT_MODEL)).toBe(true);
		expect(chat.some(model => EXCLUDED_PROVIDERS[model.provider] === true)).toBe(false);
	});

	test("explicit runtime runner discovery survives and disabled runners stay gated", async () => {
		const registry = createRegistry(Settings.isolated({ disabledProviders: ["disabled-runner"] }));
		const enabledDiscover = vi.fn(async () => [{ ...runtimeImage }]);
		const disabledDiscover = vi.fn(async () => [{ ...runtimeImage }]);
		registry.registerProvider(
			"enabled-runner",
			{
				baseUrl: "https://enabled-runner.example.test/v1",
				apiKey: "runtime-test-key",
				api: "openai-images",
				models: [{ ...runtimeImage }],
				fetchDynamicModels: enabledDiscover,
			},
			"ext://discovery-policy",
		);
		registry.registerProvider(
			"disabled-runner",
			{
				baseUrl: "https://disabled-runner.example.test/v1",
				apiKey: "runtime-test-key",
				api: "openai-images",
				models: [{ ...runtimeImage }],
				fetchDynamicModels: disabledDiscover,
			},
			"ext://discovery-policy",
		);

		await registry.refreshRuntimeProviders("online");

		expect(enabledDiscover).toHaveBeenCalledTimes(1);
		expect(disabledDiscover).not.toHaveBeenCalled();
		expect(registry.getAvailable("image").some(model => model.provider === "enabled-runner")).toBe(true);
		expect(registry.getAvailable("image").some(model => model.provider === "disabled-runner")).toBe(false);
	});

	test("disabled providers beat configured chat keys and keyless runner shortcuts", async () => {
		const registry = createRegistry(Settings.isolated({ disabledProviders: ["storoslop", "web"] }));
		const configured = registry.getProviderModels("storoslop").find(model => model.id === DEFAULT_MODEL);
		if (!configured) throw new Error("expected the configured storoslop catalog row");

		expect(registry.getAvailableForProviders(new Set(["storoslop"]))).toEqual([]);
		expect(registry.getAvailable("search").some(model => model.provider === "web")).toBe(false);
		expect(await registry.getApiKey(configured)).toBeUndefined();
	});

	test("runtime chat rows do not inherit configured storoslop or synthetic web provenance", async () => {
		const registry = createRegistry();
		expect(registry.findSelectable("storoslop", DEFAULT_MODEL)?.id).toBe(DEFAULT_MODEL);
		registry.registerProvider("storoslop", {
			baseUrl: STOROSLOP_URL,
			apiKey: "runtime-storoslop-key",
			api: "openai-completions",
			models: [runtimeChat("runtime-storoslop")],
		});
		registry.registerProvider("web", {
			baseUrl: "https://runtime-web.example.test/v1",
			apiKey: "runtime-web-key",
			api: "openai-completions",
			models: [runtimeChat("runtime-web")],
		});

		const storoslopRuntime = registry.find("storoslop", "runtime-storoslop");
		const webRuntime = registry.find("web", "runtime-web");
		if (!storoslopRuntime || !webRuntime) throw new Error("expected runtime rows to remain inspectable");
		expect(registry.findSelectable("storoslop", "runtime-storoslop")).toBeUndefined();
		expect(registry.findSelectable("web", "runtime-web")).toBeUndefined();
		expect(await registry.getApiKey(storoslopRuntime)).toBeUndefined();
		expect(await registry.getApiKey(webRuntime)).toBeUndefined();
		expect(registry.findSelectable("storoslop", DEFAULT_MODEL)?.id).toBe(DEFAULT_MODEL);
		const webRows = registry.getAvailableForProviders(new Set(["web"]), "all");
		expect(webRows.some(model => model.id === "duckduckgo")).toBe(true);
		expect(webRows.some(model => model.id === "runtime-web")).toBe(false);
	});

	test("source-less mixed-case runtime discovery remains explicit and case-insensitive", async () => {
		const registry = createRegistry();
		const discover = vi.fn(async () => [{ ...runtimeImage }]);
		registry.registerProvider("SourceLess-Runner", {
			baseUrl: "https://sourceless-runner.example.test/v1",
			apiKey: "runtime-test-key",
			api: "openai-images",
			models: [{ ...runtimeImage }],
			fetchDynamicModels: discover,
		});

		await registry.refreshRuntimeProviders("online");

		expect(discover).toHaveBeenCalledTimes(1);
		expect(
			registry
				.getAvailableForProviders(new Set(["sourceless-runner"]), "image")
				.some(model => model.id === runtimeImage.id),
		).toBe(true);
	});

	test("mixed-case custom chat remains in all-kind and role pools", () => {
		fs.writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					MyGateway: {
						api: "openai-completions",
						baseUrl: "https://mygateway.example.test/v1",
						apiKey: "gateway-test-key",
						models: [{ id: "chat" }],
					},
				},
			}),
		);
		const registry = createRegistry();
		const settings = Settings.isolated();

		expect(registry.getAvailable("chat").some(model => model.provider === "MyGateway" && model.id === "chat")).toBe(
			true,
		);
		expect(registry.getAvailable("all").some(model => model.provider === "MyGateway" && model.id === "chat")).toBe(
			true,
		);
		expect(
			roleCandidatePool("default", settings, registry).some(
				model => model.provider === "MyGateway" && model.id === "chat",
			),
		).toBe(true);
	});

	test("mixed-case models.yml pi-native opt-in survives a lowercase refresh", async () => {
		const mixedPath = path.join(tempDir, "mixed-models.json");
		fs.writeFileSync(
			mixedPath,
			JSON.stringify({
				providers: {
					OpenRouter: { baseUrl: GATEWAY_URL, apiKey: "gateway-test-key", transport: "pi-native" },
				},
			}),
		);
		const requests: string[] = [];
		const registry = new ModelRegistry(authStorage, mixedPath, {
			fetch: async input => {
				requests.push(input instanceof Request ? input.url : String(input));
				return Response.json({ models: [] });
			},
			settings: Settings.isolated(),
			cacheDbPath: path.join(tempDir, "mixed-models.db"),
		});

		expect(registry.getAvailableForProviders(new Set(["openrouter"])).length).toBeGreaterThan(0);
		await registry.refreshProvider("openrouter", "online");
		expect(requests).toContain(`${GATEWAY_URL}/v1/pi/models`);
	});
});
