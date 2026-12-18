import { afterEach, describe, expect, test, vi } from "bun:test";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LiveSessionController, type LiveSessionControllerOptions } from "@oh-my-pi/pi-coding-agent/live/controller";
import {
	type LiveHostAudio,
	LiveTransport,
	type LiveTransportCallbacks,
} from "@oh-my-pi/pi-coding-agent/live/transport";
import * as microphone from "@oh-my-pi/pi-coding-agent/utils/microphone";
import * as natives from "@oh-my-pi/pi-natives";

const noCodexLogin = {
	oauth: {
		access: () => {
			throw new Error("a custom live endpoint must not use Codex OAuth");
		},
	},
} as unknown as AuthStorage;

type PeerAbi = "previous" | "current" | "invalid";
type PeerLevels = number | { input: number; output: number };
type LevelsCallback = (error: Error | null, levels: PeerLevels) => void;
type AudioCallback = (error: Error | null, samples: Float32Array) => void;

function realtimeServer() {
	const calls = { signaling: 0 };
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request, srv) {
			const url = new URL(request.url);
			if (request.method === "POST" && url.pathname === "/v1/realtime/calls") {
				calls.signaling += 1;
				return new Response("v=0 answer", {
					status: 201,
					headers: { Location: "/v1/realtime/calls/rtc_abi" },
				});
			}
			if (url.pathname === "/v1/realtime" && srv.upgrade(request)) return undefined;
			return new Response("not found", { status: 404 });
		},
		websocket: { message() {} },
	});
	return {
		baseUrl: `http://127.0.0.1:${server.port}/v1`,
		calls,
		stop: () => server.stop(true),
	};
}

function mockPeer(abi: PeerAbi) {
	const calls = {
		createOffer: 0,
		close: 0,
		stats: 0,
		options: [] as unknown[],
		pushed: [] as Float32Array[],
	};
	let onLevels: LevelsCallback | undefined;
	const peer: Record<string, unknown> = {
		createOffer: async () => {
			calls.createOffer += 1;
			return "v=0 offer";
		},
		acceptAnswer: async () => {},
		waitForOpen: async () => {},
		setMuted: () => {},
		close: async () => {
			calls.close += 1;
		},
	};
	if (abi === "previous") {
		peer.pushAudio = (samples: Float32Array) => {
			calls.pushed.push(samples);
		};
	}
	if (abi === "current") {
		peer.stats = () => {
			calls.stats += 1;
			return { rtpPackets: 1 };
		};
	}
	const peerSpy = vi.spyOn(natives, "LiveWebRtcPeer") as unknown as {
		mockImplementation(implementation: (...args: unknown[]) => object): void;
	};
	peerSpy.mockImplementation(function (_onEvent: unknown, levels: unknown, _onFailure: unknown, options: unknown) {
		calls.options.push(options);
		onLevels = levels as LevelsCallback;
		return peer;
	});
	return {
		calls,
		emitLevels(levels: PeerLevels) {
			const callback = onLevels;
			if (!callback) throw new Error("peer levels callback was not registered");
			callback(null, levels);
		},
	};
}

function mockMicrophone() {
	const calls = { open: 0, stop: 0 };
	let onAudio: AudioCallback | undefined;
	const openSpy = vi.spyOn(microphone, "openMicrophone") as unknown as {
		mockImplementation(implementation: (onAudio: AudioCallback, signal: AbortSignal) => Promise<object>): void;
	};
	openSpy.mockImplementation(async callback => {
		calls.open += 1;
		onAudio = callback;
		return {
			stop: () => {
				calls.stop += 1;
			},
		};
	});
	return {
		calls,
		emit(samples: Float32Array) {
			const callback = onAudio;
			if (!callback) throw new Error("microphone callback was not registered");
			callback(null, samples);
		},
	};
}

function nativeTransport(
	baseUrl: string,
	callbacks: Partial<LiveTransportCallbacks> = {},
	hostAudio: LiveHostAudio = {},
): LiveTransport {
	return new LiveTransport({
		authStorage: noCodexLogin,
		endpoint: { baseUrl },
		sessionId: "s1",
		instructions: "Be brief.",
		hostAudio,
		callbacks: { onEvent: () => {}, onLevels: () => {}, ...callbacks },
	});
}

function controllerAt(baseUrl: string): LiveSessionController {
	return new LiveSessionController({
		session: {
			modelRegistry: { authStorage: noCodexLogin },
			model: { provider: "openai-codex" },
			settings: Settings.isolated({ "live.endpoint": baseUrl }),
			sessionId: "s1",
			messages: [],
			sessionManager: { appendCustomEntry: () => "" },
			subscribe: () => () => {},
		} as unknown as LiveSessionControllerOptions["session"],
		extractAssistantText: () => "",
		remoteAudio: {
			state: () => ({ endpoints: [] }),
			offer: async () => "",
			answer: async () => {},
			mute: async () => {},
			close: async () => {},
		},
		hostDevices: () => ({
			inputs: [{ id: "mic", name: "Microphone", isDefault: true }],
			outputs: [{ id: "speaker", name: "Speaker", isDefault: true }],
		}),
		callbacks: { onPhase: () => {}, onLevels: () => {}, onTranscript: () => {}, onTerminal: () => {} },
	});
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("live native peer ABI", () => {
	test("a previous peer pushes host audio and closes without stats()", async () => {
		const local = realtimeServer();
		const peer = mockPeer("previous");
		const output: number[] = [];
		const transport = nativeTransport(local.baseUrl, {
			onOutputLevel: level => {
				output.push(level);
			},
		});
		try {
			await transport.connect();
			expect(transport.acceptsPushedAudio).toBe(true);
			const samples = new Float32Array([0.25, -0.25]);
			transport.pushAudio(samples);
			expect(peer.calls.pushed).toHaveLength(1);
			expect(peer.calls.pushed[0]).toBe(samples);
			peer.emitLevels(0.5);
			expect(output).toEqual([0.5]);
			await expect(transport.close()).resolves.toBeUndefined();
			expect(peer.calls.close).toBe(1);
			expect(peer.calls.stats).toBe(0);
		} finally {
			await transport.close();
			local.stop();
		}
	});

	test("a current peer keeps self-capture, paired levels, options, and stats", async () => {
		const local = realtimeServer();
		const peer = mockPeer("current");
		const levels: number[][] = [];
		const transport = nativeTransport(
			local.baseUrl,
			{
				onLevels: (input, output) => {
					levels.push([input, output]);
				},
			},
			{
				inputDeviceId: "mic",
				outputDeviceId: "speaker",
				echoCancellation: true,
				noiseSuppression: false,
				autoGain: true,
			},
		);
		try {
			await transport.connect();
			expect(transport.acceptsPushedAudio).toBe(false);
			expect(peer.calls.options[0]).toMatchObject({
				inputDeviceId: "mic",
				outputDeviceId: "speaker",
				echoCancellation: true,
				noiseSuppression: false,
				autoGain: true,
			});
			peer.emitLevels({ input: 0.25, output: 0.75 });
			expect(levels).toEqual([[0.25, 0.75]]);
			expect(() => transport.pushAudio(new Float32Array([1]))).toThrow("captures its own microphone");
			await expect(transport.close()).resolves.toBeUndefined();
			expect(peer.calls.close).toBe(1);
			expect(peer.calls.stats).toBe(1);
		} finally {
			await transport.close();
			local.stop();
		}
	});

	test("a peer with no audio method fails before offer or signaling", async () => {
		const local = realtimeServer();
		const peer = mockPeer("invalid");
		const transport = nativeTransport(local.baseUrl);
		try {
			await expect(transport.connect()).rejects.toThrow("supports neither self-capture nor pushAudio()");
			expect(peer.calls.createOffer).toBe(0);
			expect(local.calls.signaling).toBe(0);
			await expect(transport.close()).resolves.toBeUndefined();
		} finally {
			await transport.close();
			local.stop();
		}
	});

	test("a previous peer rejects an input device it cannot open before starting", async () => {
		const local = realtimeServer();
		const peer = mockPeer("previous");
		const transport = nativeTransport(local.baseUrl, {}, { inputDeviceId: "usb-mic" });
		try {
			await expect(transport.connect()).rejects.toThrow("cannot select the configured input device");
			expect(peer.calls.createOffer).toBe(0);
			expect(local.calls.signaling).toBe(0);
		} finally {
			await transport.close();
			local.stop();
		}
	});
});

describe("controller audio ownership", () => {
	test("a previous peer gets host microphone chunks and stops capture on close", async () => {
		const local = realtimeServer();
		const peer = mockPeer("previous");
		const mic = mockMicrophone();
		const controller = controllerAt(local.baseUrl);
		try {
			await controller.start();
			expect(mic.calls.open).toBe(1);
			const samples = new Float32Array([0.5, -0.5]);
			mic.emit(samples);
			expect(peer.calls.pushed).toHaveLength(1);
			expect(peer.calls.pushed[0]).toBe(samples);
			await controller.stop();
			expect(mic.calls.stop).toBe(1);
			expect(peer.calls.close).toBe(1);
		} finally {
			await controller.stop();
			local.stop();
		}
	});

	test("a current peer retains native self-capture without opening host capture", async () => {
		const local = realtimeServer();
		mockPeer("current");
		const mic = mockMicrophone();
		const controller = controllerAt(local.baseUrl);
		try {
			await controller.start();
			expect(mic.calls.open).toBe(0);
			await controller.stop();
			expect(mic.calls.stop).toBe(0);
		} finally {
			await controller.stop();
			local.stop();
		}
	});
});
