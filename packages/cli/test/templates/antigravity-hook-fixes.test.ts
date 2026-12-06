import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { configurePlatform } from "../../src/configurators/index.js";
import { createWorkflowStructure } from "../../src/configurators/workflow.js";
import { quantLeanWorkflowMdTemplate } from "../../src/templates/trellis/index.js";
import { setWriteMode } from "../../src/utils/file-writer.js";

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

describe("Antigravity 2.0 hook fixes: T-01 spec-hints & T-05 pretool mode", () => {
  let sandboxBase: string;
  let repoRoot: string;
  let fakeTrellisHome: string;
  let agentsDir: string;
  let cfgPath: string;

  beforeEach(async () => {
    sandboxBase = fs.mkdtempSync(
      path.join(os.tmpdir(), "trellis-agy-fixes-"),
    );
    repoRoot = path.join(sandboxBase, "repo");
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
    cfgPath = path.join(repoRoot, ".trellis", "config.yaml");
    fs.appendFileSync(cfgPath, "\ndefault_workflow: quant-lean\n", "utf-8");
    await configurePlatform("antigravity", repoRoot);
    fs.writeFileSync(
      path.join(repoRoot, ".trellis", ".developer"),
      "name=bee_test\n",
      "utf-8",
    );
    agentsDir = path.join(repoRoot, ".agents");
  });

  afterEach(() => {
    setWriteMode("ask");
    fs.rmSync(sandboxBase, { recursive: true, force: true });
  });

  it("T-01: injects path-matched <spec-hints> on steady-state PreInvocation and dedupes per session", () => {
    const convId = "conv-spec-hints-001";
    const hookEnv = { TRELLIS_HOME: fakeTrellisHome };

    const specBackendDir = path.join(repoRoot, ".trellis", "spec", "backend");
    const specFrontendDir = path.join(repoRoot, ".trellis", "spec", "frontend");
    fs.mkdirSync(specBackendDir, { recursive: true });
    fs.mkdirSync(specFrontendDir, { recursive: true });

    fs.writeFileSync(
      path.join(specBackendDir, "api-guide.md"),
      [
        "---",
        "name: api-guide",
        "description: Backend API conventions",
        "paths:",
        "  - src/backend/**/*.py",
        "---",
        "# Backend API Guide",
      ].join("\n"),
      "utf-8",
    );
    fs.writeFileSync(
      path.join(specFrontendDir, "ui-guide.md"),
      [
        "---",
        "name: ui-guide",
        "description: Frontend UI conventions",
        "paths:",
        "  - src/frontend/**/*.ts",
        "---",
        "# Frontend UI Guide",
      ].join("\n"),
      "utf-8",
    );

    runAgyHook(
      agentsDir,
      "session-start",
      { cwd: repoRoot, workspacePaths: [repoRoot], conversationId: convId },
      hookEnv,
    );

    const statePath = path.join(
      repoRoot,
      ".trellis",
      ".runtime",
      "agy-hook-state",
      `antigravity_${convId}.json`,
    );
    expect(fs.existsSync(statePath)).toBe(true);
    const initState = JSON.parse(
      fs.readFileSync(statePath, "utf-8"),
    ) as { injected_specs?: string[] };
    expect(initState.injected_specs).toEqual([]);

    // Turn 1 (unchanged fingerprint): mentions src/backend/routes.py -> injects <spec-hints> ONLY (no breadcrumb/work-context)
    const firstTurn = runAgyHook(
      agentsDir,
      "pre-invocation",
      {
        cwd: repoRoot,
        conversationId: convId,
        lastUserInput: "Please update src/backend/routes.py to add validation.",
      },
      hookEnv,
    ) as {
      injectSteps?: { systemMessage?: { systemMessage?: string } }[];
    };
    const firstMsg =
      firstTurn.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    expect(firstMsg).toContain("<spec-hints>");
    expect(firstMsg).toContain(".trellis/spec/backend/api-guide.md");
    expect(firstMsg).toContain("Backend API conventions");
    expect(firstMsg).not.toContain("<workflow-state>");
    expect(firstMsg).not.toContain("<work-context>");

    const afterFirstState = JSON.parse(
      fs.readFileSync(statePath, "utf-8"),
    ) as { injected_specs?: string[] };
    expect(afterFirstState.injected_specs).toEqual([
      ".trellis/spec/backend/api-guide.md",
    ]);

    // Turn 2: identical prompt -> {} (deduped)
    expect(
      runAgyHook(
        agentsDir,
        "pre-invocation",
        {
          cwd: repoRoot,
          conversationId: convId,
          lastUserInput:
            "Please update src/backend/routes.py to add validation.",
        },
        hookEnv,
      ),
    ).toEqual({});

    // Turn 3: mentions both first file and new frontend file -> injects ONLY the new spec
    const thirdTurn = runAgyHook(
      agentsDir,
      "pre-invocation",
      {
        cwd: repoRoot,
        conversationId: convId,
        lastUserInput:
          "Connect src/backend/routes.py with src/frontend/App.ts.",
      },
      hookEnv,
    ) as {
      injectSteps?: { systemMessage?: { systemMessage?: string } }[];
    };
    const thirdMsg =
      thirdTurn.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    expect(thirdMsg).toContain("<spec-hints>");
    expect(thirdMsg).toContain(".trellis/spec/frontend/ui-guide.md");
    expect(thirdMsg).not.toContain(".trellis/spec/backend/api-guide.md");
    expect(thirdMsg).not.toContain("<workflow-state>");

    const afterThirdState = JSON.parse(
      fs.readFileSync(statePath, "utf-8"),
    ) as { injected_specs?: string[] };
    expect(afterThirdState.injected_specs).toEqual([
      ".trellis/spec/backend/api-guide.md",
      ".trellis/spec/frontend/ui-guide.md",
    ]);
  });

  it("T-05: supports antigravity_pretool_mode = strict (default/fallback), light, and ticket-only", () => {
    const convId = "conv-pretool-modes-001";
    const hookEnv = { TRELLIS_HOME: fakeTrellisHome };
    const ticketsDir = path.join(
      repoRoot,
      ".trellis",
      ".runtime",
      "shell-tickets",
    );
    const baseConfig = fs.readFileSync(cfgPath, "utf-8");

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

    const clearTickets = () => {
      fs.rmSync(ticketsDir, { recursive: true, force: true });
    };

    const readTicketCount = (): number => {
      if (!fs.existsSync(ticketsDir)) {
        return 0;
      }
      return fs
        .readdirSync(ticketsDir)
        .filter((name) => name.endsWith(".json")).length;
    };

    // 1. Default (absent) & unrecognized value -> strict
    expect(checkCmd("git reset --hard").decision).toBe("deny");
    expect(checkCmd("psql -c 'DROP DATABASE prod'").decision).toBe("deny");
    expect(checkCmd("git push origin feat").decision).toBe("force_ask");
    expect(
      checkCmd("python .trellis/scripts/task.py archive demo").decision,
    ).toBe("force_ask");

    fs.writeFileSync(
      cfgPath,
      `${baseConfig}\nantigravity_pretool_mode: unknown-mode\n`,
      "utf-8",
    );
    expect(checkCmd("git reset --hard").decision).toBe("deny");
    expect(checkCmd("git push origin feat").decision).toBe("force_ask");

    // Explicit strict
    fs.writeFileSync(
      cfgPath,
      `${baseConfig}\nantigravity_pretool_mode: strict\n`,
      "utf-8",
    );
    expect(checkCmd("git reset --hard").decision).toBe("deny");
    expect(checkCmd("git push origin feat").decision).toBe("force_ask");
    clearTickets();
    expect(checkCmd("git status")).toEqual({ decision: "allow" });
    expect(
      checkCmd("python .trellis/scripts/task.py start 0001-demo").decision,
    ).toBe("allow");
    expect(readTicketCount()).toBe(1);

    // 2. light: keeps Tier 1 deny, skips Tier 2 force_ask, keeps Tier 3 allow + shell-ticket
    fs.writeFileSync(
      cfgPath,
      `${baseConfig}\nantigravity_pretool_mode: light\n`,
      "utf-8",
    );
    expect(checkCmd("git reset --hard").decision).toBe("deny");
    expect(checkCmd("psql -c 'DROP DATABASE prod'").decision).toBe("deny");
    expect(checkCmd("git push origin feat")).toEqual({ decision: "ask" });
    expect(
      checkCmd("python .trellis/scripts/task.py archive demo"),
    ).toEqual({ decision: "allow" });
    clearTickets();
    expect(checkCmd("git status")).toEqual({ decision: "allow" });
    expect(
      checkCmd("python .trellis/scripts/task.py start 0001-demo").decision,
    ).toBe("allow");
    expect(readTicketCount()).toBe(1);

    // 3. ticket-only: skips Tier 1 deny and Tier 2 force_ask, keeps Tier 3 allow + shell-ticket
    fs.writeFileSync(
      cfgPath,
      `${baseConfig}\nantigravity_pretool_mode: "ticket-only"\n`,
      "utf-8",
    );
    expect(checkCmd("git reset --hard")).toEqual({ decision: "ask" });
    expect(checkCmd("psql -c 'DROP DATABASE prod'")).toEqual({
      decision: "ask",
    });
    expect(checkCmd("git push origin feat")).toEqual({ decision: "ask" });
    expect(
      checkCmd("python .trellis/scripts/task.py archive demo"),
    ).toEqual({ decision: "allow" });
    clearTickets();
    expect(checkCmd("git status")).toEqual({ decision: "allow" });
    expect(
      checkCmd("python .trellis/scripts/task.py start 0001-demo").decision,
    ).toBe("allow");
    expect(readTicketCount()).toBe(1);
    const ticketFile = fs
      .readdirSync(ticketsDir)
      .find((name) => name.endsWith(".json"));
    expect(ticketFile).toBeDefined();
    if (!ticketFile) {
      throw new Error("Expected shell ticket file to exist");
    }
    const ticketData = JSON.parse(
      fs.readFileSync(path.join(ticketsDir, ticketFile), "utf-8"),
    ) as {
      platform?: string;
      context_key?: string;
      subcommands?: { name: string; task_ref?: string }[];
    };
    expect(ticketData.platform).toBe("antigravity");
    expect(ticketData.context_key).toBe(`antigravity_${convId}`);
    expect(ticketData.subcommands?.[0]).toEqual({
      name: "start",
      task_ref: "0001-demo",
    });
  });
});
