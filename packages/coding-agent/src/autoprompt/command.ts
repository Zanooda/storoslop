/**
 * Builtin `/autoprompt` slash command.
 *
 * Ported from Spielewoy/autoprompt-skill (MIT, Copyright 2026 Spielewoy);
 * statoslop-native adaptation. Parses the run controls, creates a fresh
 * governance root, activates Autoprompt session mode (exposing `ap-*` agents,
 * raising effective recursion depth, and enabling the completion gate), and
 * seeds the L0 conductor turn.
 */

import type { SlashCommandRuntime, SlashCommandSpec } from "../slash-commands/types";
import { parseAutopromptArgs } from "./args";
import { createRunState, evaluateAutopromptCompletion } from "./governance";
import { buildAutopromptSeed } from "./orchestrator";

/** The single `/autoprompt` command spec (TUI and ACP share it). */
function createAutopromptSlashCommand(): SlashCommandSpec {
	return {
		name: "autoprompt",
		description: "Run an Autoprompt orchestration: roadmap, parallel lanes, review and verification",
		inlineHint: "[stop | status | mode=tokensaver|wide|custom [max_subs=N] <mission>]",
		allowArgs: true,
		handle: async (command, runtime: SlashCommandRuntime) => {
			const trimmed = command.args.trim();
			if (trimmed === "stop") {
				const active = runtime.session.getAutopromptState();
				if (!active?.enabled) {
					await runtime.output("Autoprompt: no active run.");
					return { consumed: true };
				}
				await runtime.session.setAutopromptState(undefined);
				await runtime.output(`Autoprompt: stopped run ${active.run.root}.`);
				return { consumed: true };
			}
			if (trimmed === "status") {
				const active = runtime.session.getAutopromptState();
				if (!active?.enabled) {
					await runtime.output("Autoprompt: no active run.");
					return { consumed: true };
				}
				const status = await evaluateAutopromptCompletion(active.run);
				const summary = status.done
					? "Completion gate: PASS"
					: `Completion gate: OPEN (${status.reasons.join(" ")})`;
				await runtime.output(
					`Autoprompt active: ${active.run.root} (mode=${active.mode}, max_subs=${active.maxSubs})\n${summary}`,
				);
				return { consumed: true };
			}
			const parsed = parseAutopromptArgs(command.text);
			if ("error" in parsed) {
				await runtime.output(parsed.error);
				return { consumed: true };
			}
			const { mission, mode, maxSubs } = parsed;
			const state = await createRunState(mission);
			await runtime.session.setAutopromptState({
				enabled: true,
				run: state,
				mode,
				maxSubs,
			});
			const promptText = buildAutopromptSeed({ state, mode, maxSubs }, mission);
			await runtime.output(`Autoprompt: created run ${state.root} (mode=${mode}, max_subs=${maxSubs})`);
			return { prompt: promptText };
		},
	};
}

/** The `/autoprompt` command list consumed by the builtin registry. */
export const BUILTIN_AUTOPROMPT_SLASH_COMMANDS: ReadonlyArray<SlashCommandSpec> = [createAutopromptSlashCommand()];
