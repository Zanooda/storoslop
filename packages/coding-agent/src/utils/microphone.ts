import { AudioCapture } from "@oh-my-pi/pi-natives";

/** Receives each captured mono chunk, or the capture's failure. */
export type MicrophoneAudio = (error: Error | null, samples: Float32Array) => void;

/**
 * Opens the default microphone at 16 kHz. The OS can hold the open indefinitely (macOS does behind
 * an unanswered permission prompt); aborting `signal` rejects at once, releases `onAudio`, and
 * closes a microphone the OS opens afterwards.
 */
export async function openMicrophone(onAudio: MicrophoneAudio, signal: AbortSignal): Promise<AudioCapture> {
	signal.throwIfAborted();
	if (typeof AudioCapture.open !== "function") {
		const legacy = AudioCapture as unknown as {
			start?: (sampleRate: number, onAudio: MicrophoneAudio, signal: AbortSignal) => Promise<AudioCapture>;
		};
		// ABI compatibility: start() is the previous async API and owns abort cleanup. A constructor-only
		// addon can block the JS thread on an OS-held open and cannot cancel it, so never invoke that constructor.
		if (typeof legacy.start === "function") return legacy.start(16_000, onAudio, signal);
		throw new Error(
			"The installed @oh-my-pi/pi-natives addon is stale: its constructor-only AudioCapture cannot cancel an OS-held microphone open. Upgrade it to a version with AudioCapture.open() or AudioCapture.start().",
		);
	}
	const opening = AudioCapture.open(16_000, onAudio);
	const cancel = () => opening.cancel();
	signal.addEventListener("abort", cancel, { once: true });
	try {
		return await opening.wait();
	} finally {
		signal.removeEventListener("abort", cancel);
	}
}
