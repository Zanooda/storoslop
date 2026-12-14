import { $env } from "@oh-my-pi/pi-utils";
import { AUTOPROMPT_MAX_RECURSION_DEPTH, isAutopromptAgentName } from "../autoprompt/governance";
import type { ToolSession } from "../tools/registry";
import { cfgTaskMaxRecursionDepth } from "./settings";
import { canSpawnAtDepth } from "./types";

/** Default agent used when a session has unrestricted spawning. */
export const DEFAULT_SPAWN_AGENT = "task";

/** Spawn policy derived from a parent agent's `spawns` frontmatter. */
export interface ResolvedSpawnPolicy {
	/** True when at least one subagent may be spawned. */
	enabled: boolean;
	/** Agent used when the caller omits the agent field. */
	defaultAgent: string;
	/** Explicitly allowed agents, or `null` when the policy is unrestricted. */
	allowedAgents: readonly string[] | null;
	/** Text used in spawn rejection messages. */
	allowedErrorText: string;
	/** Backtick-quoted explicit agents for prompt descriptions. */
	allowedPromptText?: string;
}

/** Resolves spawn frontmatter into the default and prompt/error surfaces. */
export function resolveSpawnPolicy(parentSpawns: string | boolean | null | undefined): ResolvedSpawnPolicy {
	let normalized: string;
	if (parentSpawns === false) {
		normalized = "";
	} else if (parentSpawns === true || parentSpawns === null || parentSpawns === undefined) {
		normalized = "*";
	} else {
		normalized = parentSpawns.trim();
	}

	if (normalized === "*") {
		return {
			enabled: true,
			defaultAgent: DEFAULT_SPAWN_AGENT,
			allowedAgents: null,
			allowedErrorText: "any agent",
		};
	}

	if (normalized === "") {
		return {
			enabled: false,
			defaultAgent: DEFAULT_SPAWN_AGENT,
			allowedAgents: [],
			allowedErrorText: "none (spawns disabled for this agent)",
		};
	}

	const allowed = normalized
		.split(",")
		.map(entry => entry.trim())
		.filter(Boolean);
	if (allowed.length === 0) {
		return {
			enabled: false,
			defaultAgent: DEFAULT_SPAWN_AGENT,
			allowedAgents: [],
			allowedErrorText: "none (spawns disabled for this agent)",
		};
	}

	return {
		enabled: true,
		defaultAgent: allowed[0] ?? DEFAULT_SPAWN_AGENT,
		allowedAgents: allowed,
		allowedErrorText: allowed.join(", "),
		allowedPromptText: allowed.map(name => `\`${name}\``).join(", "),
	};
}

/**
 * Whether Autoprompt (`ap-*`) agents are visible and spawnable for this session:
 * either an `/autoprompt` run is active on the session, or the caller is an
 * Autoprompt coordinator whose spawn allowlist explicitly names `ap-*` agents.
 */
export function isAutopromptSpawningActive(
	session: Pick<ToolSession, "getAutopromptState" | "getSessionSpawns">,
): boolean {
	if (session.getAutopromptState?.()?.enabled === true) return true;
	const policy = resolveSpawnPolicy(session.getSessionSpawns());
	return policy.allowedAgents !== null && policy.allowedAgents.some(isAutopromptAgentName);
}

/**
 * Effective recursion depth ceiling for spawning. Normal sessions respect the
 * configured `task.maxRecursionDepth`; active Autoprompt runs lift a positive
 * cap to {@link AUTOPROMPT_MAX_RECURSION_DEPTH} so L0 -> L1 -> L2 -> L3/L4
 * works without weakening the default for regular sessions. Explicit `0`
 * (disabled) and `< 0` (unlimited) are preserved verbatim.
 */
export function effectiveMaxRecursionDepth(configured: number, autopromptActive: boolean): number {
	if (!autopromptActive || configured <= 0) return configured;
	return Math.max(configured, AUTOPROMPT_MAX_RECURSION_DEPTH);
}

/** Why a session cannot use an agent kind under its depth, recursion, and spawn policy. */
export function spawnDenial(
	session: Pick<ToolSession, "settings" | "taskDepth" | "getSessionSpawns" | "getAutopromptState">,
	agent: string,
	blockedAgent = $env.PI_BLOCKED_AGENT,
): string | undefined {
	const autopromptActive = isAutopromptSpawningActive(session);
	if (isAutopromptAgentName(agent) && !autopromptActive) {
		return `Autoprompt agent '${agent}' is only available during an active /autoprompt run.`;
	}
	const depth = session.taskDepth ?? 0;
	const maxDepth = effectiveMaxRecursionDepth(cfgTaskMaxRecursionDepth.get(session.settings), autopromptActive);
	if (!canSpawnAtDepth(maxDepth, depth)) {
		return `Cannot spawn another agent at task depth ${depth}; maximum depth is ${maxDepth}.`;
	}
	if (blockedAgent && blockedAgent === agent) {
		return `Cannot spawn ${blockedAgent} agent from within itself (recursion prevention). Use a different agent type.`;
	}
	const policy = resolveSpawnPolicy(session.getSessionSpawns());
	if (!policy.enabled || (policy.allowedAgents !== null && !policy.allowedAgents.includes(agent))) {
		return `Cannot spawn '${agent}'. Allowed: ${policy.allowedErrorText}`;
	}
}

/**
 * Whether the `scout` agent is spawnable in a session: not disabled via
 * `task.disabledAgents`, and permitted by the session spawn policy.
 */
export function isScoutSpawnable(
	disabledAgents: readonly string[] | undefined,
	spawns: string | boolean | null | undefined,
): boolean {
	if (disabledAgents?.includes("scout")) return false;
	const policy = resolveSpawnPolicy(spawns);
	if (!policy.enabled) return false;
	return policy.allowedAgents === null || policy.allowedAgents.includes("scout");
}
