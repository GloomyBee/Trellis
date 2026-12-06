import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

vi.mock("figlet", () => ({
  default: { textSync: vi.fn(() => "TRELLIS") },
}));

vi.mock("inquirer", () => ({
  default: { prompt: vi.fn().mockResolvedValue({ proceed: true }) },
}));

vi.mock("node:child_process", () => ({
  execSync: vi.fn().mockImplementation((cmd: string) => {
    const py = process.platform === "win32" ? "python" : "python3";
    return cmd === `${py} --version` ? "Python 3.11.12" : "";
  }),
}));

import { init } from "../../src/commands/init.js";
import { update } from "../../src/commands/update.js";
import { detectDuplicateAntigravityHooks } from "../../src/utils/antigravity-diagnostics.js";
import { setWriteMode } from "../../src/utils/file-writer.js";

function writeJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), "utf-8");
}

describe("detectDuplicateAntigravityHooks", () => {
  let tmpBase: string;
  let workspaceDir: string;
  let fakeHome: string;

  beforeEach(() => {
    tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-agy-diag-"));
    workspaceDir = path.join(tmpBase, "workspace");
    fakeHome = path.join(tmpBase, "home");
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(fakeHome, { recursive: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setWriteMode("ask");
    fs.rmSync(tmpBase, { recursive: true, force: true });
  });

  it("returns hasDuplicate=false when workspace hooks.json is absent or lacks active trellis-bridge", () => {
    writeJson(
      path.join(fakeHome, ".gemini", "config", "plugins", "trellis-agy", "hooks.json"),
      { "trellis-bridge": { enabled: true } },
    );

    expect(detectDuplicateAntigravityHooks(workspaceDir, fakeHome)).toEqual({
      hasDuplicate: false,
      workspaceHooksPath: path.join(workspaceDir, ".agents", "hooks.json"),
      conflictingPlugins: [],
    });

    writeJson(path.join(workspaceDir, ".agents", "hooks.json"), {
      "trellis-bridge": { enabled: false },
    });
    expect(detectDuplicateAntigravityHooks(workspaceDir, fakeHome).hasDuplicate).toBe(
      false,
    );

    writeJson(path.join(workspaceDir, ".agents", "hooks.json"), {
      "other-hook": { enabled: true },
    });
    expect(detectDuplicateAntigravityHooks(workspaceDir, fakeHome).hasDuplicate).toBe(
      false,
    );
  });

  it("returns hasDuplicate=false when global plugins directory is absent", () => {
    writeJson(path.join(workspaceDir, ".agents", "hooks.json"), {
      "trellis-bridge": { enabled: true },
    });

    expect(detectDuplicateAntigravityHooks(workspaceDir, fakeHome)).toEqual({
      hasDuplicate: false,
      workspaceHooksPath: path.join(workspaceDir, ".agents", "hooks.json"),
      conflictingPlugins: [],
    });
  });

  it("detects enabled global plugins with active trellis-bridge and skips disabled ones", () => {
    writeJson(path.join(workspaceDir, ".agents", "hooks.json"), {
      "trellis-bridge": { SessionStart: [] },
    });

    const pluginsRoot = path.join(fakeHome, ".gemini", "config", "plugins");
    writeJson(path.join(pluginsRoot, "trellis-agy", "hooks.json"), {
      "trellis-bridge": { enabled: true },
    });
    writeJson(path.join(pluginsRoot, "trellis-disabled-cfg", "hooks.json"), {
      "trellis-bridge": { enabled: true },
    });
    writeJson(path.join(pluginsRoot, "trellis-disabled-hook", "hooks.json"), {
      "trellis-bridge": { enabled: false },
    });
    writeJson(path.join(pluginsRoot, "unrelated-plugin", "hooks.json"), {
      "other-hook": { enabled: true },
    });
    writeJson(path.join(fakeHome, ".gemini", "config", "config.json"), {
      plugins: {
        "trellis-disabled-cfg": { enabled: false },
        "trellis-agy": { enabled: true },
      },
    });

    const report = detectDuplicateAntigravityHooks(workspaceDir, fakeHome);
    expect(report).toEqual({
      hasDuplicate: true,
      workspaceHooksPath: path.join(workspaceDir, ".agents", "hooks.json"),
      conflictingPlugins: ["trellis-agy"],
    });
  });

  it("returns hasDuplicate=false when the only matching global plugin is disabled in config.json", () => {
    writeJson(path.join(workspaceDir, ".agents", "hooks.json"), {
      "trellis-bridge": { enabled: true },
    });
    writeJson(
      path.join(fakeHome, ".gemini", "config", "plugins", "trellis-agy", "hooks.json"),
      { "trellis-bridge": { enabled: true } },
    );
    writeJson(path.join(fakeHome, ".gemini", "config", "config.json"), {
      plugins: {
        "trellis-agy": { enabled: false },
      },
    });

    expect(detectDuplicateAntigravityHooks(workspaceDir, fakeHome)).toEqual({
      hasDuplicate: false,
      workspaceHooksPath: path.join(workspaceDir, ".agents", "hooks.json"),
      conflictingPlugins: [],
    });
  });

  it("logs a Route B yellow warning during trellis update when duplicate hooks are present", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(process, "cwd").mockReturnValue(workspaceDir);
    vi.spyOn(os, "homedir").mockReturnValue(fakeHome);

    await init({ yes: true, force: true, antigravity: true });
    writeJson(
      path.join(fakeHome, ".gemini", "config", "plugins", "trellis-agy", "hooks.json"),
      { "trellis-bridge": { enabled: true } },
    );

    logSpy.mockClear();
    await update({ dryRun: true });

    const output = logSpy.mock.calls.flat().join("\n");
    expect(output).toContain("Duplicate Antigravity hooks detected");
    expect(output).toContain("trellis-agy");
    expect(output).toContain("Route B");
  });
});
