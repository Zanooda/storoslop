import { expect, it } from "bun:test";
import { generateRoomKey, importRoomKey } from "../../src/collab/crypto";
import { CollabSocket } from "../../src/collab/relay-client";

it("sends account auth headers on the relay upgrade request", async () => {
	const seen = Promise.withResolvers<{ account: string | null; auth: string | null }>();
	const server = Bun.serve({
		port: 0,
		fetch(req, srv): Response | undefined {
			const headers = {
				account: req.headers.get("x-storo-account"),
				auth: req.headers.get("x-storo-auth"),
			};
			if (srv.upgrade(req, { data: {} })) {
				seen.resolve(headers);
				return undefined;
			}
			return new Response("upgrade failed", { status: 400 });
		},
		websocket: {
			open(): void {},
			message(): void {},
		},
	});

	const key = await importRoomKey(generateRoomKey());
	const socket = new CollabSocket({
		wsUrl: `ws://localhost:${server.port}/r/TestRoom1234`,
		role: "host",
		key,
		headers: { "x-storo-account": "account-abc", "x-storo-auth": "auth-xyz" },
	});
	const opened = Promise.withResolvers<void>();
	socket.onOpen = opened.resolve;
	try {
		socket.connect();
		await opened.promise;
		const headers = await seen.promise;
		expect(headers).toEqual({ account: "account-abc", auth: "auth-xyz" });
	} finally {
		socket.close();
		server.stop(true);
	}
}, 5000);
