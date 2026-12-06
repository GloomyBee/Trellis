import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface DuplicateAntigravityHooksReport {
  hasDuplicate: boolean;
  workspaceHooksPath: string;
  conflictingPlugins: string[];
}

function readJsonRecord(filePath: string): Record<string, unknown> | null {
  try {
    const raw = fs.readFileSync(filePath, "utf-8");
    const parsed: unknown = JSON.parse(raw);
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed)
    ) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function hasActiveTrellisBridge(hooksJsonPath: string): boolean {
  const parsed = readJsonRecord(hooksJsonPath);
  if (!parsed) return false;
  const bridge = parsed["trellis-bridge"];
  if (!bridge) return false;
  if (typeof bridge === "object" && !Array.isArray(bridge)) {
    return (bridge as Record<string, unknown>).enabled !== false;
  }
  return Boolean(bridge);
}

function readDisabledPluginNames(geminiConfigDir: string): Set<string> {
  const disabled = new Set<string>();
  const config = readJsonRecord(path.join(geminiConfigDir, "config.json"));
  if (!config) return disabled;

  const plugins = config.plugins;
  if (!plugins || typeof plugins !== "object" || Array.isArray(plugins)) {
    return disabled;
  }

  for (const [dirName, entry] of Object.entries(
    plugins as Record<string, unknown>,
  )) {
    if (
      entry !== null &&
      typeof entry === "object" &&
      !Array.isArray(entry) &&
      (entry as Record<string, unknown>).enabled === false
    ) {
      disabled.add(dirName);
    }
  }
  return disabled;
}

/**
 * Detect whether both workspace `.agents/hooks.json` and one or more active
 * global Antigravity plugins under `<homeDir>/.gemini/config/plugins/<name>/hooks.json`
 * define an active `trellis-bridge` hook group.
 */
export function detectDuplicateAntigravityHooks(
  cwd: string,
  homeDir?: string,
): DuplicateAntigravityHooksReport {
  const workspaceHooksPath = path.join(cwd, ".agents", "hooks.json");
  if (!hasActiveTrellisBridge(workspaceHooksPath)) {
    return {
      hasDuplicate: false,
      workspaceHooksPath,
      conflictingPlugins: [],
    };
  }

  const resolvedHome = homeDir ?? os.homedir();
  if (!resolvedHome) {
    return {
      hasDuplicate: false,
      workspaceHooksPath,
      conflictingPlugins: [],
    };
  }

  const geminiConfigDir = path.join(resolvedHome, ".gemini", "config");
  const pluginsDir = path.join(geminiConfigDir, "plugins");
  if (!fs.existsSync(pluginsDir)) {
    return {
      hasDuplicate: false,
      workspaceHooksPath,
      conflictingPlugins: [],
    };
  }

  const disabledPlugins = readDisabledPluginNames(geminiConfigDir);
  const conflictingPlugins: string[] = [];

  let entries: fs.Dirent[];
  try {
    entries = fs
      .readdirSync(pluginsDir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return {
      hasDuplicate: false,
      workspaceHooksPath,
      conflictingPlugins: [],
    };
  }

  for (const entry of entries) {
    if (disabledPlugins.has(entry.name)) continue;
    const pluginDir = path.join(pluginsDir, entry.name);
    try {
      if (!fs.statSync(pluginDir).isDirectory()) continue;
    } catch {
      continue;
    }
    if (hasActiveTrellisBridge(path.join(pluginDir, "hooks.json"))) {
      conflictingPlugins.push(entry.name);
    }
  }

  return {
    hasDuplicate: conflictingPlugins.length > 0,
    workspaceHooksPath,
    conflictingPlugins,
  };
}
