/**
 * Tests for legacy Antigravity 1.x `.agent/` cleanup in `trellis update` (T-04).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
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
import {
  cleanupLegacyAntigravityArtifacts,
  planLegacyAntigravityCleanup,
  update,
} from "../../src/commands/update.js";
import { DIR_NAMES } from "../../src/constants/paths.js";
import { VERSION } from "../../src/constants/version.js";
import { loadHashes, saveHashes } from "../../src/utils/template-hash.js";

function writeRel(root: string, relPosix: string, content: string): void {
  const fullPath = path.join(root, ...relPosix.split("/"));
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, "utf-8");
}

function existsRel(root: string, relPosix: string): boolean {
  return fs.existsSync(path.join(root, ...relPosix.split("/")));
}

function readRel(root: string, relPosix: string): string {
  return fs.readFileSync(path.join(root, ...relPosix.split("/")), "utf-8");
}

describe("T-04: legacy .agent/ cleanup helpers", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-agy-legacy-unit-"));
    fs.mkdirSync(path.join(tmpDir, DIR_NAMES.WORKFLOW), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("stays inactive when neither Antigravity 2.0 nor .agents/skills/trellis-* exists", () => {
    writeRel(tmpDir, ".agent/workflows/start.md", "# legacy start\n");
    writeRel(tmpDir, ".agent/skills/trellis-before-dev/SKILL.md", "skill\n");

    const plan = planLegacyAntigravityCleanup(tmpDir);
    expect(plan.active).toBe(false);
    expect(plan.files).toEqual([]);
    expect(plan.skillDirs).toEqual([]);

    const result = cleanupLegacyAntigravityArtifacts(tmpDir);
    expect(result.active).toBe(false);
    expect(existsRel(tmpDir, ".agent/workflows/start.md")).toBe(true);
    expect(existsRel(tmpDir, ".agent/skills/trellis-before-dev/SKILL.md")).toBe(
      true,
    );
  });

  it("activates via .agents/skills/trellis-* and matches shared trellis-* skills while preserving unmatched trellis-* dirs", () => {
    writeRel(
      tmpDir,
      ".agents/skills/trellis-shared-extra/SKILL.md",
      "shared skill\n",
    );
    writeRel(
      tmpDir,
      ".agent/skills/trellis-shared-extra/SKILL.md",
      "legacy duplicate\n",
    );
    writeRel(
      tmpDir,
      ".agent/skills/trellis-user-private/SKILL.md",
      "user private trellis-prefixed skill\n",
    );

    const plan = planLegacyAntigravityCleanup(tmpDir);
    expect(plan.active).toBe(true);
    expect(plan.skillDirs).toEqual([".agent/skills/trellis-shared-extra"]);

    const result = cleanupLegacyAntigravityArtifacts(tmpDir);
    expect(result.removedSkillDirs).toEqual([
      ".agent/skills/trellis-shared-extra",
    ]);
    expect(existsRel(tmpDir, ".agent/skills/trellis-shared-extra")).toBe(false);
    expect(
      existsRel(tmpDir, ".agent/skills/trellis-user-private/SKILL.md"),
    ).toBe(true);
    expect(existsRel(tmpDir, ".agent")).toBe(true);
  });

  it("activates via .agents/hooks.json, supports dryRun, and prunes only empty dirs afterward", () => {
    writeRel(tmpDir, ".agents/hooks.json", "{}\n");
    writeRel(tmpDir, ".agent/workflows/start.md", "# start\n");
    writeRel(tmpDir, ".agent/skills/trellis-before-dev/SKILL.md", "skill\n");
    writeRel(tmpDir, ".agent/skills/user-custom/SKILL.md", "custom\n");

    saveHashes(tmpDir, {
      ".agent/workflows/start.md": "h1",
      ".agent/skills/trellis-before-dev/SKILL.md": "h2",
      ".trellis/workflow.md": "h3",
    });

    const dryResult = cleanupLegacyAntigravityArtifacts(tmpDir, {
      dryRun: true,
    });
    expect(dryResult.dryRun).toBe(true);
    expect(dryResult.plannedFiles).toEqual([".agent/workflows/start.md"]);
    expect(dryResult.plannedSkillDirs).toEqual([
      ".agent/skills/trellis-before-dev",
    ]);
    expect(dryResult.removedFiles).toEqual([]);
    expect(existsRel(tmpDir, ".agent/workflows/start.md")).toBe(true);
    expect(existsRel(tmpDir, ".agent/skills/trellis-before-dev/SKILL.md")).toBe(
      true,
    );
    expect(loadHashes(tmpDir)).toHaveProperty(".agent/workflows/start.md");

    const realResult = cleanupLegacyAntigravityArtifacts(tmpDir);
    expect(realResult.removedFiles).toEqual([".agent/workflows/start.md"]);
    expect(realResult.removedSkillDirs).toEqual([
      ".agent/skills/trellis-before-dev",
    ]);
    // .agent/workflows is now empty and pruned; .agent/skills and .agent retain user-custom
    expect(realResult.prunedDirs).toEqual([".agent/workflows"]);
    expect(existsRel(tmpDir, ".agent/workflows")).toBe(false);
    expect(existsRel(tmpDir, ".agent/skills/user-custom/SKILL.md")).toBe(true);
    expect(existsRel(tmpDir, ".agent")).toBe(true);

    const hashes = loadHashes(tmpDir);
    expect(hashes).not.toHaveProperty(".agent/workflows/start.md");
    expect(hashes).not.toHaveProperty(
      ".agent/skills/trellis-before-dev/SKILL.md",
    );
    expect(hashes).toHaveProperty(".trellis/workflow.md", "h3");
  });
});

describe("T-04: trellis update legacy .agent/ integration", () => {
  let tmpDir: string;
  let logMessages: string[];

  function stageLegacyAgentArtifacts(options: {
    includeCustom?: boolean;
  }): void {
    writeRel(tmpDir, ".agent/workflows/start.md", "# Legacy Start\n");
    writeRel(tmpDir, ".agent/workflows/continue.md", "# Legacy Continue\n");
    writeRel(
      tmpDir,
      ".agent/workflows/finish-work.md",
      "# Legacy Finish Work\n",
    );
    writeRel(
      tmpDir,
      ".agent/skills/trellis-before-dev/SKILL.md",
      "legacy before-dev\n",
    );
    writeRel(
      tmpDir,
      ".agent/skills/trellis-meta/SKILL.md",
      "legacy meta\n",
    );
    writeRel(
      tmpDir,
      ".agent/skills/trellis-meta/references/core.md",
      "legacy ref\n",
    );
    writeRel(
      tmpDir,
      ".agent/skills/trellis-spec-bootstrap/SKILL.md",
      "legacy spec bootstrap\n",
    );

    if (options.includeCustom) {
      writeRel(
        tmpDir,
        ".agent/workflows/custom.md",
        "---\nname: custom\n---\nUser custom workflow\n",
      );
      writeRel(
        tmpDir,
        ".agent/skills/user-custom/SKILL.md",
        "---\nname: user-custom\n---\nUser custom skill\n",
      );
    }

    const hashes = loadHashes(tmpDir);
    hashes[".agent/workflows/start.md"] = "legacy-hash-start";
    hashes[".agent/workflows/continue.md"] = "legacy-hash-continue";
    hashes[".agent/workflows/finish-work.md"] = "legacy-hash-finish";
    hashes[".agent/skills/trellis-before-dev/SKILL.md"] = "legacy-hash-bd";
    hashes[".agent/skills/trellis-meta/SKILL.md"] = "legacy-hash-meta";
    hashes[".agent/skills/trellis-spec-bootstrap"] = "legacy-hash-sb-dir";
    hashes[".agent/skills/trellis-spec-bootstrap/SKILL.md"] =
      "legacy-hash-sb";
    saveHashes(tmpDir, hashes);
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-agy-legacy-int-"));
    vi.spyOn(process, "cwd").mockReturnValue(tmpDir);
    logMessages = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logMessages.push(args.map((a) => String(a)).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation(vi.fn());
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ version: VERSION }),
      }),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("--dry-run reports legacy .agent/ targets without deleting files or hash entries", async () => {
    await init({ yes: true, antigravity: true, force: true });
    stageLegacyAgentArtifacts({ includeCustom: false });
    logMessages = [];

    await update({ dryRun: true });

    const output = logMessages.join("\n");
    expect(output).toContain("Legacy Antigravity (.agent/) cleanup:");
    expect(output).toContain(".agent/workflows/start.md");
    expect(output).toContain(".agent/workflows/continue.md");
    expect(output).toContain(".agent/workflows/finish-work.md");
    expect(output).toContain(".agent/skills/trellis-before-dev/");
    expect(output).toContain(".agent/skills/trellis-meta/");
    expect(output).toContain("[Dry run] No changes made.");

    expect(existsRel(tmpDir, ".agent/workflows/start.md")).toBe(true);
    expect(existsRel(tmpDir, ".agent/workflows/continue.md")).toBe(true);
    expect(existsRel(tmpDir, ".agent/workflows/finish-work.md")).toBe(true);
    expect(existsRel(tmpDir, ".agent/skills/trellis-before-dev/SKILL.md")).toBe(
      true,
    );
    expect(existsRel(tmpDir, ".agent/skills/trellis-meta/SKILL.md")).toBe(true);

    const hashes = loadHashes(tmpDir);
    expect(hashes).toHaveProperty(".agent/workflows/start.md");
    expect(hashes).toHaveProperty(".agent/skills/trellis-before-dev/SKILL.md");
    expect(hashes).toHaveProperty(".agent/skills/trellis-spec-bootstrap");
  });

  it("normal update deletes legacy .agent/ workflows + skills, prunes empty .agent/, and cleans .template-hashes.json", async () => {
    await init({ yes: true, antigravity: true, force: true });
    stageLegacyAgentArtifacts({ includeCustom: false });

    await update({ force: true });

    expect(existsRel(tmpDir, ".agent/workflows/start.md")).toBe(false);
    expect(existsRel(tmpDir, ".agent/workflows/continue.md")).toBe(false);
    expect(existsRel(tmpDir, ".agent/workflows/finish-work.md")).toBe(false);
    expect(existsRel(tmpDir, ".agent/skills/trellis-before-dev")).toBe(false);
    expect(existsRel(tmpDir, ".agent/skills/trellis-meta")).toBe(false);
    expect(existsRel(tmpDir, ".agent/skills/trellis-spec-bootstrap")).toBe(
      false,
    );
    expect(existsRel(tmpDir, ".agent/workflows")).toBe(false);
    expect(existsRel(tmpDir, ".agent/skills")).toBe(false);
    expect(existsRel(tmpDir, ".agent")).toBe(false);

    const hashes = loadHashes(tmpDir);
    const agentKeys = Object.keys(hashes).filter((k) =>
      k.startsWith(".agent/"),
    );
    expect(agentKeys).toEqual([]);
    expect(hashes).toHaveProperty(".agents/hooks.json");
    expect(hashes).toHaveProperty(".agents/hooks/trellis_agy_hook.py");
  });

  it("preserves custom .agent/workflows/custom.md and .agent/skills/user-custom/SKILL.md and keeps non-empty .agent/", async () => {
    await init({ yes: true, antigravity: true, force: true });
    stageLegacyAgentArtifacts({ includeCustom: true });

    await update({ force: true });

    expect(existsRel(tmpDir, ".agent/workflows/start.md")).toBe(false);
    expect(existsRel(tmpDir, ".agent/workflows/continue.md")).toBe(false);
    expect(existsRel(tmpDir, ".agent/workflows/finish-work.md")).toBe(false);
    expect(existsRel(tmpDir, ".agent/skills/trellis-before-dev")).toBe(false);
    expect(existsRel(tmpDir, ".agent/skills/trellis-meta")).toBe(false);

    expect(existsRel(tmpDir, ".agent/workflows/custom.md")).toBe(true);
    expect(readRel(tmpDir, ".agent/workflows/custom.md")).toContain(
      "User custom workflow",
    );
    expect(existsRel(tmpDir, ".agent/skills/user-custom/SKILL.md")).toBe(true);
    expect(readRel(tmpDir, ".agent/skills/user-custom/SKILL.md")).toContain(
      "User custom skill",
    );
    expect(existsRel(tmpDir, ".agent/workflows")).toBe(true);
    expect(existsRel(tmpDir, ".agent/skills")).toBe(true);
    expect(existsRel(tmpDir, ".agent")).toBe(true);
  });
});
