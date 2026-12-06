import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  collectAntigravityPluginFiles,
  collectAntigravityTemplates,
  exportAntigravityPlugin,
} from "../../src/configurators/antigravity.js";
import {
  collectPlatformTemplates,
  configurePlatform,
  getConfiguredPlatforms,
} from "../../src/configurators/index.js";
import { createWorkflowStructure } from "../../src/configurators/workflow.js";
import { quantLeanWorkflowMdTemplate } from "../../src/templates/trellis/index.js";
import { setWriteMode } from "../../src/utils/file-writer.js";
import { initializeHashes } from "../../src/utils/template-hash.js";
import { scrubAntigravityHooksJson } from "../../src/utils/uninstall-scrubbers.js";
import { buildManagedRemovalPlan } from "../../src/utils/managed-removal.js";

function resolveWorkingPython(): string {
  const candidates =
    process.platform === "win32"
      ? ["python", "python3"]
      : ["python3", "python"];
  for (const cmd of candidates) {
    const res = spawnSync(cmd, ["--version"], { encoding: "utf-8" });
    if (res.status === 0) {
      return cmd;
    }
  }
  return "python";
}

const PYTHON_BIN = resolveWorkingPython();

function runAgyHook(
  agentsDir: string,
  event: string,
  payload: Record<string, unknown>,
  extraEnv: Record<string, string> = {},
): Record<string, unknown> {
  const res = spawnSync(
    PYTHON_BIN,
    ["-X", "utf8", "-W", "ignore", "hooks/trellis_agy_hook.py", event],
    {
      cwd: agentsDir,
      input: JSON.stringify(payload),
      encoding: "utf-8",
      env: {
        ...process.env,
        PYTHONIOENCODING: "utf-8",
        ...extraEnv,
      },
    },
  );
  expect(res.status, `hook stderr: ${res.stderr}`).toBe(0);
  expect(res.stdout.trim().length, `empty stdout for ${event}`).toBeGreaterThan(
    0,
  );
  return JSON.parse(res.stdout) as Record<string, unknown>;
}

describe("Antigravity 2.0 configurator & plugin exporter", () => {
  it("generates valid hooks.json with seconds timeouts and CWD-relative hook path", () => {
    const files = collectPlatformTemplates("antigravity");
    expect(files).toBeInstanceOf(Map);
    const hooksRaw = files?.get(".agents/hooks.json") ?? "";
    expect(hooksRaw).not.toContain("{{PYTHON_CMD}}");

    const parsed = JSON.parse(hooksRaw) as {
      "trellis-bridge": {
        enabled: boolean;
        SessionStart: { type: string; command: string; timeout: number }[];
        PreInvocation: { type: string; command: string; timeout: number }[];
        PreToolUse: {
          matcher: string;
          hooks: { type: string; command: string; timeout: number }[];
        }[];
        Stop: { type: string; command: string; timeout: number }[];
      };
    };

    const bridge = parsed["trellis-bridge"];
    expect(bridge.enabled).toBe(true);
    expect(bridge.SessionStart[0]?.timeout).toBe(8);
    expect(bridge.SessionStart[0]?.command).toContain(
      "hooks/trellis_agy_hook.py session-start",
    );
    expect(bridge.PreInvocation[0]?.timeout).toBe(3);
    expect(bridge.PreToolUse[0]?.matcher).toBe("run_command");
    expect(bridge.PreToolUse[0]?.hooks[0]?.timeout).toBe(3);
    expect(bridge.Stop[0]?.timeout).toBe(3);
  });

  it("keeps shared .agents/skills byte-identical with Codex, and with Gemini CLI / Pi where shared", () => {
    const agy = collectPlatformTemplates("antigravity");
    const gemini = collectPlatformTemplates("gemini");
    const pi = collectPlatformTemplates("pi");
    const codex = collectPlatformTemplates("codex");

    const sharedPaths = [...(agy?.keys() ?? [])].filter((k) =>
      k.startsWith(".agents/skills/"),
    );
    expect(sharedPaths.length).toBeGreaterThan(0);

    // Command-as-skill files are present in Antigravity & Codex (start is excluded)
    expect(sharedPaths).toContain(".agents/skills/trellis-continue/SKILL.md");
    expect(sharedPaths).toContain(
      ".agents/skills/trellis-finish-work/SKILL.md",
    );
    expect(sharedPaths).not.toContain(".agents/skills/trellis-start/SKILL.md");

    for (const relPath of sharedPaths) {
      const content = agy?.get(relPath);
      expect(codex?.get(relPath), `codex mismatch on ${relPath}`).toBe(content);
      // Gemini CLI and Pi emit continue/finish-work in their own command dirs
      if (gemini?.has(relPath)) {
        expect(gemini.get(relPath), `gemini mismatch on ${relPath}`).toBe(
          content,
        );
      }
      if (pi?.has(relPath)) {
        expect(pi.get(relPath), `pi mismatch on ${relPath}`).toBe(content);
      }
    }

    // Verify Gemini & Pi still share non-command skills with Antigravity
    expect(gemini?.has(".agents/skills/trellis-before-dev/SKILL.md")).toBe(true);
    expect(pi?.has(".agents/skills/trellis-before-dev/SKILL.md")).toBe(true);
  });

  it("does not misdetect Gemini-only or Codex-only repos as Antigravity", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-agy-detect-"));
    setWriteMode("force");
    try {
      await configurePlatform("gemini", tmp);
      fs.mkdirSync(path.join(tmp, ".trellis"), { recursive: true });
      const geminiKeys = [...(collectPlatformTemplates("gemini")?.keys() ?? [])];
      initializeHashes(tmp, { trackedPaths: geminiKeys });

      expect([...getConfiguredPlatforms(tmp)]).toEqual(["gemini"]);

      await configurePlatform("antigravity", tmp);
      const bothKeys = [
        ...new Set([
          ...geminiKeys,
          ...(collectAntigravityTemplates().keys() ?? []),
        ]),
      ];
      initializeHashes(tmp, { trackedPaths: bothKeys });

      expect([...getConfiguredPlatforms(tmp)].sort()).toEqual([
        "antigravity",
        "gemini",
      ]);
    } finally {
      setWriteMode("ask");
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("scrubs trellis-bridge from .agents/hooks.json while preserving user hook groups", () => {
    const onlyTrellis = JSON.stringify({
      "trellis-bridge": { enabled: true, Stop: [] },
    });
    const resEmpty = scrubAntigravityHooksJson(onlyTrellis);
    expect(resEmpty.fullyEmpty).toBe(true);

    const mixed = JSON.stringify({
      "trellis-bridge": { enabled: true, Stop: [] },
      "custom-lint": { PostToolUse: [{ matcher: "*", hooks: [] }] },
    });
    const resMixed = scrubAntigravityHooksJson(mixed);
    expect(resMixed.fullyEmpty).toBe(false);
    expect(JSON.parse(resMixed.content)).toEqual({
      "custom-lint": { PostToolUse: [{ matcher: "*", hooks: [] }] },
    });

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-agy-scrub-"));
    try {
      fs.mkdirSync(path.join(tmp, ".agents"), { recursive: true });
      fs.writeFileSync(path.join(tmp, ".agents", "hooks.json"), mixed, "utf-8");
      const plan = buildManagedRemovalPlan(tmp, {
        ".agents/hooks.json": "hash1",
      });
      expect(plan.modifications.map((m) => m.posixPath)).toEqual([
        ".agents/hooks.json",
      ]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it(
    "exports a valid native Antigravity 2.0 plugin bundle to a temp directory",
    { timeout: 30000 },
    () => {
    const tmpPluginDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "trellis-agy-plugin-"),
    );
    try {
      const target = path.join(tmpPluginDir, "trellis-agy");
      const exported = exportAntigravityPlugin(target);
      expect(exported.writtenFiles.length).toBeGreaterThan(5);

      const allowedManifestFields = new Set([
        "name",
        "description",
        "logo",
        "suggestedPrompts",
        "displayName",
        "version",
        "author",
        "homepage",
        "repository",
        "disabled",
      ]);
      const manifest = JSON.parse(
        fs.readFileSync(path.join(target, "plugin.json"), "utf-8"),
      ) as Record<string, unknown>;
      expect(manifest.name).toBe("trellis-agy");
      for (const key of Object.keys(manifest)) {
        expect(allowedManifestFields.has(key), `unknown key: ${key}`).toBe(
          true,
        );
      }

      // Native plugin hooks.json MUST live at plugin root, not hooks/hooks.json
      expect(fs.existsSync(path.join(target, "hooks.json"))).toBe(true);
      expect(fs.existsSync(path.join(target, "hooks", "hooks.json"))).toBe(
        false,
      );
      expect(
        fs.existsSync(path.join(target, "hooks", "trellis_agy_hook.py")),
      ).toBe(true);

      // rules/AGENTS.md must have NO YAML frontmatter and defer to repo Git policy
      const rulesMd = fs.readFileSync(
        path.join(target, "rules", "AGENTS.md"),
        "utf-8",
      );
      expect(rulesMd.startsWith("---")).toBe(false);
      expect(Buffer.byteLength(rulesMd, "utf-8")).toBeLessThan(24000);
      expect(rulesMd).toContain(
        "Follow the repository's AGENTS.md or .trellis/workflow.md Git policy; if unspecified, do not stage, commit, push, merge, reset, or clean Git state without explicit user authorization.",
      );

      expect(
        fs.existsSync(
          path.join(target, "skills", "trellis-before-dev", "SKILL.md"),
        ),
      ).toBe(true);
      expect(
        fs.existsSync(
          path.join(target, "skills", "trellis-continue", "SKILL.md"),
        ),
      ).toBe(true);
      expect(
        fs.existsSync(
          path.join(target, "skills", "trellis-finish-work", "SKILL.md"),
        ),
      ).toBe(true);
      expect(
        fs.existsSync(path.join(target, "skills", "trellis-start", "SKILL.md")),
      ).toBe(false);
      expect(
        fs.existsSync(path.join(target, "skills", "trellis-meta", "SKILL.md")),
      ).toBe(true);

      // Refuses overwriting non-empty directory without force
      expect(() => exportAntigravityPlugin(target)).toThrow(/not empty/);
      expect(() =>
        exportAntigravityPlugin(target, { force: true }),
      ).not.toThrow();

      // Verify pure collector matches written set
      expect(collectAntigravityPluginFiles().has("hooks.json")).toBe(true);

      // Verify standalone script `scripts/export-antigravity-plugin.mjs` and CLI `export-agy-plugin`
      const repoRootDir = path.resolve(__dirname, "../../../..");
      const scriptOut = path.join(tmpPluginDir, "via-script");
      const scriptRes = spawnSync(
        process.execPath,
        [
          path.join(repoRootDir, "scripts", "export-antigravity-plugin.mjs"),
          "--out",
          scriptOut,
        ],
        { encoding: "utf-8" },
      );
      expect(scriptRes.status, scriptRes.stderr).toBe(0);
      expect(fs.existsSync(path.join(scriptOut, "plugin.json"))).toBe(true);
      expect(fs.existsSync(path.join(scriptOut, "hooks.json"))).toBe(true);

      const cliOut = path.join(tmpPluginDir, "via-cli");
      const cliRes = spawnSync(
        process.execPath,
        [
          path.join(repoRootDir, "packages", "cli", "bin", "trellis.js"),
          "export-agy-plugin",
          "--out",
          cliOut,
        ],
        { encoding: "utf-8" },
      );
      expect(cliRes.status, cliRes.stderr).toBe(0);
      expect(fs.existsSync(path.join(cliOut, "rules", "AGENTS.md"))).toBe(true);
    } finally {
      fs.rmSync(tmpPluginDir, { recursive: true, force: true });
    }
  });
});

describe("Antigravity 2.0 runtime: active_task.py & trellis_agy_hook.py", () => {
  let sandboxBase: string;
  let repoRoot: string;
  let fakeTrellisHome: string;

  beforeEach(async () => {
    sandboxBase = fs.mkdtempSync(
      path.join(os.tmpdir(), "trellis agy space test "),
    );
    repoRoot = path.join(sandboxBase, "My Quant Project");
    fakeTrellisHome = path.join(sandboxBase, "trellis-home");
    fs.mkdirSync(repoRoot, { recursive: true });
    fs.mkdirSync(fakeTrellisHome, { recursive: true });

    execFileSync("git", ["init"], { cwd: repoRoot, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: repoRoot,
      stdio: "ignore",
    });
    execFileSync("git", ["config", "user.name", "Test User"], {
      cwd: repoRoot,
      stdio: "ignore",
    });

    setWriteMode("force");
    await createWorkflowStructure(repoRoot, {
      projectType: "backend",
      workflowId: "quant-lean",
      workflowMdOverride: quantLeanWorkflowMdTemplate,
    });
    const cfgPath = path.join(repoRoot, ".trellis", "config.yaml");
    fs.appendFileSync(cfgPath, "\ndefault_workflow: quant-lean\n", "utf-8");
    await configurePlatform("antigravity", repoRoot);
    fs.writeFileSync(
      path.join(repoRoot, ".trellis", ".developer"),
      "name=bee_test\n",
      "utf-8",
    );
  });

  afterEach(() => {
    setWriteMode("ask");
    fs.rmSync(sandboxBase, { recursive: true, force: true });
  });

  it(
    "binds task.py create/start/current/finish natively via ANTIGRAVITY_CONVERSATION_ID and leading flags",
    { timeout: 30000 },
    () => {
    const convId = "conv-native-999";
    const env = {
      ...process.env,
      ANTIGRAVITY_CONVERSATION_ID: convId,
      PYTHONIOENCODING: "utf-8",
    };

    const createRes = spawnSync(
      PYTHON_BIN,
      [
        ".trellis/scripts/task.py",
        "create",
        "Verify Antigravity Binding",
        "--description",
        "Verify session-scoped binding via ANTIGRAVITY_CONVERSATION_ID",
        "--slug",
        "agy-bind",
      ],
      { cwd: repoRoot, env, encoding: "utf-8" },
    );
    expect(createRes.status, createRes.stderr).toBe(0);

    const sessionPath = path.join(
      repoRoot,
      ".trellis",
      ".runtime",
      "sessions",
      `antigravity_${convId}.json`,
    );
    expect(fs.existsSync(sessionPath)).toBe(true);
    const sessionJson = JSON.parse(
      fs.readFileSync(sessionPath, "utf-8"),
    ) as Record<string, unknown>;
    expect(sessionJson.platform).toBe("antigravity");

    const taskDir = String(sessionJson.current_task);
    const startRes = spawnSync(
      PYTHON_BIN,
      [
        ".trellis/scripts/task.py",
        "start",
        "--allow-empty-context",
        taskDir,
      ],
      { cwd: repoRoot, env, encoding: "utf-8" },
    );
    expect(startRes.status, startRes.stderr).toBe(0);

    const curRes = spawnSync(
      PYTHON_BIN,
      [".trellis/scripts/task.py", "current", "--source"],
      { cwd: repoRoot, env, encoding: "utf-8" },
    );
    expect(curRes.status).toBe(0);
    expect(curRes.stdout).toContain(`session:antigravity_${convId}`);

    const finishRes = spawnSync(
      PYTHON_BIN,
      [".trellis/scripts/task.py", "finish"],
      { cwd: repoRoot, env, encoding: "utf-8" },
    );
    expect(finishRes.status).toBe(0);
    expect(fs.existsSync(sessionPath)).toBe(false);

    // Also verify shell-ticket fallback (without ANTIGRAVITY_CONVERSATION_ID in env)
    // works for `create` and leading-flag `start --allow-empty-context <task>`!
    const cleanEnv = { ...process.env, PYTHONIOENCODING: "utf-8" };
    delete cleanEnv.ANTIGRAVITY_CONVERSATION_ID;
    delete cleanEnv.TRELLIS_CONTEXT_ID;

    const ticketConv = "conv-ticket-777";
    const agentsDir = path.join(repoRoot, ".agents");
    runAgyHook(agentsDir, "pre-tool-use", {
      cwd: repoRoot,
      conversationId: ticketConv,
      toolCall: {
        name: "run_command",
        args: {
          CommandLine:
            'python .trellis/scripts/task.py create "Ticket Task" --description "Ticket test" --slug ticket-task',
        },
      },
    });

    const ticketCreate = spawnSync(
      PYTHON_BIN,
      [
        ".trellis/scripts/task.py",
        "create",
        "Ticket Task",
        "--description",
        "Ticket test",
        "--slug",
        "ticket-task",
      ],
      { cwd: repoRoot, env: cleanEnv, encoding: "utf-8" },
    );
    expect(ticketCreate.status, ticketCreate.stderr).toBe(0);

    const ticketSessionPath = path.join(
      repoRoot,
      ".trellis",
      ".runtime",
      "sessions",
      `antigravity_${ticketConv}.json`,
    );
    expect(fs.existsSync(ticketSessionPath)).toBe(true);
    const createdRef = (
      JSON.parse(fs.readFileSync(ticketSessionPath, "utf-8")) as {
        current_task: string;
      }
    ).current_task;

    // Clear pointer, then re-bind via leading-flag `start --allow-empty-context <task>` ticket!
    fs.unlinkSync(ticketSessionPath);
    runAgyHook(agentsDir, "pre-tool-use", {
      cwd: repoRoot,
      conversationId: ticketConv,
      toolCall: {
        name: "run_command",
        args: {
          CommandLine: `python .trellis/scripts/task.py start --allow-empty-context ${createdRef}`,
        },
      },
    });
    const ticketStart = spawnSync(
      PYTHON_BIN,
      [
        ".trellis/scripts/task.py",
        "start",
        "--allow-empty-context",
        createdRef,
      ],
      { cwd: repoRoot, env: cleanEnv, encoding: "utf-8" },
    );
    expect(ticketStart.status, ticketStart.stderr).toBe(0);
    expect(fs.existsSync(ticketSessionPath)).toBe(true);
  });

  it(
    "executes all 4 hook lifecycle events accurately with space-containing paths and CWD=.agents",
    { timeout: 45000 },
    () => {
    const agentsDir = path.join(repoRoot, ".agents");
    const convId = "conv-hook-e2e-001";
    const transcriptPath = path.join(
      sandboxBase,
      "brain",
      convId,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    const hookEnv = { TRELLIS_HOME: fakeTrellisHome };

    // 0. Non-Trellis directory & TRELLIS_HOOKS=0 bypass
    const outsideDir = path.join(sandboxBase, "non-trellis");
    fs.mkdirSync(outsideDir, { recursive: true });
    expect(
      runAgyHook(
        agentsDir,
        "session-start",
        { cwd: outsideDir, conversationId: convId },
        hookEnv,
      ),
    ).toEqual({});
    expect(
      runAgyHook(
        agentsDir,
        "pre-tool-use",
        {
          cwd: outsideDir,
          conversationId: convId,
          toolCall: { args: { CommandLine: "git status" } },
        },
        hookEnv,
      ),
    ).toEqual({ decision: "ask" });
    expect(
      runAgyHook(
        agentsDir,
        "session-start",
        { cwd: repoRoot, conversationId: convId },
        { ...hookEnv, TRELLIS_HOOKS: "0" },
      ),
    ).toEqual({});

    // 1. SessionStart
    const startOut = runAgyHook(
      agentsDir,
      "session-start",
      {
        cwd: repoRoot,
        workspacePaths: [repoRoot],
        conversationId: convId,
        transcriptPath,
      },
      hookEnv,
    ) as {
      injectSteps?: { systemMessage?: { systemMessage?: string } }[];
    };
    const startMsg = startOut.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    expect(startMsg).toContain("Developer: bee_test");
    expect(startMsg).toContain("Active workflow: quant-lean");
    expect(startMsg).toContain("<workflow-state>");

    // Index written in isolated TRELLIS_HOME
    const indexPath = path.join(fakeTrellisHome, "mem", "antigravity-index.jsonl");
    expect(fs.existsSync(indexPath)).toBe(true);
    const indexRow = JSON.parse(
      fs.readFileSync(indexPath, "utf-8").trim(),
    ) as Record<string, unknown>;
    expect(indexRow.conversationId).toBe(convId);
    expect(indexRow.cwd).toBe(repoRoot);

    // 2. PreInvocation: unchanged state -> strictly {} (twice in a row)
    expect(
      runAgyHook(
        agentsDir,
        "pre-invocation",
        {
          cwd: repoRoot,
          conversationId: convId,
          lastUserInput: "Check files",
        },
        hookEnv,
      ),
    ).toEqual({});
    expect(
      runAgyHook(
        agentsDir,
        "pre-invocation",
        {
          cwd: repoRoot,
          conversationId: convId,
          lastUserInput: "Read another file",
        },
        hookEnv,
      ),
    ).toEqual({});

    // Create + start a task and pin per-task workflow `academic` with research record truncation
    const workflowsDir = path.join(repoRoot, ".trellis", "workflows");
    fs.mkdirSync(workflowsDir, { recursive: true });
    const academicTemplate = fs.readFileSync(
      path.resolve(
        __dirname,
        "../../src/templates/trellis/workflows/academic.md",
      ),
      "utf-8",
    );
    fs.writeFileSync(
      path.join(workflowsDir, "academic.md"),
      academicTemplate,
      "utf-8",
    );
    const researchDoc = path.join(repoRoot, "docs", "research", "factor.md");
    fs.mkdirSync(path.dirname(researchDoc), { recursive: true });
    fs.writeFileSync(
      researchDoc,
      "# Factor Study\n\n## 当前研究状态\n\nKEEP_TOP_STATUS_LINE\n\n## 阶段记录\n\nDROP_OLD_STAGE_HISTORY\n",
      "utf-8",
    );

    const createFactorRes = spawnSync(
      PYTHON_BIN,
      [
        ".trellis/scripts/task.py",
        "create",
        "Factor Derivation",
        "--description",
        "Derive and validate factor signal",
        "--slug",
        "factor",
      ],
      {
        cwd: repoRoot,
        env: { ...process.env, ANTIGRAVITY_CONVERSATION_ID: convId },
        encoding: "utf-8",
      },
    );
    expect(createFactorRes.status, createFactorRes.stderr).toBe(0);
    const sessionData = JSON.parse(
      fs.readFileSync(
        path.join(
          repoRoot,
          ".trellis",
          ".runtime",
          "sessions",
          `antigravity_${convId}.json`,
        ),
        "utf-8",
      ),
    ) as { current_task: string };
    const taskDirAbs = path.join(repoRoot, ...sessionData.current_task.split("/"));
    const taskJsonPath = path.join(taskDirAbs, "task.json");
    const taskJson = JSON.parse(fs.readFileSync(taskJsonPath, "utf-8")) as Record<
      string,
      unknown
    >;
    taskJson.workflow = "academic";
    taskJson.status = "in_progress";
    taskJson.meta = {
      work_types: "research",
      research_record: "docs/research/factor.md",
    };
    fs.writeFileSync(taskJsonPath, JSON.stringify(taskJson, null, 2), "utf-8");

    // no-trellis skip keyword bypasses even when state changed (without consuming state update!)
    expect(
      runAgyHook(
        agentsDir,
        "pre-invocation",
        {
          cwd: repoRoot,
          conversationId: convId,
          lastUserInput: "Quick question no-trellis please",
        },
        hookEnv,
      ),
    ).toEqual({});

    // Normal PreInvocation after state transition -> injects new workflow-state + truncated research record once!
    const preChanged = runAgyHook(
      agentsDir,
      "pre-invocation",
      {
        cwd: repoRoot,
        conversationId: convId,
        lastUserInput: "Continue derivation",
      },
      hookEnv,
    ) as {
      injectSteps?: { systemMessage?: { systemMessage?: string } }[];
    };
    const preMsg =
      preChanged.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    expect(preMsg).toContain("workflow: academic");
    expect(preMsg).toContain("KEEP_TOP_STATUS_LINE");
    expect(preMsg).not.toContain("DROP_OLD_STAGE_HISTORY");

    // Next PreInvocation with same state -> {} again!
    expect(
      runAgyHook(
        agentsDir,
        "pre-invocation",
        {
          cwd: repoRoot,
          conversationId: convId,
          lastUserInput: "Next step",
        },
        hookEnv,
      ),
    ).toEqual({});

    // 3. PreToolUse 4-tier gate
    const checkCmd = (cmdLine: string): Record<string, unknown> =>
      runAgyHook(
        agentsDir,
        "pre-tool-use",
        {
          cwd: repoRoot,
          conversationId: convId,
          toolCall: { name: "run_command", args: { CommandLine: cmdLine } },
        },
        hookEnv,
      );

    expect(checkCmd("git reset --hard").decision).toBe("deny");
    expect(checkCmd("git clean -fd").decision).toBe("deny");
    expect(checkCmd("git checkout -- .").decision).toBe("deny");
    expect(checkCmd("git restore --staged .").decision).toBe("deny");
    expect(checkCmd("git push origin main --force").decision).toBe("deny");
    expect(checkCmd("psql -c 'DROP DATABASE prod'").decision).toBe("deny");
    expect(checkCmd("psql -c 'TRUNCATE TABLE orders'").decision).toBe("deny");

    expect(checkCmd('git commit -m "test"').decision).toBe("force_ask");
    expect(checkCmd("git push origin feat").decision).toBe("force_ask");
    expect(checkCmd("git merge main").decision).toBe("force_ask");
    expect(checkCmd("git branch -D old").decision).toBe("force_ask");
    expect(checkCmd("git stash drop").decision).toBe("force_ask");
    expect(
      checkCmd("python .trellis/scripts/task.py archive factor").decision,
    ).toBe("force_ask");

    expect(
      checkCmd("python .trellis/scripts/task.py archive factor --no-commit"),
    ).toEqual({ decision: "allow" });
    expect(checkCmd("git status")).toEqual({ decision: "allow" });
    expect(checkCmd("git diff --stat")).toEqual({ decision: "allow" });
    expect(checkCmd("git branch --show-current")).toEqual({
      decision: "allow",
    });

    // Upgraded repo has ANTIGRAVITY_CONVERSATION_ID in active_task.py -> zero overwrite!
    const createDecision = checkCmd(
      'python .trellis/scripts/task.py create "New" --slug new-task',
    );
    expect(createDecision).toEqual({ decision: "allow" });
    expect(createDecision).not.toHaveProperty("overwrite");

    // Legacy repo without ANTIGRAVITY_CONVERSATION_ID gets PowerShell/env fallback on create
    const activeTaskPyPath = path.join(
      repoRoot,
      ".trellis",
      "scripts",
      "common",
      "active_task.py",
    );
    const originalActiveTaskPy = fs.readFileSync(activeTaskPyPath, "utf-8");
    fs.writeFileSync(
      activeTaskPyPath,
      originalActiveTaskPy.replaceAll(
        "ANTIGRAVITY_CONVERSATION_ID",
        "LEGACY_REMOVED_KEY",
      ),
      "utf-8",
    );
    const legacyCreateDecision = checkCmd(
      'python .trellis/scripts/task.py create "Legacy" --slug legacy-task',
    ) as { decision: string; overwrite?: { CommandLine?: string } };
    expect(legacyCreateDecision.decision).toBe("allow");
    expect(legacyCreateDecision.overwrite?.CommandLine).toContain(
      `TRELLIS_CONTEXT_ID='antigravity_${convId}'`,
    );
    fs.writeFileSync(activeTaskPyPath, originalActiveTaskPy, "utf-8");

    // Arbitrary or compound commands default to ask
    expect(checkCmd("pytest tests/")).toEqual({ decision: "ask" });
    expect(checkCmd("git status && pytest")).toEqual({ decision: "ask" });

    // 4. Stop hook
    expect(
      runAgyHook(
        agentsDir,
        "stop",
        {
          cwd: repoRoot,
          conversationId: convId,
          continuationActive: true,
          terminationReason: "NO_TOOL_CALL",
          fullyIdle: true,
        },
        hookEnv,
      ),
    ).toEqual({ decision: "stop" });

    expect(
      runAgyHook(
        agentsDir,
        "stop",
        {
          cwd: repoRoot,
          conversationId: convId,
          continuationActive: false,
          terminationReason: "NO_TOOL_CALL",
          fullyIdle: true,
        },
        hookEnv,
      ),
    ).toEqual({ decision: "stop" });

    // Corrupt active task.json -> Stop asks once to repair, unless continuationActive is true
    fs.writeFileSync(taskJsonPath, "{corrupt json", "utf-8");
    const stopCorrupt = runAgyHook(
      agentsDir,
      "stop",
      {
        cwd: repoRoot,
        conversationId: convId,
        continuationActive: false,
        terminationReason: "NO_TOOL_CALL",
        fullyIdle: true,
      },
      hookEnv,
    );
    expect(stopCorrupt.decision).toBe("continue");
    expect(
      runAgyHook(
        agentsDir,
        "stop",
        {
          cwd: repoRoot,
          conversationId: convId,
          continuationActive: true,
          terminationReason: "NO_TOOL_CALL",
          fullyIdle: true,
        },
        hookEnv,
      ),
    ).toEqual({ decision: "stop" });
  });
});
