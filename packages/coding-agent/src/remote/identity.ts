/**
 * Account identity derived from the provider API key.
 *
 * The raw key never leaves the process: the backend receives only a domain-separated
 * auth token, and the room-secret wrapping key stays client-side.
 */
import { asStrictBytes } from "@oh-my-pi/pi-utils";
import { sealText } from "@oh-my-pi/pi-utils/aes-gcm";
import { encodeBase64Url } from "@oh-my-pi/pi-wire";

const TEXT_ENCODER = new TextEncoder();
const ACCOUNT_DOMAIN = "storoslop-remote-account-v1\0";
const AUTH_DOMAIN = "storoslop-remote-auth-v1";
const WRAP_DOMAIN = "storoslop-remote-wrap-v1";

export interface RemoteIdentity {
	readonly accountId: string;
	readonly headers: Readonly<Record<string, string>>;
	readonly wrapKey: CryptoKey;
}

export async function deriveRemoteIdentity(apiKey: string): Promise<RemoteIdentity> {
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", TEXT_ENCODER.encode(ACCOUNT_DOMAIN + apiKey)));
	const hmacKey = await crypto.subtle.importKey(
		"raw",
		TEXT_ENCODER.encode(apiKey),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const sign = (message: string) => crypto.subtle.sign("HMAC", hmacKey, TEXT_ENCODER.encode(message));
	const authKey = encodeBase64Url(new Uint8Array(await sign(AUTH_DOMAIN)));
	const wrapRaw = new Uint8Array(await sign(WRAP_DOMAIN));
	const wrapKey = await crypto.subtle.importKey("raw", asStrictBytes(wrapRaw), { name: "AES-GCM" }, false, [
		"encrypt",
		"decrypt",
	]);
	const accountId = encodeBase64Url(digest);
	return {
		accountId,
		headers: { "x-storo-account": accountId, "x-storo-auth": authKey },
		wrapKey,
	};
}

/** Seal the room key and write token so only holders of the API key can unwrap them. */
export async function wrapRoomSecret(
	identity: RemoteIdentity,
	secret: { key: string; writeToken: string },
): Promise<string> {
	return encodeBase64Url(await sealText(identity.wrapKey, JSON.stringify(secret)));
}
