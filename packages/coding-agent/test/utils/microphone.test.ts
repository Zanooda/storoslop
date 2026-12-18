import { afterEach, describe, expect, test, vi } from "bun:test";
import * as natives from "@oh-my-pi/pi-natives";
import type { AudioCapture } from "@oh-my-pi/pi-natives";
import { type MicrophoneAudio, openMicrophone } from "../../src/utils/microphone";

interface FakeAudioCaptureAbi {
	open?: (sampleRate: number, onAudio: MicrophoneAudio) => { wait(): Promise<AudioCapture>; cancel(): void };
	start?: (sampleRate: number, onAudio: MicrophoneAudio, signal: AbortSignal) => Promise<AudioCapture>;
}

function fakeCapture(): AudioCapture {
	return { stop: vi.fn() } as unknown as AudioCapture;
}

function installAudioCapture(capture: AudioCapture, abi: FakeAudioCaptureAbi): () => number {
	let constructorCalls = 0;
	function FakeAudioCapture() {
		constructorCalls++;
		return capture;
	}
	vi.spyOn(natives, "AudioCapture").mockImplementation(FakeAudioCapture as never);
	Object.assign(natives.AudioCapture, abi);
	return () => constructorCalls;
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("openMicrophone native ABI compatibility", () => {
	test("uses static open with the current ABI", async () => {
		const capture = fakeCapture();
		const open = vi.fn(() => ({ wait: () => Promise.resolve(capture), cancel: vi.fn() }));
		const start = vi.fn();
		const constructorCalls = installAudioCapture(capture, { open, start });
		const onAudio = () => {};

		await expect(openMicrophone(onAudio, new AbortController().signal)).resolves.toBe(capture);
		expect(open).toHaveBeenCalledTimes(1);
		expect(open).toHaveBeenCalledWith(16_000, onAudio);
		expect(start).not.toHaveBeenCalled();
		expect(constructorCalls()).toBe(0);
	});

	test("keeps abort cancellation for a current static open", async () => {
		const capture = fakeCapture();
		const waiting = Promise.withResolvers<AudioCapture>();
		const cancel = vi.fn();
		const open = vi.fn(() => ({ wait: () => waiting.promise, cancel }));
		installAudioCapture(capture, { open });
		const controller = new AbortController();

		const pending = openMicrophone(() => {}, controller.signal);
		controller.abort();
		expect(cancel).toHaveBeenCalledTimes(1);
		waiting.reject(new Error("Aborted"));
		await expect(pending).rejects.toThrow("Aborted");
	});

	test("falls back to the previous async start ABI", async () => {
		const capture = fakeCapture();
		const start = vi.fn(() => Promise.resolve(capture));
		const constructorCalls = installAudioCapture(capture, { start });
		const onAudio = () => {};
		const controller = new AbortController();

		await expect(openMicrophone(onAudio, controller.signal)).resolves.toBe(capture);
		expect(start).toHaveBeenCalledTimes(1);
		expect(start).toHaveBeenCalledWith(16_000, onAudio, controller.signal);
		expect(constructorCalls()).toBe(0);
	});

	test("rejects a constructor-only addon before invoking its unsafe constructor", async () => {
		const constructorCalls = installAudioCapture(fakeCapture(), {});

		await expect(openMicrophone(() => {}, new AbortController().signal)).rejects.toThrow(
			/stale.*constructor-only.*Upgrade it to a version with AudioCapture\.open\(\) or AudioCapture\.start\(\)/s,
		);
		expect(constructorCalls()).toBe(0);
	});
});
