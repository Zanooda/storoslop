import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "bun:test";
import { deriveRemoteIdentity, wrapRoomSecret } from "../../src/remote/identity";

const API_KEY = "sk-test-remote-api-key-0123456789";
const OTHER_KEY = "sk-test-remote-api-key-9876543210";

describe("deriveRemoteIdentity", () => {
	it("derives deterministic domain-separated account and auth headers", async () => {
		const identity = await deriveRemoteIdentity(API_KEY);
		const again = await deriveRemoteIdentity(API_KEY);
		const other = await deriveRemoteIdentity(OTHER_KEY);

		expect(identity.accountId).toHaveLength(43);
		expect(identity.accountId).toMatch(/^[A-Za-z0-9_-]+$/);
		expect(identity.headers["x-storo-account"]).toBe(identity.accountId);
		expect(identity.headers["x-storo-auth"]).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(identity.headers["x-storo-auth"]).not.toBe(identity.accountId);

		expect(again.accountId).toBe(identity.accountId);
		expect(again.headers["x-storo-auth"]).toBe(identity.headers["x-storo-auth"]);

		expect(other.accountId).not.toBe(identity.accountId);
		expect(other.headers["x-storo-auth"]).not.toBe(identity.headers["x-storo-auth"]);

		for (const value of Object.values(identity.headers)) {
			expect(value).not.toContain(API_KEY);
		}
	});

	it("matches the independently computed account and auth contract vectors", async () => {
		const identity = await deriveRemoteIdentity(API_KEY);

		const expectedAccount = createHash("sha256")
			.update(`storoslop-remote-account-v1\0${API_KEY}`, "utf8")
			.digest("base64url");
		const expectedAuth = createHmac("sha256", Buffer.from(API_KEY, "utf8"))
			.update("storoslop-remote-auth-v1", "utf8")
			.digest("base64url");

		expect(identity.accountId).toBe(expectedAccount);
		expect(identity.headers["x-storo-account"]).toBe(expectedAccount);
		expect(identity.headers["x-storo-auth"]).toBe(expectedAuth);
	});
});

describe("wrapRoomSecret", () => {
	it("seals the room secret so the independent wrap key can open it", async () => {
		const identity = await deriveRemoteIdentity(API_KEY);
		const secret = { key: "room-key-abc", writeToken: "write-token-xyz" };

		const payload = await wrapRoomSecret(identity, secret);
		expect(payload).toMatch(/^[A-Za-z0-9_-]+$/);
		const bytes = Buffer.from(payload, "base64url");
		expect(bytes.byteLength).toBeGreaterThan(12);

		const rawWrapKey = createHmac("sha256", Buffer.from(API_KEY, "utf8"))
			.update("storoslop-remote-wrap-v1", "utf8")
			.digest();
		const wrapKey = await crypto.subtle.importKey("raw", rawWrapKey, { name: "AES-GCM" }, false, ["decrypt"]);
		const plaintext = await crypto.subtle.decrypt(
			{ name: "AES-GCM", iv: bytes.subarray(0, 12) },
			wrapKey,
			bytes.subarray(12),
		);
		expect(JSON.parse(new TextDecoder().decode(plaintext))).toEqual(secret);

		const otherIdentity = await deriveRemoteIdentity(OTHER_KEY);
		await expect(
			crypto.subtle.decrypt(
				{ name: "AES-GCM", iv: bytes.subarray(0, 12) },
				otherIdentity.wrapKey,
				bytes.subarray(12),
			),
		).rejects.toThrow();
	});
});
