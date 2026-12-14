import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	type AuthBrokerStartupRetry,
	openAuthCredentialStore,
	readAuthBrokerSnapshotCache,
	type SnapshotResponse,
	writeAuthBrokerSnapshotCache,
} from "@oh-my-pi/pi-ai/auth-broker";
import { AuthBrokerError } from "@oh-my-pi/pi-ai/error";
import { discoverAuthStorage } from "@oh-my-pi/pi-coding-agent/sdk";
import { removeWithRetries, setInteractiveHost } from "@oh-my-pi/pi-utils";
import { flush } from "./helpers/fake-clock";
import { rejectionOf } from "./helpers/rejection";
import { saveEnv, startTestBroker } from "./helpers/t-coding-agen-41";

const ENV_KEYS = [
	"OMP_AUTH_BROKER_URL",
	"OMP_AUTH_BROKER_TOKEN",
	"OMP_AUTH_BROKER_SNAPSHOT_CACHE",
	"OMP_AUTH_BROKER_SNAPSHOT_TTL_MS",
] as const;
const PROVIDER = "unit-auth-broker-cache";
const TOKEN = "coding-agent-cache-token";

function makeSnapshot(urlTime: number): SnapshotResponse {
	return {
		generation: 11,
		generatedAt: urlTime,
		serverNowMs: urlTime,
		refresher: {
			enabled: false,
			intervalMs: 60_000,
			skewMs: 300_000,
			nextSweepInMs: Number.MAX_SAFE_INTEGER,
		},
		credentials: [
			{
				id: 1,
				provider: PROVIDER,
				credential: { type: "api_key", key: "cached-api-key" },
				identityKey: null,
				rotatesInMs: null,
			},
		],
	};
}

async function waitUntil(predicate: () => Promise<boolean>, timeoutMs = 2_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!(await predicate())) {
		if (Date.now() > deadline) throw new Error("waitUntil timeout");
		await Bun.sleep(10);
	}
}

/** Points discovery at the broker `url`; a `cachePath` enables the encrypted snapshot cache with a 1h TTL. */
function brokerEnv(url: string, cachePath?: string): void {
	process.env.OMP_AUTH_BROKER_URL = url;
	process.env.OMP_AUTH_BROKER_TOKEN = TOKEN;
	if (cachePath) process.env.OMP_AUTH_BROKER_SNAPSHOT_CACHE = cachePath;
	process.env.OMP_AUTH_BROKER_SNAPSHOT_TTL_MS = cachePath ? "3600000" : "0";
}

/** A live broker serving one API key for PROVIDER. */
const startBroker = (dir: string) =>
	startTestBroker(path.join(dir, "broker.db"), TOKEN, store => store.saveApiKey(PROVIDER, "broker-api-key"));

describe("discoverAuthStorage auth-broker snapshot cache", () => {
	let tempDir = "";
	let restoreEnv: () => void;

	beforeEach(async () => {
		restoreEnv = saveEnv(ENV_KEYS);
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "coding-agent-auth-broker-cache-"));
	});

	afterEach(async () => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		restoreEnv();
		await removeWithRetries(tempDir);
	});

	test.each([
		["the broker is down", false],
		["revalidation returns a server error", true],
	])("boots from a fresh encrypted cache when %s", async (_label, serving) => {
		const cachePath = path.join(tempDir, "snapshot.enc");
		using server = Bun.serve({ port: 0, fetch: () => new Response("temporarily unavailable", { status: 503 }) });
		const url = serving ? server.url.toString() : "http://127.0.0.1:1";
		brokerEnv(url, cachePath);
		await writeAuthBrokerSnapshotCache({ path: cachePath, token: TOKEN, url, snapshot: makeSnapshot(Date.now()) });
		const storage = await discoverAuthStorage(tempDir);
		try {
			expect(await storage.keys.get(PROVIDER)).toBe("cached-api-key");
		} finally {
			storage.close();
		}
	});

	test("seeds the encrypted cache after an initial broker fetch", async () => {
		const cachePath = path.join(tempDir, "snapshot.enc");
		await using broker = await startBroker(tempDir);
		brokerEnv(broker.url, cachePath);
		const storage = await discoverAuthStorage(tempDir);
		try {
			expect(await storage.keys.get(PROVIDER)).toBe("broker-api-key");
			const cachedEntry = async () => {
				const cached = await readAuthBrokerSnapshotCache({
					path: cachePath,
					token: TOKEN,
					url: broker.url,
					ttlMs: 3_600_000,
				});
				return cached?.credentials.find(candidate => candidate.provider === PROVIDER);
			};
			await waitUntil(async () => (await cachedEntry()) !== undefined);
			expect((await cachedEntry())?.credential).toEqual({ type: "api_key", key: "broker-api-key" });
		} finally {
			storage.close();
		}
	});

	// A TCP proxy in front of the broker sends a raw reply to the first connection
	// (the startup snapshot request), as during a restart, and pipes later ones through.
	test.each([
		{
			name: "answers 503",
			firstReply: "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 10\r\nConnection: close\r\n\r\nrestarting",
			status: 503,
		},
		{
			name: "drops the connection mid-body",
			firstReply: 'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n{"generation":',
			status: undefined,
		},
	])("retries the initial snapshot when the broker $name, reporting the retry", async ({ firstReply, status }) => {
		await using broker = await startBroker(tempDir);
		const brokerPort = Number(new URL(broker.url).port);
		let connections = 0;
		const proxy = Bun.listen<{ first: boolean; upstream?: Promise<Bun.Socket> }>({
			hostname: "127.0.0.1",
			port: 0,
			socket: {
				open(client) {
					client.data = { first: ++connections === 1 };
					if (client.data.first) return;
					client.data.upstream = Bun.connect({
						hostname: "127.0.0.1",
						port: brokerPort,
						socket: {
							data: (_upstream, chunk) => {
								client.write(chunk);
							},
							close: () => {
								client.end();
							},
						},
					});
				},
				async data(client, chunk) {
					if (client.data.first) client.end(firstReply);
					else (await client.data.upstream)?.write(chunk);
				},
				async close(client) {
					(await client.data.upstream)?.end();
				},
			},
		});
		const proxyUrl = `http://127.0.0.1:${proxy.port}/`;
		brokerEnv(proxyUrl);
		const retries: AuthBrokerStartupRetry[] = [];
		const storage = await discoverAuthStorage(tempDir, { onBrokerRetry: retry => retries.push(retry) });
		try {
			expect(await storage.keys.get(PROVIDER)).toBe("broker-api-key");
			expect(retries).toMatchObject([{ url: proxyUrl, error: { status }, delayMs: 500, budgetMs: 30_000 }]);
		} finally {
			storage.close();
			proxy.stop(true);
		}
	});

	test("fails at once on a rejected token, and on any failure when switching brokers at runtime", async () => {
		let status = 401;
		let requests = 0;
		using server = Bun.serve({
			port: 0,
			fetch: () => {
				requests += 1;
				return new Response("refused", { status });
			},
		});
		brokerEnv(server.url.toString());
		expect(await rejectionOf(discoverAuthStorage(tempDir))).toMatchObject({ status: 401 });
		expect(requests).toBe(1);
		status = 503;
		requests = 0;
		const switched = openAuthCredentialStore({ brokerConfig: { url: server.url.toString(), token: TOKEN } });
		expect(await rejectionOf(switched)).toMatchObject({ status: 503 });
		expect(requests).toBe(1);
	});

	// Timing-sensitive: under the CI bucket's parallel chunks a real fetch can fail
	// before the fake-timer deadline, scheduling a retry the test never expects.
	test.skipIf((Bun.env.OMP_TEST_CONCURRENCY ?? "1") !== "1")(
		"fails startup once the broker stays unreachable for the whole retry budget",
		async () => {
			// The broker accepts connections and never answers.
			const reached = Promise.withResolvers<void>();
			const hang = Promise.withResolvers<Response>();
			const server = Bun.serve({
				port: 0,
				fetch: () => {
					reached.resolve();
					return hang.promise;
				},
			});
			const turn = () => {
				const { promise, resolve } = Promise.withResolvers<void>();
				setImmediate(resolve);
				return promise;
			};
			vi.useFakeTimers();
			try {
				process.env.OMP_AUTH_BROKER_URL = server.url.toString();
				process.env.OMP_AUTH_BROKER_TOKEN = TOKEN;
				process.env.OMP_AUTH_BROKER_SNAPSHOT_TTL_MS = "0";
				let settled = false;
				const retries: AuthBrokerStartupRetry[] = [];
				const discovered = discoverAuthStorage(tempDir, { onBrokerRetry: retry => retries.push(retry) });
				const outcome = rejectionOf(discovered).finally(() => {
					settled = true;
				});
				await reached.promise;
				// Short of 30 s of fake time, startup is still waiting on the broker.
				for (let second = 1; second < 30; second++) {
					vi.advanceTimersByTime(1_000);
					await turn();
				}
				expect(settled).toBe(false);
				// At 30 s the deadline cancels the request in flight.
				vi.advanceTimersByTime(1_000);
				expect(await outcome).toBeInstanceOf(AuthBrokerError);
				// Giving up is not reported as one more retry.
				expect(retries).toEqual([]);
			} finally {
				vi.useRealTimers();
				hang.resolve(new Response(null, { status: 503 }));
				server.stop(true);
			}
		},
	);
});
