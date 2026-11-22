/**
 * Integration tests for `trellis workflow`, `trellis init --workflow`, and
 * the per-task `.trellis/workflows/` library (`--save`).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import inquirer from "inquirer";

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
  runCreateWorkflowCommand,
  runWorkflowCommand,
  WorkflowCommandError,
} from "../../src/commands/workflow.js";
import { PATHS } from "../../src/constants/paths.js";
import { loadHashes } from "../../src/utils/template-hash.js";
import {
  academicWorkflowMdTemplate,
  quantLeanWorkflowMdTemplate,
  workflowMdTemplate,
} from "../../src/templates/trellis/index.js";
import { replacePythonCommandLiterals } from "../../src/configurators/shared.js";

// eslint-disable-next-line @typescript-eslint/no-empty-function
const noop = () => {};

/** TDD content stub returned by the marketplace fetch mock. */
const TDD_CONTENT = [
  "# TDD Workflow",
  "",
  "## Phase Index",
  "Phase 2.1 red → green → refactor.",
  "",
  "[workflow-state:in_progress]",
  "tdd in-progress breadcrumb",
  "[/workflow-state:in_progress]",
  "",
].join("\n");

function stubMarketplaceFetch(): void {
  const index = {
    version: 1,
    templates: [
      {
        id: "tdd",
        type: "workflow",
        name: "TDD Workflow",
        description: "red/green/refactor",
        path: "workflows/tdd/workflow.md",
      },
    ],
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/index.json")) {
        return new Response(JSON.stringify(index), { status: 200 });
      }
      if (url.endsWith("workflows/tdd/workflow.md")) {
        return new Response(TDD_CONTENT, { status: 200 });
      }
      return new Response("", { status: 404 });
    }),
  );
}

function captureStderr(): { text: () => string } {
  const chunks: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  }) as typeof process.stderr.write);
  return { text: () => chunks.join("") };
}

describe("trellis workflow integration", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-workflow-int-"));
    vi.spyOn(process, "cwd").mockReturnValue(tmpDir);
    vi.spyOn(console, "log").mockImplementation(noop);
    vi.spyOn(console, "error").mockImplementation(noop);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("init --workflow native keeps workflow.md hash-tracked", async () => {
    await init({ yes: true });

    const wfPath = path.join(tmpDir, PATHS.WORKFLOW_GUIDE_FILE);
    expect(fs.existsSync(wfPath)).toBe(true);
    expect(fs.readFileSync(wfPath, "utf-8")).toBe(
      replacePythonCommandLiterals(workflowMdTemplate),
    );
    const hashes = loadHashes(tmpDir);
    expect(hashes[PATHS.WORKFLOW_GUIDE_FILE]).toBeTruthy();
  });

  it("init --workflow academic and quant-lean work offline, set default_workflow, and drop native hash", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    await init({ yes: true, workflow: "quant-lean" });

    const wfPath = path.join(tmpDir, PATHS.WORKFLOW_GUIDE_FILE);
    expect(fs.readFileSync(wfPath, "utf-8")).toBe(
      replacePythonCommandLiterals(quantLeanWorkflowMdTemplate),
    );
    const config = fs.readFileSync(
      path.join(tmpDir, ".trellis", "config.yaml"),
      "utf-8",
    );
    expect(config).toContain("default_workflow: quant-lean");
    expect(loadHashes(tmpDir)[PATHS.WORKFLOW_GUIDE_FILE]).toBeUndefined();
    expect(fs.existsSync(path.join(tmpDir, PATHS.WORKSPACE))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, PATHS.SPEC))).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Academic init in another temp dir
    const tmpAcademic = fs.mkdtempSync(
      path.join(os.tmpdir(), "trellis-wf-academic-"),
    );
    try {
      vi.spyOn(process, "cwd").mockReturnValue(tmpAcademic);
      await init({ yes: true, workflow: "academic" });
      expect(
        fs.readFileSync(path.join(tmpAcademic, PATHS.WORKFLOW_GUIDE_FILE), "utf-8"),
      ).toBe(replacePythonCommandLiterals(academicWorkflowMdTemplate));
      expect(
        fs.readFileSync(path.join(tmpAcademic, ".trellis", "config.yaml"), "utf-8"),
      ).toContain("default_workflow: academic");
      expect(loadHashes(tmpAcademic)[PATHS.WORKFLOW_GUIDE_FILE]).toBeUndefined();
    } finally {
      vi.spyOn(process, "cwd").mockReturnValue(tmpDir);
      fs.rmSync(tmpAcademic, { recursive: true, force: true });
    }
  });

  it("init --workflow tdd writes marketplace content and removes the hash entry", async () => {
    stubMarketplaceFetch();
    await init({ yes: true, workflow: "tdd" });

    const wfPath = path.join(tmpDir, PATHS.WORKFLOW_GUIDE_FILE);
    const written = fs.readFileSync(wfPath, "utf-8");
    expect(written).toBe(replacePythonCommandLiterals(TDD_CONTENT));

    const hashes = loadHashes(tmpDir);
    expect(hashes[PATHS.WORKFLOW_GUIDE_FILE]).toBeUndefined();
  });

  it("init --workflow-source resolves custom workflow marketplace content", async () => {
    const index = {
      version: 1,
      templates: [
        {
          id: "custom",
          type: "workflow",
          name: "Custom Workflow",
          path: "workflows/custom/workflow.md",
        },
      ],
    };
    const customContent = "# Custom Workflow\n\n## Phase Index\nCustom phase.\n";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.endsWith("/index.json")) {
          return new Response(JSON.stringify(index), { status: 200 });
        }
        if (url.endsWith("workflows/custom/workflow.md")) {
          return new Response(customContent, { status: 200 });
        }
        return new Response("", { status: 404 });
      }),
    );

    await init({
      yes: true,
      workflow: "custom",
      workflowSource: "gh:example/workflows",
    });

    const wfPath = path.join(tmpDir, PATHS.WORKFLOW_GUIDE_FILE);
    expect(fs.readFileSync(wfPath, "utf-8")).toBe(
      replacePythonCommandLiterals(customContent),
    );
    expect(loadHashes(tmpDir)[PATHS.WORKFLOW_GUIDE_FILE]).toBeUndefined();
  });

  it("init --workflow missing-id rejects instead of exiting successfully", async () => {
    stubMarketplaceFetch();

    await expect(init({ yes: true, workflow: "missing-id" })).rejects.toThrow(
      /workflow template/i,
    );
  });

  it("trellis workflow --template native refreshes hash after switching from tdd", async () => {
    stubMarketplaceFetch();
    await init({ yes: true, workflow: "tdd" });
    expect(loadHashes(tmpDir)[PATHS.WORKFLOW_GUIDE_FILE]).toBeUndefined();

    await runWorkflowCommand({ template: "native", force: true });

    const wfPath = path.join(tmpDir, PATHS.WORKFLOW_GUIDE_FILE);
    expect(fs.readFileSync(wfPath, "utf-8")).toBe(
      replacePythonCommandLiterals(workflowMdTemplate),
    );
    expect(loadHashes(tmpDir)[PATHS.WORKFLOW_GUIDE_FILE]).toBeTruthy();
  });

  it("trellis workflow --template tdd writes marketplace content and removes the hash", async () => {
    stubMarketplaceFetch();
    await init({ yes: true });
    expect(loadHashes(tmpDir)[PATHS.WORKFLOW_GUIDE_FILE]).toBeTruthy();

    await runWorkflowCommand({ template: "tdd" });

    const wfPath = path.join(tmpDir, PATHS.WORKFLOW_GUIDE_FILE);
    expect(fs.readFileSync(wfPath, "utf-8")).toBe(
      replacePythonCommandLiterals(TDD_CONTENT),
    );
    expect(loadHashes(tmpDir)[PATHS.WORKFLOW_GUIDE_FILE]).toBeUndefined();
  });

  it("non-interactive run with a locally-modified workflow.md fails without --force", async () => {
    stubMarketplaceFetch();
    await init({ yes: true });

    const wfPath = path.join(tmpDir, PATHS.WORKFLOW_GUIDE_FILE);
    fs.writeFileSync(wfPath, "# My custom edits", "utf-8");

    const originalIsTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, "isTTY", {
      configurable: true,
      value: false,
    });

    try {
      await expect(runWorkflowCommand({ template: "tdd" })).rejects.toThrow(
        WorkflowCommandError,
      );
      expect(fs.readFileSync(wfPath, "utf-8")).toBe("# My custom edits");
    } finally {
      Object.defineProperty(process.stdin, "isTTY", {
        configurable: true,
        value: originalIsTTY,
      });
    }
  });

  it("--create-new writes .new file and never touches workflow.md or hash", async () => {
    stubMarketplaceFetch();
    await init({ yes: true });

    const wfPath = path.join(tmpDir, PATHS.WORKFLOW_GUIDE_FILE);
    const originalContent = fs.readFileSync(wfPath, "utf-8");
    const originalHash = loadHashes(tmpDir)[PATHS.WORKFLOW_GUIDE_FILE];

    await runWorkflowCommand({ template: "tdd", createNew: true });

    const newPath = `${wfPath}.new`;
    expect(fs.existsSync(newPath)).toBe(true);
    expect(fs.readFileSync(newPath, "utf-8")).toBe(
      replacePythonCommandLiterals(TDD_CONTENT),
    );
    expect(fs.readFileSync(wfPath, "utf-8")).toBe(originalContent);
    expect(loadHashes(tmpDir)[PATHS.WORKFLOW_GUIDE_FILE]).toBe(originalHash);
  });

  it("--save (with or without --template) populates .trellis/workflows/<id>.md without marker warnings for bundled templates", async () => {
    await init({ yes: true, workflow: "quant-lean" });
    const wfPath = path.join(tmpDir, PATHS.WORKFLOW_GUIDE_FILE);
    const wfBefore = fs.readFileSync(wfPath, "utf-8");

    const stderr = captureStderr();
    await runWorkflowCommand({ template: "academic", save: "academic" });
    await runWorkflowCommand({ save: "quant-lean" });
    await runWorkflowCommand({ save: "native" });

    expect(stderr.text()).not.toContain("missing runtime parser markers");
    expect(
      fs.readFileSync(
        path.join(tmpDir, ".trellis", "workflows", "academic.md"),
        "utf-8",
      ),
    ).toBe(replacePythonCommandLiterals(academicWorkflowMdTemplate));
    expect(
      fs.readFileSync(
        path.join(tmpDir, ".trellis", "workflows", "quant-lean.md"),
        "utf-8",
      ),
    ).toBe(replacePythonCommandLiterals(quantLeanWorkflowMdTemplate));
    expect(
      fs.readFileSync(
        path.join(tmpDir, ".trellis", "workflows", "native.md"),
        "utf-8",
      ),
    ).toBe(replacePythonCommandLiterals(workflowMdTemplate));
    expect(fs.readFileSync(wfPath, "utf-8")).toBe(wfBefore);
  });

  it("--save warns on stderr for a variant missing workflow-state blocks and enforces --force on overwrite", async () => {
    stubMarketplaceFetch();
    await init({ yes: true });

    const stderr = captureStderr();
    await runWorkflowCommand({ save: "tdd" });

    const text = stderr.text();
    expect(text).toContain("missing runtime parser markers");
    expect(text).toContain("missing [workflow-state:*] blocks");
    expect(text).toContain('no "#### X.Y" step heading');

    const libPath = path.join(tmpDir, ".trellis", "workflows", "tdd.md");
    expect(fs.existsSync(libPath)).toBe(true);

    fs.writeFileSync(libPath, "# local edit", "utf-8");
    await expect(runWorkflowCommand({ save: "tdd" })).rejects.toThrow(
      /already exists.*--force/,
    );
    await runWorkflowCommand({ save: "tdd", force: true });
    expect(fs.readFileSync(libPath, "utf-8")).toBe(
      replacePythonCommandLiterals(TDD_CONTENT),
    );
  });

  it("--save rejects --create-new and path-traversal ids", async () => {
    stubMarketplaceFetch();
    await init({ yes: true });

    await expect(
      runWorkflowCommand({ save: "tdd", createNew: true }),
    ).rejects.toThrow(/--save cannot be combined/);

    const fetchMock = vi.mocked(globalThis.fetch);
    fetchMock.mockClear();
    await expect(runWorkflowCommand({ save: "../evil" })).rejects.toThrow(
      /Invalid workflow id/,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("--list shows bundled templates and saved Library section", async () => {
    stubMarketplaceFetch();
    await init({ yes: true });
    await runWorkflowCommand({ save: "academic" });

    vi.mocked(console.log).mockClear();
    await runWorkflowCommand({ list: true });

    const logged = vi
      .mocked(console.log)
      .mock.calls.map((call) => call.map(String).join(" "))
      .join("\n");
    expect(logged).toContain("academic");
    expect(logged).toContain("quant-lean");
    expect(logged).toContain("Library (.trellis/workflows/)");
  });

  it("workflow create generates a native scaffold and optionally writes project/personal defaults", async () => {
    await init({ yes: true, user: "alice" });
    const developerPath = path.join(tmpDir, ".trellis", ".developer");
    fs.writeFileSync(developerPath, "name=alice\n", "utf-8");

    const originalIsTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, "isTTY", {
      configurable: true,
      value: true,
    });
    try {
      vi.mocked(inquirer.prompt)
        .mockResolvedValueOnce({ projectDefault: true })
        .mockResolvedValueOnce({ personalDefault: true });
      await runCreateWorkflowCommand("review-first");

      expect(
        fs.readFileSync(
          path.join(tmpDir, ".trellis", "workflows", "review-first.md"),
          "utf-8",
        ),
      ).toBe(replacePythonCommandLiterals(workflowMdTemplate));
      expect(
        fs.readFileSync(path.join(tmpDir, ".trellis", "config.yaml"), "utf-8"),
      ).toContain("default_workflow: review-first");
      expect(fs.readFileSync(developerPath, "utf-8")).toContain(
        "workflow=review-first",
      );
    } finally {
      Object.defineProperty(process.stdin, "isTTY", {
        configurable: true,
        value: originalIsTTY,
      });
    }
  });

  it("trellis update after switching to quant-lean or saving library variants preserves both", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ version: "0.6.17" }),
      }),
    );
    await init({ yes: true, workflow: "quant-lean" });
    await runWorkflowCommand({ template: "academic", save: "academic" });

    const wfPath = path.join(tmpDir, PATHS.WORKFLOW_GUIDE_FILE);
    const libPath = path.join(tmpDir, ".trellis", "workflows", "academic.md");
    const wfBefore = fs.readFileSync(wfPath, "utf-8");
    const libBefore = fs.readFileSync(libPath, "utf-8");

    await update({ skipAll: true });

    expect(fs.readFileSync(wfPath, "utf-8")).toBe(wfBefore);
    expect(fs.readFileSync(libPath, "utf-8")).toBe(libBefore);
  });
});
