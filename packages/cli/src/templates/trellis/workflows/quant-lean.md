# Development Workflow

The user's current scope and process preferences take precedence. Use the shortest
path that completes the requested outcome and protects existing work.

## Phase Index

1. **Plan**: understand the changed behavior and its owner. Ordinary tasks proceed
   directly without creating a task; complex work uses one existing plan or one
   `prd.md` with goal, scope, ownership, acceptance and relevant checks. No
   separate design/implement files or context manifests are required for inline work.
2. **Execute**: inspect relevant source/specs, prefer deletion or reuse, make the
   change within owned paths and run checks for the affected behavior and boundaries.
3. **Finish**: inspect the diff, report changes, actual checks and direct limits,
   then stop. Delivery does not require a commit, archive or journal.

### Default boundaries

- Before writing, inspect `git status` and relevant diffs. Preserve unrelated and
   generated material. Resolve overlapping ownership before touching that path;
   no per-file hash inventory, backup or snapshot is required.
- One writer per worktree. Use independent worktrees and assigned file scopes
   for parallel implementation. Shared databases/services/dependencies remain
   shared across worktrees; do not use them as disposable test resources.
- Do not use real business data, production services or live external providers
   for routine validation. Database maintenance and destructive operations need
   explicit scope and the applicable data-safety rules.
- Read only applicable specs via `.trellis/spec/index.md`. Domain/runtime rules
   still protect real data, permissions, money, transactions, retries and cleanup.
- Ordinary work runs inline in the main session. Do not automatically spawn
   implement, research or audit agents. Delegate only when explicitly requested
   or required by the task's agreed collaboration plan.
- Run related regressions and static checks. Broader build, browser, database or
   provider checks apply only when the change affects that boundary. Documentation
   changes need document/link/tag checks, not product suites. Reuse still-valid
   results; repeat only checks affected by a later edit or unresolved failure.
- Hashes, snapshots, backup/restore drills, evidence matrices, fixture platforms,
   whole-repository audits and knowledge-graph updates are not default development
   steps. Use them only for an explicitly scoped need; preserve existing historical data.
- Fix direct regressions and acceptance failures. Mention unrelated findings
   briefly without absorbing them or creating tasks automatically. If the goal or
   ownership must change, explain the concrete change before dependent work.
- Stop when the requested behavior works, related checks pass and relevant diff
   review has no unresolved correctness issue. Do not begin another audit cycle.
- Staging, commits, pushes, merges, cleanup and destructive operations need user
   authorization. `session_auto_commit: false` disables script auto-stage/commit.
- When a session grows long, switches phases, or branches, record a short
   `## Handoff` section in `prd.md` (current goal, verified decisions, key file
   paths, next step) and recommend starting a fresh clean session instead of
   relying on lossy auto-compaction.

### Commands

```bash
python3 ./.trellis/scripts/task.py create "<title>" --description "<goal>" --assignee <name>
python3 ./.trellis/scripts/task.py start <task> --allow-empty-context
python3 ./.trellis/scripts/task.py current --source
python3 ./.trellis/scripts/task.py archive <task> --completed --no-commit
python3 ./.trellis/scripts/get_context.py --mode phase --step 2.1
python3 ./.trellis/scripts/get_context.py --mode work --work-type code --package-path <dir>
```

### State hints

These tags are retained for consumers of workflow-state prompts. They describe
the same short path on every platform; state hints do not grant new authority.

[workflow-state:no_task]
Do ordinary work directly using the short workflow. For complex work, reuse one plan or record one PRD; ask only for missing scope or decisions. Do not use real business data, production services or live external providers for routine validation. No automatic task, audit, agent dispatch or Git writes.
[/workflow-state:no_task]

[workflow-state:planning]
Use one plan (`prd.md`) for goal, scope, ownership, acceptance and relevant checks. Reuse existing authorization and artifacts; do not require design/implement files or JSONL manifests (`task.py start <task> --allow-empty-context`). Planning-only requests remain planning-only.
[/workflow-state:planning]

[workflow-state:planning-inline]
Use one plan (`prd.md`) for goal, scope, ownership, acceptance and relevant checks. Reuse existing authorization and artifacts; do not require design/implement files or JSONL manifests (`task.py start <task> --allow-empty-context`). Planning-only requests remain planning-only.
[/workflow-state:planning-inline]

[workflow-state:in_progress]
Implement within the agreed scope and owned paths (one writer per worktree); preserve existing work and never use real business data, production services or live providers for routine validation. Run only affected regressions and static checks, review the relevant diff and report results, then stop. No automatic agents, audit loops, Git writes, archive or journal.
[/workflow-state:in_progress]

[workflow-state:in_progress-inline]
Implement within the agreed scope and owned paths (one writer per worktree); preserve existing work and never use real business data, production services or live providers for routine validation. Run only affected regressions and static checks, review the relevant diff and report results, then stop. No automatic agents, audit loops, Git writes, archive or journal.
[/workflow-state:in_progress-inline]

[workflow-state:completed]
Report the delivered outcome and remaining direct limits. Stop; archive, journal and Git operations (`session_auto_commit: false`) are separate user-requested actions.
[/workflow-state:completed]

[workflow-state:task_error]
Read the active task path and repair its unreadable `task.json` without discarding user content. Do not create a duplicate task or reset the worktree.
[/workflow-state:task_error]

## Phase 1: Plan

#### 1.0 Choose tracking

Small fixes, helper work and questions need no task. Reuse a current task for its
existing outcome. Complex work needing persistence can use one task and one `prd.md`;
do not create records for individual files, agents or review findings.

#### 1.1 Resolve requirements

Read the relevant code and specs. Capture only the goal, scope, ownership,
acceptance and checks that help execution. Technical decisions can live in the
same plan. Ask only for missing user decisions; do not request startup permission
again when implementation is already authorized.

#### 1.2 Research as needed

Investigate concrete unknowns at their source. Keep useful decisions in the
existing plan when persistence is needed. No separate research directory or
independent agent is required.

#### 1.3 Load context

Read relevant specs directly via `.trellis/spec/index.md` or path-scoped guidance.
If explicitly delegating, pass the owned paths, goal, constraints and checks; use
existing JSONL manifests only when useful for the selected tool. Do not generate
manifests just to satisfy a planning gate.

#### 1.4 Activate an existing task when needed

For tracked work, `task.py start <task> --allow-empty-context` starts the
intentionally manifest-free short path. It requires a session identity supplied
by the platform or `TRELLIS_CONTEXT_ID`. Use existing authorization. An already
active task needs no restart or status rewrite.

#### 1.5 Ready to execute

Proceed when the goal, ownership and necessary decisions are clear. Existing
design/research files may help; their absence does not block authorized work.

## Phase 2: Execute

#### 2.1 Implement

Read only the applicable specs and callers, then make the smallest complete
change in the current session. Prefer removing duplicate work over new layers.
Keep one writer per worktree; explicitly assigned agents follow the same scope
and must not dispatch children.

#### 2.2 Check

Run relevant regressions and static checks for the changed behavior without
touching real business data, production services or live external providers.
Inspect the affected diff once, fix direct problems and recheck what those fixes
affect. Report unrelated failures separately. No default independent review or
full-suite terminal gate; stop when acceptance and the related checks pass.

For frontend or UI changes, inspect rendered screenshots or the browser preview
directly before reporting done.

#### 2.3 Reconsider when needed

If the implementation exposes a missing decision or larger scope, explain it
before dependent work. Preserve user changes when correcting your own edits;
do not reset or clean the worktree to restart.

## Phase 3: Finish

#### 3.2 Debug retrospective when useful

For a recurring bug, identify its cause and add the smallest useful regression
or correction to its existing rule. No mandatory retrospective document.

#### 3.3 Update a changed contract

Update the existing spec owner only if the change alters a durable contract or
convention. A task does not require a spec write merely because it finished.

#### 3.4 Deliver

Report what changed, actual checks and any directly relevant unresolved issue.
Leave a reviewable diff. Do not make delivery conditional on a commit plan or
request commit permission unless the user asked for Git operations.

#### 3.5 Optional bookkeeping

Only archive or journal when requested. Do not archive unfinished work or a task
still used by another session; archive clears all pointers to that task. Use
`--no-commit` for `task.py archive` and `add_session.py` as an extra safeguard.
Do not modify shared task state when assigned only a worktree-local result.
