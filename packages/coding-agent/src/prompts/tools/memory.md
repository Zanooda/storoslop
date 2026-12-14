`memory` is the always-on file-based memory for the storoslop agent: a plain-markdown store of durable facts and decisions kept under `~/.storoslop/memory/`. It is intentionally separate from the `memory.backend` pipeline (`off` by default): this tool always works, has no background LLM consolidation, and costs nothing unless you call it.

Use **proactively**, unprompted. Write whenever the user states a durable preference, convention, decision, or project fact — do not wait to be asked. Recall at the start of work where prior context plausibly exists. Forget outdated entries (or overwrite them using `key`) when new information contradicts them. Silent write is correct behavior; never ask permission to remember. Never store passwords, API keys, or tokens.

Scopes:
- `scope: "project"` (default): repository-specific conventions, architecture decisions, and build hosts (`~/.storoslop/memory/projects/<owner>/<repo>/MEMORY.md`).
- `scope: "global"`: ONLY concise cross-repo user preferences and workstation rules (single line, <=240 chars; hard-capped at 25 entries / 3,500 chars total).
- `topic: "<slug>"`: multi-fact cross-repo infra/server/hardware runbooks stored in `~/.storoslop/memory/topics/<slug>.md` (loaded on demand with `recall` + `topic`) and auto-indexed by a 1-line pointer in global `MEMORY.md`.

Operations:
- `write`: save an `entry`. Pass `key` (slug) to replace an existing entry in place instead of appending duplicates. Pass `topic` (+ optional `summary`) for multi-fact runbooks.
- `recall`: read project + global memory (plus list available topics), or pass `topic` to read a specific topic file.
- `forget`: remove entries matching `match` (or pass `topic` without `match` to delete the whole topic and its global index line).
- `status`: report where memory is stored, active project scope, and saved topics.
