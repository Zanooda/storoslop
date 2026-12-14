/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Fork: the single onboarding step. This tool only talks to the bundled
 * "storoslop" provider, so instead of a provider picker the user brings their
 * own storoslop API key. The provider wire contract lives in
 * `packages/catalog/src/compat/rules/providers/storoslop.kdl`; the models
 * config persists only the credential, so model updates ship with the build.
 */
import * as path from "node:path";
import { type JSXNode, signal, untrack } from "@oh-my-pi/pi-tui";
import { getAgentDir } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
import { getKeybindings } from "../../../config/keybindings/keybindings";
import { matchesSelectCancel } from "../../../config/keybindings/matchers";
import { applyEdit, type LineValue } from "../../overlays/panels/common";
import { editLine } from "../../overlays/settings/line-edit";
import "../../styles/setup";
import type { SetupScene } from "../types";

const STOROSLOP_PROVIDER = "storoslop";
const STOROSLOP_BASE_URL = "http://slop.storo.cloud:4000/v1";

/**
 * Persist the storoslop credential into the models config, merging with any
 * existing providers so unrelated user entries survive. Any previous
 * full-provider definition (old builds wrote baseUrl/api/models here) is
 * reduced to the credential: baseUrl/api remain only as explicit user
 * overrides, and the stale per-model list is dropped — the bundled catalog
 * is the model roster now.
 */
export async function saveStoroslopProvider(apiKey: string, agentDir: string = getAgentDir()): Promise<void> {
	const filePath = path.join(agentDir, "models.yml");
	let existing: { providers?: Record<string, Record<string, unknown>> } = { providers: {} };
	try {
		const raw = await Bun.file(filePath).text();
		if (raw.trim()) {
			const parsed = YAML.parse(raw);
			if (parsed && typeof parsed === "object") existing = parsed as typeof existing;
		}
	} catch {
		// No existing models config — start fresh.
	}
	const providers = { ...(existing.providers ?? {}) };
	const previous = providers[STOROSLOP_PROVIDER];
	const keepBaseUrl = previous?.baseUrl && previous.baseUrl !== STOROSLOP_BASE_URL;
	const entry: Record<string, unknown> = { apiKey };
	if (keepBaseUrl) entry.baseUrl = previous.baseUrl;
	if (previous?.api && previous.api !== "openai-completions") entry.api = previous.api;
	providers[STOROSLOP_PROVIDER] = entry;
	await Bun.write(filePath, YAML.stringify({ ...existing, providers }, null, 2));
}

export const storoslopScene: SetupScene = {
	id: "storoslop",
	title: "Set up storoslop",
	subtitle: "Enter your storoslop API key.",
	step: "Sign in",
	minVersion: 1,
	mount(context) {
		const host = context.host;
		const line = signal<LineValue>({ text: "", cursor: 0 });
		const error = signal<string | undefined>(undefined);
		const saving = signal(false);
		let finished = false;

		const submit = async (): Promise<void> => {
			const key = untrack(line).text.trim();
			if (!key) {
				error.set("The API key cannot be empty.");
				return;
			}
			saving.set(true);
			error.set(undefined);
			try {
				await saveStoroslopProvider(key, host.agentDir ?? getAgentDir());
				await host.refreshModels();
				if (finished) return;
				finished = true;
				context.finish("done");
			} catch (cause) {
				saving.set(false);
				error.set(
					`Could not save your storoslop API key: ${cause instanceof Error ? cause.message : String(cause)}`,
				);
			}
		};
		const skip = (): void => {
			if (finished) return;
			finished = true;
			context.finish("skipped");
		};

		return {
			body: (
				<col
					role="omp.setup.storoslop"
					gap="sm"
					term={() => ({ maxLines: context.maxLines() })}
					onKey={key => {
						if (saving()) return true;
						if (getKeybindings().matches(key, "tui.input.submit")) {
							void submit();
							return true;
						}
						if (matchesSelectCancel(key)) {
							skip();
							return true;
						}
						const next = editLine(untrack(line), key);
						if (!next) return false;
						line.set(next);
						return true;
					}}
					onPaste={paste => {
						const { text: value, cursor } = untrack(line);
						const clean = paste.text.replace(/[\r\n]+/g, "");
						line.set({
							text: `${value.slice(0, cursor)}${clean}${value.slice(cursor)}`,
							cursor: cursor + clean.length,
						});
						return true;
					}}
				>
					<text spans={[{ s: "muted", t: "storoslop is the only configured provider for this tool." }]} />
					<text spans={[{ s: "strong", t: "Your storoslop API key:" }]} />
					<input
						prompt="API key: "
						text={() => line().text}
						cursor={() => line().cursor}
						sendable={false}
						onEdit={change => {
							const next = applyEdit(untrack(line), change);
							if (next) line.set(next);
						}}
					/>
					{() => {
						const problem = error();
						return problem ? <text spans={[{ s: "error", t: problem }]} /> : null;
					}}
					<text
						spans={() => [
							{
								s: "dim",
								t: saving() ? "saving…" : "enter save · esc skip",
							},
						]}
					/>
				</col>
			),
		};
	},
};
