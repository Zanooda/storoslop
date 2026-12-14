import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult, AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import type { ToolExample } from "@oh-my-pi/pi-ai";
import { prompt } from "@oh-my-pi/pi-utils";

import { deriveProjectKey, type ProjectKey } from "../memory-files/paths";
import {
	forgetMemory,
	forgetTopicMemory,
	GLOBAL_ENTRY_MAX_CHARS,
	GLOBAL_MEMORY_MAX_CHARS,
	GLOBAL_MEMORY_MAX_ENTRIES,
	listTopicMemories,
	readMemory,
	readTopicMemory,
	writeMemory,
	writeTopicMemory,
} from "../memory-files/store";
import memoryDescription from "../prompts/tools/memory.md" with { type: "text" };
import type { ToolSession } from ".";
import type { OutputMeta } from "./output-meta-format";
import { toolResult } from "./tool-result";

type MemoryDetails = { meta?: OutputMeta } & {
	scope: "global" | "project" | "topic";
	operation: string;
	project?: string;
	topic?: string;
	file?: string;
	removed?: number;
	text?: string;
};

type MemoryOp = "recall" | "write" | "forget" | "status";

const memorySchema = type({
	op: type("string").describe(
		'Operation: "recall" reads saved memory (or a specific `topic`); "write" saves/upserts a durable fact; "forget" removes matching entries (or a whole `topic`); "status" reports memory paths and topics.',
	),
	"scope?": type("string").describe(
		'"project" (default) for this repository\'s memory, or "global" for short cross-repo user preferences & workstation rules (<=240 chars). Ignored when `topic` is set.',
	),
	"key?": type("string").describe(
		"Optional slug key for write (e.g. 'workstation-nice'). Replaces any existing entry with the same key instead of appending.",
	),
	"topic?": type("string").describe(
		"Optional topic slug (e.g. 'mail-infra') for multi-fact cross-repo runbooks stored under ~/.storoslop/memory/topics/<topic>.md and indexed by a 1-line pointer in global MEMORY.md.",
	),
	"entry?": type("string").describe(
		`Durable fact to remember (required for write). Global entries must be a single line <= ${GLOBAL_ENTRY_MAX_CHARS} chars.`,
	),
	"summary?": type("string").describe(
		"Optional 1-line index summary for global MEMORY.md when writing a `topic` file.",
	),
	"match?": type("string").describe(
		"Substring to match when forgetting (required for project/global forget; omit on topic forget to delete the whole topic).",
	),
});

function details(scope: "global" | "project" | "topic", operation: MemoryOp, topic?: string): MemoryDetails {
	return topic ? { scope, operation, topic } : { scope, operation };
}

export class MemoryTool implements AgentTool<typeof memorySchema, MemoryDetails> {
	readonly name = "memory";
	readonly label = "Memory";
	readonly summary = "Save and recall durable per-project, global, and topic memory";
	readonly approval = "write" as const;
	readonly loadMode = "essential" as const;
	readonly strict = true;
	readonly parameters = memorySchema;
	get description(): string {
		return prompt.render(memoryDescription, {});
	}
	readonly examples: readonly ToolExample<typeof memorySchema.infer>[] = [
		{
			caption: "Remember a project convention",
			call: { op: "write", key: "pkg-manager", entry: "Always use pnpm in this repo, never npm." },
		},
		{
			caption: "Save a cross-repo user preference",
			call: {
				op: "write",
				scope: "global",
				key: "workstation-nice",
				entry: "Prefix local builds with nice -n 19 ionice -c3.",
			},
		},
		{
			caption: "Save a cross-repo infra runbook to a topic file",
			call: {
				op: "write",
				topic: "mail-infra",
				summary: "mail.storo.cloud Stalwart/Caddy TLS sync quirks",
				entry: "Caddy certs sync via stalwart-cert-sync.service; reload script uses /etc/stalwart/cert-reload.env.",
			},
		},
		{ caption: "Recall project + global memory", call: { op: "recall" } },
		{ caption: "Recall a topic runbook", call: { op: "recall", topic: "mail-infra" } },
		{ caption: "Forget an outdated rule", call: { op: "forget", match: "use pnpm" } },
	];

	constructor(private readonly session: ToolSession) {}

	async #scopeProject(scope: "project" | "global"): Promise<ProjectKey | null> {
		return scope === "global" ? null : deriveProjectKey(this.session.cwd);
	}

	async execute(
		_toolCallId: string,
		params: typeof memorySchema.infer,
		_signal?: AbortSignal,
		_onUpdate?: AgentToolUpdateCallback<MemoryDetails>,
	): Promise<AgentToolResult<MemoryDetails>> {
		const topic = params.topic?.trim() || undefined;
		const scope = params.scope === "global" ? "global" : "project";
		const op: MemoryOp =
			params.op === "write" || params.op === "forget" || params.op === "status" ? params.op : "recall";

		try {
			if (topic) {
				if (op === "write") {
					const entry = params.entry?.trim();
					if (!entry) {
						return toolResult(details("topic", op, topic))
							.error(true)
							.text("memory write requires an `entry`")
							.done();
					}
					const result = await writeTopicMemory(topic, entry, {
						key: params.key,
						summary: params.summary,
					});
					return toolResult(details("topic", op, result.topic))
						.text(`Remembered topic "${result.topic}" (indexed in global MEMORY.md: ${result.pointer}).`)
						.done();
				}

				if (op === "forget") {
					const removed = await forgetTopicMemory(topic, params.match);
					return toolResult(details("topic", op, topic))
						.text(
							removed > 0
								? `Forgot ${removed} entr${removed === 1 ? "y" : "ies"} from topic "${topic}".`
								: `No matching memory in topic "${topic}".`,
						)
						.done();
				}

				if (op === "status") {
					const topics = await listTopicMemories();
					return toolResult(details("topic", op, topic))
						.text(
							`Topic memory lives under ~/.storoslop/memory/topics/. Saved topics: ${topics.length > 0 ? topics.join(", ") : "(none)"}.`,
						)
						.done();
				}

				const text = await readTopicMemory(topic);
				return toolResult(details("topic", op, topic))
					.text(text ? `Topic "${topic}" memory:\n${text}` : `No saved memory for topic "${topic}".`)
					.done();
			}

			const project = await this.#scopeProject(scope);
			const key = project ? `${project.owner}/${project.repo}` : undefined;

			if (op === "write") {
				const entry = params.entry?.trim();
				if (!entry) {
					return toolResult(details(scope, op)).error(true).text("memory write requires an `entry`").done();
				}
				const written = await writeMemory(project, entry, undefined, { key: params.key });
				const count = written.split("\n").filter(l => l.trim().length > 0).length;
				const budgetNote =
					scope === "global"
						? ` Global budget: ${count}/${GLOBAL_MEMORY_MAX_ENTRIES} entries, ${written.length}/${GLOBAL_MEMORY_MAX_CHARS} chars.`
						: "";
				return toolResult(details(scope, op))
					.text(
						`Remembered (${scope}${key ? ` ${key}` : ""}${params.key ? ` [${params.key}]` : ""}).${budgetNote}`,
					)
					.done();
			}

			if (op === "forget") {
				const match = params.match?.trim();
				if (!match) {
					return toolResult(details(scope, op)).error(true).text("memory forget requires a `match`").done();
				}
				const removed = await forgetMemory(project, match);
				return toolResult(details(scope, op))
					.text(
						`${removed > 0 ? `Forgot ${removed} matching entr${removed === 1 ? "y" : "ies"}.` : "No matching memory to forget."}`,
					)
					.done();
			}

			if (op === "status") {
				const topics = await listTopicMemories();
				return toolResult(details(scope, op))
					.text(
						`File memory lives under ~/.storoslop/memory. ${scope === "global" ? "Global" : `Project ${key ?? "(none)"}`} scope. Topics: ${topics.length > 0 ? topics.join(", ") : "(none)"}.`,
					)
					.done();
			}

			// recall: project + global + topic list.
			const projectMemory = await this.#scopeProject("project");
			const [projectText, globalText, topics] = await Promise.all([
				readMemory(projectMemory),
				readMemory(null),
				listTopicMemories(),
			]);
			const combined = [
				projectText ? `Project memory:\n${projectText}` : undefined,
				globalText ? `Global memory:\n${globalText}` : undefined,
				topics.length > 0 ? `Available topics (recall with topic="<slug>"): ${topics.join(", ")}` : undefined,
			]
				.filter(Boolean)
				.join("\n\n");
			return toolResult(details(scope, op))
				.text(combined || "No saved memory yet.")
				.done();
		} catch (err) {
			return toolResult(details(topic ? "topic" : scope, op, topic))
				.error(true)
				.text(`memory ${op} failed: ${err instanceof Error ? err.message : String(err)}`)
				.done();
		}
	}
}
