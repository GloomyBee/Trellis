# Personal Unified Distro: Academic + Quant-Lean + Antigravity 2.0

This personal distribution (`GloomyBee/Trellis`) upgrades the `research-light` fork on top of upstream `mindfold-ai/Trellis` (`v0.6.17` + `main` `#629` + `v0.7` per-task workflow selection and path-scoped spec matching), decoupling built-in workflows into three zero-network templates and promoting **Antigravity 2.0** to a first-class platform across `init`, lifecycle hooks, `active_task.py`, `trellis mem`, and global native plugins.

### 1. Three Bundled Offline Workflow Templates (`academic` / `quant-lean` / `native`)

Switch or initialize without network access via `--workflow <id>` or per-task `.trellis/workflows/<id>.md` (`1. task.json["workflow"]` → `2. .trellis/.developer` → `3. .trellis/config.yaml default_workflow` → `4. .trellis/workflow.md`):

- **`academic`**: Research-first 3-phase flow (`Plan` → `Execute` → `Finish`), three-level scientific verification (execution vs. numerical accuracy vs. scientific claim), `get_context.py --mode work` flat discipline specs (`code,research,experiments,plotting,writing`), and owning-package `docs/research/<topic>.md` records with automatic `## 当前研究状态` top-status truncation and preservation of negative / No-Go results.
- **`quant-lean`**: Agile quant & full-stack engineering short path — ordinary tasks run inline with zero mandatory task/manifest ceremony; complex work uses a single `prd.md` (`task.py start <task> --allow-empty-context`); one writer per worktree; strict prohibition on real business data, production databases, or live external providers during routine validation; proportional regressions + static checks with zero automatic audit loops; `session_auto_commit: false` (no Git writes without explicit user authorization).
- **`native`**: Upstream standard 4-phase engineering workflow with sub-agent context manifests, retained for full upstream compatibility.

```bash
# Initialize with Antigravity 2.0 + quant-lean (or academic / native)
node packages/cli/bin/trellis.js init -u your-name --antigravity --workflow quant-lean -y

# Save a secondary workflow into .trellis/workflows/academic.md for per-task hybrid use
node packages/cli/bin/trellis.js workflow --template academic --save academic
```

### 2. First-Class Antigravity 2.0 Integration (`--antigravity` v2)

`trellis init --antigravity` generates the Antigravity 2.0 customization surface under `.agents/` (replacing legacy v1 `.agent/workflows/`):

- **Shared `.agents/skills/`**: Neutral-rendered Trellis workflow and bundled skills, byte-identical with Gemini CLI, Codex, and Pi Agent (zero hash collisions in multi-tool repos).
- **`.agents/hooks.json` & `.agents/hooks/trellis_agy_hook.py`**:
  - `SessionStart` (`timeout: 8`s): In-process context & `workflow_selection` resolution, single `git status --porcelain=v2 --branch`, `--mode work` research-state truncation, initial state fingerprint, and `~/.trellis/mem/antigravity-index.jsonl` registration.
  - `PreInvocation` (`timeout: 3`s): Fingerprint-deduplicated `[workflow-state:<status>]` injection (returns `{}` when unchanged so `systemMessage` never accumulates across tool loops; honors `no-trellis`).
  - `PreToolUse` (`matcher: "run_command"`, `timeout: 3`s): Four-tier command gate (`deny` destructive `git reset --hard` / `git clean -f` / `git restore .` / `git push --force` / `DROP DATABASE` / `TRUNCATE TABLE`; `force_ask` `git commit|push|merge|rebase|...` and committing `task.py archive`; `allow` read-only Git and local `.trellis/scripts/{task,get_context,get_developer}.py`; `ask` default fallback respecting Always Allow cache).
  - `Stop` (`timeout: 3`s): Expired shell-ticket cleanup, strict `continuationActive` / `NO_TOOL_CALL` / `fullyIdle` loop guard, and one-shot `task.json` syntax corruption check.
- **Native Session Binding**: `active_task.py` natively resolves `ANTIGRAVITY_CONVERSATION_ID` (plus `create` in `TASK_SESSION_COMMANDS` and leading-flag-safe `start` matching), binding `task.py create|start|current|finish` to `.trellis/.runtime/sessions/antigravity_<conversationId>.json` with zero command rewriting.

### 3. `trellis mem --platform antigravity`

Query local Antigravity 2.0 conversation logs (`~/.gemini/{antigravity,antigravity-cli,antigravity-ide}/brain/<id>/.system_generated/logs/transcript.jsonl` with on-demand `transcript_full.jsonl` fallback for `truncated_fields`):

```bash
node packages/cli/bin/trellis.js mem projects --platform antigravity
node packages/cli/bin/trellis.js mem list --platform antigravity --cwd .
node packages/cli/bin/trellis.js mem search "keyword" --platform antigravity
node packages/cli/bin/trellis.js mem extract <session-id> --platform antigravity --phase brainstorm
```

### 4. Global Reusable Antigravity Plugin Export

Export a self-contained native Antigravity 2.0 plugin bundle (`plugin.json` + root-level `hooks.json` + `hooks/trellis_agy_hook.py` + frontmatter-free `rules/AGENTS.md` + `skills/`, auto no-op outside `.trellis/` repos):

```bash
# Export to any directory for inspection or testing
node packages/cli/bin/trellis.js export-agy-plugin --out ./dist-plugin/trellis-agy
# or via standalone script:
node scripts/export-antigravity-plugin.mjs --out ./dist-plugin/trellis-agy

# Optional manual global install: export to ~/.gemini/config/plugins/trellis-agy
```

### 5. Local Build & Test

```bash
npx --yes pnpm@10.32.1 install
npx --yes pnpm@10.32.1 build
npx --yes pnpm@10.32.1 test
```

The public npm package is upstream (`mindfold-ai/Trellis`), not this fork. Upstream AGPL-3.0 licensing is unchanged.

The original upstream introduction follows; its installation links and
engineering-first descriptions refer to upstream behavior.

<p align="center">
<picture>
<source srcset="assets/trellis.png" media="(prefers-color-scheme: dark)">
<source srcset="assets/trellis.png" media="(prefers-color-scheme: light)">
<img src="assets/trellis.png" alt="Trellis Logo" width="500" style="image-rendering: -webkit-optimize-contrast; image-rendering: crisp-edges;">
</picture>
</p>

<p align="center">
<strong>An out-of-the-box engineering framework for AI coding.</strong><br/>
<sub>AI writes code fast, but every session it starts from scratch — no memory of your project, your conventions, or your team's requirements. Trellis persists specs, tasks, and memory into your repo, so any coding agent works to your engineering standards.</sub>
</p>

<p align="center">
<a href="./README_CN.md">简体中文</a> •
<a href="https://docs.trytrellis.app/">Docs</a> •
<a href="https://docs.trytrellis.app/start/install-and-first-task">Quick Start</a> •
<a href="https://docs.trytrellis.app/advanced/multi-platform">Supported Platforms</a> •
<a href="https://docs.trytrellis.app/start/real-world-scenarios">Use Cases</a>
</p>

<p align="center">
<a href="https://www.npmjs.com/package/@mindfoldhq/trellis"><img src="https://img.shields.io/npm/v/@mindfoldhq/trellis.svg?style=flat-square&color=2563eb" alt="npm version" /></a>
<a href="https://www.npmjs.com/package/@mindfoldhq/trellis"><img src="https://img.shields.io/npm/dw/@mindfoldhq/trellis?style=flat-square&color=cb3837&label=downloads" alt="npm downloads" /></a>
<a href="https://github.com/mindfold-ai/Trellis/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-16a34a.svg?style=flat-square" alt="license" /></a>
<a href="https://github.com/mindfold-ai/Trellis/stargazers"><img src="https://img.shields.io/github/stars/mindfold-ai/Trellis?style=flat-square&color=eab308" alt="stars" /></a>
<a href="https://docs.trytrellis.app/"><img src="https://img.shields.io/badge/docs-trytrellis.app-0f766e?style=flat-square" alt="docs" /></a>
<a href="https://discord.com/invite/tWcCZ3aRHc"><img src="https://img.shields.io/badge/Discord-Join-5865F2?style=flat-square&logo=discord&logoColor=white" alt="Discord" /></a>
<a href="https://github.com/mindfold-ai/Trellis/issues"><img src="https://img.shields.io/github/issues/mindfold-ai/Trellis?style=flat-square&color=e67e22" alt="open issues" /></a>
<a href="https://github.com/mindfold-ai/Trellis/pulls"><img src="https://img.shields.io/github/issues-pr/mindfold-ai/Trellis?style=flat-square&color=9b59b6" alt="open PRs" /></a>
<a href="https://deepwiki.com/mindfold-ai/Trellis"><img src="https://img.shields.io/badge/Ask-DeepWiki-blue?style=flat-square" alt="Ask DeepWiki" /></a>
<a href="https://chatgpt.com/?q=Explain+the+project+mindfold-ai/Trellis+on+GitHub"><img src="https://img.shields.io/badge/Ask-ChatGPT-74aa9c?style=flat-square&logo=openai&logoColor=white" alt="Ask ChatGPT" /></a>
</p>

<p align="center">
<img src="assets/trellis-demo.gif" alt="Trellis workflow demo" width="100%">
</p>

## Why Trellis?

| Capability | What it changes |
| --- | --- |
| **Auto-injected specs** | Write conventions once in `.trellis/spec/`, then let Trellis inject the relevant context into each session instead of repeating yourself. |
| **Task-centered workflow** | Keep PRDs, implementation context, review context, and task status in `.trellis/tasks/` so AI work stays structured. |
| **Project memory** | Journals in `.trellis/workspace/` preserve what happened last time, so each new session starts with real context. |
| **Team-shared standards** | Specs live in the repo, so one person's hard-won workflow or rule can benefit the whole team. |
| **Multi-platform setup** | Bring the same Trellis structure to 22 AI coding platforms instead of rebuilding your workflow per tool. |

## Prerequisites:

- **Node.js** >= 18
- **Python** >= 3.9

## Quick Start

```bash
# 1. Install Trellis
npm install -g @mindfoldhq/trellis@latest

# 2. Initialize in your repo
trellis init -u your-name

# 3. Or initialize with the platforms you actually use
trellis init --cursor --opencode --codex -u your-name
```

See the [Quick Start](https://docs.trytrellis.app/start/install-and-first-task) and [Supported Platforms](https://docs.trytrellis.app/advanced/multi-platform) guides for setup details.

## How to Use

The workflow is simple:

1. **Describe what you want** in natural language.
2. **Brainstorm** with the AI one question at a time until the PRD is clear, then implementation begins.
3. **Let it run** — the AI calls Trellis Implement and auto-checks the result against specs, lint, type-check, and tests.
4. **Type `/trellis:finish-work`** when the work is done or the session context fills up. Trellis archives the task and updates journals.

## How It Works

Trellis runs a 4-phase loop with auto-invoked skills and sub-agents:

1. **Plan** — `trellis-brainstorm` walks through requirements one question at a time and writes `prd.md`. Research-heavy items go to a `trellis-research` sub-agent. The result is curated specs + research files referenced from `implement.jsonl` / `check.jsonl`.
2. **Implement** — a `trellis-implement` sub-agent writes code from the PRD with the curated context auto-injected, no git commit.
3. **Verify** — a `trellis-check` sub-agent reviews the diff against specs and runs lint, type-check, and tests, self-fixing where it can.
4. **Finish** — a final check runs, then `trellis-update-spec` promotes new learnings back into `.trellis/spec/` so the next session starts smarter.

## Resources

| Need                            | Link                                                                           |
| ------------------------------- | ------------------------------------------------------------------------------ |
| Install Trellis in a repo       | [Quick Start](https://docs.trytrellis.app/start/install-and-first-task)        |
| Understand platform differences | [Supported Platforms](https://docs.trytrellis.app/advanced/multi-platform)     |
| See the workflow in practice    | [Real-World Scenarios](https://docs.trytrellis.app/start/real-world-scenarios) |
| Start from spec templates       | [Spec Templates](https://docs.trytrellis.app/templates/specs-index)            |
| Track releases                  | [Changelog](https://docs.trytrellis.app/changelog)                             |

## FAQ

<details>
<summary><strong>How is Trellis different from <code>CLAUDE.md</code>, <code>AGENTS.md</code>, or <code>.cursorrules</code>?</strong></summary>

Those files are useful entry points, but they tend to become monolithic. Trellis adds scoped specs, task PRDs, workflow gates, workspace memory, and platform-aware generated files around them.

</details>

<details>
<summary><strong>Is Trellis only for Claude Code?</strong></summary>

No. Trellis is a project layer that works across multiple coding agents and IDEs.

</details>

<details>
<summary><strong>Is Trellis for solo developers or teams?</strong></summary>

Both. Solo developers use it for memory and repeatable workflow. Teams get the larger benefit: shared standards, task boundaries, reviewable context, and platform portability.

</details>

<details>
<summary><strong>Do I have to write every spec file manually?</strong></summary>

No. Many teams start by letting AI draft specs from existing code and then tighten the important parts by hand. Trellis works best when you keep the high-signal rules explicit and versioned.

</details>

<details>
<summary><strong>Can teams use this without constant conflicts?</strong></summary>

Yes. Personal workspace journals stay separate per developer, while shared specs and tasks stay in the repo where they can be reviewed and improved like any other project artifact.

</details>

<details>
<summary><strong>Can I temporarily compare a project with and without Trellis?</strong></summary>

Yes. `trellis ablate` temporarily removes all supported project-owned Trellis
surfaces after creating a verified recovery transaction outside the project.
Start a fresh agent session for the comparison, then run `trellis restore` to
recover the exact prior state. Use `--dry-run` to preview either operation.
The private recovery transaction includes exact `.trellis` task, spec, and
workspace bytes, which may contain user-authored sensitive text, and is kept
until restore verifies successfully.

This is different from `trellis uninstall` (permanent removal) and
`TRELLIS_HOOKS=0` (hooks only). Ablation does not launch agents, manage
worktrees, hide Git changes, or remove the global CLI, channel logs, or host
transcripts. If a managed path changes while ablated, restore refuses all
writes until the conflict is resolved.

</details>

## Star History

[![Star History Chart](https://star-history.dera.page/svg?repos=mindfold-ai/Trellis&type=Date)](https://star-history.dera.page/#mindfold-ai/Trellis&Date)

## Community & Resources

- [Official Docs](https://docs.trytrellis.app/)
- [GitHub Issues](https://github.com/mindfold-ai/Trellis/issues)
- [Discord](https://discord.com/invite/tWcCZ3aRHc)
- [Tech Blog](https://docs.trytrellis.app/blog)

<p align="center">
<a href="https://github.com/mindfold-ai/Trellis">Official Repository</a> •
<a href="https://github.com/mindfold-ai/Trellis/blob/main/LICENSE">AGPL-3.0 License</a> •
Built by <a href="https://github.com/mindfold-ai">Mindfold</a>
</p>
