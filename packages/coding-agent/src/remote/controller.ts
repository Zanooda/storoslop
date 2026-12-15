/**
 * Registers the current live session with the remote backend and keeps its entry alive.
 *
 * Each interactive harness process connects on its own; there is no machine daemon.
 * The session bridge is the existing collab host, pointed at the backend's relay.
 */
import { hostname } from "node:os";
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import { encodeBase64Url, normalizeRelayOrigin, parseCollabLink } from "@oh-my-pi/pi-wire";
import { CollabHost } from "../collab/host";
import { kNoAuth } from "../config/model-provider-discovery";
import type { InteractiveModeContext } from "../modes/types";
import { deriveRemoteIdentity, type RemoteIdentity, wrapRoomSecret } from "./identity";
import { cfgRemoteBackendUrl, cfgRemoteEnabled } from "./settings";

const HEARTBEAT_INTERVAL_MS = 15_000;
const RETRY_DELAY_MS = 10_000;
const MAX_RETRY_DELAY_MS = 60_000;
const REQUEST_TIMEOUT_MS = 5_000;

interface Registration {
	readonly host: CollabHost;
	readonly identity: RemoteIdentity;
	readonly sessionId: string;
	readonly roomId: string;
	readonly wsOrigin: string;
	readonly wrappedSecret: string;
}

export class RemoteController {
	readonly #ctx: InteractiveModeContext;
	#ready = false;
	#shutdown = false;
	#shutdownDone: Promise<void> | undefined;
	#host: CollabHost | undefined;
	#wsOrigin: string | undefined;
	#registration: Registration | undefined;
	#ops: Promise<void> = Promise.resolve();
	#retryTimer: Timer | undefined;
	#retryDelay = RETRY_DELAY_MS;
	#heartbeat: Timer | undefined;
	#publishing = false;
	#unsubscribers: (() => void)[] = [];

	constructor(ctx: InteractiveModeContext) {
		this.#ctx = ctx;
	}

	/** Apply auto-registration for the current session. Never throws. */
	start(): void {
		if (this.#shutdown) return;
		this.#observeSessionChanges();
		for (const unsubscribe of [
			cfgRemoteEnabled.listen(this.#ctx.settings, () => this.refresh()),
			cfgRemoteBackendUrl.listen(this.#ctx.settings, () => this.refresh()),
		]) {
			this.#unsubscribers.push(unsubscribe);
		}
		if (cfgRemoteEnabled.get(this.#ctx.settings) && !this.#ctx.collabGuest) this.#scheduleApply(0);
	}

	/** Re-evaluate settings and collab-guest state without waiting for a session switch. */
	refresh(): void {
		if (this.#shutdown) return;
		if (this.#ctx.collabGuest) this.#retryDelay = RETRY_DELAY_MS;
		this.#scheduleApply(0);
	}

	/** Startup dialogs are done: the phone may now drive the session. */
	startupComplete(): void {
		this.#ready = true;
	}

	shutdown(reason: string): Promise<void> {
		if (this.#shutdownDone) return this.#shutdownDone;
		this.#shutdown = true;
		clearTimeout(this.#retryTimer);
		this.#retryTimer = undefined;
		for (const unsubscribe of this.#unsubscribers) unsubscribe();
		this.#unsubscribers = [];
		// Stop the live room immediately so shutdown never waits behind a slow connect or fetch.
		const stopping = this.#stopHost(reason, true);
		this.#shutdownDone = Promise.allSettled([stopping, this.#ops]).then(() => {});
		return this.#shutdownDone;
	}

	#observeSessionChanges(): void {
		this.#unsubscribers.push(this.#ctx.session.registerSessionChangeCallback(() => this.#onSessionEvent()));
		let live = false;
		this.#unsubscribers.push(
			this.#ctx.sessionManager.onPersistenceNotice(() => {
				if (live) this.#onSessionEvent();
			}),
		);
		live = true;
		this.#unsubscribers.push(
			this.#ctx.session.subscribe(event => {
				if (event.type === "model_changed") this.refresh();
			}),
		);
	}

	#onSessionEvent(): void {
		if (this.#shutdown) return;
		this.#retryDelay = RETRY_DELAY_MS;
		const host = this.#host;
		if (host && host.sessionId === this.#ctx.sessionManager.getSessionId()) return;
		this.#scheduleApply(0);
	}

	#scheduleApply(delayMs: number): void {
		if (this.#shutdown) return;
		clearTimeout(this.#retryTimer);
		this.#retryTimer = setTimeout(() => {
			this.#retryTimer = undefined;
			this.#ops = this.#ops
				.then(() => this.#apply())
				.catch(err => {
					logger.debug("Remote session registration failed", { error: String(err) });
				});
		}, delayMs);
	}

	#retryLater(): void {
		const delay = this.#retryDelay;
		this.#retryDelay = Math.min(delay * 2, MAX_RETRY_DELAY_MS);
		this.#scheduleApply(delay);
	}

	async #apply(): Promise<void> {
		if (this.#shutdown) return;
		if (!cfgRemoteEnabled.get(this.#ctx.settings) || this.#ctx.collabGuest) {
			await this.#stopHost(this.#ctx.collabGuest ? "collab guest active" : "remote disabled", true);
			return;
		}
		const normalized = normalizeRelayOrigin(cfgRemoteBackendUrl.get(this.#ctx.settings));
		if ("error" in normalized) {
			logger.warn("Remote backend URL invalid", { error: normalized.error });
			return;
		}
		const sessionId = this.#ctx.sessionManager.getSessionId();
		if (this.#host && (this.#host.sessionId !== sessionId || this.#wsOrigin !== normalized.origin)) {
			await this.#stopHost("session or backend changed", true);
		}
		if (this.#host) return;
		const apiKey = await this.#resolveApiKey();
		if (this.#shutdown) return;
		if (!apiKey) return;
		const identity = await deriveRemoteIdentity(apiKey);
		if (this.#shutdown || this.#host) return;
		if (!cfgRemoteEnabled.get(this.#ctx.settings) || this.#ctx.collabGuest) return;

		const host = new CollabHost(this.#ctx, {
			guestActionsReady: () => this.#ready && !this.#ctx.session.isSessionTransitioning,
			relayHeaders: identity.headers,
			publishRegistry: false,
			quiet: true,
			onEnded: () => {
				if (this.#host !== host) return;
				this.#clearHeartbeat();
				this.#host = undefined;
				this.#wsOrigin = undefined;
				this.#registration = undefined;
				if (this.#ctx.remoteHost === host) this.#ctx.remoteHost = undefined;
				if (!this.#shutdown) this.#retryLater();
			},
		});
		this.#host = host;
		this.#wsOrigin = normalized.origin;
		this.#ctx.remoteHost = host;
		try {
			await host.start(normalized.origin);
		} catch (err) {
			if (this.#host === host) this.#host = undefined;
			if (this.#ctx.remoteHost === host) this.#ctx.remoteHost = undefined;
			logger.debug("Remote host connection failed", { error: String(err) });
			if (!this.#shutdown) this.#retryLater();
			return;
		}
		this.#retryDelay = RETRY_DELAY_MS;
		if (
			this.#shutdown ||
			host.ending ||
			this.#host !== host ||
			host.sessionId !== this.#ctx.sessionManager.getSessionId() ||
			this.#ctx.collabGuest ||
			!cfgRemoteEnabled.get(this.#ctx.settings)
		) {
			await this.#stopHost("remote stopped", true);
			return;
		}

		const parsed = parseCollabLink(host.link);
		if ("error" in parsed) {
			logger.warn("Remote room link invalid", { error: parsed.error });
			await this.#stopHost("invalid room", false);
			return;
		}
		try {
			const wrappedSecret = await wrapRoomSecret(identity, {
				key: encodeBase64Url(parsed.key),
				writeToken: parsed.writeToken ? encodeBase64Url(parsed.writeToken) : "",
			});
			if (this.#shutdown || this.#host !== host) return;
			const registration: Registration = {
				host,
				identity,
				sessionId: host.sessionId,
				roomId: parsed.roomId,
				wsOrigin: normalized.origin,
				wrappedSecret,
			};
			this.#registration = registration;
			await this.#publish(registration);
		} catch (err) {
			logger.debug("Remote session registration failed", { error: String(err) });
			await this.#stopHost("registration failed", false);
			if (!this.#shutdown) this.#retryLater();
			return;
		}
		if (this.#shutdown || this.#host !== host) return;
		this.#clearHeartbeat();
		this.#heartbeat = setInterval(() => {
			const current = this.#registration;
			if (!current || current.host !== this.#host || this.#shutdown || this.#publishing) return;
			this.#publishing = true;
			void this.#publish(current)
				.catch(err => logger.debug("Remote heartbeat failed", { error: String(err) }))
				.finally(() => {
					this.#publishing = false;
				});
		}, HEARTBEAT_INTERVAL_MS);
	}

	async #resolveApiKey(): Promise<string | undefined> {
		const explicit = process.env.STOROSLOP_REMOTE_API_KEY?.trim();
		if (explicit) return explicit;
		const session = this.#ctx.session;
		const model = session.model;
		if (!model || session.modelRegistry.isUsingSubscription(model)) return undefined;
		const key = await session.modelRegistry.getApiKey(model, this.#ctx.sessionManager.getSessionId());
		if (!key || key === kNoAuth) return undefined;
		return key;
	}

	async #publish(registration: Registration): Promise<void> {
		const { host, identity, sessionId, roomId, wsOrigin, wrappedSecret } = registration;
		if (this.#host !== host) return;
		const session = this.#ctx.session;
		const body = {
			sessionId,
			roomId,
			title: this.#ctx.sessionName ?? session.sessionName ?? "Session",
			project: path.basename(this.#ctx.sessionManager.getCwd()),
			model: session.model?.id ?? "",
			streaming: session.isStreaming,
			hostName: hostname(),
			wrappedSecret,
		};
		await this.#request(identity, wsOrigin, "POST", "/api/sessions", body);
	}

	async #deleteSession(registration: Registration): Promise<void> {
		await this.#request(
			registration.identity,
			registration.wsOrigin,
			"DELETE",
			`/api/sessions/${encodeURIComponent(registration.sessionId)}`,
		);
	}

	async #request(
		identity: RemoteIdentity,
		wsOrigin: string,
		method: string,
		route: string,
		body?: unknown,
	): Promise<void> {
		const httpOrigin = wsOrigin.replace(/^ws(s?):\/\//, "http$1://");
		const response = await fetch(`${httpOrigin}${route}`, {
			method,
			headers: {
				...identity.headers,
				...(body === undefined ? {} : { "content-type": "application/json" }),
			},
			body: body === undefined ? undefined : JSON.stringify(body),
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
		if (!response.ok) {
			const detail = (await response.text().catch(() => "")).slice(0, 200);
			throw new Error(`remote backend ${response.status} on ${method} ${route}${detail ? `: ${detail}` : ""}`);
		}
		await response.body?.cancel().catch(() => {});
	}

	#clearHeartbeat(): void {
		clearInterval(this.#heartbeat);
		this.#heartbeat = undefined;
	}

	async #stopHost(reason: string, unregister: boolean): Promise<void> {
		this.#clearHeartbeat();
		const host = this.#host;
		const registration = this.#registration;
		this.#host = undefined;
		this.#wsOrigin = undefined;
		this.#registration = undefined;
		if (host && this.#ctx.remoteHost === host) this.#ctx.remoteHost = undefined;
		if (!host) return;
		const deleting =
			unregister && registration
				? this.#deleteSession(registration).catch(err =>
						logger.debug("Remote session unregister failed", { error: String(err) }),
					)
				: Promise.resolve();
		try {
			await host.stop(reason);
		} catch (err) {
			logger.warn("Remote host stop failed", { error: String(err) });
		}
		await deleting;
	}
}
