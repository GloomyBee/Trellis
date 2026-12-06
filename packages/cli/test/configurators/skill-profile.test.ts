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
import {
  collectPlatformTemplates,
  configurePlatform,
} from "../../src/configurators/index.js";
import {
  LEAN_SKILL_NAMES,
  filterTemplateMapBySkillProfile,
  parseSkillProfile,
  readSkillProfile,
} from "../../src/configurators/shared.js";
import { configYamlTemplate } from "../../src/templates/trellis/index.js";
import { DIR_NAMES } from "../../src/constants/paths.js";
import { setWriteMode } from "../../src/utils/file-writer.js";

// eslint-disable-next-line @typescript-eslint/no-empty-function
const noop = () => {};

describe("skill_profile helpers & filtering", () => {
  it("defaults parseSkillProfile to full and accepts lean case-insensitively", () => {
    expect(parseSkillProfile(undefined)).toBe("full");
    expect(parseSkillProfile("")).toBe("full");
    expect(parseSkillProfile("full")).toBe("full");
    expect(parseSkillProfile("unknown")).toBe("full");
    expect(parseSkillProfile("lean")).toBe("lean");
    expect(parseSkillProfile("  'LEAN'  ")).toBe("lean");
    expect(parseSkillProfile('"lean"')).toBe("lean");
  });

  it("readSkillProfile ignores comments, quotes, and indented keys and defaults to full", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-skill-cfg-"));
    try {
      expect(readSkillProfile(tmp)).toBe("full");

      const trellisDir = path.join(tmp, DIR_NAMES.WORKFLOW);
      fs.mkdirSync(trellisDir, { recursive: true });
      const cfgPath = path.join(trellisDir, "config.yaml");

      fs.writeFileSync(
        cfgPath,
        "# skill_profile: lean\nnested:\n  skill_profile: lean\n",
        "utf-8",
      );
      expect(readSkillProfile(tmp)).toBe("full");

      fs.writeFileSync(
        cfgPath,
        '# comment\nskill_profile: "lean" # inline comment\n',
        "utf-8",
      );
      expect(readSkillProfile(tmp)).toBe("lean");

      fs.writeFileSync(cfgPath, "skill_profile: 'full'\n", "utf-8");
      expect(readSkillProfile(tmp)).toBe("full");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("documents skill_profile and antigravity_pretool_mode in configYamlTemplate", () => {
    expect(configYamlTemplate).toContain("# skill_profile: full");
    expect(configYamlTemplate).toContain("full (default");
    expect(configYamlTemplate).toContain("lean");
    expect(configYamlTemplate).toContain("# antigravity_pretool_mode: strict");
    expect(configYamlTemplate).toContain("light");
    expect(configYamlTemplate).toContain("ticket-only");
  });

  it("filterTemplateMapBySkillProfile preserves full and filters non-lean trellis-* skills across roots", () => {
    const sample = new Map<string, string>([
      [".agents/skills/trellis-start/SKILL.md", "start"],
      [".agents/skills/trellis-continue/SKILL.md", "continue"],
      [".agents/skills/trellis-finish-work/SKILL.md", "finish"],
      [".agents/skills/trellis-before-dev/SKILL.md", "before-dev"],
      [".agents/skills/trellis-check/SKILL.md", "check"],
      [".agents/skills/trellis-update-spec/SKILL.md", "update-spec"],
      [".agents/skills/trellis-brainstorm/SKILL.md", "brainstorm"],
      [".agents/skills/trellis-break-loop/SKILL.md", "break-loop"],
      [".agents/skills/trellis-meta/SKILL.md", "meta"],
      [".agents/skills/trellis-meta/references/overview.md", "meta-ref"],
      [".agents/skills/custom-user-skill/SKILL.md", "custom"],
      [".agents/hooks.json", "{}"],
      [".agents/hooks/trellis_agy_hook.py", "hook"],
      [".claude/skills/trellis-check/SKILL.md", "claude-check"],
      [".claude/skills/trellis-spec-bootstrap/SKILL.md", "bootstrap"],
      [".claude/commands/trellis/start.md", "cmd-start"],
      [".claude/agents/implement.md", "agent"],
      ["skills/trellis-before-dev/SKILL.md", "plugin-before-dev"],
      ["skills/trellis-session-insight/SKILL.md", "plugin-insight"],
      ["skills/custom-plugin-skill/SKILL.md", "plugin-custom"],
      [".trellis/config.yaml", "cfg"],
    ]);

    expect(filterTemplateMapBySkillProfile(sample, "full")).toEqual(sample);

    const lean = filterTemplateMapBySkillProfile(sample, "lean");
    for (const core of LEAN_SKILL_NAMES) {
      expect(lean.has(`.agents/skills/${core}/SKILL.md`)).toBe(true);
    }
    expect(lean.has(".claude/skills/trellis-check/SKILL.md")).toBe(true);
    expect(lean.has("skills/trellis-before-dev/SKILL.md")).toBe(true);

    // Non-lean trellis-* skills are filtered across all roots
    expect(lean.has(".agents/skills/trellis-brainstorm/SKILL.md")).toBe(false);
    expect(lean.has(".agents/skills/trellis-break-loop/SKILL.md")).toBe(false);
    expect(lean.has(".agents/skills/trellis-meta/SKILL.md")).toBe(false);
    expect(lean.has(".agents/skills/trellis-meta/references/overview.md")).toBe(
      false,
    );
    expect(lean.has(".claude/skills/trellis-spec-bootstrap/SKILL.md")).toBe(
      false,
    );
    expect(lean.has("skills/trellis-session-insight/SKILL.md")).toBe(false);

    // Non-trellis skills, hooks, agents, commands, config stay untouched
    expect(lean.has(".agents/skills/custom-user-skill/SKILL.md")).toBe(true);
    expect(lean.has("skills/custom-plugin-skill/SKILL.md")).toBe(true);
    expect(lean.has(".agents/hooks.json")).toBe(true);
    expect(lean.has(".agents/hooks/trellis_agy_hook.py")).toBe(true);
    expect(lean.has(".claude/commands/trellis/start.md")).toBe(true);
    expect(lean.has(".claude/agents/implement.md")).toBe(true);
    expect(lean.has(".trellis/config.yaml")).toBe(true);
  });

  it("collectPlatformTemplates and configurePlatform keep full by default and filter under lean", async () => {
    const fullAgy = collectPlatformTemplates("antigravity");
    const leanAgy = collectPlatformTemplates("antigravity", {
      skillProfile: "lean",
    });

    expect(fullAgy?.has(".agents/skills/trellis-meta/SKILL.md")).toBe(true);
    expect(leanAgy?.has(".agents/skills/trellis-meta/SKILL.md")).toBe(false);
    expect(leanAgy?.has(".agents/skills/trellis-before-dev/SKILL.md")).toBe(
      true,
    );
    expect(leanAgy?.has(".agents/hooks.json")).toBe(true);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-lean-cfg-"));
    setWriteMode("force");
    try {
      await configurePlatform("claude-code", tmp, { skillProfile: "lean" });
      expect(
        fs.existsSync(
          path.join(tmp, ".claude", "skills", "trellis-check", "SKILL.md"),
        ),
      ).toBe(true);
      expect(
        fs.existsSync(
          path.join(tmp, ".claude", "skills", "trellis-meta", "SKILL.md"),
        ),
      ).toBe(false);
      expect(
        fs.existsSync(
          path.join(tmp, ".claude", "commands", "trellis", "finish-work.md"),
        ),
      ).toBe(true);
      expect(
        fs.existsSync(
          path.join(tmp, ".claude", "agents", "trellis-implement.md"),
        ),
      ).toBe(true);
    } finally {
      setWriteMode("ask");
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("skill_profile init() & update() integration", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-skill-int-"));
    vi.spyOn(process, "cwd").mockReturnValue(tmpDir);
    vi.spyOn(console, "log").mockImplementation(noop);
    vi.spyOn(console, "error").mockImplementation(noop);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setWriteMode("ask");
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("init({ yes: true, antigravity: true, skillProfile: 'lean' }) persists config and omits non-lean skills across init and update", async () => {
    await init({
      yes: true,
      force: true,
      antigravity: true,
      skillProfile: "lean",
    });

    expect(readSkillProfile(tmpDir)).toBe("lean");
    const cfg = fs.readFileSync(
      path.join(tmpDir, DIR_NAMES.WORKFLOW, "config.yaml"),
      "utf-8",
    );
    expect(cfg).toContain("skill_profile: lean");

    // Core lean skills + hooks exist
    expect(
      fs.existsSync(
        path.join(tmpDir, ".agents", "skills", "trellis-before-dev", "SKILL.md"),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(tmpDir, ".agents", "skills", "trellis-continue", "SKILL.md"),
      ),
    ).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, ".agents", "hooks.json"))).toBe(
      true,
    );

    // Non-lean skills are omitted
    expect(
      fs.existsSync(
        path.join(tmpDir, ".agents", "skills", "trellis-meta", "SKILL.md"),
      ),
    ).toBe(false);
    expect(
      fs.existsSync(
        path.join(tmpDir, ".agents", "skills", "trellis-brainstorm", "SKILL.md"),
      ),
    ).toBe(false);
    expect(
      fs.existsSync(
        path.join(tmpDir, ".agents", "skills", "trellis-channel", "SKILL.md"),
      ),
    ).toBe(false);

    // Running update must honor skill_profile: lean and NOT re-add non-lean skills
    await update({ skipAll: true });

    expect(
      fs.existsSync(
        path.join(tmpDir, ".agents", "skills", "trellis-meta", "SKILL.md"),
      ),
    ).toBe(false);
    expect(
      fs.existsSync(
        path.join(tmpDir, ".agents", "skills", "trellis-brainstorm", "SKILL.md"),
      ),
    ).toBe(false);
  });

  it("defaults to full when skillProfile is omitted", async () => {
    await init({
      yes: true,
      force: true,
      antigravity: true,
    });

    expect(readSkillProfile(tmpDir)).toBe("full");
    expect(
      fs.existsSync(
        path.join(tmpDir, ".agents", "skills", "trellis-meta", "SKILL.md"),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(tmpDir, ".agents", "skills", "trellis-brainstorm", "SKILL.md"),
      ),
    ).toBe(true);
  });
});
