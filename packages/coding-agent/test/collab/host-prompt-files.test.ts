/**
 * Contract: guest prompt files reach the host and are saved as session artifacts;
 * the welcome advertises the optional `files` capability.
 */
import { afterEach, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { GuestFileUpload } from "@oh-my-pi/pi-wire";
import { cleanupCollab, hostFixture, startHost } from "../helpers/ucodingagen12";
import { installInMemoryRelay } from "./helpers/in-memory-relay";
import { waitFor } from "./helpers/throttled-host";

const tempDirs: string[] = [];

afterEach(async () => {
	try {
		await cleanupCollab();
	} finally {
		await Promise.all(tempDirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
	}
});

async function tempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "collab-uploads-test-"));
	tempDirs.push(dir);
	return dir;
}

it("advertises the files feature in welcome", async () => {
	installInMemoryRelay();
	const { ctx } = hostFixture();
	const guest = (await startHost(ctx)).join("panel", true);
	await waitFor(() => guest.frames.some(frame => frame.t === "welcome"), "the guest was never welcomed");
	const welcome = guest.frames.find(frame => frame.t === "welcome");
	expect(welcome).toMatchObject({ t: "welcome", features: ["files", "history"] });
}, 20_000);

it("saves prompt files inside the artifacts uploads dir with sanitized names and advertises them in the prompt", async () => {
	installInMemoryRelay();
	const dir = await tempDir();
	const { ctx } = hostFixture();
	Object.assign(ctx.sessionManager, { getArtifactsDir: () => dir });
	const prompted: unknown[] = [];
	ctx.session.promptCustomMessage = async message => {
		prompted.push(message.content);
		return true;
	};
	const guest = (await startHost(ctx)).join("panel", true);
	await waitFor(() => guest.frames.some(frame => frame.t === "welcome"), "the guest was never welcomed");

	const body = Buffer.from("hello attached file\n");
	const files: GuestFileUpload[] = [
		{ name: "../evil/note.txt", mimeType: "text/plain", data: body.toString("base64") },
	];
	guest.socket.send({ t: "prompt", text: "see attached", files });
	await waitFor(() => prompted.length > 0, "the host never prompted the session");
	expect(prompted).toHaveLength(1);
	const prompt = prompted[0];
	expect(typeof prompt).toBe("string");
	const promptText = prompt as string;
	const match = promptText.match(/^- (.+) \(note\.txt, text\/plain, (\d+) bytes\)\]$/m);
	expect(match).not.toBeNull();
	const savedPath = match![1]!;
	expect(savedPath.startsWith(path.join(dir, "uploads") + path.sep)).toBe(true);
	expect(path.dirname(savedPath)).toBe(path.join(dir, "uploads"));
	expect(path.basename(savedPath)).toMatch(/^\d+-[0-9a-f]{8}-note\.txt$/);
	expect(savedPath).not.toContain("evil");
	expect(promptText).toBe(
		`see attached\n\n[Attached files saved on the host:\n- ${savedPath} (note.txt, text/plain, ${body.length} bytes)]`,
	);
	expect(await fs.readFile(savedPath)).toEqual(body);
	expect((await fs.stat(savedPath)).mode & 0o777).toBe(0o600);
	expect((await fs.stat(path.join(dir, "uploads"))).mode & 0o777).toBe(0o700);
}, 20_000);

it("rejects invalid base64 with an error and does not prompt", async () => {
	installInMemoryRelay();
	const { ctx } = hostFixture();
	const prompted: unknown[] = [];
	ctx.session.promptCustomMessage = async message => {
		prompted.push(message.content);
		return true;
	};
	const guest = (await startHost(ctx)).join("panel", true);
	await waitFor(() => guest.frames.some(frame => frame.t === "welcome"), "the guest was never welcomed");

	guest.socket.send({
		t: "prompt",
		text: "bad file",
		files: [{ name: "bad.txt", mimeType: "text/plain", data: "not-base64!!" }],
	});
	await waitFor(() => guest.frames.some(frame => frame.t === "error"), "the host never sent an error");
	const error = guest.frames.find(frame => frame.t === "error");
	expect(error && error.t === "error" ? error.message : "").toContain("base64");
	guest.socket.send({ t: "prompt", text: "sentinel" });
	await waitFor(() => prompted.length > 0, "the host never prompted the session");
	expect(prompted).toEqual(["sentinel"]);
}, 20_000);

it("rejects files whose decoded total exceeds 8 MiB", async () => {
	installInMemoryRelay();
	const { ctx } = hostFixture();
	const prompted: unknown[] = [];
	ctx.session.promptCustomMessage = async message => {
		prompted.push(message.content);
		return true;
	};
	const guest = (await startHost(ctx)).join("panel", true);
	await waitFor(() => guest.frames.some(frame => frame.t === "welcome"), "the guest was never welcomed");

	const chunk = Buffer.alloc(3 * 1024 * 1024).toString("base64");
	const files: GuestFileUpload[] = [0, 1, 2].map(i => ({
		name: `large-${i}.bin`,
		mimeType: "application/octet-stream",
		data: chunk,
	}));
	guest.socket.send({ t: "prompt", text: "too large", files });
	await waitFor(() => guest.frames.some(frame => frame.t === "error"), "the host never sent an error");
	const error = guest.frames.find(frame => frame.t === "error");
	expect(error && error.t === "error" ? error.message : "").toContain("total");
	guest.socket.send({ t: "prompt", text: "sentinel" });
	await waitFor(() => prompted.length > 0, "the host never prompted the session");
	expect(prompted).toEqual(["sentinel"]);
}, 20_000);
