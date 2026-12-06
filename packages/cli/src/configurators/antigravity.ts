import fs from "node:fs";
import path from "node:path";
import { VERSION } from "../constants/version.js";
import { AI_TOOLS } from "../types/ai-tools.js";
import {
  getAgyHookScript,
  getHooksConfig,
  getPluginRulesTemplate,
} from "../templates/antigravity/index.js";
import { ensureDir } from "../utils/file-writer.js";
import { writeFileAtomic } from "../utils/atomic-write.js";
import {
  collectSkillTemplates,
  getPythonCommandForPlatform,
  replacePythonCommandLiterals,
  resolveAllAsSkillsNeutral,
  resolveBundledSkills,
  resolvePlaceholders,
} from "./shared.js";

export interface AntigravityPluginExportOptions {
  /** Plugin manifest `name` field (defaults to `"trellis-agy"`). */
  name?: string;
  /** Override Python command in root `hooks.json` (defaults to host platform Python). */
  pythonCmd?: string;
  /** Overwrite existing files in target directory if non-empty. */
  force?: boolean;
}

/**
 * The Antigravity 2.0 file set — written at init and diffed by `trellis update`.
 * - `.agents/skills/trellis-{name}/SKILL.md` + bundled skills — shared neutral
 *   rendering, byte-identical to Codex (and to Gemini CLI / Pi / Kimi / dsh for
 *   shared workflow and bundled skills).
 * - `.agents/hooks.json` — lifecycle hooks (`SessionStart`, `PreInvocation`,
 *   `PreToolUse`, `Stop`) with timeouts in seconds and CWD-relative paths.
 * - `.agents/hooks/trellis_agy_hook.py` — unified Windows-safe lifecycle bridge.
 */
export function collectAntigravityTemplates(): Map<string, string> {
  const ctx = AI_TOOLS.antigravity.templateContext;
  const files = new Map<string, string>();

  for (const [filePath, content] of collectSkillTemplates(
    ".agents/skills",
    resolveAllAsSkillsNeutral(ctx),
    resolveBundledSkills(ctx),
  )) {
    files.set(filePath, content);
  }

  files.set(".agents/hooks.json", resolvePlaceholders(getHooksConfig()));
  files.set(".agents/hooks/trellis_agy_hook.py", getAgyHookScript());

  return files;
}

function renderWithCustomPython(content: string, pythonCmd: string): string {
  const withPlaceholder = content.replace(/\{\{PYTHON_CMD\}\}/g, pythonCmd);
  if (pythonCmd === "python3") {
    return withPlaceholder;
  }
  return withPlaceholder
    .split("\n")
    .map((line) =>
      line.startsWith("#!") ? line : line.replaceAll("python3", pythonCmd),
    )
    .join("\n");
}

/**
 * Build the complete file map for a standalone native Antigravity 2.0 plugin
 * bundle (`plugin.json`, root-level `hooks.json`, `hooks/trellis_agy_hook.py`,
 * frontmatter-free `rules/AGENTS.md`, `skills/`, and human-only `README.md`).
 */
export function collectAntigravityPluginFiles(
  options: AntigravityPluginExportOptions = {},
): Map<string, string> {
  const pluginName = options.name?.trim() ?? "trellis-agy";
  const pythonCmd = options.pythonCmd?.trim() ?? getPythonCommandForPlatform();
  const ctx = AI_TOOLS.antigravity.templateContext;
  const files = new Map<string, string>();

  const manifest = {
    name: pluginName,
    displayName: "Trellis Workflow Bridge",
    description:
      "Antigravity 2.0 lifecycle hooks, session-scoped task binding, safety gates, and universal Trellis skills for academic and engineering repositories.",
    version: VERSION,
    author: "GloomyBee",
    repository: "https://github.com/GloomyBee/Trellis",
    suggestedPrompts: [
      "Check current Trellis task status and active workflow phase",
      "Search past project conversations with trellis mem",
      "Start or resume a structured Trellis task",
    ],
  };

  files.set("plugin.json", JSON.stringify(manifest, null, 2) + "\n");
  files.set(
    "hooks.json",
    renderWithCustomPython(getHooksConfig(), pythonCmd),
  );
  files.set(
    "hooks/trellis_agy_hook.py",
    renderWithCustomPython(
      replacePythonCommandLiterals(getAgyHookScript()),
      pythonCmd,
    ),
  );
  files.set(
    "rules/AGENTS.md",
    renderWithCustomPython(getPluginRulesTemplate(), pythonCmd),
  );

  for (const [filePath, content] of collectSkillTemplates(
    "skills",
    resolveAllAsSkillsNeutral(ctx),
    resolveBundledSkills(ctx),
  )) {
    files.set(filePath, renderWithCustomPython(content, pythonCmd));
  }

  const readme = `# ${manifest.displayName} (\`${pluginName}\`)

Native Antigravity 2.0 plugin bundle exported from Trellis \`v${VERSION}\`.

## Bundle Layout

- \`plugin.json\` — Native Antigravity 2.0 plugin manifest
- \`hooks.json\` — Root-level lifecycle hooks (\`SessionStart\`, \`PreInvocation\`, \`PreToolUse\`, \`Stop\`)
- \`hooks/trellis_agy_hook.py\` — Windows-safe bridge (auto no-ops in non-Trellis workspaces)
- \`rules/AGENTS.md\` — Frontmatter-free baseline Trellis working rules
- \`skills/\` — Universal Trellis skills (automatically overridden by workspace \`.agents/skills/\` when present)

## Global Installation

Copy or export this directory to \`~/.gemini/config/plugins/${pluginName}/\`, then manage its toggle state from Antigravity Customizations.
`;
  files.set("README.md", readme);

  return files;
}

/**
 * Export the native Antigravity 2.0 plugin bundle to `targetDir`.
 * Never writes to `~/.gemini/config/` unless the caller explicitly passes that path.
 */
export function exportAntigravityPlugin(
  targetDir: string,
  options: AntigravityPluginExportOptions = {},
): { targetDir: string; writtenFiles: string[] } {
  const resolvedTarget = path.resolve(targetDir);
  if (fs.existsSync(resolvedTarget)) {
    const existing = fs.readdirSync(resolvedTarget);
    if (existing.length > 0 && !options.force) {
      throw new Error(
        `Target directory is not empty: ${resolvedTarget}. Pass --force to overwrite.`,
      );
    }
  }

  const files = collectAntigravityPluginFiles(options);
  const writtenFiles: string[] = [];
  for (const [relPath, content] of files) {
    const absPath = path.join(resolvedTarget, ...relPath.split("/"));
    ensureDir(path.dirname(absPath));
    writeFileAtomic(absPath, content);
    writtenFiles.push(relPath);
  }

  return { targetDir: resolvedTarget, writtenFiles };
}
