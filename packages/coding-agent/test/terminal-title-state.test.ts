import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as os from "node:os";
import { DEFAULT_SPINNER_INTERVAL_MS } from "@oh-my-pi/pi-coding-agent/config/spinner-interval";
import {
	buildTerminalTitleWithState,
	disposeTerminalTitleState,
	initTerminalTitleState,
	popTerminalTitle,
	setExtensionTerminalTitle,
	setSessionTerminalTitle,
	setTerminalSessionSource,
	setTerminalTitlePrefix,
	setTerminalTitleSpinnerInterval,
	setTerminalTitleSpinnerStyle,
	setTerminalTitleState,
	type TerminalTitleSpinnerStyle,
	type TerminalTitleState,
} from "@oh-my-pi/pi-coding-agent/utils/title-generator";
import { setTerminalHeadless } from "@oh-my-pi/pi-utils";
import { mockWindowsConsoleTitle, type WindowsConsoleTitleMock } from "./terminal-title-test-utils";

const LABEL = "my-project";
// The brand the title runtime prefixes every composed title with (storoslop).
const BRAND = "S";

describe("buildTerminalTitleWithState", () => {
	it("separates brand and label with '>' when idle/done (your turn)", () => {
		expect(buildTerminalTitleWithState(LABEL, "idle", 0, true)).toBe(`S > ${LABEL}`);
	});

	it("separates brand and label with '!' when the agent needs attention", () => {
		expect(buildTerminalTitleWithState(LABEL, "attention", 0, true)).toBe(`S ! ${LABEL}`);
	});

	it("animates spinner frames in the separator slot while working outside Windows", () => {
		const frame0 = buildTerminalTitleWithState(LABEL, "working", 0, true, "linux", "braille", {});
		const frame1 = buildTerminalTitleWithState(LABEL, "working", 1, true, "linux", "braille", {});
		// The brand stays a bare `S`; only the separator between brand and label
		// carries the spinner glyph, and it advances per frame.
		expect(frame0).toBe(`S ⠋ ${LABEL}`);
		expect(frame1).toBe(`S ⠙ ${LABEL}`);
		expect(frame1).not.toBe(frame0);
		// The frame index is taken modulo the frame count, so it never throws or
		// produces an "undefined" separator for a large counter.
		const wrapped = buildTerminalTitleWithState(LABEL, "working", 9999, true, "linux", "braille", {});
		expect(wrapped).toMatch(new RegExp(`^${BRAND} \\S ${LABEL}$`));
		expect(wrapped).not.toContain("undefined");
	});

	it("animates spinner frames in the separator slot while working on Windows", () => {
		expect(buildTerminalTitleWithState(LABEL, "working", 0, true, "win32")).toBe(`${BRAND} ⠋ ${LABEL}`);
		expect(buildTerminalTitleWithState(LABEL, "working", 1, true, "win32")).toBe(`${BRAND} ⠙ ${LABEL}`);
		expect(buildTerminalTitleWithState(undefined, "working", 1, true, "win32")).toBe(`${BRAND} ⠙`);
	});

	it("keeps the state visible as a trailing separator when there is no label", () => {
		expect(buildTerminalTitleWithState(undefined, "idle", 0, true)).toBe(`${BRAND} >`);
		expect(buildTerminalTitleWithState(undefined, "attention", 0, true)).toBe(`${BRAND} !`);
		expect(buildTerminalTitleWithState(undefined, "working", 0, true, "linux", "braille", {})).toBe(`${BRAND} ⠋`);
	});

	it("renders the pre-state `S: label` layout when disabled, regardless of state", () => {
		expect(buildTerminalTitleWithState(LABEL, "working", 3, false)).toBe(`S: ${LABEL}`);
		expect(buildTerminalTitleWithState(LABEL, "idle", 0, false)).toBe(`S: ${LABEL}`);
		expect(buildTerminalTitleWithState(LABEL, "attention", 0, false)).toBe(`S: ${LABEL}`);
		expect(buildTerminalTitleWithState(undefined, "idle", 0, false)).toBe("S");
	});

	it("cycles the dots and line glyph sets while working", () => {
		expect(buildTerminalTitleWithState(LABEL, "working", 0, true, "linux", "dots", {})).toBe(`${BRAND} ⠁ ${LABEL}`);
		expect(buildTerminalTitleWithState(LABEL, "working", 1, true, "linux", "dots", {})).toBe(`${BRAND} ⠂ ${LABEL}`);
		expect(buildTerminalTitleWithState(LABEL, "working", 0, true, "linux", "line", {})).toBe(`${BRAND} - ${LABEL}`);
		expect(buildTerminalTitleWithState(LABEL, "working", 1, true, "linux", "line", {})).toBe(`${BRAND} \\ ${LABEL}`);
	});

	it("cycles the pulse glyph set while working", () => {
		expect(buildTerminalTitleWithState(LABEL, "working", 0, true, "linux", "pulse", {})).toBe(`${BRAND} ○ ${LABEL}`);
		expect(buildTerminalTitleWithState(LABEL, "working", 4, true, "linux", "pulse", {})).toBe(`${BRAND} ● ${LABEL}`);
		expect(buildTerminalTitleWithState(LABEL, "working", 8, true, "linux", "pulse", {})).toBe(`${BRAND} ○ ${LABEL}`);
	});

	it("cycles the selected style on Windows too", () => {
		expect(buildTerminalTitleWithState(LABEL, "working", 0, true, "win32", "dots")).toBe(`${BRAND} ⠁ ${LABEL}`);
		expect(buildTerminalTitleWithState(LABEL, "working", 0, true, "win32", "pulse")).toBe(`${BRAND} ○ ${LABEL}`);
		expect(buildTerminalTitleWithState(LABEL, "working", 0, true, "win32", "line")).toBe(`${BRAND} - ${LABEL}`);
	});

	it("keeps a static colon under WSL regardless of style", () => {
		const wslEnv = { WSL_DISTRO_NAME: "Ubuntu" };
		expect(buildTerminalTitleWithState(LABEL, "working", 0, true, "linux", "braille", wslEnv)).toBe(
			`${BRAND} : ${LABEL}`,
		);
		expect(buildTerminalTitleWithState(LABEL, "working", 1, true, "linux", "dots", wslEnv)).toBe(
			`${BRAND} : ${LABEL}`,
		);
		expect(buildTerminalTitleWithState(undefined, "working", 1, true, "linux", "line", wslEnv)).toBe(`${BRAND} :`);
	});
});

// Regression coverage for the shutdown-leak bug (PR #4451): the run-state
// `working` spinner arms a periodic `setInterval` that, on every tick, re-emits
// the terminal title as an OSC-0 write (`ESC]0;<title>BEL`). If that interval is
// not cleared on teardown, a pending tick can fire AFTER the shell title was
// restored, leaving the parent shell tab reading `S ⠋ …` post-exit.
// `disposeTerminalTitleState()` (now wired into `InteractiveMode.shutdown()`)
// must stop the timer so no further OSC-title write reaches stdout.
//
// The contract is pinned at the observable sink — `process.stdout.write` — not
// at the timer plumbing. Two seams are opened so the real write path runs under
// `bun test`, mirroring the sibling `terminal title runtime` suite:
//   - `isTerminalHeadless()` defaults to true in the test runtime and short-
//     circuits `setTerminalTitle` before any write; opt out with
//     `setTerminalHeadless(false)` and restore it.
//   - `setTerminalTitle` (and the spinner start) also no-op unless
//     `process.stdout.isTTY`; force it true and restore.
// `vi.useFakeTimers()` makes the real 80ms interval advanceable without a
// wall-clock wait, so the test is fully deterministic.

/** Titles observed through either sink (OSC writes plus the native title mock). */
function observedTitles(writes: string[], windowsTitleMock: WindowsConsoleTitleMock | undefined): string[] {
	const osc = writes
		.map(payload => /\x1b\]0;([\s\S]*?)\x07/.exec(payload)?.[1])
		.filter((t): t is string => t !== undefined);
	return [...osc, ...(windowsTitleMock?.titles ?? [])];
}

function resetObserved(writes: string[], windowsTitleMock: WindowsConsoleTitleMock | undefined): void {
	writes.length = 0;
	if (windowsTitleMock) windowsTitleMock.titles.length = 0;
}

describe("disposeTerminalTitleState", () => {
	let writes: string[] = [];
	let prevHeadless = false;
	let ttyDescriptor: PropertyDescriptor | undefined;
	let windowsTitleMock: WindowsConsoleTitleMock;
	// WSL and VS Code keep the working title static; hide the host's markers so the spinner ticks.
	const wslEnvKeys = ["WSL_DISTRO_NAME", "WSL_INTEROP", "TERM_PROGRAM", "VSCODE_PID"] as const;
	let savedWslEnv: Record<string, string | undefined> = {};

	/** Titles observed through either sink (OSC writes plus the native title mock). */
	const titles = () => [
		...writes.map(payload => /\x1b\]0;([\s\S]*?)\x07/.exec(payload)?.[1]).filter((t): t is string => t !== undefined),
		...windowsTitleMock.titles,
	];
	const reset = () => {
		writes.length = 0;
		windowsTitleMock.titles.length = 0;
	};
	/** Titles emitted while the clock advances by `ms`. */
	const ticked = (ms: number) => {
		reset();
		vi.advanceTimersByTime(ms);
		return titles();
	};

	beforeEach(() => {
		vi.useFakeTimers();
		savedWslEnv = Object.fromEntries(wslEnvKeys.map(key => [key, Bun.env[key]]));
		for (const key of wslEnvKeys) delete Bun.env[key];
		prevHeadless = setTerminalHeadless(false);
		ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
		Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
		windowsTitleMock = mockWindowsConsoleTitle();
		windowsTitleMock.succeeds = true;
		writes = [];
		spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
			writes.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk as Uint8Array));
			return true;
		});
		// A known state from the public API: the UI owns the terminal (the previous teardown
		// latched it off), a fresh session base, run state idle.
		initTerminalTitleState();
		setTerminalTitleSpinnerStyle("braille");
		setTerminalTitleSpinnerInterval(DEFAULT_SPINNER_INTERVAL_MS);
		setTerminalTitlePrefix("");
		setSessionTerminalTitle("my-project");
		setTerminalTitleState("idle");
		reset();
	});

	afterEach(() => {
		// A started interval must never leak between tests.
		disposeTerminalTitleState();
		spyOn(process.stdout, "write").mockRestore();
		windowsTitleMock.restore();
		if (ttyDescriptor) Object.defineProperty(process.stdout, "isTTY", ttyDescriptor);
		else Reflect.deleteProperty(process.stdout, "isTTY");
		setTerminalHeadless(prevHeadless);
		vi.useRealTimers();
		for (const key of wslEnvKeys) {
			const value = savedWslEnv[key];
			if (value === undefined) delete Bun.env[key];
			else Bun.env[key] = value;
		}
	});

	it("stops the spinner so no further OSC-title write fires on a tick after dispose", () => {
		setTerminalTitleState("working");
		// Control: the live interval does write, so the silence after dispose is meaningful.
		expect(ticked(400).length).toBeGreaterThan(0);
		disposeTerminalTitleState();
		expect(ticked(4000)).toEqual([]);
	});

	it("latches: a direct setTerminalTitle after dispose cannot write the shell's tab", () => {
		// `setTerminalTitle` is EXPORTED and writes OSC/Win32 straight out, so it
		// bypasses the composed-state path entirely. A direct importer firing from
		// a delayed callback after teardown — the same window the spinner latch
		// covers — would otherwise land in the parent shell's tab, whose title
		// `popTerminalTitle()` has already restored.

		// Control: before dispose the sink really does write, so the silence below
		// is the latch and not a headless/TTY misconfiguration.
		resetObserved(writes, windowsTitleMock);
		setTerminalTitle("live write");
		expect(observedTitles(writes, windowsTitleMock).length).toBeGreaterThan(0);

		disposeTerminalTitleState();

		resetObserved(writes, windowsTitleMock);
		setTerminalTitle("after teardown");
		expect(observedTitles(writes, windowsTitleMock)).toEqual([]);

		// And the latch releases only on the explicit ownership path.
		initTerminalTitleState();
		resetObserved(writes, windowsTitleMock);
		setTerminalTitle("owned again");
		expect(observedTitles(writes, windowsTitleMock).length).toBeGreaterThan(0);
	});

	it("latches: a run-state change after dispose cannot re-arm the spinner", () => {
		// CONTRACT: dispose is teardown, not a pause. `InteractiveMode.shutdown()`
		// calls `disposeTerminalTitleState()` and `popTerminalTitle()` BEFORE
		// `this.stop()` unsubscribes the session, so in that window a live
		// `#handleAgentStart` can still call `setTerminalTitleState("working")`.
		// If dispose only stops the timer, that call re-arms it and a tick writes
		// `S ⠋ …` into the parent shell's tab — the exact leak the ordering
		// comment in `shutdown()` claims to prevent.
		disposeTerminalTitleState();

		resetObserved(writes, windowsTitleMock);
		setTerminalTitleState("working");
		for (const release of [() => setExtensionTerminalTitle(""), () => setSessionTerminalTitle("next")]) {
			setExtensionTerminalTitle("owned");
			setTerminalTitleState("working");
			expect(vi.getTimerCount()).toBe(0);
			release();
			expect(ticked(DEFAULT_SPINNER_INTERVAL_MS)).toHaveLength(1);
		}
	});

	it.each([
		// `shutdown()` disposes before `stop()` unsubscribes the session, so a live
		// `#handleAgentStart` can still set `working`; dispose is teardown, not a pause.
		{ label: "a run-state change", change: () => setTerminalTitleState("working") },
		// Routine session updates (rename, cwd change, an extension `newSession()` resuming past its
		// `await`) can land after shutdown; only `initTerminalTitleState` releases the latch.
		{ label: "a routine session title update", change: () => setSessionTerminalTitle("late-async-session") },
	])("latches: $label after dispose writes nothing and re-arms no spinner", ({ change }) => {
		setTerminalTitleState("working");
		disposeTerminalTitleState();
		reset();
		change();
		expect(titles()).toEqual([]);
		// Assert on the timer too: the write latch would hide an interval re-armed past shutdown.
		expect(vi.getTimerCount()).toBe(0);
		expect(ticked(4000)).toEqual([]);
	});

	it("re-emits on ownership release even when the new session's title is unchanged", () => {
		// After `popTerminalTitle()` the runtime does not know what is on screen, so the first
		// post-release write must not be deduped against a pre-dispose title.
		setSessionTerminalTitle("same-session");
		disposeTerminalTitleState();
		reset();
		initTerminalTitleState();
		setSessionTerminalTitle("same-session");

		expect(observedTitles(writes, windowsTitleMock).some(title => title.includes("same-session"))).toBe(true);
	});

	it("emits the selected glyph set on the next spinner tick", () => {
		setTerminalTitleSpinnerStyle("line");
		setTerminalTitleState("working");
		resetObserved(writes, windowsTitleMock);

		vi.advanceTimersByTime(400);

		const titles = observedTitles(writes, windowsTitleMock);
		expect(titles.length).toBeGreaterThan(0);
		for (const title of titles) {
			expect(title).toContain("my-project");
			expect(title).toMatch(/^S [-\\|/] my-project$/);
			expect(title).not.toContain("⠋");
		}
	});

	it("falls back to braille for an unknown style", () => {
		setTerminalTitleSpinnerStyle("line");
		setTerminalTitleSpinnerStyle("nope");
		setTerminalTitleState("working");
		resetObserved(writes, windowsTitleMock);

		vi.advanceTimersByTime(DEFAULT_SPINNER_INTERVAL_MS * 2);

		const titles = observedTitles(writes, windowsTitleMock);
		expect(titles.length).toBeGreaterThan(0);
		expect(titles.some(title => title?.includes("⠋") || title?.includes("⠙"))).toBe(true);
	});

	it("emits pulse frames on live ticks", () => {
		setTerminalTitleSpinnerStyle("pulse");
		setTerminalTitleState("working");
		resetObserved(writes, windowsTitleMock);

		vi.advanceTimersByTime(400);

		const titles = observedTitles(writes, windowsTitleMock);
		expect(titles.length).toBeGreaterThan(0);
		for (const title of titles) {
			expect(title).toContain("my-project");
			expect(title).toMatch(/^S [○◔◑◕●] my-project$/);
		}
	});

	it("releases the latch and re-arms a live spinner when the terminal is claimed again", () => {
		// Releasing the flag alone would leave a stopped timer behind `working`: a frozen frame.
		setTerminalTitleState("working");
		disposeTerminalTitleState();
		reset();
		initTerminalTitleState();
		setSessionTerminalTitle("next-session");
		expect(titles().some(title => title.includes("next-session"))).toBe(true);
		expect(ticked(400).length).toBeGreaterThan(0);
	});

	it.each([
		{ style: "line", pattern: /^S [-\\|/] my-project$/ },
		{ style: "pulse", pattern: /^S [○◔◑◕●] my-project$/ },
	])("emits the $style glyph set on live spinner ticks", ({ style, pattern }) => {
		setTerminalTitleSpinnerStyle(style);
		setTerminalTitleState("working");
		const emitted = ticked(400);
		expect(emitted.length).toBeGreaterThan(0);
		for (const title of emitted) expect(title).toMatch(pattern);
	});

	it("falls back to the centered default for an unknown style", () => {
		setTerminalTitleSpinnerStyle("line");
		setTerminalTitleSpinnerStyle("nope");
		setTerminalTitleState("working");
		expect(ticked(DEFAULT_SPINNER_INTERVAL_MS * 2).some(title => title.includes("⠸") || title.includes("⢰"))).toBe(
			true,
		);
	});

	it("ticks at the configured interval, re-arming a live spinner on change", () => {
		setTerminalTitleState("working");
		setTerminalTitleSpinnerInterval(1000);
		reset();
		// Nothing before the new period elapses, though the default period passed several times.
		vi.advanceTimersByTime(999);
		expect(titles()).toEqual([]);
		vi.advanceTimersByTime(1);
		expect(titles()).toHaveLength(1);
		vi.advanceTimersByTime(1000);
		expect(titles()).toHaveLength(2);
	});

	it("pins a static ':' working separator and schedules no timer at interval 0", () => {
		setTerminalTitleSpinnerInterval(0);
		reset();
		setTerminalTitleState("working");

		expect(observedTitles(writes, windowsTitleMock)).toEqual(["S : my-project"]);
		expect(vi.getTimerCount()).toBe(0);
		expect(ticked(DEFAULT_SPINNER_INTERVAL_MS * 10)).toEqual([]);
		// Other states are unaffected by the static spinner.
		setTerminalTitleState("idle");
		expect(observedTitles(writes, windowsTitleMock)).toEqual(["S > my-project"]);
	});

	it("clears the title before popping the saved one on shutdown", () => {
		// Without a title stack the pop is ignored, so the clear takes storoslop's title off; with one,
		// the pop must come last or the clear would wipe the restored title.
		disposeTerminalTitleState();
		popTerminalTitle();
		expect(writes).toEqual(["\x1b]0;\x07\x1b[23;2t"]);
	});

	it("restores the initial Windows console title on teardown and does not overwrite it on pop", () => {
		const originalPlatform = process.platform;
		try {
			Object.defineProperty(process, "platform", { value: "win32", configurable: true });
			windowsTitleMock.current = "original-shell-title";
			initTerminalTitleState();
			setSessionTerminalTitle("running-session");
			expect(native.titles).toContain("S > running-session");

			reset();
			// The `InteractiveMode.shutdown()` order: dispose, then pop.
			disposeTerminalTitleState();
			expect(windowsTitleMock.titles.at(-1)).toBe("original-shell-title");
			// ConPTY applies OSC 0 as a console-title set: the clear would blank the restore.
			popTerminalTitle();
			expect(writes).toEqual([]);
			expect(windowsTitleMock.titles.at(-1)).toBe("original-shell-title");
		} finally {
			Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
		}
	});
});

// Tern names storoslop's directory in its composer bar from the OSC 7 storoslop writes, as
// it does for a shell's prompt; other terminals must not hear it.
describe("reporting the session to Tern", () => {
	const OSC7 = /\x1b\]7;([^\x07]*)\x07/g;
	let writes = "";
	let stdoutSpy: { mockRestore(): void } | undefined;
	let prevHeadless = false;
	let ttyDescriptor: PropertyDescriptor | undefined;
	let prevTermProgram: string | undefined;

	beforeEach(() => {
		prevHeadless = setTerminalHeadless(false);
		ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
		Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
		prevTermProgram = Bun.env.TERM_PROGRAM;
		Bun.env.TERM_PROGRAM = "tern";
		writes = "";
		stdoutSpy = spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
			writes += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk as Uint8Array);
			return true;
		});
		initTerminalTitleState();
	});

	afterEach(() => {
		disposeTerminalTitleState();
		stdoutSpy?.mockRestore();
		if (ttyDescriptor) Object.defineProperty(process.stdout, "isTTY", ttyDescriptor);
		else Reflect.deleteProperty(process.stdout, "isTTY");
		if (prevTermProgram === undefined) delete Bun.env.TERM_PROGRAM;
		else Bun.env.TERM_PROGRAM = prevTermProgram;
		setTerminalHeadless(prevHeadless);
	});

	it.skipIf(process.platform === "win32")("reports the directory with OSC 7 when it changes", () => {
		let cwd = "/work/my project";
		setTerminalSessionSource({ file: () => undefined, cwd: () => cwd });
		// Retitling in the same directory says nothing new.
		setSessionTerminalTitle("my-project");
		cwd = "/work/other";
		setSessionTerminalTitle("my-project");
		expect([...writes.matchAll(OSC7)].map(match => match[1])).toEqual([
			`file://${os.hostname()}/work/my%20project`,
			`file://${os.hostname()}/work/other`,
		]);
	});

	it("reports nothing to other terminals", () => {
		Bun.env.TERM_PROGRAM = "ghostty";
		setTerminalSessionSource({ file: () => undefined, cwd: () => "/work/other" });
		setSessionTerminalTitle("my-project");
		expect(writes).not.toContain("\x1b]7;");
	});
});
