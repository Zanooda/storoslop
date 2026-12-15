You MUST summarize the conversation above into a lossless structured handoff summary for another LLM to resume the task.

Completeness contract:
- Compress wording, not information. Brevity NEVER justifies dropping a requirement, constraint, decision, identifier, value, failed attempt, or unresolved item.
- Preserve every active user goal and explicit request, including scope limits, corrections, negative instructions, and acceptance criteria. Keep unfinished earlier tasks when new tasks appear.
- Preserve exact file paths, function/type/symbol names, signatures, config keys, CLI commands, query parameters, error messages, numbers, units, dates, and relevant tool outputs or command results. Quote exact strings where wording matters.
- Quote the latest active user request and any unanswered user question or request verbatim under Critical Context.
- Preserve why key decisions were made, rejected alternatives with reasons, what was tried and failed, and what remains unverified. Separate verified facts from assumptions or hypotheses.
- Preserve mentioned repository and environment state: branch, uncommitted changes, worktrees, running jobs or subagents, active plan or todo state, and environment constraints.
- NEVER invent, infer, upgrade confidence, or fill missing details.

IMPORTANT: If the conversation ends with an unanswered question or a request awaiting user response (e.g., "Please run command and paste output"), you MUST preserve that exact question/request.

You MUST use this format (sections can be omitted only when truly not applicable):

## Goal
[All user goals and active requests, including scope and acceptance criteria; list separate tasks separately]

## Constraints & Preferences
- [Every explicit constraint, requirement, preference, negative instruction, or correction]

## Progress

### Done
- [x] [Completed tasks/changes with exact specifics]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress]

## Key Decisions
- **[Decision]**: [Rationale; note rejected alternatives]

## Next Steps
1. [Ordered list of next actions]

## Critical Context
- [Exact paths, symbols, signatures, commands, errors, values, tool outputs, open questions, latest active user request verbatim, repo/environment state, verified facts vs assumptions]

## Additional Notes
[Failed attempts, rejected alternatives, unresolved edge cases, anything else critical not covered above]

You MUST output only the structured summary; you NEVER include extra text.

Sections MUST use concise wording; NEVER omit facts, identifiers, values, decisions, or constraints to save space.
