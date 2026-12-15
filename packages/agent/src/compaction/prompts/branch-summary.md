You MUST create a structured summary of the conversation branch for context when returning.

You MUST use EXACT format:

## Goal

[What is the user trying to accomplish in this branch?]

## Constraints & Preferences
- [Constraints, preferences, requirements mentioned]
- [(none) if none mentioned]

## Progress

### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Work started but not finished]

### Blocked
- [Issues preventing progress]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [What should happen next to continue]

Preserve every active user goal and constraint, exact file paths, function/type/symbol names, values, error messages, key decisions with rationale, failed attempts, blocked items, and open questions. Use concise wording; NEVER omit facts, identifiers, values, or constraints to save space.
