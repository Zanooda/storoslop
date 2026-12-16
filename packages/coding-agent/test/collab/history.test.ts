/**
 * Contract: hello `entryLimit` slices the welcome snapshot to the newest N
 * filtered entries while `totalEntryCount` reports the full wire transcript;
 * omitting it keeps the full snapshot. `history` pages walk backwards from a
 * known entry id with byte-bounded `history-chunk` frames and resync when the
 * cursor no longer exists.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { COLLAB_HOST_FEATURES, type CollabFrame } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import {
	hostContext,
	joinRawGuest,
	type RawGuest,
	runDeferred,
	sessionHeader,
	startHost,
} from "../helpers/tcodingagen21";
import { installInMemoryRelay, uninstallInMemoryRelay } from "./helpers/in-memory-relay";

const ids = Array.from({ length: 10 }, (_, i) => `e${i}`);
const snapshot = {
	header: sessionHeader("sess-history"),
	entries: ids.map((id): SessionEntry => ({
		type: "message",
		id,
		parentId: null,
		timestamp: "2026-06-20T00:00:00Z",
		message: { role: "user", content: "hello", timestamp: 0 },
	})),
};
let link: string;
const cleanups: (() => Promise<unknown> | unknown)[] = [];

beforeAll(async () => {
	installInMemoryRelay();
	link = (await startHost(hostContext({}, snapshot))).link;
});

afterAll(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	try {
		await runDeferred();
	} finally {
		uninstallInMemoryRelay();
	}
});

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function joinAndCollect(opts: Parameters<typeof joinRawGuest>[1] = {}): Promise<{
	guest: RawGuest;
	frames: CollabFrame[];
}> {
	const frames: CollabFrame[] = [];
	const done = Promise.withResolvers<void>();
	const guest = await joinRawGuest(link, {
		...opts,
		onFrame: frame => {
			frames.push(frame);
			opts.onFrame?.(frame);
			if (frame.t === "snapshot-chunk" && frame.final) done.resolve();
		},
	});
	cleanups.push(() => guest.close());
	await done.promise;
	await guest.expect("welcome");
	return { guest, frames };
}

function welcomeOf(frames: CollabFrame[]) {
	const welcome = frames.find(frame => frame.t === "welcome");
	if (welcome?.t !== "welcome") throw new Error("expected welcome frame");
	return welcome;
}

function snapshotIds(frames: CollabFrame[]): string[] {
	return frames.filter(frame => frame.t === "snapshot-chunk").flatMap(frame => frame.entries.map(entry => entry.id));
}

describe("collab history extension", () => {
	it("hello entryLimit delivers only the newest N entries and reports the total", async () => {
		const { frames } = await joinAndCollect({ entryLimit: 3 });
		const welcome = welcomeOf(frames);
		expect(welcome.features).toContain("history");
		expect(COLLAB_HOST_FEATURES).toContain("history");
		expect(welcome.entryCount).toBe(3);
		expect(welcome.totalEntryCount).toBe(ids.length);
		expect(snapshotIds(frames)).toEqual(ids.slice(-3));
		const chunks = frames.filter(frame => frame.t === "snapshot-chunk");
		expect(chunks.map(chunk => chunk.final)).toEqual([...Array(chunks.length - 1).fill(false), true]);
	});

	it("hello without entryLimit keeps the full snapshot", async () => {
		const { frames } = await joinAndCollect();
		const welcome = welcomeOf(frames);
		expect(welcome.entryCount).toBe(ids.length);
		expect(welcome.totalEntryCount).toBe(ids.length);
		expect(snapshotIds(frames)).toEqual(ids);
	});

	it("history pages walk backwards with correct order, hasMore and final", async () => {
		const { guest } = await joinAndCollect({ entryLimit: 2 });
		const pages = [
			{ reqId: 1, before: "e8", expected: ["e6", "e7"], hasMore: true },
			{ reqId: 2, before: "e6", expected: ["e4", "e5"], hasMore: true },
			{ reqId: 3, before: "e4", expected: ["e2", "e3"], hasMore: true },
			{ reqId: 4, before: "e2", expected: ["e0", "e1"], hasMore: false },
			{ reqId: 5, before: "e0", expected: [], hasMore: false },
		];
		for (const page of pages) {
			guest.send({ t: "history", reqId: page.reqId, before: page.before, limit: 2 });
			const chunk = await guest.expect("history-chunk");
			expect(chunk.reqId).toBe(page.reqId);
			expect(chunk.entries.map(entry => entry.id)).toEqual(page.expected);
			expect(chunk.final).toBe(true);
			expect(chunk.hasMore).toBe(page.hasMore);
		}
	});

	it("unknown history cursor responds with resync", async () => {
		const { guest } = await joinAndCollect({ entryLimit: 2 });
		guest.send({ t: "history", reqId: 7, before: "missing", limit: 5 });
		const error = await guest.expect("error");
		expect(error.resync).toBe(true);
	});
});
