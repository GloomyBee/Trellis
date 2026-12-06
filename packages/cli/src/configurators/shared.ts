/**
 * Shared utilities for platform configurators.
 *
 * Extracted here to avoid circular dependencies (index.ts imports configurators,
 * configurators cannot import from index.ts).
 */

import type { TemplateContext } from "../types/ai-tools.js";
import { DIR_NAMES } from "../constants/paths.js";

/**
 * Skill installation profile:
 * - `"full"`: install all Trellis workflow and bundled skills (default).
 * - `"lean"`: keep only the 6 core workflow skills listed in `LEAN_SKILL_NAMES`.
 */
export type SkillProfile = "full" | "lean";

/** Core Trellis skills retained when `skill_profile: lean` is active. */
export const LEAN_SKILL_NAMES = new Set<string>([
  "trellis-start",
  "trellis-continue",
  "trellis-finish-work",
  "trellis-before-dev",
  "trellis-check",
  "trellis-update-spec",
]);

/**
 * Parse a raw `skill_profile` string (ignoring surrounding whitespace/quotes).
 * Defaults to `"full"` for missing or unrecognized values.
 */
export function parseSkillProfile(raw?: string): SkillProfile {
  if (!raw) return "full";
  const normalized = raw
    .trim()
    .replace(/^(['"])(.*)\1$/, "$2")
    .trim()
    .toLowerCase();
  return normalized === "lean" ? "lean" : "full";
}

/**
 * Read the top-level `skill_profile:` setting from `<cwd>/.trellis/config.yaml`.
 * Ignores comments, indented keys, and surrounding quotes; defaults to `"full"`.
 */
export function readSkillProfile(cwd: string): SkillProfile {
  const configPath = path.join(cwd, DIR_NAMES.WORKFLOW, "config.yaml");
  let content: string;
  try {
    content = fs.readFileSync(configPath, "utf-8");
  } catch {
    return "full";
  }

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^skill_profile\s*:\s*(.*)$/);
    if (!match) continue;

    const rawValue = match[1].trim();
    const quotedMatch = rawValue.match(/^(["'])(.*?)\1(?:\s*#.*)?$/);
    const value = quotedMatch
      ? quotedMatch[2]
      : rawValue.replace(/\s*#.*$/, "").trim();
    return parseSkillProfile(value);
  }

  return "full";
}

const RE_SKILL_PATH = /(?:^|\/)skills\/([^/]+)\//;

/**
 * Filter a collected template map according to `profile`.
 *
 * When `profile === "lean"`, drops entries whose path contains
 * `/skills/<skillName>/` (or starts with `skills/<skillName>/`) where
 * `<skillName>` starts with `trellis-` and is not in `LEAN_SKILL_NAMES`.
 * Hooks, agents, commands, config, and non-`trellis-` skills are preserved.
 */
export function filterTemplateMapBySkillProfile(
  files: Map<string, string>,
  profile: SkillProfile,
): Map<string, string> {
  if (profile !== "lean") {
    return new Map(files);
  }

  const filtered = new Map<string, string>();
  for (const [relPath, content] of files) {
    const normalized = relPath.replace(/\\/g, "/");
    const match = normalized.match(RE_SKILL_PATH);
    if (match) {
      const skillName = match[1];
      if (skillName.startsWith("trellis-") && !LEAN_SKILL_NAMES.has(skillName)) {
        continue;
      }
    }
    filtered.set(relPath, content);
  }
  return filtered;
}

/**
 * Per-platform configure options threaded from `trellis init` flags.
 * Defined here (not in index.ts) so configurators can reference it without
 * a circular import.
 */
export interface PlatformConfigureOptions {
  /**
   * Claude Code only: install the opt-in Trellis statusLine
   * (`trellis init --with-statusline`). Off by default — see
   * `configureClaude` in `claude.ts`.
   */
  withStatusline?: boolean;
  /**
   * Skill profile controlling which Trellis-managed skills are installed
   * (`"full"` by default, or `"lean"` for the 6-skill core set).
   */
  skillProfile?: SkillProfile;
}

/**
 * Module-level resolved Python command, set by the init flow after probing.
 *
 * Windows commonly has Python under one of: `python`, `python3`, `py -3` —
 * which one works varies by installer (python.org / Microsoft Store / py
 * launcher). `init.ts` detects which is available, then calls
 * `setResolvedPythonCommand` so all subsequent template / configurator writes
 * use the resolved value instead of the platform default.
 *
 * If unset (e.g. unit tests bypass init), `getPythonCommandForPlatform` falls
 * back to the static platform default (`python` on Windows, `python3`
 * elsewhere) — preserving legacy behavior.
 */
let resolvedPythonCommand: string | null = null;

export function setResolvedPythonCommand(cmd: string): void {
  const trimmed = cmd.trim();
  resolvedPythonCommand = trimmed || null;
}

/** Test helper — clear the resolved cache between unit tests. */
export function resetResolvedPythonCommand(): void {
  resolvedPythonCommand = null;
}

/**
 * Get the Python command for the host platform.
 *
 * Returns the resolved command if `setResolvedPythonCommand` has been called;
 * otherwise the static platform default — Windows: `python`, others:
 * `python3`. Pass an explicit `platform` arg only for unit tests (it bypasses
 * the resolved cache).
 */
export function getPythonCommandForPlatform(
  platform?: NodeJS.Platform,
): string {
  if (platform === undefined && resolvedPythonCommand) {
    return resolvedPythonCommand;
  }
  const target = platform ?? process.platform;
  return target === "win32" ? "python" : "python3";
}

/**
 * Replace literal `python3` with the resolved Python command, excluding
 * shebang lines.
 *
 * Applied at init/update write time so that all file types (including .py,
 * .md, .toml, .json) get the correct command for the host platform without
 * template-level changes.
 *
 * No-op when the resolved command is `python3` (the template default).
 * Idempotent: running it twice produces the same result.
 */
export function replacePythonCommandLiterals(content: string): string {
  const target = getPythonCommandForPlatform();
  if (target === "python3") return content;
  return content
    .split("\n")
    .map((line) =>
      line.startsWith("#!") ? line : line.replaceAll("python3", target),
    )
    .join("\n");
}

/**
 * Resolve platform-specific placeholders in template content.
 *
 * When called without a context, only resolves {{PYTHON_CMD}} (legacy behavior
 * for settings.json, hooks.json, etc.).
 *
 * When called with a TemplateContext, additionally resolves:
 * - {{CMD_REF:name}}         → platform-specific command reference
 * - {{EXECUTOR_AI}}          → AI executor description
 * - {{USER_ACTION_LABEL}}    → user action label
 * - {{CLI_FLAG}}             → platform cli flag (e.g. "claude", "codex")
 * - {{#FLAG}}...{{/FLAG}}    → conditional include (when FLAG is true)
 * - {{^FLAG}}...{{/FLAG}}    → negated conditional (when FLAG is false)
 *
 * Supported conditional flags: AGENT_CAPABLE, HAS_HOOKS
 */
// Pre-compiled regexes for placeholder resolution
const RE_PYTHON_CMD = /\{\{PYTHON_CMD\}\}/g;
const RE_CMD_REF = /\{\{CMD_REF:([\w][\w-]*)\}\}/g;
const RE_EXECUTOR_AI = /\{\{EXECUTOR_AI\}\}/g;
const RE_USER_ACTION_LABEL = /\{\{USER_ACTION_LABEL\}\}/g;
const RE_CLI_FLAG = /\{\{CLI_FLAG\}\}/g;
const RE_BLANK_LINES = /\n{3,}/g;

const CONDITIONAL_FLAGS = ["AGENT_CAPABLE", "HAS_HOOKS"] as const;
const CONDITIONAL_REGEXES = Object.fromEntries(
  CONDITIONAL_FLAGS.map((flag) => [
    flag,
    {
      pos: new RegExp(
        `\\{\\{#${flag}\\}\\}([\\s\\S]*?)\\{\\{/${flag}\\}\\}`,
        "g",
      ),
      neg: new RegExp(
        `\\{\\{\\^${flag}\\}\\}([\\s\\S]*?)\\{\\{/${flag}\\}\\}`,
        "g",
      ),
    },
  ]),
) as Record<(typeof CONDITIONAL_FLAGS)[number], { pos: RegExp; neg: RegExp }>;

export function resolvePlaceholders(
  content: string,
  context?: TemplateContext,
): string {
  let result = replacePythonCommandLiterals(
    content.replace(RE_PYTHON_CMD, getPythonCommandForPlatform()),
  );

  if (!context) return result;

  // Simple substitutions
  result = result.replace(
    RE_CMD_REF,
    (_match, name: string) => `${context.cmdRefPrefix}${name}`,
  );
  result = result.replace(RE_EXECUTOR_AI, context.executorAI);
  result = result.replace(RE_USER_ACTION_LABEL, context.userActionLabel);
  result = result.replace(RE_CLI_FLAG, context.cliFlag);

  // Conditional blocks
  const flagValues: Record<(typeof CONDITIONAL_FLAGS)[number], boolean> = {
    AGENT_CAPABLE: context.agentCapable,
    HAS_HOOKS: context.hasHooks,
  };

  for (const flag of CONDITIONAL_FLAGS) {
    const value = flagValues[flag];
    const { pos, neg } = CONDITIONAL_REGEXES[flag];
    // Reset lastIndex for global regexes reused across calls
    pos.lastIndex = 0;
    neg.lastIndex = 0;
    result = result.replace(pos, value ? "$1" : "");
    result = result.replace(neg, value ? "" : "$1");
  }

  // Clean up blank lines left by removed conditional blocks
  result = result.replace(RE_BLANK_LINES, "\n\n");

  return result;
}

/**
 * Resolve placeholders for files written under `.agents/skills/` (the shared
 * Agent Skills directory consumed by multiple platforms via the upstream
 * `.agents/skills/` workspace alias — Codex, Gemini CLI 0.40+, etc.).
 *
 * Identical to {@link resolvePlaceholders} except that {@link CMD_REF} is
 * rendered in a platform-neutral form (`` `name` (Trellis command) ``)
 * instead of substituting a platform-specific prefix. This is the only
 * placeholder that varies between platforms in the auto-triggered skill templates
 * from `common/skills/`, so
 * neutralizing it makes the rendered SKILL.md files byte-identical regardless
 * of which Trellis configurator wrote them — eliminating the
 * "last-writer-wins" collision when both Codex and Gemini target
 * `.agents/skills/`.
 *
 * `{{CLI_FLAG}}`, `{{EXECUTOR_AI}}`, `{{USER_ACTION_LABEL}}`, conditionals,
 * and `{{PYTHON_CMD}}` are still resolved from the platform context. The
 * shared skills do not use those placeholders, so they remain platform-
 * neutral. Codex-only `trellis-start/SKILL.md` (written via
 * `resolveAllAsSkillsNeutral`) still resolves `{{CLI_FLAG}}`, while shared
 * command skills (`trellis-continue`, `trellis-finish-work`) strip
 * ` --platform {{CLI_FLAG}}` in `resolveAllAsSkillsNeutral` so Codex and
 * Antigravity remain byte-identical.
 */
export function resolvePlaceholdersNeutral(
  content: string,
  context?: TemplateContext,
): string {
  let result = replacePythonCommandLiterals(
    content.replace(RE_PYTHON_CMD, getPythonCommandForPlatform()),
  );

  if (!context) return result;

  // Neutral form for the only collision-causing placeholder
  result = result.replace(
    RE_CMD_REF,
    (_match, name: string) => `\`${name}\` (Trellis command)`,
  );
  result = result.replace(RE_EXECUTOR_AI, context.executorAI);
  result = result.replace(RE_USER_ACTION_LABEL, context.userActionLabel);
  result = result.replace(RE_CLI_FLAG, context.cliFlag);

  // Conditional blocks (resolved per platform — none of the auto-triggered
  // shared skills use conditionals, but Codex-only command-as-skill files might in future).
  const flagValues: Record<(typeof CONDITIONAL_FLAGS)[number], boolean> = {
    AGENT_CAPABLE: context.agentCapable,
    HAS_HOOKS: context.hasHooks,
  };

  for (const flag of CONDITIONAL_FLAGS) {
    const value = flagValues[flag];
    const { pos, neg } = CONDITIONAL_REGEXES[flag];
    pos.lastIndex = 0;
    neg.lastIndex = 0;
    result = result.replace(pos, value ? "$1" : "");
    result = result.replace(neg, value ? "" : "$1");
  }

  result = result.replace(RE_BLANK_LINES, "\n\n");

  return result;
}

// ---------------------------------------------------------------------------
// Template wrapping utilities
// ---------------------------------------------------------------------------

/** Skill description registry — maps template name to auto-trigger description. */
const SKILL_DESCRIPTIONS: Record<string, string> = {
  start:
    "Load session state and the relevant package and work-type specs, then follow .trellis/workflow.md. Use when beginning a task or re-establishing project context.",
  continue:
    "Resume a tracked task with its selected work-type specs, package context and linked research record, then follow the current workflow step. Use when returning to an in-progress task.",
  "finish-work":
    "Close completed work with proportionate verification and delivery status; preserve substantive research progress in the linked package record. Use when finishing a task or local change.",
  "before-dev":
    "Read the relevant package and work-type spec bodies before editing. Use when starting implementation or switching packages or work types; an index or hook overview alone does not supply the rules.",
  brainstorm:
    "Clarify material requirements or scientific-route choices before implementation. Use when uncertainty affects the result; task creation and extra planning documents are not required.",
  check:
    "Choose and run the smallest checks needed for an implementation or scientific claim. Use when verifying changed work; do not default to full test or lint pipelines.",
  "break-loop":
    "Analyze a recurring or difficult failure and retain useful causes or counterevidence in the appropriate spec or research record. Use when a failure needs deeper diagnosis, not after every fix.",
  "update-spec":
    "Preserve a reusable project convention or substantive research finding in its owning spec or package topic record. Use when a finding will help future work.",
};

/**
 * Wrap resolved template content with YAML frontmatter for skill format.
 * Used by platforms that use SKILL.md (Codex, Kiro, Qoder, etc.).
 */
export function wrapWithSkillFrontmatter(
  name: string,
  content: string,
): string {
  // Look up description by base name (without trellis- prefix)
  const baseName = name.replace(/^trellis-/, "");
  const description = SKILL_DESCRIPTIONS[baseName];
  if (!description) {
    throw new Error(
      `Missing skill description for "${baseName}". Add it to SKILL_DESCRIPTIONS in shared.ts.`,
    );
  }
  return `---\nname: ${name}\ndescription: "${description}"\n---\n\n${content}`;
}

/**
 * One-line blurbs shown in a `/` command palette — kept separate from
 * SKILL_DESCRIPTIONS, which is long prose aimed at the skill matcher.
 */
const COMMAND_DESCRIPTIONS: Record<string, string> = {
  start: "Initialize a Trellis development session.",
  continue: "Resume work on the current task at the correct phase.",
  "finish-work":
    "Close work: focused verification, PRD update and archive; no default Git writes or journal.",
};

/** Wrap resolved command content with YAML frontmatter (name + description). */
export function wrapWithCommandFrontmatter(
  name: string,
  content: string,
): string {
  const baseName = name.replace(/^trellis-/, "");
  const description = COMMAND_DESCRIPTIONS[baseName];
  if (!description) {
    throw new Error(
      `Missing command description for "${baseName}". Add it to COMMAND_DESCRIPTIONS in shared.ts.`,
    );
  }
  // JSON.stringify produces a double-quoted YAML scalar, which is safe even
  // when the description contains a colon (an unquoted plain scalar cannot
  // contain ": " — some parsers reject it outright, e.g. Trae CLI's SlashCommand
  // schema; others silently truncate at the second colon).
  return `---\nname: ${name}\ndescription: ${JSON.stringify(
    description,
  )}\n---\n\n${content}`;
}

/**
 * Argument-hint values for commands that accept positional args.
 * Used by OMP platform's YAML frontmatter.
 */
const COMMAND_ARGUMENT_HINTS: Record<string, string> = {
  "finish-work": "[task-name]",
};

/**
 * Wrap resolved command content with OMP-style YAML frontmatter.
 * OMP uses `description` (required) + optional `argument-hint`.
 * The leading `# Title` heading from the source template is stripped
 * because OMP's frontmatter replaces its role.
 */
export function wrapWithOmpFrontmatter(name: string, content: string): string {
  const baseName = name.replace(/^trellis-/, "");
  const description = COMMAND_DESCRIPTIONS[baseName];
  if (!description) {
    throw new Error(
      `Missing command description for "${baseName}". Add it to COMMAND_DESCRIPTIONS in shared.ts.`,
    );
  }
  // Strip leading H1 + blank line from template body
  const body = content.replace(/^# [^\n]+\n\n/, "");
  const hint = COMMAND_ARGUMENT_HINTS[baseName];
  // JSON.stringify produces a double-quoted YAML scalar, safe even when the
  // description contains a colon (see wrapWithCommandFrontmatter).
  const quotedDescription = JSON.stringify(description);
  const frontmatter = hint
    ? `---\ndescription: ${quotedDescription}\nargument-hint: ${JSON.stringify(
        hint,
      )}\n---`
    : `---\ndescription: ${quotedDescription}\n---`;
  return `${frontmatter}\n\n${body}`;
}

// ---------------------------------------------------------------------------
// Shared configurator helpers
// ---------------------------------------------------------------------------

import fs from "node:fs";
import path from "node:path";
import { ensureDir, writeFile } from "../utils/file-writer.js";
import {
  type CommonTemplate,
  getBundledSkillTemplates,
  getCommandTemplates,
  getSkillTemplates,
} from "../templates/common/index.js";
import {
  getSharedHookScriptsForPlatform,
  type SharedHookPlatform,
} from "../templates/shared-hooks/index.js";

/** A resolved template ready to be written to disk. */
export interface ResolvedTemplate {
  name: string;
  content: string;
}

/** A resolved file inside a multi-file skill directory. */
export interface ResolvedSkillFile {
  /** POSIX path relative to the skills root, e.g. "trellis-meta/SKILL.md" */
  relativePath: string;
  content: string;
}

/**
 * Filter command templates based on platform capabilities.
 *
 * `start.md` is stripped only on platforms that are BOTH `agentCapable` AND
 * `hasHooks` — those platforms (Claude Code, Cursor, Kiro, Gemini, Qoder,
 * CodeBuddy, Copilot, Droid, Pi) have a SessionStart-style hook that
 * auto-injects the workflow overview, so a user-facing `start` would be
 * redundant.
 *
 * `agentCapable && !hasHooks` platforms (Codex, ZCode, OpenCode, Reasonix, Grok)
 * have no such hook (or use an out-of-band plugin), so they need the
 * user-invocable `trellis-start` skill / `start.md` command as fallback.
 * Snow is class-1 (`hasHooks: true`) with auto inject + project agents.
 * Agent-less platforms (Kilo, Antigravity, Devin) also keep `start` since
 * they rely entirely on user-triggered workflows.
 */
function filterCommands(
  templates: CommonTemplate[],
  ctx: TemplateContext,
): CommonTemplate[] {
  if (ctx.agentCapable && ctx.hasHooks) {
    return templates.filter((t) => t.name !== "start");
  }
  return templates;
}

/**
 * Resolve ALL templates as skills with trellis- prefix.
 * Used by skill-only platforms (Kiro, Qoder, Codex) where everything is a skill.
 *
 * `start` is filtered out on agent-capable platforms — the session-start hook
 * injects the workflow overview instead.
 */
export function resolveAllAsSkills(ctx: TemplateContext): ResolvedTemplate[] {
  const templates = [
    ...filterCommands(getCommandTemplates(), ctx),
    ...getSkillTemplates(),
  ];
  return templates.map((tmpl) => ({
    name: `trellis-${tmpl.name}`,
    content: wrapWithSkillFrontmatter(
      `trellis-${tmpl.name}`,
      resolvePlaceholders(tmpl.content, ctx),
    ),
  }));
}

/**
 * Resolve command templates as plain commands (no wrapping).
 * Used by "both" platforms for the user-ritual commands.
 *
 * `start` is filtered out on agent-capable platforms.
 */
export function resolveCommands(ctx: TemplateContext): ResolvedTemplate[] {
  return filterCommands(getCommandTemplates(), ctx).map((tmpl) => ({
    name: tmpl.name,
    content: resolvePlaceholders(tmpl.content, ctx),
  }));
}

/**
 * Resolve the auto-triggered skill templates from `common/skills/` with trellis- prefix + SKILL.md frontmatter.
 * Used by "both" platforms for the auto-triggered skills.
 */
export function resolveSkills(ctx: TemplateContext): ResolvedTemplate[] {
  return getSkillTemplates().map((tmpl) => ({
    name: `trellis-${tmpl.name}`,
    content: wrapWithSkillFrontmatter(
      `trellis-${tmpl.name}`,
      resolvePlaceholders(tmpl.content, ctx),
    ),
  }));
}

/**
 * Same as {@link resolveSkills} but uses {@link resolvePlaceholdersNeutral}
 * so the rendered SKILL.md files are byte-identical across any two platforms
 * that target `.agents/skills/`. Use this for shared `.agents/skills/`
 * writes (Gemini); platform-private skill roots should keep
 * {@link resolveSkills}.
 */
export function resolveSkillsNeutral(ctx: TemplateContext): ResolvedTemplate[] {
  return getSkillTemplates().map((tmpl) => ({
    name: `trellis-${tmpl.name}`,
    content: wrapWithSkillFrontmatter(
      `trellis-${tmpl.name}`,
      resolvePlaceholdersNeutral(tmpl.content, ctx),
    ),
  }));
}

const RE_SHARED_PLATFORM_FLAG = / --platform \{\{CLI_FLAG\}\}/g;

/**
 * Same as {@link resolveAllAsSkills} but uses
 * {@link resolvePlaceholdersNeutral} for the shared `.agents/skills/` root.
 *
 * Shared command templates (`continue`, `finish-work` — emitted by both Codex
 * and Antigravity) strip ` --platform {{CLI_FLAG}}` before neutral resolution
 * so the resulting `SKILL.md` files are byte-identical across platforms while
 * `trellis-start` (Codex-only) keeps `--platform codex`.
 */
export function resolveAllAsSkillsNeutral(
  ctx: TemplateContext,
): ResolvedTemplate[] {
  const commands = filterCommands(getCommandTemplates(), ctx).map((tmpl) => ({
    name: tmpl.name,
    content:
      tmpl.name === "start"
        ? tmpl.content
        : tmpl.content.replace(RE_SHARED_PLATFORM_FLAG, ""),
  }));
  const templates = [...commands, ...getSkillTemplates()];
  return templates.map((tmpl) => ({
    name: `trellis-${tmpl.name}`,
    content: wrapWithSkillFrontmatter(
      `trellis-${tmpl.name}`,
      resolvePlaceholdersNeutral(tmpl.content, ctx),
    ),
  }));
}

/**
 * Resolve multi-file built-in skills.
 *
 * Unlike workflow skills, bundled skills already contain their own SKILL.md
 * frontmatter and may include references/assets. They are still rendered
 * through placeholder resolution so init and update get byte-identical output.
 */
export function resolveBundledSkills(
  ctx: TemplateContext,
): ResolvedSkillFile[] {
  return getBundledSkillTemplates().flatMap((skill) =>
    skill.files.map((file) => ({
      relativePath: `${skill.name}/${file.relativePath}`,
      content: resolvePlaceholders(file.content, ctx),
    })),
  );
}

// ---------------------------------------------------------------------------
// Shared collectors
// ---------------------------------------------------------------------------

/** Collect skill files under a target root for update hash tracking. */
export function collectSkillTemplates(
  skillsRoot: string,
  skills: readonly { name: string; content: string }[],
  bundledSkills: readonly ResolvedSkillFile[] = [],
): Map<string, string> {
  const files = new Map<string, string>();
  for (const skill of skills) {
    files.set(`${skillsRoot}/${skill.name}/SKILL.md`, skill.content);
  }
  for (const skillFile of bundledSkills) {
    files.set(`${skillsRoot}/${skillFile.relativePath}`, skillFile.content);
  }
  return files;
}

// ---------------------------------------------------------------------------
// Template maps — a platform's file set, described once
//
// `collect<Platform>Templates()` returns `Map<relPath, content>`: the single
// description of what a platform installs. `trellis update` diffs that map and
// `configure` writes it through `writeTemplateMap`. Nothing else enumerates a
// platform's files — two descriptions that disagree is how `trellis update`
// silently stops managing a file (manifests/0.5.7.json).
// ---------------------------------------------------------------------------

/** Apply the python3 → python rewrite to every entry of a template map. */
export function renderTemplateMap(
  files: Map<string, string>,
): Map<string, string> {
  const rendered = new Map<string, string>();
  for (const [relPath, content] of files) {
    rendered.set(relPath, replacePythonCommandLiterals(content));
  }
  return rendered;
}

let activeSkillProfile: SkillProfile | null = null;

/**
 * Execute `fn` with a scoped default skill profile for `writeTemplateMap`
 * calls made by custom configurators (Claude, Codex, ZCode).
 */
export async function withSkillProfile<T>(
  profile: SkillProfile | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = activeSkillProfile;
  activeSkillProfile = profile ?? null;
  try {
    return await fn();
  } finally {
    activeSkillProfile = prev;
  }
}

/**
 * Write a collected template map into `cwd`.
 *
 * Renders through {@link renderTemplateMap} first — the same rewrite
 * `collectPlatformTemplates` applies on the update path — so a file's
 * init-time bytes and its update-time expected bytes cannot drift.
 */
export async function writeTemplateMap(
  cwd: string,
  files: Map<string, string>,
  options?: Pick<PlatformConfigureOptions, "skillProfile">,
): Promise<void> {
  const profile = options?.skillProfile ?? activeSkillProfile ?? "full";
  const filtered = filterTemplateMapBySkillProfile(files, profile);
  for (const [relPath, content] of renderTemplateMap(filtered)) {
    const absPath = path.join(cwd, ...relPath.split("/"));
    ensureDir(path.dirname(absPath));
    await writeFile(absPath, content);
  }
}

/**
 * Collect the shared hook scripts that `platform` actually registers, keyed
 * under `hooksPath`. Driven by SHARED_HOOKS_BY_PLATFORM so a platform's hook
 * set is never restated per configurator.
 */
export function collectSharedHooks(
  hooksPath: string,
  platform: SharedHookPlatform,
): Map<string, string> {
  const files = new Map<string, string>();
  for (const hook of getSharedHookScriptsForPlatform(platform)) {
    files.set(`${hooksPath}/${hook.name}`, hook.content);
  }
  return files;
}

/** Collect commands + skills for "both" platforms (a commands directory plus
 *  a skills root). */
export function collectBothTemplates(
  ctx: TemplateContext,
  cmdPath: (name: string) => string,
  skillRoot: string,
  wrapCmd?: (filePath: string, content: string) => string,
): Map<string, string> {
  const files = new Map<string, string>();
  for (const cmd of resolveCommands(ctx)) {
    const filePath = cmdPath(cmd.name);
    files.set(filePath, wrapCmd ? wrapCmd(filePath, cmd.content) : cmd.content);
  }
  for (const [filePath, content] of collectSkillTemplates(
    skillRoot,
    resolveSkills(ctx),
    resolveBundledSkills(ctx),
  )) {
    files.set(filePath, content);
  }
  return files;
}

// ---------------------------------------------------------------------------
// Pull-based sub-agent prelude (for class-2 platforms whose hook can't
// inject sub-agent prompts: gemini, qoder, codex, copilot)
//
// Implement & check receive optional task discovery here. Research agent cards
// load scoped work context directly and do not require an active task.
// ---------------------------------------------------------------------------

export type SubAgentType = "implement" | "check";

/** Build the standard "load Trellis context first" prelude block. */
export function buildPullBasedPrelude(agentType: SubAgentType): string {
  // JSONL filenames stay as implement.jsonl / check.jsonl — they are internal
  // context buckets keyed by role (not by platform-visible agent name).
  const jsonl = agentType === "check" ? "check.jsonl" : "implement.jsonl";

  return replacePythonCommandLiterals(`## Required: Load Trellis Context First

Follow \`.trellis/workflow.md\` and the assigned scope. Use an explicit
\`Active task: <path>\` from the dispatch prompt when provided; otherwise
\`python3 ./.trellis/scripts/task.py current --source\` may locate a task.
Read its PRD and \`${jsonl}\` entries if present. Additional planning files
are optional. With no task or manifest, use the self-contained assignment and
relevant package docs/specs; do not block or create a task just for delegation.
Follow Work context in the workflow: run
\`python3 ./.trellis/scripts/get_context.py --mode work\` with the selected scope
or \`--task <task>\`. Read the relevant spec bodies and linked topic record;
a hook overview or index alone is insufficient. Refresh on a package/type switch.
Ask only if the assignment itself is insufficient. Do the assigned work directly,
without a mandatory nested agent pipeline.

---

`);
}

/** Insert prelude into a markdown agent definition (after YAML frontmatter). */
export function injectPullBasedPreludeMarkdown(
  content: string,
  agentType: SubAgentType,
): string {
  const prelude = buildPullBasedPrelude(agentType);
  const sections = splitMarkdownFrontmatter(content);

  if (!sections) {
    return prelude + content;
  }

  const head = `---\n${sections.frontmatter}\n---`;
  const tailTrimmed = sections.body.replace(/^(\r?\n)+/, "");
  return `${head}\n\n${prelude}${tailTrimmed}`;
}

/** Insert prelude into a TOML agent (codex `developer_instructions`). */
export function injectPullBasedPreludeToml(
  content: string,
  agentType: SubAgentType,
): string {
  const prelude = buildPullBasedPrelude(agentType);
  // Match: developer_instructions = """  followed by newline
  const re = /(developer_instructions\s*=\s*""")(\r?\n)/;
  if (!re.test(content)) {
    return content;
  }
  return content.replace(re, `$1$2${prelude}`);
}

/** Best-effort detect agent type from filename ("trellis-implement.md" → "implement").
 *  Returns null for research and unknown names — they skip the prelude.
 */
export function detectSubAgentType(name: string): SubAgentType | null {
  const base = name.replace(/\.(md|toml|prompt\.md)$/, "");
  if (base === "trellis-implement" || base === "trellis-check") {
    return base === "trellis-implement" ? "implement" : "check";
  }
  return null;
}

/** Shared transform: given a list of agents, prepend pull-based prelude to
 *  implement/check definitions. Used by both configurator (init-time write)
 *  and collectPlatformTemplates (update-time hash comparison) so the two
 *  code paths always agree on what's on disk.
 */
export interface AgentContent {
  name: string;
  content: string;
}

interface MarkdownFrontmatterSections {
  body: string;
  frontmatter: string;
}

function splitMarkdownFrontmatter(
  content: string,
): MarkdownFrontmatterSections | null {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!match) {
    return null;
  }

  return {
    frontmatter: match[1],
    body: content.slice(match[0].length),
  };
}

export function applyPullBasedPreludeMarkdown(
  agents: readonly AgentContent[],
): AgentContent[] {
  return agents.map((a) => {
    const t = detectSubAgentType(a.name);
    if (!t) return { ...a };
    return {
      ...a,
      content: injectPullBasedPreludeMarkdown(a.content, t),
    };
  });
}

function mapLegacyToolToCopilot(tool: string): string[] {
  switch (tool) {
    case "Read":
      return ["read"];
    case "Write":
    case "Edit":
      return ["edit"];
    case "Glob":
    case "Grep":
      return ["search"];
    case "Bash":
      return ["execute"];
    // Generic MCP wildcard — used by trellis-research to opt into "any MCP
    // tool the user has configured" without locking the source template to a
    // specific provider. Claude Code parses wildcards as glob-match-at-runtime
    // (no silent agent-registration skip if nothing matches), so this is the
    // safe default; explicit `mcp__exa__*` names would silent-skip the agent
    // when the Exa MCP server is absent (#302).
    case "mcp__*":
      return ["web", "exa/*", "chrome-devtools/*"];
    case "mcp__exa__web_search_exa":
    case "mcp__exa__get_code_context_exa":
      return ["web", "exa/*"];
    case "mcp__chrome-devtools__*":
      return ["chrome-devtools/*"];
    case "Skill":
      return [];
    default:
      return [];
  }
}

function normalizeCopilotMarkdownAgentFrontmatter(content: string): string {
  const sections = splitMarkdownFrontmatter(content);
  if (!sections) {
    return content;
  }

  const frontmatter = sections.frontmatter.split(/\r?\n/);
  const body = sections.body;
  const normalized: string[] = [];

  for (const line of frontmatter) {
    if (!line.startsWith("tools:")) {
      normalized.push(line);
      continue;
    }

    const legacyTools = line
      .slice("tools:".length)
      .split(",")
      .map((token) => token.trim())
      .filter((token) => token.length > 0);
    const tools = [...new Set(legacyTools.flatMap(mapLegacyToolToCopilot))];

    normalized.push("tools:");
    for (const tool of tools) {
      normalized.push(`  - ${tool}`);
    }
  }

  return `---\n${normalized.join("\n")}\n---\n${body}`;
}

export function normalizeCopilotMarkdownAgents(
  agents: readonly AgentContent[],
): AgentContent[] {
  return agents.map((agent) => ({
    ...agent,
    content: normalizeCopilotMarkdownAgentFrontmatter(agent.content),
  }));
}

export function applyPullBasedPreludeToml(
  agents: readonly AgentContent[],
): AgentContent[] {
  return agents.map((a) => {
    const t = detectSubAgentType(a.name);
    if (!t) return { ...a };
    return {
      ...a,
      content: injectPullBasedPreludeToml(a.content, t),
    };
  });
}
