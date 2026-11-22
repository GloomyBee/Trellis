/**
 * Integration tests for:
 * - 4-layer workflow selection (`common/workflow_selection.py`)
 * - `inject-workflow-state.py` & `session-start.py` per-task workflow state loading (`academic` / `quant-lean`)
 * - Configurable `work_types` in `packages_context.py` (`--mode work`)
 * - `session-start.py` `_check_legacy_spec()` flat root spec compatibility
 * - `spec_match.py` / `spec_inject.py` & `get_context.py --mode spec`
 * - Upstream PR #629 untracked task archive auto-commit fix
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  academicWorkflowMdTemplate,
  quantLeanWorkflowMdTemplate,
} from "../../src/templates/trellis/index.js";

const TEMPLATE_SCRIPTS = path.resolve(
  __dirname,
  "../../src/templates/trellis/scripts",
);
const SHARED_HOOKS = path.resolve(
  __dirname,
  "../../src/templates/shared-hooks",
);

const PYTHON = process.platform === "win32" ? "python" : "python3";

function hasPython(): boolean {
  try {
    execFileSync(PYTHON, ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

interface RepoOpts {
  config?: string;
  developer?: string;
  /** task.json `workflow` value; "" writes a task with no field; undefined = no task. */
  taskWorkflow?: string;
  variants?: string[];
}

function setupRepo(
  tmp: string,
  {
    config,
    developer,
    taskWorkflow,
    variants = ["native", "tdd", "channel"],
  }: RepoOpts,
): string | null {
  const tr = path.join(tmp, ".trellis");
  fs.mkdirSync(path.join(tr, "scripts"), { recursive: true });
  fs.cpSync(TEMPLATE_SCRIPTS, path.join(tr, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(tr, "workflows"), { recursive: true });
  fs.writeFileSync(path.join(tr, "workflow.md"), "GLOBAL", "utf-8");
  for (const v of variants) {
    fs.writeFileSync(
      path.join(tr, "workflows", `${v}.md`),
      v.toUpperCase(),
      "utf-8",
    );
  }
  if (config !== undefined) {
    fs.writeFileSync(path.join(tr, "config.yaml"), config, "utf-8");
  }
  if (developer !== undefined) {
    fs.writeFileSync(path.join(tr, ".developer"), developer, "utf-8");
  }

  if (taskWorkflow === undefined) return null;
  const taskDir = path.join(tr, "tasks", "t1");
  fs.mkdirSync(taskDir, { recursive: true });
  const data: Record<string, string> = { id: "t1", status: "in_progress" };
  if (taskWorkflow) data.workflow = taskWorkflow;
  fs.writeFileSync(path.join(taskDir, "task.json"), JSON.stringify(data), "utf-8");
  return taskDir;
}

const DRIVER = [
  "import sys",
  "from pathlib import Path",
  "repo = sys.argv[1]",
  "task = sys.argv[2] if len(sys.argv) > 2 and sys.argv[2] else None",
  "sys.path.insert(0, repo + '/.trellis/scripts')",
  "from common.workflow_selection import workflow_md_for_task",
  "p = workflow_md_for_task(Path(repo), Path(task) if task else None)",
  "print(Path(p).relative_to(repo).as_posix())",
].join("\n");

function resolve(tmp: string, taskDir: string | null): string {
  const r = spawnSync(PYTHON, ["-c", DRIVER, tmp, taskDir ?? ""], {
    cwd: tmp,
    encoding: "utf-8",
  });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout.trim();
}

describe.skipIf(!hasPython())("workflow engine & dual-mode Python runtime", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(
      path.join(fs.realpathSync(os.tmpdir()), "wf-layered-"),
    );
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  describe("4-layer workflow_selection.py precedence", () => {
    it("no config, no task -> global (.trellis/workflow.md)", () => {
      setupRepo(tmp, {});
      expect(resolve(tmp, null)).toBe(".trellis/workflow.md");
    });

    it("team default only -> team variant", () => {
      setupRepo(tmp, { config: 'default_workflow: "tdd"  # team default\n' });
      expect(resolve(tmp, null)).toBe(".trellis/workflows/tdd.md");
    });

    it("personal override outranks team default", () => {
      const taskDir = setupRepo(tmp, {
        config: "default_workflow: tdd\n",
        developer: "name=x\nworkflow=native\n",
        taskWorkflow: "",
      });
      expect(resolve(tmp, taskDir)).toBe(".trellis/workflows/native.md");
    });

    it("per-task pin outranks personal and team", () => {
      const taskDir = setupRepo(tmp, {
        config: "default_workflow: tdd\n",
        developer: "name=x\nworkflow=native\n",
        taskWorkflow: "channel",
      });
      expect(resolve(tmp, taskDir)).toBe(".trellis/workflows/channel.md");
    });

    it("team default naming a missing file falls through to global", () => {
      setupRepo(tmp, { config: "default_workflow: quant-lean\n" });
      expect(resolve(tmp, null)).toBe(".trellis/workflow.md");
    });

    it("commented default_workflow is ignored -> global", () => {
      setupRepo(tmp, { config: "# default_workflow: tdd\n" });
      expect(resolve(tmp, null)).toBe(".trellis/workflow.md");
    });

    it("personal override naming a missing file falls back to team", () => {
      setupRepo(tmp, {
        config: "default_workflow: tdd\n",
        developer: "name=x\nworkflow=nope\n",
      });
      expect(resolve(tmp, null)).toBe(".trellis/workflows/tdd.md");
    });

    it("per-task pin naming a missing file warns and falls through to personal", () => {
      const taskDir = setupRepo(tmp, {
        developer: "name=x\nworkflow=native\n",
        taskWorkflow: "ghost",
      });
      expect(resolve(tmp, taskDir)).toBe(".trellis/workflows/native.md");
    });

    it("invalid per-task id (path traversal) warns and falls through", () => {
      const taskDir = setupRepo(tmp, {
        config: "default_workflow: tdd\n",
        taskWorkflow: "../../etc/passwd",
      });
      const r = spawnSync(PYTHON, ["-c", DRIVER, tmp, taskDir ?? ""], {
        cwd: tmp,
        encoding: "utf-8",
      });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout.trim()).toBe(".trellis/workflows/tdd.md");
      expect(r.stderr).toContain("invalid workflow id");
    });

    it("resolve_workflow_selection returns (workflow_id, path) tuple across layers", () => {
      const taskDir = setupRepo(tmp, {
        config: "default_workflow: quant-lean\n",
        taskWorkflow: "tdd",
      });
      const probe = [
        "import json, sys",
        "from pathlib import Path",
        "repo = Path(sys.argv[1])",
        "sys.path.insert(0, str(repo / '.trellis/scripts'))",
        "from common.workflow_selection import workflow_selection_for_task",
        "wf_id_1, p_1 = workflow_selection_for_task(repo, Path(sys.argv[2]))",
        "wf_id_2, p_2 = workflow_selection_for_task(repo, None)",
        "print(json.dumps({'pin': [wf_id_1, p_1.relative_to(repo).as_posix()], 'fallback': [wf_id_2, p_2.relative_to(repo).as_posix()]}))",
      ].join("\n");
      const r = spawnSync(PYTHON, ["-c", probe, tmp, taskDir ?? ""], {
        cwd: tmp,
        encoding: "utf-8",
      });
      expect(r.status, r.stderr).toBe(0);
      expect(JSON.parse(r.stdout)).toEqual({
        pin: ["tdd", ".trellis/workflows/tdd.md"],
        fallback: ["quant-lean", ".trellis/workflow.md"],
      });
    });

    it("task.py create --workflow, start --allow-empty-context, and workflow --clear work end-to-end", () => {
      setupRepo(tmp, {
        config: "default_workflow: tdd\n",
        developer: "name=x\nworkflow=native\n",
      });

      const env = { ...process.env, TRELLIS_CONTEXT_ID: "workflow-command-test" };
      const taskScript = path.join(tmp, ".trellis", "scripts", "task.py");
      const create = spawnSync(
        PYTHON,
        [
          taskScript,
          "create",
          "Workflow command",
          "--description",
          "per-task workflow flag",
          "--slug",
          "workflow-command",
          "--workflow",
          "channel",
        ],
        { cwd: tmp, encoding: "utf-8", env },
      );
      expect(create.status, create.stderr).toBe(0);

      const tasksDir = path.join(tmp, ".trellis", "tasks");
      const taskNames = fs
        .readdirSync(tasksDir)
        .filter((name) => fs.existsSync(path.join(tasksDir, name, "task.json")));
      expect(taskNames).toHaveLength(1);
      const taskJson = path.join(tasksDir, taskNames[0], "task.json");
      expect(JSON.parse(fs.readFileSync(taskJson, "utf-8")).workflow).toBe(
        "channel",
      );

      // Verify start --allow-empty-context succeeds cleanly without JSONL manifests
      const start = spawnSync(
        PYTHON,
        [taskScript, "start", taskNames[0], "--allow-empty-context"],
        { cwd: tmp, encoding: "utf-8", env },
      );
      expect(start.status, start.stderr).toBe(0);

      const change = spawnSync(PYTHON, [taskScript, "workflow", "tdd"], {
        cwd: tmp,
        encoding: "utf-8",
        env,
      });
      expect(change.status, change.stderr).toBe(0);
      expect(JSON.parse(fs.readFileSync(taskJson, "utf-8")).workflow).toBe(
        "tdd",
      );

      const clear = spawnSync(PYTHON, [taskScript, "workflow", "--clear"], {
        cwd: tmp,
        encoding: "utf-8",
        env,
      });
      expect(clear.status, clear.stderr).toBe(0);
      expect(
        JSON.parse(fs.readFileSync(taskJson, "utf-8")).workflow,
      ).toBeUndefined();
      expect(clear.stdout).toContain(
        "Effective workflow: .trellis/workflows/native.md",
      );
    });
  });

  describe("inject-workflow-state.py & session-start.py per-task workflow switching", () => {
    it("loads [workflow-state:*] and Phase Index from academic vs quant-lean based on task.json workflow", () => {
      setupRepo(tmp, {
        config: "session_auto_commit: false\ndefault_workflow: quant-lean\n",
        developer: "name=researcher\n",
        variants: [],
      });
      fs.writeFileSync(
        path.join(tmp, ".trellis", "workflow.md"),
        quantLeanWorkflowMdTemplate,
        "utf-8",
      );
      fs.writeFileSync(
        path.join(tmp, ".trellis", "workflows", "academic.md"),
        academicWorkflowMdTemplate,
        "utf-8",
      );
      fs.writeFileSync(
        path.join(tmp, ".trellis", "workflows", "quant-lean.md"),
        quantLeanWorkflowMdTemplate,
        "utf-8",
      );

      // Create an active task pinned to `academic`
      const taskDir = path.join(tmp, ".trellis", "tasks", "01-01-factor-study");
      fs.mkdirSync(taskDir, { recursive: true });
      fs.writeFileSync(
        path.join(taskDir, "task.json"),
        JSON.stringify({
          id: "factor-study",
          status: "in_progress",
          workflow: "academic",
        }),
        "utf-8",
      );
      fs.mkdirSync(path.join(tmp, ".trellis", ".runtime", "sessions"), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(tmp, ".trellis", ".runtime", "sessions", "claude_s1.json"),
        JSON.stringify({
          current_task: ".trellis/tasks/01-01-factor-study",
          platform: "claude",
        }),
        "utf-8",
      );

      const hookEnv = { ...process.env, CLAUDE_PROJECT_DIR: tmp };
      const stateAcademic = spawnSync(
        PYTHON,
        [path.join(SHARED_HOOKS, "inject-workflow-state.py")],
        {
          cwd: tmp,
          encoding: "utf-8",
          input: JSON.stringify({
            cwd: tmp,
            session_id: "s1",
            prompt: "derive convergence order",
          }),
          env: hookEnv,
        },
      );
      expect(stateAcademic.status, stateAcademic.stderr).toBe(0);
      const academicCtx = JSON.parse(stateAcademic.stdout).hookSpecificOutput
        .additionalContext as string;
      expect(academicCtx).toContain("Task: factor-study (in_progress)");
      expect(academicCtx).toContain("scientific claim");

      const startAcademic = spawnSync(
        PYTHON,
        [path.join(SHARED_HOOKS, "session-start.py")],
        {
          cwd: tmp,
          encoding: "utf-8",
          input: JSON.stringify({ cwd: tmp, session_id: "s1" }),
          env: hookEnv,
        },
      );
      expect(startAcademic.status, startAcademic.stderr).toBe(0);
      const startAcademicCtx = JSON.parse(startAcademic.stdout)
        .hookSpecificOutput.additionalContext as string;
      expect(startAcademicCtx).toContain(
        "investigate with discriminating experiments",
      );

      // Switch task.json workflow to `quant-lean`
      fs.writeFileSync(
        path.join(taskDir, "task.json"),
        JSON.stringify({
          id: "factor-study",
          status: "in_progress",
          workflow: "quant-lean",
        }),
        "utf-8",
      );

      const stateQuant = spawnSync(
        PYTHON,
        [path.join(SHARED_HOOKS, "inject-workflow-state.py")],
        {
          cwd: tmp,
          encoding: "utf-8",
          input: JSON.stringify({
            cwd: tmp,
            session_id: "s1",
            prompt: "update service layer",
          }),
          env: hookEnv,
        },
      );
      expect(stateQuant.status, stateQuant.stderr).toBe(0);
      const quantCtx = JSON.parse(stateQuant.stdout).hookSpecificOutput
        .additionalContext as string;
      expect(quantCtx).toContain("one writer per worktree");
      expect(quantCtx).toContain("real business data");
    });
  });

  describe("configurable work_types in --mode work & flat root spec compatibility", () => {
    it("supports custom work_types in config.yaml and loads flat layer index.md files", () => {
      setupRepo(tmp, {
        config: [
          "work_types: [backend, frontend, domains, runtime, research]",
          "packages:",
          "  backend:",
          "    path: .",
          "  frontend:",
          "    path: web",
        ].join("\n"),
      });
      fs.mkdirSync(path.join(tmp, "web"), { recursive: true });
      const specDir = path.join(tmp, ".trellis", "spec");
      fs.mkdirSync(path.join(specDir, "backend"), { recursive: true });
      fs.mkdirSync(path.join(specDir, "domains"), { recursive: true });
      fs.writeFileSync(
        path.join(specDir, "index.md"),
        "# Root Spec Index\n",
        "utf-8",
      );
      fs.writeFileSync(
        path.join(specDir, "backend", "index.md"),
        "# Backend Layer Contract\n",
        "utf-8",
      );
      fs.writeFileSync(
        path.join(specDir, "domains", "index.md"),
        "# Domains Contract\n",
        "utf-8",
      );

      const workRes = spawnSync(
        PYTHON,
        [
          path.join(tmp, ".trellis", "scripts", "get_context.py"),
          "--mode",
          "work",
          "--work-type",
          "backend,domains",
          "--json",
        ],
        { cwd: tmp, encoding: "utf-8" },
      );
      expect(workRes.status, workRes.stderr).toBe(0);
      const parsed = JSON.parse(workRes.stdout) as {
        workTypes: string[];
        files: { file: string; content: string }[];
        warnings: string[];
      };
      expect(parsed.workTypes).toEqual(["backend", "domains"]);
      expect(parsed.files.map((f) => f.file)).toEqual([
        ".trellis/spec/index.md",
        ".trellis/spec/backend/index.md",
        ".trellis/spec/domains/index.md",
      ]);
      expect(parsed.warnings).toEqual([]);

      // Also verify session-start.py emits NO false-positive legacy spec migration warning
      const sessionStart = spawnSync(
        PYTHON,
        [path.join(SHARED_HOOKS, "session-start.py")],
        {
          cwd: tmp,
          encoding: "utf-8",
          input: JSON.stringify({ cwd: tmp, session_id: "s-flat" }),
          env: { ...process.env, CLAUDE_PROJECT_DIR: tmp },
        },
      );
      expect(sessionStart.status, sessionStart.stderr).toBe(0);
      const sessionCtx = JSON.parse(sessionStart.stdout).hookSpecificOutput
        .additionalContext as string;
      expect(sessionCtx).not.toContain("<migration-warning>");
      expect(sessionCtx).not.toContain("Legacy spec structure detected");
      expect(sessionCtx).not.toContain("Partial spec migration detected");
    });
  });

  describe("spec_match.py, spec_inject.py & get_context.py --mode spec", () => {
    it("matches frontmatter paths globs in specificity order and applies full -> silent -> ticket decisions", () => {
      setupRepo(tmp, {});
      const specDir = path.join(tmp, ".trellis", "spec", "domains");
      fs.mkdirSync(specDir, { recursive: true });
      fs.writeFileSync(
        path.join(specDir, "broad.md"),
        [
          "---",
          "description: Broad src rules",
          "paths:",
          "  - src/**",
          "---",
          "# Broad Spec",
        ].join("\n"),
        "utf-8",
      );
      fs.writeFileSync(
        path.join(specDir, "mx.md"),
        [
          "---",
          "description: MX provider contract",
          "paths: [src/beequant/mx/**]",
          "---",
          "# MX Spec Body",
        ].join("\n"),
        "utf-8",
      );

      const cliSpec = spawnSync(
        PYTHON,
        [
          path.join(tmp, ".trellis", "scripts", "get_context.py"),
          "--mode",
          "spec",
          "--file",
          "src/beequant/mx/client.py",
          "--json",
        ],
        { cwd: tmp, encoding: "utf-8" },
      );
      expect(cliSpec.status, cliSpec.stderr).toBe(0);
      const specJson = JSON.parse(cliSpec.stdout) as {
        matches: { path: string; description: string }[];
      };
      expect(specJson.matches.map((m) => m.path)).toEqual([
        ".trellis/spec/domains/mx.md",
        ".trellis/spec/domains/broad.md",
      ]);

      // Exercise spec_inject.assemble directly: full -> silent -> ticket
      const injectProbe = [
        "import json, sys",
        "from pathlib import Path",
        "repo = Path(sys.argv[1])",
        "sys.path.insert(0, str(repo / '.trellis/scripts'))",
        "from common.spec_match import match_specs_for_file",
        "from common.spec_inject import assemble_payload",
        "matches = match_specs_for_file(repo, 'src/beequant/mx/client.py')",
        "p1, r1 = assemble_payload('src/beequant/mx/client.py', matches, stateless=False, state_records={}, clock={'ts': 1000, 'reset': 'r0'}, max_spec_chars=9400, max_total_chars=9500, win_seconds=2700)",
        "state = {rec['spec']: rec for rec in r1}",
        "p2, r2 = assemble_payload('src/beequant/mx/client.py', matches, stateless=False, state_records=state, clock={'ts': 1500, 'reset': 'r0'}, max_spec_chars=9400, max_total_chars=9500, win_seconds=2700)",
        "p3, r3 = assemble_payload('src/beequant/mx/client.py', matches, stateless=False, state_records=state, clock={'ts': 4000, 'reset': 'r0'}, max_spec_chars=9400, max_total_chars=9500, win_seconds=2700)",
        "print(json.dumps({'has_full': '<spec-context' in p1, 'silent': p2 == '', 'has_ticket': '<spec-ticket' in p3}))",
      ].join("\n");
      const injRes = spawnSync(PYTHON, ["-c", injectProbe, tmp], {
        cwd: tmp,
        encoding: "utf-8",
      });
      expect(injRes.status, injRes.stderr).toBe(0);
      expect(JSON.parse(injRes.stdout)).toEqual({
        has_full: true,
        silent: true,
        has_ticket: true,
      });
    });
  });

  describe("upstream PR #629: archiving an untracked task with session_auto_commit: true", () => {
    it("commits the archived destination without failing on the untracked moved-away source path", () => {
      setupRepo(tmp, {
        config: "session_auto_commit: true\n",
        developer: "name=tester\n",
        variants: [],
      });
      execFileSync("git", ["init", "-q"], { cwd: tmp });
      execFileSync("git", ["config", "user.email", "test@example.com"], {
        cwd: tmp,
      });
      execFileSync("git", ["config", "user.name", "Tester"], { cwd: tmp });
      fs.writeFileSync(path.join(tmp, "README.md"), "# Init\n", "utf-8");
      execFileSync("git", ["add", "README.md"], { cwd: tmp });
      execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: tmp });

      const taskScript = path.join(tmp, ".trellis", "scripts", "task.py");
      const created = spawnSync(
        PYTHON,
        [
          taskScript,
          "create",
          "Untracked task",
          "--description",
          "never committed before archive",
          "--slug",
          "untracked-archive",
          "--no-start",
        ],
        { cwd: tmp, encoding: "utf-8" },
      );
      expect(created.status, created.stderr).toBe(0);

      const archived = spawnSync(
        PYTHON,
        [taskScript, "archive", "untracked-archive", "--completed"],
        { cwd: tmp, encoding: "utf-8" },
      );
      expect(archived.status, archived.stderr).toBe(0);
      expect(archived.stderr).toContain("Auto-committed: chore(task): archive");
    });
  });
});
