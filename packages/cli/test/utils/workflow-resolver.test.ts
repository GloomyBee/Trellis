/**
 * Unit tests for the workflow template resolver.
 *
 * Bundled resolution (`native`, `academic`, `quant-lean`) is 100% offline
 * (never invokes `fetch`). Marketplace resolution is exercised by stubbing
 * `fetch` on the default Trellis marketplace URL.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ACADEMIC_WORKFLOW_ID,
  BUNDLED_WORKFLOW_IDS,
  NATIVE_WORKFLOW_ID,
  QUANT_LEAN_WORKFLOW_ID,
  WorkflowResolveError,
  listWorkflowTemplates,
  resolveWorkflowTemplate,
} from "../../src/utils/workflow-resolver.js";
import {
  academicWorkflowMdTemplate,
  quantLeanWorkflowMdTemplate,
  workflowMdTemplate,
} from "../../src/templates/trellis/index.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("resolveWorkflowTemplate(bundled: native, academic, quant-lean)", () => {
  it("resolves native workflow offline without network access", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    const resolved = await resolveWorkflowTemplate(NATIVE_WORKFLOW_ID);
    expect(resolved.id).toBe(NATIVE_WORKFLOW_ID);
    expect(resolved.source).toBe("bundled");
    expect(resolved.content).toBe(workflowMdTemplate);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("resolves academic workflow offline with research-first scientific contracts", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    const resolved = await resolveWorkflowTemplate(ACADEMIC_WORKFLOW_ID);
    expect(resolved.id).toBe(ACADEMIC_WORKFLOW_ID);
    expect(resolved.source).toBe("bundled");
    expect(resolved.content).toBe(academicWorkflowMdTemplate);
    expect(resolved.content).toContain("## Phase Index");
    expect(resolved.content).toContain("## 当前研究状态");
    expect(resolved.content).toContain("## 阶段记录");
    expect(resolved.content).toContain("No-Go");
    expect(resolved.content).toContain("--mode work");
    for (const status of [
      "no_task",
      "planning",
      "planning-inline",
      "in_progress",
      "in_progress-inline",
      "completed",
    ]) {
      expect(resolved.content).toContain(`[workflow-state:${status}]`);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("resolves quant-lean workflow offline with inline short-path & data-safety boundaries", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    const resolved = await resolveWorkflowTemplate(QUANT_LEAN_WORKFLOW_ID);
    expect(resolved.id).toBe(QUANT_LEAN_WORKFLOW_ID);
    expect(resolved.source).toBe("bundled");
    expect(resolved.content).toBe(quantLeanWorkflowMdTemplate);
    expect(resolved.content).toContain("## Phase Index");
    expect(resolved.content).toContain("--allow-empty-context");
    expect(resolved.content).toContain("One writer per worktree");
    expect(resolved.content).toContain(
      "Do not use real business data, production services or live external providers",
    );
    expect(resolved.content).toContain("session_auto_commit: false");
    for (const status of [
      "no_task",
      "planning",
      "planning-inline",
      "in_progress",
      "in_progress-inline",
      "completed",
    ]) {
      expect(resolved.content).toContain(`[workflow-state:${status}]`);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("resolveWorkflowTemplate(marketplace)", () => {
  it("fetches index.json, finds the workflow entry, and downloads its content", async () => {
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
        {
          id: "electron-fullstack",
          type: "spec",
          name: "Electron",
          path: "specs/electron-fullstack",
        },
      ],
    };
    const fakeContent = "# TDD\n\nPhase 2.1 red → green → refactor.\n";

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.endsWith("/index.json")) {
          return new Response(JSON.stringify(index), { status: 200 });
        }
        if (url.endsWith("workflows/tdd/workflow.md")) {
          return new Response(fakeContent, { status: 200 });
        }
        return new Response("nope", { status: 404 });
      }),
    );

    const resolved = await resolveWorkflowTemplate("tdd");
    expect(resolved.id).toBe("tdd");
    expect(resolved.source).toBe("marketplace");
    expect(resolved.content).toBe(fakeContent);
  });

  it("throws WorkflowResolveError with workflow-specific copy when id is missing", async () => {
    const index = {
      version: 1,
      templates: [
        {
          id: "tdd",
          type: "workflow",
          name: "TDD",
          path: "workflows/tdd/workflow.md",
        },
      ],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () => new Response(JSON.stringify(index), { status: 200 }),
      ),
    );

    await expect(resolveWorkflowTemplate("does-not-exist")).rejects.toThrow(
      WorkflowResolveError,
    );
    await expect(resolveWorkflowTemplate("does-not-exist")).rejects.toThrow(
      /workflow template/i,
    );
  });

  it("surfaces a workflow-specific error when the index cannot be reached", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("", { status: 500 })),
    );

    await expect(resolveWorkflowTemplate("tdd")).rejects.toThrow(
      /workflow template index/i,
    );
  });

  it("rejects an entry whose path does not point to a .md file", async () => {
    const index = {
      version: 1,
      templates: [
        {
          id: "broken",
          type: "workflow",
          name: "Broken",
          path: "workflows/broken/",
        },
      ],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () => new Response(JSON.stringify(index), { status: 200 }),
      ),
    );

    await expect(resolveWorkflowTemplate("broken")).rejects.toThrow(
      /workflow\.md/,
    );
  });

  it("rejects workflow paths that escape the marketplace root", async () => {
    const index = {
      version: 1,
      templates: [
        {
          id: "escape",
          type: "workflow",
          name: "Escape",
          path: "../workflow.md",
        },
      ],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () => new Response(JSON.stringify(index), { status: 200 }),
      ),
    );

    await expect(resolveWorkflowTemplate("escape")).rejects.toThrow(
      /marketplace root/,
    );
  });
});

describe("listWorkflowTemplates", () => {
  it("always includes all three bundled entries (native first) even offline", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("", { status: 500 })),
    );
    const { templates, errorMessage } = await listWorkflowTemplates();
    expect(errorMessage).toBeTruthy();
    expect(templates.map((t) => t.id)).toEqual([...BUNDLED_WORKFLOW_IDS]);
    expect(templates[0].id).toBe(NATIVE_WORKFLOW_ID);
    for (const t of templates) {
      expect(t.source).toBe("bundled");
    }
  });

  it("includes workflow entries from the marketplace index without duplicating bundled ids", async () => {
    const index = {
      version: 1,
      templates: [
        {
          id: "native",
          type: "workflow",
          name: "Duplicate Native",
          path: "workflows/native/workflow.md",
        },
        {
          id: "tdd",
          type: "workflow",
          name: "TDD Workflow",
          path: "workflows/tdd/workflow.md",
        },
        {
          id: "channel-driven-subagent-dispatch",
          type: "workflow",
          name: "Channel-Driven",
          path: "workflows/channel-driven-subagent-dispatch/workflow.md",
        },
        {
          id: "electron-fullstack",
          type: "spec",
          name: "Electron",
          path: "specs/electron-fullstack",
        },
      ],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () => new Response(JSON.stringify(index), { status: 200 }),
      ),
    );

    const { templates } = await listWorkflowTemplates();
    const ids = templates.map((t) => t.id);
    expect(ids).toEqual([
      NATIVE_WORKFLOW_ID,
      ACADEMIC_WORKFLOW_ID,
      QUANT_LEAN_WORKFLOW_ID,
      "tdd",
      "channel-driven-subagent-dispatch",
    ]);
    expect(ids).not.toContain("electron-fullstack");
  });
});
