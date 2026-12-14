import { expect, test } from "bun:test";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { LeanSessionKit } from "./helpers/sdk-lean-session";
import { restoreEnvValue } from "./helpers/settings-test-state";

describe("env-redirected implicit provider discovery warning", () => {
	let tempDir: string;
	let authStorage: AuthStorage | undefined;
	const savedEnv: Record<string, string | undefined> = {};

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-env-endpoint-warning-"));
		for (const key of ["OLLAMA_BASE_URL", "OLLAMA_HOST"] as const) {
			savedEnv[key] = Bun.env[key];
			delete Bun.env[key];
		}
	});

	afterEach(() => {
		authStorage?.close();
		authStorage = undefined;
		for (const [key, value] of Object.entries(savedEnv)) {
			if (value === undefined) delete Bun.env[key];
			else Bun.env[key] = value;
		}
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	// Fork: implicit local-engine discovery is disabled by the single-provider
	// registry, so this upstream case cannot run (skipped, not deleted).
	test.skip("surfaces the failure in session.configWarnings after background discovery", async () => {
		Bun.env.OLLAMA_BASE_URL = "http://ollama.typo:11434";
		authStorage = await AuthStorage.create(path.join(tempDir, "auth.db"));
		authStorage.keys.setRuntime("openai", "test-openai-key");
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"), {
			fetch: async () => {
				throw new Error("EHOSTUNREACH: connect failed");
			},
		});
		const session = await kit.start();
		const changed = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "config_warnings_changed") changed.resolve();
		});
		kit.modelRegistry.refreshInBackground();
		await changed.promise;

		const warning = session.configWarnings.find(entry => entry.includes("OLLAMA_BASE_URL"));
		expect(warning).toContain(url);
		expect(warning).toContain("EHOSTUNREACH");
	} finally {
		restoreEnvValue("OLLAMA_BASE_URL", oldUrl);
		restoreEnvValue("OLLAMA_HOST", oldHost);
	}
});
