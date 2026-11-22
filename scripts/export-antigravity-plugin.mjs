#!/usr/bin/env node

/**
 * Export a standalone native Antigravity 2.0 plugin bundle (`trellis-agy`) to
 * an explicit target directory.
 *
 * Usage:
 *   node scripts/export-antigravity-plugin.mjs --out <target-dir> [--name trellis-agy] [--python python] [--force]
 *   node scripts/export-antigravity-plugin.mjs <target-dir> [--force]
 *
 * Safety: never writes to `~/.gemini/config/` unless explicitly passed as `<target-dir>`.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(__filename), "..");

function parseArgs(argv) {
  let outDir = "";
  let name;
  let pythonCmd;
  let force = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      console.log(
        "Usage: node scripts/export-antigravity-plugin.mjs [--out] <target-dir> [--name <id>] [--python <cmd>] [--force]",
      );
      process.exit(0);
    } else if (arg === "-o" || arg === "--out") {
      outDir = argv[++i] ?? "";
    } else if (arg.startsWith("--out=")) {
      outDir = arg.slice("--out=".length);
    } else if (arg === "--name") {
      name = argv[++i];
    } else if (arg.startsWith("--name=")) {
      name = arg.slice("--name=".length);
    } else if (arg === "--python") {
      pythonCmd = argv[++i];
    } else if (arg.startsWith("--python=")) {
      pythonCmd = arg.slice("--python=".length);
    } else if (arg === "-f" || arg === "--force") {
      force = true;
    } else if (!arg.startsWith("-") && !outDir) {
      outDir = arg;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!outDir.trim()) {
    throw new Error(
      "Missing target directory. Pass `<target-dir>` or `--out <target-dir>`.",
    );
  }

  return { outDir: outDir.trim(), name, pythonCmd, force };
}

async function main() {
  const { outDir, name, pythonCmd, force } = parseArgs(process.argv.slice(2));
  const distModulePath = path.join(
    REPO_ROOT,
    "packages",
    "cli",
    "dist",
    "configurators",
    "antigravity.js",
  );
  if (!fs.existsSync(distModulePath)) {
    throw new Error(
      `Built CLI module not found at ${distModulePath}. Run \`npx --yes pnpm@10.32.1 build\` first.`,
    );
  }

  const mod = await import(pathToFileURL(distModulePath).href);
  const result = mod.exportAntigravityPlugin(outDir, {
    name,
    pythonCmd,
    force,
  });

  console.log(
    `Exported Antigravity 2.0 plugin (${result.writtenFiles.length} files) to ${result.targetDir}`,
  );
}

main().catch((err) => {
  console.error("Error:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
