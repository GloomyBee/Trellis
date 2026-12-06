import chalk from "chalk";
import {
  exportAntigravityPlugin,
  type AntigravityPluginExportOptions,
} from "../configurators/antigravity.js";

export interface ExportAgyPluginCliOptions extends AntigravityPluginExportOptions {
  out?: string;
}

export function runExportAgyPluginCommand(
  targetArg: string | undefined,
  options: ExportAgyPluginCliOptions = {},
): void {
  const outDir = options.out?.trim() ?? targetArg?.trim();
  if (!outDir) {
    throw new Error(
      "Missing target directory. Pass `<dir>` or `--out <dir>` (e.g. `trellis export-agy-plugin --out ./dist-plugin/trellis-agy`).",
    );
  }

  const result = exportAntigravityPlugin(outDir, {
    name: options.name,
    pythonCmd: options.pythonCmd,
    force: options.force,
  });

  console.log(
    chalk.green(
      `✓ Exported Antigravity 2.0 plugin (${result.writtenFiles.length} files) to ${result.targetDir}`,
    ),
  );
  console.log(
    chalk.gray(
      "   Route B note: if a workspace also uses .agents/hooks.json with trellis-bridge, disable either the global plugin or workspace hooks to avoid double hook execution.",
    ),
  );
}
