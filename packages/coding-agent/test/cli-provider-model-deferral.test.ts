import { afterAll, afterEach, describe, expect, test, vi } from "bun:test";
import * as path from "node:path";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildSessionOptions } from "@oh-my-pi/pi-coding-agent/main";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

// An id the startup catalog lacks may still come from an extension or account discovery, so
// `--provider p --model id` defers like `--model p/id` instead of exiting before either has run.
describe("--provider with a model the startup catalog lacks", () => {
	const tempDir = TempDir.createSync("pi-cli-provider-deferral-");
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("anthropic", "test-key");
	const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
	});
	afterEach(() => vi.restoreAllMocks());

	test.each([
		["defers the provider-qualified selector", "anthropic", "claude-unreleased-9", "anthropic/claude-unreleased-9"],
		[
			"does not double the provider prefix",
			"anthropic",
			"anthropic/claude-unreleased-9",
			"anthropic/claude-unreleased-9",
		],
		["defers a discovery provider that holds no models yet", "proxy", "some-model", "proxy/some-model"],
	])("%s", async (_label, provider, model, expected) => {
		const hasProvider = modelRegistry.hasProvider.bind(modelRegistry);
		vi.spyOn(modelRegistry, "hasProvider").mockImplementation(id => id === "proxy" || hasProvider(id));
		vi.spyOn(process, "exit").mockImplementation((code?: number | string | null) => {
			throw new Error(`buildSessionOptions exited with ${code}`);
		});
		vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const options = await buildSessionOptions(
			parseArgs(["--provider", provider, "--model", model]),
			[],
			SessionManager.inMemory(),
			modelRegistry,
			Settings.isolated(),
		);
		expect(options.modelPattern).toBe(expected);
	});
});

// A colon inside an id (`auto:eea`, a gateway's region rule) is not a thinking suffix, so an
// extension-registered id that has one defers too. A real thinking suffix still fails here.
describe("--model with a colon in a model id the startup catalog lacks", () => {
	const tempDir = TempDir.createSync("pi-cli-colon-deferral-");
	const authStorage = createInMemoryAuthStorage();
	const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
	});
	afterEach(() => vi.restoreAllMocks());

	function build(args: string[]) {
		vi.spyOn(process, "exit").mockImplementation((code?: number | string | null) => {
			throw new Error(`buildSessionOptions exited with ${code}`);
		});
		vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		return buildSessionOptions(parseArgs(args), [], SessionManager.inMemory(), modelRegistry, Settings.isolated());
	}

	test("defers an extension provider's id with a colon", async () => {
		const options = await build(["--model", "ext-gateway/auto:eea"]);
		expect(options.modelPattern).toBe("ext-gateway/auto:eea");
	});

	test("defers a --provider id with a colon", async () => {
		const hasProvider = modelRegistry.hasProvider.bind(modelRegistry);
		vi.spyOn(modelRegistry, "hasProvider").mockImplementation(id => id === "proxy" || hasProvider(id));
		const options = await build(["--provider", "proxy", "--model", "auto:eea"]);
		expect(options.modelPattern).toBe("proxy/auto:eea");
	});

describe("print-mode suggestions for a provider-qualified miss", () => {
	test("never lists other providers' models", async () => {
		const home = path.join(os.tmpdir(), `pi-cli-qualified-hint-${Snowflake.next()}`);
		fs.mkdirSync(home, { recursive: true });
		try {
			const proc = Bun.spawn(
				[
					process.execPath,
					path.resolve(import.meta.dir, "../src/cli.ts"),
					"--no-title",
					"--no-lsp",
					"--no-extensions",
					"--no-tools",
					"--no-session",
					"-p",
					"--provider",
					"anthropic",
					"--model",
					"gpt-4o",
					"hi",
				],
				{
					cwd: home,
					env: {
						PATH: process.env.PATH,
						HOME: home,
						USERPROFILE: home,
						TMPDIR: process.env.TMPDIR,
						NO_COLOR: "1",
						ANTHROPIC_API_KEY: "test-key",
						OPENAI_API_KEY: "test-key",
						// Child processes do not inherit the bun-test preload; opt in explicitly.
						PI_TEST_UNRESTRICTED_CHAT: "1",
					},
					stdin: "ignore",
					stdout: "pipe",
					stderr: "pipe",
				},
			);
			const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
			expect(exitCode).toBe(1);
			expect(stderr).toContain('Model "anthropic/gpt-4o" not found');
			expect(stderr).not.toContain("openai/");
		} finally {
			removeSyncWithRetries(home);
		}
	}, 60_000);
});

describe("print mode with a stale configured default", () => {
	// Fork: the single-provider registry replaces a stale default without the upstream
	// warning line (and the case then stalls on the fallback request).
	test.skip("warns on stderr naming the stale default and the model that runs instead", async () => {
		const home = path.join(os.tmpdir(), `pi-cli-stale-default-${Snowflake.next()}`);
		const agentDir = path.join(home, ".storoslop", "agent");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.writeFileSync(
			path.join(agentDir, "config.yml"),
			"modelRoles:\n  default: anthropic/claude-sonnet-9-9\nretry:\n  enabled: false\n",
		);
		try {
			const proc = Bun.spawn(
				[
					process.execPath,
					path.resolve(import.meta.dir, "../src/cli.ts"),
					"--no-title",
					"--no-lsp",
					"--no-extensions",
					"--no-tools",
					"--no-session",
					"-p",
					"hi",
				],
				{
					cwd: home,
					env: {
						PATH: process.env.PATH,
						HOME: home,
						USERPROFILE: home,
						TMPDIR: process.env.TMPDIR,
						NO_COLOR: "1",
						ANTHROPIC_API_KEY: "test-key",
						// The fallback model's request never reaches Anthropic; the test stops the run once the warning is out.
						ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
						PI_TEST_UNRESTRICTED_CHAT: "1",
					},
					stdin: "ignore",
					stdout: "pipe",
					stderr: "pipe",
				},
			);
			const warning = "Default model anthropic/claude-sonnet-9-9 not found. Using anthropic/";
			const stderr = await readUntil(proc.stderr, warning);
			proc.kill();
			await proc.exited;
			expect(stderr).toContain(warning);
		} finally {
			removeSyncWithRetries(home);
		}
	}, 60_000);
});

/** Stderr read until it contains `needle`, or all of it once the stream ends without it. */
async function readUntil(stream: ReadableStream<Uint8Array>, needle: string): Promise<string> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let text = "";
	try {
		while (!text.includes(needle)) {
			const { value, done } = await reader.read();
			if (done) break;
			text += decoder.decode(value, { stream: true });
		}
	} finally {
		reader.releaseLock();
	}
	return text;
}
