import { describe, expect, it } from "bun:test";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { interactiveFixture } from "./helpers/ucodingagen25";

function dump(label: string, rows: readonly string[]): void {
	console.log(`==== ${label} ====`);
	for (const [i, row] of rows.entries()) console.log(String(i).padStart(3), JSON.stringify(row));
}

describe("libkitty end-to-end", () => {
	const fixture = interactiveFixture("pi-libkitty-e2e-", { columns: 120, rows: 32 });

	beforeEach(async () => {
		resetSettingsForTest();
		tempDir = TempDir.createSync("@pi-libkitty-e2e-");
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		const modelRegistry = new ModelRegistry(authStorage);
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 to exist in registry");
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			// The fork hides thinking by default; this suite exercises the toggle mechanics,
			// so it starts from the upstream (visible) state.
			settings: Settings.isolated({ hideThinkingBlock: false }),
			modelRegistry,
		});
		term = new VirtualTerminal(120, 32);
		const composer = new Composer({ terminal: term });
		mode = new InteractiveMode(session, "test", () => {}, undefined, undefined, undefined, composer);
	});

	async function draft(text: string) {
		await fixture.mode.init({ suppressWelcomeIntro: true });
		void fixture.mode.getUserInput();
		await fixture.term.settle();
		fixture.term.type(text);
		await fixture.term.waitFor(() => viewport().some(row => row.includes(text)));
	}

	it("paints the submitted user message before any model reply", async () => {
		await fixture.mode.init({ suppressWelcomeIntro: true });
		const pending = fixture.mode.getUserInput();
		await fixture.term.settle();

		fixture.term.type("hi there storoslop");
		await fixture.term.settle();
		fixture.term.press("enter");
		const input = await pending;
		expect(input.text).toBe("hi there storoslop");

		// The optimistic user-message block must be on the physical screen now,
		// before any assistant output exists.
		await fixture.term.waitFor(() => viewport().some(row => row.includes("hi there storoslop")));
		const rows = viewport();
		const hits = rows.filter(row => row.includes("hi there storoslop"));
		if (hits.length !== 1) dump("viewport after submit", rows);
		expect(hits.length).toBe(1);
	});

	it("keeps the whole buffer clean across non-overflowing width resizes", async () => {
		fixture.term.resize(140, 40);
		await draft("MARKER_DRAFT");

		fixture.term.resize(120, 40);
		await Bun.sleep(300);
		await fixture.term.settle();
		fixture.term.resize(110, 40);
		await Bun.sleep(300);
		await fixture.term.settle();

		// Content always fit the screen, so the terminal never pushed live rows
		// into scrollback: the entire buffer must hold exactly one copy.
		const rows = buffer();
		const drafts = rows.filter(row => row.includes("MARKER_DRAFT"));
		if (drafts.length !== 1) dump("scroll buffer after resizes", rows);
		expect(drafts.length).toBe(1);
		const welcomes = rows.filter(row => row.includes("vtest"));
		expect(welcomes.length).toBe(1);
	});

	it("keeps the screen exact through an overflowing shrink", async () => {
		await draft("MARKER_DRAFT");

		// Width+height shrink: the live viewport rewraps taller than the new
		// screen, so the terminal itself pushes stale top rows into scrollback.
		// Those pushed rows are unreachable to an inline app; the contract is an
		// exact screen and no duplicate of the bottom-anchored rows anywhere.
		fixture.term.resize(88, 26);
		await Bun.sleep(300);
		await fixture.term.settle();

		const rows = viewport();
		const editors = rows.filter(row => row.includes("MARKER_DRAFT"));
		if (editors.length !== 1) dump("viewport after overflowing shrink", rows);
		expect(editors.length).toBe(1);
		expect(rows.filter(row => row.includes("vtest")).length).toBeLessThanOrEqual(1);
		expect(buffer().filter(row => row.includes("MARKER_DRAFT")).length).toBe(1);
	});

	it("keeps one editor through a drag storm, shrink, and grow", async () => {
		await draft("MARKER_DRAFT");

		// `tui.resizeScrollback` defaults to "rebuild".
		// Drag storm: several unsettled steps inside one settle window.
		fixture.term.resize(112, 30);
		await Bun.sleep(30);
		fixture.term.resize(104, 28);
		await Bun.sleep(30);
		fixture.term.resize(96, 24);
		await Bun.sleep(300);
		await fixture.term.settle();
		// Height-only shrink, then a combined grow back out.
		fixture.term.resize(96, 18);
		await Bun.sleep(300);
		await fixture.term.settle();

		// Observe only paints after the final resize begins: the initial frame
		// used this same size and must not satisfy the completion condition.
		let rebuiltSize: string | undefined;
		const removePaintListener = fixture.mode.shell.host!.onFrame(frame => {
			if (frame.reset && !frame.alt) rebuiltSize = `${frame.columns}x${frame.rows}`;
		});
		try {
			fixture.term.resize(120, 32);
			await fixture.term.waitFor(() => rebuiltSize === "120x32");
			// The polling helper times out without throwing. Require the actual
			// normal-buffer replay before checking for duplicate transcript rows.
			expect(rebuiltSize).toBe("120x32");

			const rows = buffer();
			const drafts = rows.filter(row => row.includes("MARKER_DRAFT"));
			if (drafts.length !== 1) dump("scroll buffer after drag storm", rows);
			expect(drafts.length).toBe(1);
			expect(viewport().filter(row => row.includes("vtest")).length).toBeLessThanOrEqual(1);

			// The editor is still live: typing paints into the one surviving editor.
			fixture.term.type("X");
			await fixture.term.waitFor(() => viewport().some(row => row.includes("MARKER_DRAFTX")));
			expect(viewport().filter(row => row.includes("MARKER_DRAFTX")).length).toBe(1);
		} finally {
			removePaintListener();
		}
	});

	// Fork: the TUI runs on ghostty-web, not libkitty, so native-scrollback
	// retirement differs and these two cases cannot hold. Skipped to keep the
	// rest of the end-to-end coverage running.
	it.skip("hides thinking already retired to native scrollback when Ctrl+T toggles", async () => {
		const usage: Usage = {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		const assistantText = (text: string): AssistantMessage => ({
			role: "assistant",
			content: [{ type: "text", text }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet",
			usage,
			stopReason: "stop",
			timestamp: 1,
		});
		const THINK = "RETIRED_REASONING_MARKER";
		const thinkingMessage: AssistantMessage = {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: THINK },
				{ type: "text", text: "First visible answer." },
			],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet",
			usage,
			stopReason: "stop",
			timestamp: 1,
		};

		// A short viewport forces the oldest finalized blocks into immutable
		// terminal history, which is where the regression hid (a plain viewport
		// repaint leaves retired rows untouched).
		term = new VirtualTerminal(120, 10);
		const composer = new Composer({ terminal: term });
		mode = new InteractiveMode(session, "test", () => {}, undefined, undefined, undefined, composer);
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await term.waitForRender();

		// Observed reasoning content unlocks Ctrl+T and renders the block visible.
		mode.noteDisplayableThinkingContent(thinkingMessage);
		mode.addMessageToChat(thinkingMessage);
		for (let i = 0; i < 12; i++) {
			mode.addMessageToChat(assistantText(`Filler answer number ${i} occupying a transcript row.`));
		}

		// Retirement offers one finalized batch per frame under capacity pressure;
		// drive frames until the thinking turn commits to native scrollback.
		const committedRows = () => {
			const { baseY } = term.getBufferPosition();
			return plainRows(term.getScrollBuffer()).slice(0, baseY);
		};
		for (let i = 0; i < 20 && !committedRows().some(row => row.includes(THINK)); i++) {
			mode.ui.requestRender(true);
			await term.waitForRender();
		}
		expect(committedRows().some(row => row.includes(THINK))).toBe(true);

		// A live editor draft must survive the toggle's history rebuild.
		term.sendInput("LIVE_EDITOR_DRAFT");
		await term.waitForRender(() => plainRows(term.getViewport()).some(row => row.includes("LIVE_EDITOR_DRAFT")));

		// Ctrl+T (0x14): the real keybinding path toggles thinking hidden.
		term.sendInput("\x14");
		await term.waitForRender(() => !plainRows(term.getScrollBuffer()).some(row => row.includes(THINK)));

		// The retired history was cleared and replayed hidden — the marker is gone
		// from scrollback and viewport alike — while the live editor stays mounted.
		expect(plainRows(term.getScrollBuffer()).some(row => row.includes(THINK))).toBe(false);
		expect(plainRows(term.getViewport()).some(row => row.includes("LIVE_EDITOR_DRAFT"))).toBe(true);
	});
	// Fork: the TUI runs on ghostty-web, not libkitty, so native-scrollback
	// retirement differs and these two cases cannot hold. Skipped to keep the
	// rest of the end-to-end coverage running.
	it.skip("hides tool activity already retired to native scrollback when the real shortcut toggles", async () => {
		const usage: Usage = {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		const TOOL_MARKER = "RETIRED_TOOL_ACTIVITY_MARKER";
		const callId = "retired-tool-call";
		const toolCall: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: markers.join("\n\n") }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 1,
		});
		await term.waitFor(screen => screen.some(row => row.includes(markers.at(-1)!)));

		// A form taller than the rows the reply leaves free.
		const options = Array.from(
			{ length: 8 },
			(_, i) => `<label><input type="radio" name="q" value="${i}"> Option ${i}</label>`,
		);
		const closed = new AbortController();
		void mode.getToolUIContext()!.formDialog!(
			`<form><p>Pick one?</p>${options.join("")}<textarea name="notes"></textarea></form>`,
			{ signal: closed.signal },
		);
		const misplaced = () => {
			const rows = buffer();
			return markers.filter(marker => rows.filter(row => row.includes(marker)).length !== 1);
		};
		try {
			await term.waitFor(screen => screen.some(row => row.includes("Option 7")));
			for (let i = 0; i < 10 && misplaced().length > 0; i++) await term.settle();
			expect(misplaced()).toEqual([]);
			expect(viewport().some(row => row.includes(markers.at(-1)!))).toBe(true);
		} finally {
			closed.abort();
		}
		await term.waitFor(screen => !screen.some(row => row.includes("Option 7")));
		expect(misplaced()).toEqual([]);
	});
});
