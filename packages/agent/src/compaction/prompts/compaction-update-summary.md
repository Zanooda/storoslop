Update existing handoff summary in <previous-summary> tags from new messages above for another LLM to resume.

Preservation contract:
- Copy every unchanged Goal, Constraints & Preferences, Key Decisions, and Critical Context item verbatim from the previous summary. Do not re-summarize or shorten stable details.
- Preserve all previous-summary information; add new progress, decisions, constraints, and context.
- Remove or replace a previous item ONLY when new messages explicitly complete, cancel, or supersede it; record the correction explicitly. NEVER drop an unfinished earlier task because a new task appeared.
- Preserve exact file paths, function/type/symbol names, signatures, config keys, CLI commands, query parameters, error messages, numbers, units, dates, and relevant tool outputs or command results.
- If new messages end with an unanswered user question/request: quote the latest active user request and pending question verbatim in Critical Context; replace a previous pending question only when it is answered or superseded.
- Distinguish verified facts from assumptions; NEVER invent, infer, or upgrade confidence.
- Progress: move completed "In Progress" items to "Done"; update "Next Steps" for completed work; keep every still-unfinished item.
- Keep wording concise by tightening prose, NEVER by dropping facts, identifiers, values, or decisions.
- Output only the structured summary; NEVER extra text.
- Include mentioned repository/environment state: branch, uncommitted changes, worktrees, running jobs/subagents, active plan/todo state.

Format (omit inapplicable sections):

## Goal
[Preserve existing goals; add new ones if task expanded]

## Constraints & Preferences
- [Preserve existing; add new ones discovered]

## Progress

### Done
- [x] [Include previously done and newly completed items]

### In Progress
- [ ] [Current work—update based on progress]

### Blocked
- [Current blockers—remove if resolved]

## Key Decisions
- **[Decision]**: [Brief rationale] (preserve all previous, add new)

## Next Steps
1. [Update based on current state]

## Critical Context
- [Preserve important context; add new if needed]

## Additional Notes
[Other important info not fitting above]
