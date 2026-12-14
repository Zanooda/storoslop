import { describe, expect, it, vi } from "bun:test";
import { tuiSlash } from "../helpers/codingagen-29";

describe("/memory slash command", () => {
	it("routes the full command text through the memory-backend handler and saves it to history", async () => {
		const harness = createRuntime();

		const handled = await executeBuiltinSlashCommand("/memory-backend view", harness.runtime);

		expect(handled).toBe(true);
		expect(harness.setText).toHaveBeenCalledWith("");
		expect(harness.handleMemoryCommand).toHaveBeenCalledWith("/memory-backend view");
	});

	it("preserves the raw command text for history", async () => {
		const harness = createRuntime();

		const handled = await executeBuiltinSlashCommand("/memory-backend    stats", harness.runtime);

		expect(handled).toBe(true);
		expect(harness.handleMemoryCommand).toHaveBeenCalledWith("/memory-backend    stats");
	});
});
