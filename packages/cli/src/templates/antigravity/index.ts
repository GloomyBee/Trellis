/**
 * Antigravity 2.0 templates
 *
 * Directory structure:
 *   antigravity/
 *   ├── hooks.json                  # Antigravity 2.0 lifecycle hooks config
 *   ├── plugin-rules-AGENTS.md      # Global plugin rules/AGENTS.md (no frontmatter)
 *   └── hooks/
 *       └── trellis_agy_hook.py     # Unified lifecycle dispatcher
 */

import { createTemplateReader } from "../template-utils.js";

const { readTemplate } = createTemplateReader(import.meta.url);

export const getHooksConfig = (): string => readTemplate("hooks.json");

export const getAgyHookScript = (): string =>
  readTemplate("hooks/trellis_agy_hook.py");

export const getPluginRulesTemplate = (): string =>
  readTemplate("plugin-rules-AGENTS.md");
