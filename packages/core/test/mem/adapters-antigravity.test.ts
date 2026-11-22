/**
 * Unit and integration tests for the Antigravity persisted-session adapter
 * (`@mindfoldhq/trellis-core/mem`).
 */

import {
  describe,
  it,
  expect,
  afterAll,
  beforeEach,
  afterEach,
  vi,
} from "vitest";
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";

const { fakeHome, fsTrace } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const f = require("node:fs") as typeof import("node:fs");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const o = require("node:os") as typeof import("node:os");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const p = require("node:path") as typeof import("node:path");
  const fakeHome = f.mkdtempSync(p.join(o.tmpdir(), "trellis-mem-agy-"));
  return {
    fakeHome,
    fsTrace: { recording: false, openedFiles: [] as string[] },
  };
});

vi.mock("node:os", async () => {
  const actual = await vi.importActual<typeof import("node:os")>("node:os");
  return { ...actual, homedir: () => fakeHome };
});

vi.mock("node:fs", async () => {
  const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
  return {
    ...actual,
    openSync: (...args: Parameters<typeof actual.openSync>) => {
      if (fsTrace.recording) fsTrace.openedFiles.push(String(args[0]));
      return actual.openSync(...args);
    },
  };
});

const {
  antigravityListSessions,
  antigravityExtractDialogue,
  antigravitySearch,
  collectAntigravityTurnsAndEvents,
  cleanAntigravityUserInput,
  commandFromAntigravityToolArgs,
  unwrapJsonString,
} = await import("../../src/mem/adapters/antigravity.js");
const {
  antigravityBrainDirs,
  antigravityIndexFile,
  discoverAntigravityTranscripts,
} = await import("../../src/mem/internal/paths.js");
const {
  MEM_SOURCE_KINDS,
  listMemSessions,
  searchMemSessions,
  readMemContext,
  extractMemDialogue,
  listMemProjects,
} = await import("../../src/mem/index.js");

import type { MemFilter } from "../../src/mem/types.js";

function mkFilter(overrides: Partial<MemFilter> = {}): MemFilter {
  return { platform: "antigravity", limit: 50, cwd: undefined, ...overrides };
}

function writeJsonl(file: string, lines: readonly unknown[]): void {
  nodeFs.mkdirSync(nodePath.dirname(file), { recursive: true });
  nodeFs.writeFileSync(
    file,
    lines.map((l) => JSON.stringify(l)).join("\n") + "\n",
    "utf8",
  );
}

function transcriptFile(
  home: string,
  flavor: "antigravity" | "antigravity-cli" | "antigravity-ide",
  conversationId: string,
  full = false,
): string {
  return nodePath.join(
    home,
    ".gemini",
    flavor,
    "brain",
    conversationId,
    ".system_generated",
    "logs",
    full ? "transcript_full.jsonl" : "transcript.jsonl",
  );
}

afterEach(() => {
  nodeFs.rmSync(nodePath.join(fakeHome, ".gemini"), {
    recursive: true,
    force: true,
  });
  nodeFs.rmSync(nodePath.join(fakeHome, ".trellis"), {
    recursive: true,
    force: true,
  });
});

afterAll(() => {
  nodeFs.rmSync(fakeHome, { recursive: true, force: true });
});

// =============================================================================
// 1. Source registration & cross-platform path discovery
// =============================================================================

describe("antigravity registration and path discovery", () => {
  it("registers 'antigravity' in MEM_SOURCE_KINDS", () => {
    expect(MEM_SOURCE_KINDS).toContain("antigravity");
  });

  it("returns [] when no ~/.gemini/antigravity* directories exist", () => {
    expect(discoverAntigravityTranscripts()).toEqual([]);
    expect(antigravityListSessions(mkFilter())).toEqual([]);
  });

  it("discovers sessions across antigravity, antigravity-cli, and antigravity-ide with custom homeDir isolation", () => {
    const isolatedHome = nodeFs.mkdtempSync(
      nodePath.join(nodeOs.tmpdir(), "trellis-agy-custom-home-"),
    );
    try {
      expect(antigravityBrainDirs(isolatedHome)).toHaveLength(3);
      writeJsonl(transcriptFile(isolatedHome, "antigravity", "conv-main"), [
        {
          step_index: 0,
          type: "USER_INPUT",
          created_at: "2026-11-20T01:00:00Z",
          content: "<USER_REQUEST>from main</USER_REQUEST>",
        },
      ]);
      writeJsonl(transcriptFile(isolatedHome, "antigravity-cli", "conv-cli"), [
        {
          step_index: 0,
          type: "USER_INPUT",
          created_at: "2026-11-20T02:00:00Z",
          content: "<USER_REQUEST>from cli</USER_REQUEST>",
        },
      ]);
      writeJsonl(transcriptFile(isolatedHome, "antigravity-ide", "conv-ide"), [
        {
          step_index: 0,
          type: "USER_INPUT",
          created_at: "2026-11-20T03:00:00Z",
          content: "<USER_REQUEST>from ide</USER_REQUEST>",
        },
      ]);

      // Default mocked fakeHome stays empty while isolatedHome finds all 3.
      expect(antigravityListSessions(mkFilter())).toEqual([]);
      const sessions = antigravityListSessions(mkFilter(), [], {
        homeDir: isolatedHome,
      });
      expect(sessions.map((s) => s.id).sort()).toEqual([
        "conv-cli",
        "conv-ide",
        "conv-main",
      ]);
    } finally {
      nodeFs.rmSync(isolatedHome, { recursive: true, force: true });
    }
  });
});

// =============================================================================
// 2. Dialogue role & noise cleaning
// =============================================================================

describe("cleanAntigravityUserInput & dialogue extraction", () => {
  it("extracts <USER_REQUEST> and drops metadata / settings blocks", () => {
    const raw = `<USER_REQUEST>
/swarm 使用蜂群熟悉下项目
</USER_REQUEST>
<ADDITIONAL_METADATA>
The current local time is: 2026-11-22T01:49:59+08:00.
</ADDITIONAL_METADATA>
<USER_SETTINGS_CHANGE>
The user changed setting Model Selection.
</USER_SETTINGS_CHANGE>`;
    expect(cleanAntigravityUserInput(raw)).toBe("/swarm 使用蜂群熟悉下项目");
  });

  it("strips metadata blocks when <USER_REQUEST> wrapper is absent", () => {
    const raw = `Please check cache TTL\n<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>model</USER_SETTINGS_CHANGE>`;
    expect(cleanAntigravityUserInput(raw)).toBe("Please check cache TTL");
  });

  it("drops pure <SYSTEM_MESSAGE> background wakeup notifications", () => {
    const wakeup = `The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n[swarm] new board message #48\n</SYSTEM_MESSAGE>`;
    expect(cleanAntigravityUserInput(wakeup)).toBeNull();
  });

  it("extracts clean user + assistant turns and skips SYSTEM_MESSAGE and GENERIC tool output", () => {
    const convId = "conv-clean-dialogue";
    writeJsonl(transcriptFile(fakeHome, "antigravity", convId), [
      {
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        created_at: "2026-11-22T06:00:00Z",
        content: "<SYSTEM_MESSAGE>background boot</SYSTEM_MESSAGE>",
      },
      {
        step_index: 1,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-11-22T06:00:01Z",
        content:
          "<USER_REQUEST>\nFix precision loss in portfolio PnL\n</USER_REQUEST>\n<ADDITIONAL_METADATA>time</ADDITIONAL_METADATA>",
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-22T06:00:02Z",
        thinking: "Let me read pnl.py first.",
        tool_calls: [
          {
            name: "read_file",
            args: { Path: JSON.stringify("/srv/quant/src/pnl.py") },
          },
        ],
      },
      {
        step_index: 3,
        source: "MODEL",
        type: "GENERIC",
        created_at: "2026-11-22T06:00:03Z",
        content: "Showing lines 1-500 of pnl.py ... noisy tool output ...",
        truncated_fields: ["content"],
      },
      {
        step_index: 4,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-11-22T06:00:04Z",
        content:
          "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\ntask finished\n</SYSTEM_MESSAGE>",
      },
      {
        step_index: 5,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-22T06:00:05Z",
        thinking: "Found float64 rounding issue.",
        content: "Switched PnL aggregation to Decimal to avoid float drift.",
      },
    ]);

    const sessions = antigravityListSessions(mkFilter());
    expect(sessions).toHaveLength(1);
    const session = sessions[0];
    expect(session).toBeDefined();
    if (!session) return;
    expect(session.title).toBe("Fix precision loss in portfolio PnL");

    const turns = antigravityExtractDialogue(session);
    expect(turns).toEqual([
      { role: "user", text: "Fix precision loss in portfolio PnL" },
      {
        role: "assistant",
        text: "Switched PnL aggregation to Decimal to avoid float drift.",
      },
    ]);
  });
});

// =============================================================================
// 3. Dual-track reading (`transcript.jsonl` + lazy `transcript_full.jsonl`)
// =============================================================================

describe("dual-track transcript.jsonl + transcript_full.jsonl lazy recovery", () => {
  it("lazily back-fills truncated USER_INPUT content and PLANNER_RESPONSE content/tool_calls from transcript_full.jsonl", () => {
    const convId = "conv-truncated-recovery";
    const compactPath = transcriptFile(fakeHome, "antigravity", convId, false);
    const fullPath = transcriptFile(fakeHome, "antigravity", convId, true);

    const fullUserPrompt =
      "<USER_REQUEST>\nFull architecture spec with critical tail token: ZETA_OMEGA_42\n</USER_REQUEST>";
    const fullAssistantReply =
      "Detailed implementation report including recovered section ALPHA_BETA_99.";
    const fullCommandLine = JSON.stringify(
      'python -X utf8 .trellis/scripts/task.py create "Dual track" --slug dual-track-slug',
    );

    writeJsonl(compactPath, [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-11-22T07:00:00Z",
        content: "<USER_REQUEST>\nFull architecture spec...<truncated 500 bytes>",
        truncated_fields: ["content"],
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-22T07:00:05Z",
        content: "Detailed implementation...<truncated 800 bytes>",
        tool_calls: [
          {
            name: "run_command",
            args: { CommandLine: '"python -X utf8 ...<truncated>"' },
          },
        ],
        truncated_fields: ["content", "tool_calls"],
      },
    ]);

    writeJsonl(fullPath, [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-11-22T07:00:00Z",
        content: fullUserPrompt,
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-22T07:00:05Z",
        content: fullAssistantReply,
        tool_calls: [
          {
            name: "run_command",
            args: { CommandLine: fullCommandLine },
          },
        ],
      },
    ]);

    const s = antigravityListSessions(mkFilter())[0];
    expect(s).toBeDefined();
    if (!s) return;

    const { turns, events } = collectAntigravityTurnsAndEvents(s);
    expect(turns).toEqual([
      {
        role: "user",
        text: "Full architecture spec with critical tail token: ZETA_OMEGA_42",
      },
      {
        role: "assistant",
        text: fullAssistantReply,
      },
    ]);
    expect(events).toEqual([
      {
        action: "create",
        slug: "dual-track-slug",
        timestamp: "2026-11-22T07:00:05Z",
        turnIndex: 1,
      },
    ]);
  });

  it("supports line-number fallback when step_index is absent, and never opens transcript_full.jsonl when only GENERIC steps are truncated", () => {
    const convNoIdx = "conv-lineno-fallback";
    writeJsonl(transcriptFile(fakeHome, "antigravity", convNoIdx, false), [
      {
        type: "USER_INPUT",
        created_at: "2026-11-22T07:10:00Z",
        content: "<USER_REQUEST>trunc...",
        truncated_fields: ["content"],
      },
    ]);
    writeJsonl(transcriptFile(fakeHome, "antigravity", convNoIdx, true), [
      {
        type: "USER_INPUT",
        created_at: "2026-11-22T07:10:00Z",
        content: "<USER_REQUEST>recovered by line index</USER_REQUEST>",
      },
    ]);

    const s1 = antigravityListSessions(mkFilter()).find(
      (x) => x.id === convNoIdx,
    );
    expect(s1).toBeDefined();
    if (s1) {
      expect(antigravityExtractDialogue(s1)).toEqual([
        { role: "user", text: "recovered by line index" },
      ]);
    }

    // Verify lazy behavior: GENERIC step has truncated_fields, dialogue steps do not.
    const convLazy = "conv-lazy-generic-only";
    const fullLazyPath = transcriptFile(
      fakeHome,
      "antigravity",
      convLazy,
      true,
    );
    writeJsonl(transcriptFile(fakeHome, "antigravity", convLazy, false), [
      {
        step_index: 0,
        type: "USER_INPUT",
        created_at: "2026-11-22T07:20:00Z",
        content: "<USER_REQUEST>short prompt</USER_REQUEST>",
      },
      {
        step_index: 1,
        type: "GENERIC",
        created_at: "2026-11-22T07:20:01Z",
        content: "huge tool output <truncated>",
        truncated_fields: ["content"],
      },
      {
        step_index: 2,
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-22T07:20:02Z",
        content: "short answer",
      },
    ]);
    writeJsonl(fullLazyPath, []);

    fsTrace.openedFiles = [];
    fsTrace.recording = true;
    try {
      const sLazy = antigravityListSessions(mkFilter()).find(
        (x) => x.id === convLazy,
      );
      expect(sLazy).toBeDefined();
      if (sLazy) {
        expect(antigravityExtractDialogue(sLazy)).toHaveLength(2);
      }
      expect(fsTrace.openedFiles).not.toContain(fullLazyPath);
    } finally {
      fsTrace.recording = false;
    }
  });
});

// =============================================================================
// 4. Search (`content` + `[thinking]` hit marker)
// =============================================================================

describe("antigravitySearch", () => {
  it("matches spoken content and surfaces [thinking] hits without inflating totalTurns", () => {
    const convId = "conv-search-thinking";
    writeJsonl(transcriptFile(fakeHome, "antigravity", convId, false), [
      {
        step_index: 0,
        type: "USER_INPUT",
        created_at: "2026-11-22T08:00:00Z",
        content: "<USER_REQUEST>Why did the Kalman filter diverge?</USER_REQUEST>",
      },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-22T08:00:01Z",
        thinking: "Checking covariance matrix Joseph form numerical stability.",
        tool_calls: [{ name: "read_file", args: { Path: '"/srv/kf/kalman.py"' } }],
      },
      {
        step_index: 2,
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-22T08:00:02Z",
        thinking: "Unrelated tool step thought.",
        tool_calls: [{ name: "read_file", args: { Path: '"/srv/kf/test.py"' } }],
      },
      {
        step_index: 3,
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-22T08:00:03Z",
        content: "The Kalman gain update lost symmetry.",
      },
    ]);

    const s = antigravityListSessions(mkFilter())[0];
    expect(s).toBeDefined();
    if (!s) return;

    // Thinking-only hit: "Joseph form" (2 tokens) only exists inside step 1's `thinking`.
    const thinkingHit = antigravitySearch(s, "Joseph form");
    expect(thinkingHit.count).toBe(2);
    expect(thinkingHit.asstCount).toBe(2);
    expect(thinkingHit.totalTurns).toBe(2);
    expect(thinkingHit.excerpts[0]?.snippet).toContain("[thinking]");
    expect(thinkingHit.excerpts[0]?.snippet).toContain("Joseph form");

    // Can opt out of `thinking` search when needed.
    const contentOnlyMiss = antigravitySearch(s, "Joseph form", [], {
      includeThinking: false,
    });
    expect(contentOnlyMiss.count).toBe(0);

    // Spoken content hit keeps exact 2-turn denominator (not diluted to 4).
    const spokenHit = antigravitySearch(s, "Kalman");
    expect(spokenHit.userCount).toBe(1);
    expect(spokenHit.asstCount).toBe(1);
    expect(spokenHit.totalTurns).toBe(2);
  });
});

// =============================================================================
// 5. Phase slicing (`--phase brainstorm|implement`) & double-JSON CommandLine
// =============================================================================

describe("phase slicing and double-JSON CommandLine decoding", () => {
  it("unwraps both plain strings and double-JSON-encoded strings", () => {
    expect(unwrapJsonString("plain command")).toBe("plain command");
    expect(
      unwrapJsonString(
        JSON.stringify('Set-Location "D:\\My Project\\Trellis"; git status'),
      ),
    ).toBe('Set-Location "D:\\My Project\\Trellis"; git status');
    expect(
      commandFromAntigravityToolArgs({
        CommandLine: JSON.stringify(
          'python -X utf8 .trellis\\scripts\\task.py create "Demo" --slug agy-phase',
        ),
      }),
    ).toBe(
      'python -X utf8 .trellis\\scripts\\task.py create "Demo" --slug agy-phase',
    );
  });

  it("slices brainstorm and implement windows end-to-end via extractMemDialogue", () => {
    const convId = "conv-phase-slice-e2e";
    const repoCwd = nodeFs.mkdtempSync(
      nodePath.join(nodeOs.tmpdir(), "trellis-agy-phase-repo-"),
    );
    nodeFs.mkdirSync(nodePath.join(repoCwd, ".trellis"), { recursive: true });

    try {
      writeJsonl(transcriptFile(fakeHome, "antigravity", convId, false), [
        // Turn 0: pre-brainstorm warmup
        {
          step_index: 0,
          type: "USER_INPUT",
          created_at: "2026-11-22T09:00:00Z",
          content: "<USER_REQUEST>warmup turn before task</USER_REQUEST>",
        },
        // Turn 1: assistant creates task (double-JSON-encoded CommandLine!)
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-22T09:00:01Z",
          content: "Creating the brainstorm task now.",
          tool_calls: [
            {
              name: "run_command",
              args: {
                CommandLine: JSON.stringify(
                  `Set-Location "${repoCwd}"; python -X utf8 .trellis/scripts/task.py create "AGY Mem" --slug agy-mem`,
                ),
              },
            },
          ],
        },
        // Turn 2: user refines design inside brainstorm window
        {
          step_index: 2,
          type: "USER_INPUT",
          created_at: "2026-11-22T09:00:02Z",
          content: "<USER_REQUEST>use dual-track JSONL reader</USER_REQUEST>",
        },
        // Turn 3: assistant starts implementation (plain string CommandLine!)
        {
          step_index: 3,
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-22T09:00:03Z",
          content: "Starting implementation phase.",
          tool_calls: [
            {
              name: "run_command",
              args: {
                CommandLine:
                  "python .trellis/scripts/task.py start .trellis/tasks/11-22-agy-mem --allow-empty-context",
              },
            },
          ],
        },
        // Turn 4: user message during implementation
        {
          step_index: 4,
          type: "USER_INPUT",
          created_at: "2026-11-22T09:00:04Z",
          content: "<USER_REQUEST>run unit tests now</USER_REQUEST>",
        },
      ]);

      const brainstorm = extractMemDialogue({
        sessionId: convId,
        filter: { platform: "antigravity", cwd: repoCwd },
        phase: "brainstorm",
      });
      expect(brainstorm.windows).toEqual([
        { label: "agy-mem", startTurn: 1, endTurn: 3 },
      ]);
      expect(brainstorm.turns.map((t) => t.text)).toEqual([
        "Creating the brainstorm task now.",
        "use dual-track JSONL reader",
      ]);

      const implement = extractMemDialogue({
        sessionId: convId,
        filter: { platform: "antigravity", cwd: repoCwd },
        phase: "implement",
      });
      expect(implement.turns.map((t) => t.text)).toEqual([
        "warmup turn before task",
        "Starting implementation phase.",
        "run unit tests now",
      ]);
    } finally {
      nodeFs.rmSync(repoCwd, { recursive: true, force: true });
    }
  });
});

// =============================================================================
// 6. Dual-source `cwd` resolution (`antigravity-index.jsonl` + path inference)
// =============================================================================

describe("dual-source cwd resolution and project scoping", () => {
  let repoA: string;
  let repoB: string;
  let markerlessRepo: string;

  beforeEach(() => {
    repoA = nodeFs.mkdtempSync(
      nodePath.join(nodeOs.tmpdir(), "trellis-agy-repoA-"),
    );
    repoB = nodeFs.mkdtempSync(
      nodePath.join(nodeOs.tmpdir(), "trellis-agy-repoB-"),
    );
    markerlessRepo = nodeFs.mkdtempSync(
      nodePath.join(nodeOs.tmpdir(), "trellis-agy-plain-"),
    );
    nodeFs.mkdirSync(nodePath.join(repoA, ".trellis"), { recursive: true });
    nodeFs.mkdirSync(nodePath.join(repoB, ".git"), { recursive: true });
  });

  afterEach(() => {
    nodeFs.rmSync(repoA, { recursive: true, force: true });
    nodeFs.rmSync(repoB, { recursive: true, force: true });
    nodeFs.rmSync(markerlessRepo, { recursive: true, force: true });
  });

  it("prioritizes ~/.trellis/mem/antigravity-index.jsonl (with last-write-wins updates)", () => {
    const convIndexed = "conv-indexed-cwd";
    writeJsonl(transcriptFile(fakeHome, "antigravity", convIndexed, false), [
      {
        step_index: 0,
        type: "USER_INPUT",
        created_at: "2026-11-22T10:00:00Z",
        content: "<USER_REQUEST>hello indexed repo</USER_REQUEST>",
      },
    ]);

    writeJsonl(antigravityIndexFile(), [
      {
        conversationId: convIndexed,
        cwd: repoA,
        updatedAt: "2026-11-22T10:00:00Z",
      },
      // Later SessionStart update moves/corrects cwd to repoB.
      {
        conversationId: convIndexed,
        cwd: repoB,
        updatedAt: "2026-11-22T10:05:00Z",
      },
    ]);

    const hitsB = listMemSessions({
      filter: { platform: "antigravity", cwd: repoB },
    });
    expect(hitsB.map((s) => s.id)).toEqual([convIndexed]);

    const hitsA = listMemSessions({
      filter: { platform: "antigravity", cwd: repoA },
    });
    expect(hitsA).toEqual([]);
  });

  it("infers cwd for historical hookless sessions via .trellis/.git walk-up and ignores ~/.gemini internal reads", () => {
    // Also create ~/.trellis/mem so we verify upward walk NEVER mistakes $HOME/.trellis for a project root!
    nodeFs.mkdirSync(nodePath.join(fakeHome, ".trellis", "mem"), {
      recursive: true,
    });

    const convHookless = "conv-hookless-repoA";
    const deepFile = nodePath.join(
      repoA,
      "packages",
      "core",
      "src",
      "index.ts",
    );
    const builtinSkillFile = nodePath.join(
      fakeHome,
      ".gemini",
      "antigravity",
      "builtin",
      "skills",
      "swarm",
      "SKILL.md",
    );

    writeJsonl(transcriptFile(fakeHome, "antigravity", convHookless, false), [
      {
        step_index: 0,
        type: "USER_INPUT",
        created_at: "2026-11-22T10:10:00Z",
        content: "<USER_REQUEST>inspect core module</USER_REQUEST>",
      },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-22T10:10:01Z",
        tool_calls: [
          // Internal ~/.gemini skill read must be ignored.
          {
            name: "read_file",
            args: { Path: JSON.stringify(builtinSkillFile) },
          },
          // Deep file inside repoA walks up to repoA's `.trellis` root.
          {
            name: "read_file",
            args: { Path: JSON.stringify(deepFile) },
          },
          {
            name: "edit_file",
            args: { Path: JSON.stringify(deepFile) },
          },
        ],
      },
    ]);

    // Also add a markerless repo session touching src/ and test/ subdirs.
    const convPlain = "conv-hookless-plain";
    writeJsonl(transcriptFile(fakeHome, "antigravity", convPlain, false), [
      {
        step_index: 0,
        type: "USER_INPUT",
        created_at: "2026-11-22T10:20:00Z",
        content: "<USER_REQUEST>check plain project</USER_REQUEST>",
      },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-22T10:20:01Z",
        tool_calls: [
          {
            name: "read_file",
            args: {
              Path: JSON.stringify(
                nodePath.join(markerlessRepo, "src", "app.ts"),
              ),
            },
          },
          {
            name: "write_file",
            args: {
              Path: JSON.stringify(
                nodePath.join(markerlessRepo, "test", "app.test.ts"),
              ),
            },
          },
        ],
      },
    ]);

    const scopedA = listMemSessions({
      filter: { platform: "antigravity", cwd: repoA },
    });
    expect(scopedA.map((s) => s.id)).toEqual([convHookless]);

    const scopedPlain = listMemSessions({
      filter: { platform: "antigravity", cwd: markerlessRepo },
    });
    expect(scopedPlain.map((s) => s.id)).toEqual([convPlain]);

    // Verify searchMemSessions, readMemContext, and listMemProjects integration.
    const searchRes = searchMemSessions({
      keyword: "core module",
      filter: { platform: "antigravity", cwd: repoA },
    });
    expect(searchRes.matches.map((m) => m.session.id)).toEqual([convHookless]);

    const ctxRes = readMemContext({
      sessionId: "conv-hookless-repo",
      filter: { platform: "antigravity", cwd: repoA },
      grep: "core",
    });
    expect(ctxRes.session.id).toBe(convHookless);
    expect(ctxRes.turns[0]?.isHit).toBe(true);

    const projects = listMemProjects({ filter: { platform: "antigravity" } });
    expect(projects.some((p) => p.by_platform.antigravity === 1)).toBe(true);
  });
});
