/**
 * Autoprompt run governance: the mission ledger, roadmap, gate log, and
 * runtime completion-gate evaluation.
 *
 * Ported from Spielewoy/autoprompt-skill (MIT, Copyright 2026 Spielewoy);
 * statoslop-native adaptation.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getAgentDir, isEnoent, prompt } from "@oh-my-pi/pi-utils";
import autopromptContinuationTemplate from "../prompts/autoprompt/continuation.md" with { type: "text" };
import type { AutopromptMode } from "./args";

export interface AutopromptRunState {
	/** Absolute path to the run's governance root (never the working tree). */
	root: string;
	/** SHA-256 of `PROMPTS.txt`, hex. */
	promptsHash: string;
	/** UTF-8 byte length of `PROMPTS.txt`. */
	promptsBytes: number;
	/** Nonce carried in every brief; a mismatch is INVALID-BRIEF. */
	nonce: string;
}

export interface AutopromptActiveState {
	enabled: boolean;
	run: AutopromptRunState;
	mode: AutopromptMode;
	maxSubs: number;
}

export interface AutopromptCompletionStatus {
	done: boolean;
	reasons: string[];
	hasRoadmap: boolean;
	openItems: number;
	hasGoalCheckPass: boolean;
}

export const PROMPTS_FILE = "PROMPTS.txt";
export const ROADMAP_FILE = "ROADMAP.md";
export const GATELOG_FILE = "GATELOG.md";

/** Agent name prefix for bundled Autoprompt personas. */
export const AUTOPROMPT_AGENT_PREFIX = "ap-";

/** Mode identifier persisted in session `mode_change` entries. */
export const AUTOPROMPT_MODE_NAME = "autoprompt";

/** Effective subagent recursion depth during an Autoprompt run (L0 -> L1 -> L2 -> L3/L4). */
export const AUTOPROMPT_MAX_RECURSION_DEPTH = 3;

export function isAutopromptAgentName(name: string | undefined): boolean {
	return typeof name === "string" && name.startsWith(AUTOPROMPT_AGENT_PREFIX);
}

function hash8(input: string): string {
	return Bun.hash(input).toString(16).padStart(8, "0");
}

/** Create a fresh (empty) run root under `<agentDir>/autoprompt/runs/`. */
export async function createRunState(mission: string): Promise<AutopromptRunState> {
	const agentDir = getAgentDir();
	const base = path.join(agentDir, "autoprompt", "runs", `${Date.now()}-${hash8(mission)}`);
	await fs.mkdir(base, { recursive: true });

	await Promise.all([
		Bun.write(path.join(base, PROMPTS_FILE), mission.endsWith("\n") ? mission : `${mission}\n`),
		Bun.write(path.join(base, ROADMAP_FILE), ""),
		Bun.write(path.join(base, GATELOG_FILE), ""),
	]);

	const promptsPath = path.join(base, PROMPTS_FILE);
	const promptsBytes = await fs.stat(promptsPath).then(s => s.size);
	const promptsHash = await sha256Hex(promptsPath);

	return { root: base, promptsHash, promptsBytes, nonce: hash8(mission) };
}

async function sha256Hex(filePath: string): Promise<string> {
	const bytes = await Bun.file(filePath).arrayBuffer();
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Append one line-ish block to a file inside the governance `root`.
 * Throws when the resolved path escapes `root` (containment guard).
 */
export async function appendGatewayArtifact(root: string, file: string, text: string): Promise<string> {
	const resolved = path.resolve(root, file);
	const rootResolved = path.resolve(root);
	if (!resolved.startsWith(rootResolved + path.sep) && resolved !== rootResolved) {
		throw new Error(`Autoprompt governance write escaped the run root: ${file}`);
	}
	const block = text.endsWith("\n") ? text : `${text}\n`;
	await fs.appendFile(resolved, block);
	return resolved;
}

/**
 * Append a GATELOG gate row. `status` anchored, then free text on the next line.
 */
export async function appendGate(root: string, row: { status: string; note?: string }): Promise<void> {
	const line = `[${new Date().toISOString()}] ${row.status}${row.note ? ` — ${row.note}` : ""}`;
	await appendGatewayArtifact(root, GATELOG_FILE, line);
}

/**
 * Construct the mission pointer block every brief verifies before acting.
 * Always carries the absolute path under the governance root so workers do not
 * look for `PROMPTS.txt` inside the target repository cwd.
 */
export function missionPointer(state: AutopromptRunState): string {
	return `path=${path.join(state.root, PROMPTS_FILE)} hash=sha256:${state.promptsHash} bytes=${state.promptsBytes} nonce=${state.nonce}`;
}

const OPEN_CHECKBOX_RE = /^\s*[-*]\s*\[\s\]/;
const OPEN_TABLE_STATUS_RE =
	/^\s*\|[^|]*\|.*\|\s*(?:OPEN|PENDING|TODO|IN[_ -]?PROGRESS|UNSTARTED|BLOCKED|FAIL|FAILED|PARTIAL)\s*\|/i;
const GOAL_CHECK_PASS_RE =
	/\b(?:ap-goal-checker|goal[-_ ]?check(?:er)?)\b[^\n]*\b(?:PASS(?:ED)?|APPROV(?:E|ED)|ACCEPTED)\b|\b(?:PASS(?:ED)?|APPROV(?:E|ED)|ACCEPTED)\b[^\n]*\b(?:ap-goal-checker|goal[-_ ]?check(?:er)?)\b|\bAutoprompt\s+DONE\b/i;
const TERMINAL_FAILURE_RE = /(?:^|\n)\s*(?:\*\*|__)?(?:Autoprompt\s+)?FAILED\s*:/im;

async function readOptionalFile(filePath: string): Promise<string> {
	try {
		return await Bun.file(filePath).text();
	} catch (err) {
		if (isEnoent(err)) return "";
		throw err;
	}
}

/**
 * Deterministic completion gate for an active Autoprompt run:
 * verifies `ROADMAP.md` exists with zero open items and `GATELOG.md` records
 * a final `ap-goal-checker` PASS verdict.
 */
export async function evaluateAutopromptCompletion(run: AutopromptRunState): Promise<AutopromptCompletionStatus> {
	const [roadmapText, gatelogText] = await Promise.all([
		readOptionalFile(path.join(run.root, ROADMAP_FILE)),
		readOptionalFile(path.join(run.root, GATELOG_FILE)),
	]);

	const reasons: string[] = [];
	const hasRoadmap = roadmapText.trim().length > 0;
	let openItems = 0;

	if (!hasRoadmap) {
		reasons.push("ROADMAP.md is empty — the scope wave has not produced an approved roadmap yet.");
	} else {
		for (const line of roadmapText.split("\n")) {
			if (OPEN_CHECKBOX_RE.test(line) || OPEN_TABLE_STATUS_RE.test(line)) {
				openItems++;
			}
		}
		if (openItems > 0) {
			reasons.push(`ROADMAP.md still has ${openItems} open/incomplete item${openItems === 1 ? "" : "s"}.`);
		}
	}

	const hasGoalCheckPass = GOAL_CHECK_PASS_RE.test(gatelogText);
	if (!hasGoalCheckPass) {
		reasons.push("GATELOG.md does not record a final `ap-goal-checker` PASS verdict yet.");
	}

	return {
		done: reasons.length === 0,
		reasons,
		hasRoadmap,
		openItems,
		hasGoalCheckPass,
	};
}

/** Detect an explicit terminal `FAILED:` verdict in the conductor's final assistant text. */
export function isAutopromptTerminalFailureText(text: string): boolean {
	return TERMINAL_FAILURE_RE.test(text);
}

/** Render the hidden continuation reminder injected when L0 yields before the gate passes. */
export function renderAutopromptContinuationPrompt(run: AutopromptRunState, reasons: readonly string[]): string {
	return prompt.render(autopromptContinuationTemplate, {
		root: run.root,
		reasons: [...reasons],
	});
}

/** Reconstruct persisted `AutopromptActiveState` from a `mode_change` entry's `data` payload. */
export function parseAutopromptModeData(data: Record<string, unknown> | undefined): AutopromptActiveState | undefined {
	if (!data) return undefined;
	const root = data.root;
	const promptsHash = data.promptsHash;
	const promptsBytes = data.promptsBytes;
	const nonce = data.nonce;
	const mode = data.mode;
	const maxSubs = data.maxSubs;
	if (
		typeof root !== "string" ||
		typeof promptsHash !== "string" ||
		typeof promptsBytes !== "number" ||
		typeof nonce !== "string" ||
		(mode !== "tokensaver" && mode !== "wide" && mode !== "custom") ||
		typeof maxSubs !== "number"
	) {
		return undefined;
	}
	return {
		enabled: true,
		run: { root, promptsHash, promptsBytes, nonce },
		mode,
		maxSubs,
	};
}
