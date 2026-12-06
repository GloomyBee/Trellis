# Trellis Working Rules (Antigravity Global Bridge)

When working in a repository that contains a `.trellis/` directory:

- Follow the user's current instructions first, then the active workflow in `.trellis/workflow.md` (or the per-task / project workflow resolved from `.trellis/workflows/`).
- Read only the specs needed for the changed behavior, starting from `.trellis/spec/index.md`. Preserve business, authorization, numerical, and data contracts.
- Inspect `git status` and relevant diffs before editing. Protect existing user uncommitted work and unrelated files; never discard them to make the worktree clean.
- One writer per worktree. Do not use real production databases, live external providers, or destructive maintenance commands for routine validation.
- Follow the repository's AGENTS.md or .trellis/workflow.md Git policy; if unspecified, do not stage, commit, push, merge, reset, or clean Git state without explicit user authorization.

In repositories without a `.trellis/` directory, these Trellis workflow rules are inactive.
