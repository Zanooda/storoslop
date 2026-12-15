import type { Model } from "@oh-my-pi/pi-ai";
import { type DelegationBias, resolveDelegationBias } from "@oh-my-pi/pi-catalog/compat/delegation";
import type { ToolSession } from "..";

export type TaskEagerSetting = "default" | "preferred" | "always";

export interface EagerTaskPolicy {
	/** Whether the prompt renders the eager-task guidance block. */
	eagerTasks: boolean;
	/** Whether the hard MUST wording and first-turn prelude apply. */
	eagerTasksAlways: boolean;
}

/**
 * Delegation bias of the session's active model, for tool descriptions that
 * nudge toward subagents; `balanced` before a model is bound.
 */
export function sessionDelegationBias(session: ToolSession): DelegationBias {
	return delegationBiasForModel(session.getActiveModel?.());
}

/** Delegation bias of a bound model, or `balanced` before one is bound. */
export function delegationBiasForModel(model: Model | undefined): DelegationBias {
	return model ? resolveDelegationBias(model) : "balanced";
}

/**
 * Effective eager-task policy for the main agent. `task.eager: default` follows the
 * model's delegation bias, so an eager model gets the same hard guidance and
 * first-turn prelude as `task.eager: always`.
 */
export function resolveEagerTaskPolicy(setting: TaskEagerSetting, bias: DelegationBias): EagerTaskPolicy {
	const eagerFromModel = setting === "default" && bias === "eager";
	return {
		eagerTasks: setting !== "default" || eagerFromModel,
		eagerTasksAlways: setting === "always" || eagerFromModel,
	};
}
