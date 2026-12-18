/**
 * The daemon `predict` module with the real `ngram` `TextPredictor`, driven
 * through the module's `open`/`call`/`flush`/`stop` contract in a temp agent dir.
 *
 * The ngram engine ignores `feedback` by design (`crates/predict/src/ngram/mod.rs`:
 * accepted words are learned when the prompt is submitted), so learning is
 * observed through `history.db` ingestion.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { TextPredictor } from "@oh-my-pi/pi-natives";
import type { DaemonModule, ModuleClient, ModuleContext, ModuleUnit } from "../../src/daemon/module";
import { predictModule } from "../../src/daemon/modules/predict";
import { GLOBAL_SCOPE, type UnitSnapshot } from "../../src/daemon/protocol";
import { DaemonStore } from "../../src/daemon/store";
import { type UnitConnection, UnitTable } from "../../src/daemon/units";
import * as foreignHistory from "../../src/predict/foreign-history";
import {
	type TextPredictCallMethod,
	type TextPredictCalls,
	type TextPredictReply,
	textPredictKey,
} from "../../src/predict/protocol";
import * as smollmWeights from "../../src/predict/smollm-weights";

const CLIENT: ModuleClient = { connectionId: "predict-test", pid: process.pid, build: "test" };
// The predict module uses no core services.
const CONTEXT = {} as ModuleContext;

/** Prompts teaching the non-dictionary word `zqorbit` (graduates after a few typed uses). */
const ZQORBIT_PROMPTS = [
	"please check the zqorbit value",
	"now check the zqorbit value again",
	"can you check the zqorbit value once more",
	"check the zqorbit value before the release",
];
const COMPLETE = { method: "ngram", before: "please check the ", prefix: "zq" } as const;

function appendHistory(agentDir: string, prompts: string[]): void {
	const db = new Database(path.join(agentDir, "history.db"));
	try {
		db.run(
			"CREATE TABLE IF NOT EXISTS history (id INTEGER PRIMARY KEY AUTOINCREMENT, prompt TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL DEFAULT 0)",
		);
		const insert = db.query("INSERT INTO history (prompt) VALUES (?)");
		for (const prompt of prompts) insert.run(prompt);
	} finally {
		db.close();
	}
}

function rawCall(unit: ModuleUnit, method: string, params: unknown): Promise<unknown> {
	return predictModule.call!(CONTEXT, method, params, CLIENT, {
		snapshot: { id: "predict-unit" } as UnitSnapshot,
		unit,
	});
}

async function call<M extends TextPredictCallMethod>(
	unit: ModuleUnit,
	method: M,
	params: TextPredictCalls[M]["params"],
): Promise<TextPredictCalls[M]["result"]> {
	const result = (await rawCall(unit, method, params)) as TextPredictReply<TextPredictCalls[M]["result"]>;
	if (!result.ok) throw new Error(result.error);
	return result.value;
}

async function suggestion(unit: ModuleUnit): Promise<string | undefined> {
	return (await call(unit, "complete", COMPLETE))?.suffix;
}

// These regressions exercise real daemon deadlines; fake timers would not prove settlement against the platform clock.
async function settleWithin<T>(promise: Promise<T>, ms: number) {
	return Promise.race([
		promise.then(value => ({ settled: true as const, value })),
		Bun.sleep(ms).then(() => ({ settled: false as const })),
	]);
}

/** Hold native close at the daemon boundary, then exercise the real close during cleanup. */
function holdClose(gate: Promise<void>): void {
	const close = TextPredictor.prototype.close;
	vi.spyOn(TextPredictor.prototype, "close").mockImplementation(async function (this: TextPredictor) {
		await gate;
		await close.call(this);
	});
}

describe("daemon predict module", () => {
	let root: string;
	const open: ModuleUnit[] = [];
	const tables: { table: UnitTable; store: DaemonStore; units: ModuleUnit[] }[] = [];

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-predict-module-"));
		// Empty-state engines would otherwise learn this machine's Claude Code / Codex prompts.
		vi.spyOn(foreignHistory, "readForeignPrompts").mockResolvedValue([]);
	});

	afterEach(async () => {
		for (const unit of open.splice(0)) await unit.stop("test done");
		for (const { table, store, units } of tables.splice(0)) {
			await table.shutdown();
			await Promise.all(units.map(unit => unit.exited));
			store.close();
		}
		vi.restoreAllMocks();
		await fs.rm(root, { recursive: true, force: true });
	});

	/** An agent dir seeded with `prompts` in its history. */
	async function agentDir(name: string, prompts: string[]): Promise<string> {
		const dir = path.join(root, name);
		await fs.mkdir(dir, { recursive: true });
		appendHistory(dir, prompts);
		return dir;
	}

	function moduleParams(agentDir: string) {
		return {
			agentDir,
			historyDbPath: path.join(agentDir, "history.db"),
			modelDir: path.join(agentDir, "models", "smollm"),
			stateDirs: {
				ngram: path.join(agentDir, "predict", "ngram"),
				smollm: path.join(agentDir, "predict", "smollm"),
				apple: path.join(agentDir, "predict", "apple"),
			},
		};
	}

	async function openUnit(agentDir: string): Promise<ModuleUnit> {
		const unit = await predictModule.open(CONTEXT, {
			unitId: `predict-${open.length}`,
			scope: GLOBAL_SCOPE,
			key: textPredictKey(agentDir),
			params: moduleParams(agentDir),
			client: CLIENT,
		});
		open.push(unit);
		return unit;
	}

	async function openTableUnit(agentDir: string) {
		const store = DaemonStore.open(path.join(root, `daemon-${crypto.randomUUID()}.db`));
		const units: ModuleUnit[] = [];
		const module: DaemonModule = {
			...predictModule,
			async open(context, request) {
				const unit = await predictModule.open(context, request);
				units.push(unit);
				return unit;
			},
		};
		const table = new UnitTable({
			store,
			modules: [module],
			resumed: false,
			leaseGraceMs: 0,
			onLivenessChange() {},
		});
		await table.start();
		tables.push({ table, store, units });
		const connection: UnitConnection = {
			client: { ...CLIENT, connectionId: crypto.randomUUID() },
			closed: false,
			send() {},
		};
		const request = {
			kind: predictModule.kind,
			scope: GLOBAL_SCOPE,
			key: textPredictKey(agentDir),
			params: moduleParams(agentDir),
			policy: { idleMs: 50 },
		};
		const opened = await table.open(connection, request);
		return { table, store, units, connection, request, opened };
	}

	it("`sync` learns history rows added after open, ingesting only rows past the cursor", async () => {
		const dir = await agentDir("learn", ["start the build"]);
		const unit = await openUnit(dir);
		// The first call opens the engine, which ingests the existing rows.
		expect(await suggestion(unit)).not.toBe("orbit");
		expect(await call(unit, "sync", {})).toEqual({ ingested: 0 });

		// Re-feeding history would skew counts.
		appendHistory(dir, ZQORBIT_PROMPTS);
		expect(await call(unit, "sync", {})).toEqual({ ingested: ZQORBIT_PROMPTS.length });
		expect(await call(unit, "sync", {})).toEqual({ ingested: 0 });
		expect(await suggestion(unit)).toBe("orbit");
	});

	it("keeps two agent dirs isolated: one dir's history never leaks into the other's suggestions", async () => {
		const taught = await agentDir("taught", ZQORBIT_PROMPTS);
		const fresh = await agentDir("fresh", ["start the build"]);
		expect(textPredictKey(taught)).not.toBe(textPredictKey(fresh));
		expect(await suggestion(await openUnit(taught))).toBe("orbit");
		expect(await suggestion(await openUnit(fresh))).not.toBe("orbit");
	});

	it("returns engine and request failures as `{ ok: false }` instead of rejecting", async () => {
		const unit = await openUnit(await agentDir("errors", []));
		expect(await rawCall(unit, "complete", { method: "ngram", before: COMPLETE.before })).toEqual({
			ok: false,
			error: "predict: prefix must be a string",
		});
		expect(await rawCall(unit, "rewind", {})).toEqual({ ok: false, error: "predict: unknown call rewind" });
	});

	it("keeps serving and learning n-gram completions when a ready SmolLM worker stops, then retries", async () => {
		const dir = await agentDir("smollm-stops", ZQORBIT_PROMPTS);
		const unit = await openUnit(dir);
		// Open the real n-gram engine before simulating a SmolLM worker that
		// loads successfully but stops on its first prediction.
		expect(await suggestion(unit)).toBe("orbit");
		vi.spyOn(smollmWeights, "smolLmWeightsReady").mockResolvedValue(true);
		const now = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(now);
		let stopsOnComplete = true;
		vi.spyOn(TextPredictor.prototype, "ready").mockImplementation(async function (this: TextPredictor) {
			const willStop = stopsOnComplete;
			stopsOnComplete = false;
			let stopped = false;
			const stoppedError = new Error("text prediction engine stopped");
			this.complete = async () => {
				if (!willStop) return { suffix: "uibble", confidence: 1 };
				stopped = true;
				throw stoppedError;
			};
			this.observe = this.persist = async () => {
				if (stopped) throw stoppedError;
			};
		});

		const query: TextPredictCalls["complete"]["params"] = { ...COMPLETE, method: "smollm" };
		expect((await call(unit, "complete", query))?.suffix).toBe("orbit");
		appendHistory(dir, ["check the zqorbit calculation twice"]);
		expect(await call(unit, "sync", {})).toEqual({ ingested: 1 });
		expect((await call(unit, "complete", query))?.suffix).toBe("orbit");

		clock.mockReturnValue(now + 60_000);
		expect((await call(unit, "complete", query))?.suffix).toBe("uibble");
	});

	it("`stop` frees its native engines instead of leaving them to GC", async () => {
		const unit = await openUnit(await agentDir("frees", ZQORBIT_PROMPTS));
		const predictors: TextPredictor[] = [];
		const ready = TextPredictor.prototype.ready;
		vi.spyOn(TextPredictor.prototype, "ready").mockImplementation(function (this: TextPredictor) {
			predictors.push(this);
			return ready.call(this);
		});
		expect(await suggestion(unit)).toBe("orbit");
		expect(predictors).toHaveLength(1);

		await unit.stop("ps stop");
		await expect(predictors[0].complete(COMPLETE.before, COMPLETE.prefix)).rejects.toThrow(
			"text prediction engine stopped",
		);
	});

	it("bounds an explicit daemon stop when native close never settles", async () => {
		const harness = await openTableUnit(await agentDir("stop-deadline", ZQORBIT_PROMPTS));
		const closeGate = Promise.withResolvers<void>();
		let action: Promise<unknown> = Promise.resolve();
		try {
			expect(await suggestion(harness.units[0])).toBe("orbit");
			holdClose(closeGate.promise);
			const startedAt = Date.now();
			action = harness.table.stop({ op: "stop", unit: harness.opened.unit.id, timeoutMs: 50 });
			const result = await settleWithin(action, 500);
			expect(Date.now() - startedAt).toBeLessThan(500);
			expect(result).toMatchObject({
				settled: true,
				value: { unit: { state: "exited", exitReason: "stopped" } },
			});
		} finally {
			closeGate.resolve();
			await action;
		}
	});

	it("bounds an idle flush-stop when native close never settles", async () => {
		const harness = await openTableUnit(await agentDir("idle-deadline", ZQORBIT_PROMPTS));
		const closeGate = Promise.withResolvers<void>();
		let action: Promise<unknown> = Promise.resolve();
		try {
			expect(await suggestion(harness.units[0])).toBe("orbit");
			holdClose(closeGate.promise);
			action = harness.table.wait({
				op: "wait",
				unit: harness.opened.unit.id,
				for: "exit",
				timeoutMs: 2_400,
			});
			harness.table.release(harness.connection, harness.opened.lease!);
			const result = await settleWithin(action, 2_600);
			expect(result).toMatchObject({
				settled: true,
				value: { matched: true, unit: { state: "exited", exitReason: "idle" } },
			});
		} finally {
			closeGate.resolve();
			await action;
		}
	});

	it("bounds replacement when the old native close never settles", async () => {
		const harness = await openTableUnit(await agentDir("replacement-deadline", ZQORBIT_PROMPTS));
		const closeGate = Promise.withResolvers<void>();
		let action: Promise<unknown> = Promise.resolve();
		try {
			expect(await suggestion(harness.units[0])).toBe("orbit");
			holdClose(closeGate.promise);
			const waited = harness.table.wait({
				op: "wait",
				unit: harness.opened.unit.id,
				for: "exit",
				timeoutMs: 2_400,
			});
			action = (async () => {
				const opened = await harness.table.open(harness.connection, { ...harness.request, replace: true });
				return { opened, exited: await waited };
			})();
			const result = await settleWithin(action, 2_600);
			expect(result).toMatchObject({
				settled: true,
				value: {
					opened: { created: true },
					exited: { matched: true, unit: { state: "exited", exitReason: "replaced" } },
				},
			});
		} finally {
			closeGate.resolve();
			await action;
		}
	});

	it("bounds daemon shutdown when native close never settles", async () => {
		const harness = await openTableUnit(await agentDir("shutdown-deadline", ZQORBIT_PROMPTS));
		const closeGate = Promise.withResolvers<void>();
		let action: Promise<unknown> = Promise.resolve();
		try {
			expect(await suggestion(harness.units[0])).toBe("orbit");
			holdClose(closeGate.promise);
			const waited = harness.table.wait({
				op: "wait",
				unit: harness.opened.unit.id,
				for: "exit",
				timeoutMs: 2_400,
			});
			action = (async () => {
				await harness.table.shutdown();
				return waited;
			})();
			const result = await settleWithin(action, 2_600);
			expect(result).toMatchObject({
				settled: true,
				value: { matched: true, unit: { state: "exited", exitReason: "daemon exited" } },
			});
		} finally {
			closeGate.resolve();
			await action;
		}
	});

	it.each(["flush", "stop"] as const)(
		"`%s` persists learned state: a reopened unit completes the same without re-ingesting",
		async how => {
			const dir = await agentDir(`persist-${how}`, ZQORBIT_PROMPTS);
			const first = await openUnit(dir);
			const before = await call(first, "complete", COMPLETE);
			expect(before?.suffix).toBe("orbit");
			if (how === "flush") await first.flush!();
			else {
				await first.stop("idle");
				open.splice(open.indexOf(first), 1);
			}
			// Without history the only source of `zqorbit` is the persisted state.
			await fs.rm(path.join(dir, "history.db"));

			const reopened = await openUnit(dir);
			expect(await call(reopened, "complete", COMPLETE)).toEqual(before);
			expect(await call(reopened, "sync", {})).toEqual({ ingested: 0 });
		},
	);
});
