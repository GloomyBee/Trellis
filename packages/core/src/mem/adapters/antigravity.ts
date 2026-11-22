/**
 * Persisted Antigravity (IDE / CLI) session reader.
 *
 * Layout:
 *   `<home>/.gemini/{antigravity,antigravity-cli,antigravity-ide}/brain/<conversation-id>/.system_generated/logs/transcript.jsonl`
 * with a companion `transcript_full.jsonl` in the same `logs/` directory.
 *
 * Dual-track reading:
 *   - By default, streams only the compact `transcript.jsonl` (~2.8× smaller).
 *   - `GENERIC` tool-output steps and `SYSTEM_MESSAGE` steps are skipped before
 *     inspecting `truncated_fields`, so large tool outputs never trigger full-log I/O.
 *   - Only when a relevant `USER_INPUT` or `PLANNER_RESPONSE` step declares a
 *     needed field (`"content"`, `"tool_calls"`, or `"thinking"`) in
 *     `truncated_fields` does the reader lazily stream `transcript_full.jsonl`
 *     once (matching by `step_index` with 0-based line-index fallback) and stop
 *     as soon as all truncated steps are patched.
 *
 * Dual-source `cwd` resolution:
 *   1. Primary: `<home>/.trellis/mem/antigravity-index.jsonl` written by the
 *      Trellis `SessionStart` hook (`{conversationId, cwd, ...}`).
 *   2. Fallback (hookless / historical sessions): infers the dominant workspace
 *      root from early `<user_information>` metadata and file / command tool
 *      arguments (`read_file`, `edit_file`, `write_file`, `Set-Location`, `cd`,
 *      etc.), walking upward for `.trellis` / `.git` markers or clustering by
 *      deepest shared workspace directory prefix while ignoring `<home>/.gemini`
 *      internal paths.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { isBootstrapTurn, stripInjectionTags } from "../dialogue.js";
import { inRangeOverlap, sameProject } from "../filter.js";
import { readJsonl } from "../internal/jsonl.js";
import {
  antigravityIndexFile,
  discoverAntigravityTranscripts,
} from "../internal/paths.js";
import { parseTaskPyCommandsAll } from "../phase.js";
import { searchInDialogue } from "../search.js";
import type {
  DialogueTurn,
  MemFilter,
  MemSessionInfo,
  MemWarning,
  SearchExcerpt,
  SearchHit,
  TaskPyEvent,
} from "../types.js";

// ---------- loose external shapes ----------

export interface AntigravityToolCall {
  name?: unknown;
  args?: unknown;
}

export interface AntigravityStep {
  step_index?: number;
  source?: string;
  type?: string;
  status?: string;
  created_at?: string;
  content?: string;
  thinking?: string;
  tool_calls?: AntigravityToolCall[];
  truncated_fields?: string[];
}

export interface AntigravityIndexEntry {
  conversationId: string;
  cwd?: string;
  title?: string;
  transcriptPath?: string;
  updatedAt?: string;
}

export interface AntigravityAdapterOptions {
  /** Custom home directory override for isolated tests. */
  homeDir?: string;
}

export interface AntigravitySearchOptions {
  /** Whether to search `PLANNER_RESPONSE.thinking` in addition to `content`
   * (defaults to `true`). Matched excerpts carry a `[thinking]` prefix. */
  includeThinking?: boolean;
}

interface RawIndexRecord {
  conversationId?: unknown;
  conversation_id?: unknown;
  id?: unknown;
  cwd?: unknown;
  workspacePaths?: unknown;
  title?: unknown;
  transcriptPath?: unknown;
  updatedAt?: unknown;
}

type TruncatableField = "content" | "tool_calls" | "thinking";

interface PendingPatch {
  target: AntigravityStep;
  fields: TruncatableField[];
  stepIndex?: number;
  recordIndex: number;
  patched: boolean;
}

// ---------- string / argument unwrapping ----------

/**
 * Unwrap a string value from Antigravity's `tool_calls[].args`.
 *
 * Antigravity serializes individual tool argument values as JSON-encoded strings
 * inside the `args` object (e.g. `"\"D:\\\\My Project\\\\Trellis\""` or
 * `"\"python .trellis/scripts/task.py create ...\""`), while synthetic or
 * newer logs may store plain strings directly. Unwraps up to two layers of
 * JSON string quoting.
 */
export function unwrapJsonString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  let current = value;
  for (let depth = 0; depth < 2; depth++) {
    const trimmed = current.trim();
    if (
      trimmed.length >= 2 &&
      trimmed.startsWith('"') &&
      trimmed.endsWith('"')
    ) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (typeof parsed === "string") {
          current = parsed;
          continue;
        }
      } catch {
        break;
      }
    }
    break;
  }
  return current;
}

function parseArgsObject(argsRaw: unknown): Record<string, unknown> | undefined {
  if (argsRaw && typeof argsRaw === "object" && !Array.isArray(argsRaw)) {
    return argsRaw as Record<string, unknown>;
  }
  if (typeof argsRaw === "string") {
    try {
      const parsed: unknown = JSON.parse(argsRaw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Extract the shell command string from a `run_command` tool call's `args`,
 * handling both plain strings and double-JSON-encoded `CommandLine` strings.
 */
export function commandFromAntigravityToolArgs(
  argsRaw: unknown,
): string | undefined {
  const obj = parseArgsObject(argsRaw);
  if (obj) {
    const rawCmd = obj.CommandLine ?? obj.command ?? obj.cmd;
    const unwrapped = unwrapJsonString(rawCmd);
    if (unwrapped !== undefined) return unwrapped;
  }
  if (typeof argsRaw === "string") {
    return unwrapJsonString(argsRaw);
  }
  return undefined;
}

// ---------- user / assistant dialogue cleaning ----------

const USER_REQUEST_RE = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/gi;
const OPEN_USER_REQUEST_RE = /<USER_REQUEST>/i;
const SYSTEM_MESSAGE_BLOCK_RE =
  /(?:The following is a <SYSTEM_MESSAGE> not actually sent by the user\.[^\r\n]*\s*)?<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi;
const METADATA_BLOCK_RE =
  /<(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|EPHEMERAL_MESSAGE|user_information)>[\s\S]*?<\/\1>/gi;

/**
 * Clean a `USER_INPUT` step's `content` into pure user text, or `null` when
 * the step is a background `<SYSTEM_MESSAGE>` wakeup / empty metadata wrapper.
 */
export function cleanAntigravityUserInput(rawContent: string): string | null {
  if (!rawContent) return null;

  const extractedRequests: string[] = [];
  let matchedClosedTag = false;
  for (const m of rawContent.matchAll(USER_REQUEST_RE)) {
    matchedClosedTag = true;
    const body = m[1];
    if (typeof body === "string") {
      const cleanedBody = stripInjectionTags(body);
      if (cleanedBody) extractedRequests.push(cleanedBody);
    }
  }

  if (matchedClosedTag) {
    if (extractedRequests.length === 0) return null;
    const merged = extractedRequests.join("\n\n");
    return isBootstrapTurn(merged, rawContent.length) ? null : merged;
  }

  // Fallback when no closed `<USER_REQUEST>...</USER_REQUEST>` wrapper exists
  // (e.g. plain user input, background `<SYSTEM_MESSAGE>` notification, or an
  // unclosed `<USER_REQUEST>` when `transcript_full.jsonl` is unavailable).
  let stripped = rawContent
    .replace(SYSTEM_MESSAGE_BLOCK_RE, "")
    .replace(METADATA_BLOCK_RE, "");

  if (OPEN_USER_REQUEST_RE.test(stripped)) {
    stripped = stripped.replace(/<\/?USER_REQUEST>/gi, "");
  }

  const cleaned = stripInjectionTags(stripped);
  if (!cleaned) return null;
  if (isBootstrapTurn(cleaned, rawContent.length)) return null;
  return cleaned;
}

function cleanAssistantContent(rawContent: string | undefined): string | null {
  if (typeof rawContent !== "string" || rawContent.length === 0) return null;
  const cleaned = stripInjectionTags(rawContent);
  return cleaned.length > 0 ? cleaned : null;
}

function summarizeTitle(userText: string): string | undefined {
  const firstLine = userText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!firstLine) return undefined;
  const compact = firstLine.replace(/\s+/g, " ");
  return compact.length > 80 ? `${compact.slice(0, 79)}…` : compact;
}

// ---------- dual-track JSONL reader ----------

function relevantTruncatedFields(
  step: AntigravityStep,
  needed: readonly TruncatableField[],
): TruncatableField[] {
  const truncated = step.truncated_fields;
  if (!Array.isArray(truncated) || truncated.length === 0) return [];

  const out: TruncatableField[] = [];
  for (const field of needed) {
    if (!truncated.includes(field)) continue;
    if (step.type === "USER_INPUT" && field === "content") {
      out.push(field);
    } else if (step.type === "PLANNER_RESPONSE") {
      out.push(field);
    }
  }
  return out;
}

/**
 * Stream `transcript.jsonl`, keeping only `USER_INPUT` and `PLANNER_RESPONSE`
 * steps, and lazily back-filling truncated fields from `transcript_full.jsonl`
 * only when at least one kept step has a needed field in `truncated_fields`.
 */
function readAntigravityDialogueSteps(
  transcriptPath: string,
  neededFields: readonly TruncatableField[],
): AntigravityStep[] {
  const steps: AntigravityStep[] = [];
  const pending: PendingPatch[] = [];
  let recordIndex = 0;

  readJsonl<AntigravityStep>(transcriptPath, (obj) => {
    const curRecordIdx = recordIndex++;
    if (obj.type !== "USER_INPUT" && obj.type !== "PLANNER_RESPONSE") {
      return;
    }
    if (obj.type === "USER_INPUT" && obj.source === "SYSTEM") {
      return;
    }

    const stepCopy: AntigravityStep = { ...obj };
    steps.push(stepCopy);

    const fields = relevantTruncatedFields(stepCopy, neededFields);
    if (fields.length > 0) {
      pending.push({
        target: stepCopy,
        fields,
        stepIndex:
          typeof stepCopy.step_index === "number"
            ? stepCopy.step_index
            : undefined,
        recordIndex: curRecordIdx,
        patched: false,
      });
    }
  });

  if (pending.length > 0) {
    patchFromFullTranscript(transcriptPath, pending);
  }

  return steps;
}

function patchFromFullTranscript(
  transcriptPath: string,
  pending: PendingPatch[],
): void {
  const fullPath = path.join(
    path.dirname(transcriptPath),
    "transcript_full.jsonl",
  );
  if (!fs.existsSync(fullPath)) return;

  const byStepIndex = new Map<number, PendingPatch>();
  const byRecordIndex = new Map<number, PendingPatch>();
  for (const item of pending) {
    if (item.stepIndex !== undefined) {
      byStepIndex.set(item.stepIndex, item);
    }
    byRecordIndex.set(item.recordIndex, item);
  }

  let remaining = pending.length;
  let fullRecordIdx = 0;

  readJsonl<AntigravityStep>(fullPath, (fullObj) => {
    const curIdx = fullRecordIdx++;
    const match =
      (typeof fullObj.step_index === "number"
        ? byStepIndex.get(fullObj.step_index)
        : undefined) ?? byRecordIndex.get(curIdx);

    if (!match || match.patched) return;

    for (const field of match.fields) {
      if (field === "content" && typeof fullObj.content === "string") {
        match.target.content = fullObj.content;
      } else if (
        field === "tool_calls" &&
        Array.isArray(fullObj.tool_calls)
      ) {
        match.target.tool_calls = fullObj.tool_calls;
      } else if (field === "thinking" && typeof fullObj.thinking === "string") {
        match.target.thinking = fullObj.thinking;
      }
    }

    match.patched = true;
    remaining--;
    if (remaining <= 0) return "stop";
  });
}

// ---------- dual-source project `cwd` resolution ----------

/**
 * Load `<home>/.trellis/mem/antigravity-index.jsonl` (`{conversationId, cwd}`).
 * Later lines override earlier ones so append-only hook updates win.
 */
export function loadAntigravityIndex(
  homeDir?: string,
): Map<string, AntigravityIndexEntry> {
  const indexFile = antigravityIndexFile(homeDir);
  const map = new Map<string, AntigravityIndexEntry>();
  if (!fs.existsSync(indexFile)) return map;

  readJsonl<RawIndexRecord>(indexFile, (raw) => {
    const idRaw = raw.conversationId ?? raw.conversation_id ?? raw.id;
    if (typeof idRaw !== "string" || !idRaw.trim()) return;
    const conversationId = idRaw.trim();

    let cwdRaw: string | undefined =
      typeof raw.cwd === "string" && raw.cwd.trim()
        ? raw.cwd.trim()
        : undefined;
    if (!cwdRaw && Array.isArray(raw.workspacePaths)) {
      const firstWs = raw.workspacePaths.find(
        (w): w is string => typeof w === "string" && w.trim().length > 0,
      );
      cwdRaw = firstWs?.trim();
    }

    const normalizedCwd = cwdRaw ? canonicalizeLocalPath(cwdRaw) : undefined;
    const prev = map.get(conversationId);
    map.set(conversationId, {
      conversationId,
      cwd: normalizedCwd ?? prev?.cwd,
      title:
        typeof raw.title === "string" && raw.title.trim()
          ? raw.title.trim()
          : prev?.title,
      transcriptPath:
        typeof raw.transcriptPath === "string"
          ? raw.transcriptPath
          : prev?.transcriptPath,
      updatedAt:
        typeof raw.updatedAt === "string" ? raw.updatedAt : prev?.updatedAt,
    });
  });

  return map;
}

function normCompareKey(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function normalizeDriveLetter(p: string): string {
  return p.replace(/^[a-z]:/, (m) => m.toUpperCase());
}

function canonicalizeLocalPath(rawInput: string): string | undefined {
  let s = rawInput.trim().replace(/^["']+|["']+$/g, "").trim();
  if (!s) return undefined;

  if (s.startsWith("file://")) {
    try {
      const withoutScheme = decodeURIComponent(
        s.replace(/^file:\/\/\/?/i, "/"),
      );
      s = /^\/[A-Za-z]:[/\\]/.test(withoutScheme)
        ? withoutScheme.slice(1)
        : withoutScheme;
    } catch {
      return undefined;
    }
  }

  const isWindowsDrive = /^[A-Za-z]:[/\\]/.test(s);
  const isPosixAbs = s.startsWith("/") && !s.startsWith("//");
  if (!isWindowsDrive && !isPosixAbs) return undefined;
  if (s === "/dev/null") return undefined;

  let normalized = isWindowsDrive
    ? normalizeDriveLetter(path.win32.normalize(s))
    : path.normalize(s);

  // Strip trailing separator unless at filesystem root (`/` or `D:\`).
  if (normalized.length > 1 && !/^[A-Za-z]:\\$/.test(normalized)) {
    normalized = normalized.replace(/[/\\]+$/, "");
  }

  try {
    if (fs.existsSync(normalized)) {
      const real = fs.realpathSync.native(normalized);
      return normalizeDriveLetter(real);
    }
  } catch {
    /* keep normalized string when path no longer exists on disk */
  }
  return normalized;
}

function isSubOrEqualPath(candidate: string, parentDir: string): boolean {
  const cKey = normCompareKey(candidate);
  const pKey = normCompareKey(parentDir);
  const sep = process.platform === "win32" ? "\\" : "/";
  const pWithSep = pKey.endsWith(sep) ? pKey : pKey + sep;
  return cKey === pKey || cKey.startsWith(pWithSep);
}

function isIgnoredInternalPath(absPath: string, homeDir: string): boolean {
  const cKey = normCompareKey(absPath);
  const hKey = normCompareKey(homeDir);
  if (cKey === hKey) return true;

  const internalRoots = [
    path.join(homeDir, ".gemini"),
    path.join(homeDir, ".trellis"),
    path.join(homeDir, ".claude"),
    path.join(homeDir, ".codex"),
    path.join(homeDir, ".pi"),
  ];
  for (const internalRoot of internalRoots) {
    if (isSubOrEqualPath(absPath, internalRoot)) return true;
  }
  return false;
}

const FILE_TOOL_NAMES = new Set([
  "read_file",
  "edit_file",
  "write_file",
  "multi_edit_file",
  "replace_file_content",
  "multi_replace_file_content",
  "view_file",
  "view_file_outline",
  "view_code_item",
  "delete_file",
]);

const DIR_SEARCH_TOOL_NAMES = new Set([
  "grep_search",
  "find_by_name",
  "list_dir",
  "glob",
]);

interface PathCandidate {
  rawPath: string;
  kind: "file" | "dir";
  weight: number;
  explicitWorkspace?: boolean;
}

function looksLikeFilePath(p: string): boolean {
  const base = path.basename(p);
  return base.includes(".") && !base.startsWith(".");
}

const USER_INFO_CWD_RE = /Command Working Directory:\s*([^\r\n<]+)/i;
const USER_INFO_WORKSPACES_RE =
  /Active Workspaces:\s*((?:\r?\n-\s*[^\r\n<]+)+)/i;
const SET_LOCATION_RE =
  /Set-Location\s+(?:-(?:Literal)?Path\s+)?(?:"([^"]+)"|'([^']+)'|([^\s;|&]+))/gi;
const CD_COMMAND_RE =
  /(?:^|[;&|]\s*)cd\s+(?:\/d\s+)?(?:"([^"]+)"|'([^']+)'|([^\s;|&]+))/gi;
const GIT_C_RE = /\bgit\s+-C\s+(?:"([^"]+)"|'([^']+)'|([^\s;|&]+))/gi;
const INLINE_TRELLIS_PATH_RE =
  /([A-Za-z]:[/\\][^\r\n"'|;&]*?[/\\]\.trellis(?=[/\\]|["'\s]|$)|\/[^\r\n"'|;&]*?\/\.trellis(?=\/|["'\s]|$))/g;
const FILE_URI_RE = /\(file:\/\/\/([^)\s]+)\)/gi;

function extractCandidatesFromCommand(
  cmd: string,
  out: PathCandidate[],
): void {
  for (const m of cmd.matchAll(SET_LOCATION_RE)) {
    const target = m[1] ?? m[2] ?? m[3];
    if (target) out.push({ rawPath: target, kind: "dir", weight: 3 });
  }
  for (const m of cmd.matchAll(CD_COMMAND_RE)) {
    const target = m[1] ?? m[2] ?? m[3];
    if (target) out.push({ rawPath: target, kind: "dir", weight: 3 });
  }
  for (const m of cmd.matchAll(GIT_C_RE)) {
    const target = m[1] ?? m[2] ?? m[3];
    if (target) out.push({ rawPath: target, kind: "dir", weight: 3 });
  }
  for (const m of cmd.matchAll(INLINE_TRELLIS_PATH_RE)) {
    const trellisDir = m[1];
    if (trellisDir) {
      out.push({
        rawPath: path.dirname(trellisDir),
        kind: "dir",
        weight: 3,
      });
    }
  }
}

function extractCandidatesFromStep(
  step: AntigravityStep,
  out: PathCandidate[],
  fileUriOut: PathCandidate[],
): void {
  if (typeof step.content === "string" && step.content.length > 0) {
    const cwdMatch = USER_INFO_CWD_RE.exec(step.content);
    if (cwdMatch?.[1]) {
      out.push({
        rawPath: cwdMatch[1],
        kind: "dir",
        weight: 5,
        explicitWorkspace: true,
      });
    }
    const wsMatch = USER_INFO_WORKSPACES_RE.exec(step.content);
    if (wsMatch?.[1]) {
      for (const line of wsMatch[1].split(/\r?\n/)) {
        const trimmed = line.replace(/^-\s*/, "").trim();
        if (trimmed) {
          out.push({
            rawPath: trimmed,
            kind: "dir",
            weight: 5,
            explicitWorkspace: true,
          });
        }
      }
    }
    for (const m of step.content.matchAll(FILE_URI_RE)) {
      if (m[1]) {
        const uri = `file:///${m[1]}`;
        fileUriOut.push({
          rawPath: uri,
          kind: looksLikeFilePath(m[1]) ? "file" : "dir",
          weight: 1,
        });
      }
    }
  }

  if (!Array.isArray(step.tool_calls)) return;
  for (const tc of step.tool_calls) {
    if (typeof tc.name !== "string") continue;
    const argsObj = parseArgsObject(tc.args);
    if (!argsObj) continue;

    if (FILE_TOOL_NAMES.has(tc.name)) {
      const rawFile = unwrapJsonString(
        argsObj.Path ??
          argsObj.TargetFile ??
          argsObj.AbsolutePath ??
          argsObj.FilePath ??
          argsObj.path ??
          argsObj.file_path,
      );
      if (rawFile) out.push({ rawPath: rawFile, kind: "file", weight: 2 });
    } else if (DIR_SEARCH_TOOL_NAMES.has(tc.name)) {
      const rawDir = unwrapJsonString(
        argsObj.SearchPath ??
          argsObj.SearchDirectory ??
          argsObj.DirectoryPath ??
          argsObj.Directory ??
          argsObj.path ??
          argsObj.dir,
      );
      if (rawDir) {
        out.push({
          rawPath: rawDir,
          kind: looksLikeFilePath(rawDir) ? "file" : "dir",
          weight: 2,
        });
      }
    } else if (tc.name === "run_command" || tc.name === "run_workflow") {
      const explicitCwd = unwrapJsonString(
        argsObj.Cwd ?? argsObj.WorkingDirectory ?? argsObj.cwd,
      );
      if (explicitCwd) {
        out.push({ rawPath: explicitCwd, kind: "dir", weight: 3 });
      }
      const cmd = commandFromAntigravityToolArgs(argsObj);
      if (cmd) extractCandidatesFromCommand(cmd, out);
    }
  }
}

function findInStringMarkerRoot(
  absPath: string,
  stopKeys: ReadonlySet<string>,
): string | undefined {
  const markerRe = /^(.*)[/\\]\.(?:trellis|git)(?:[/\\].*)?$/;
  const m = markerRe.exec(absPath);
  const root = m?.[1];
  if (!root) return undefined;
  const canon = canonicalizeLocalPath(root);
  if (!canon) return undefined;
  if (stopKeys.has(normCompareKey(canon))) return undefined;
  if (/^[A-Za-z]:\\?$/.test(canon) || canon === "/") return undefined;
  return canon;
}

function walkUpForProjectMarker(
  startDir: string,
  stopKeys: ReadonlySet<string>,
): string | undefined {
  let cur = startDir;
  for (let depth = 0; depth < 32; depth++) {
    const key = normCompareKey(cur);
    if (stopKeys.has(key)) return undefined;
    const parent = path.dirname(cur);
    if (parent === cur) return undefined;

    try {
      if (
        fs.existsSync(path.join(cur, ".trellis")) ||
        fs.existsSync(path.join(cur, ".git"))
      ) {
        return canonicalizeLocalPath(cur) ?? cur;
      }
    } catch {
      /* ignore unreadable ancestor */
    }
    cur = parent;
  }
  return undefined;
}

function splitPathSegments(absPath: string): { root: string; parts: string[] } {
  const isWin = /^[A-Za-z]:/.test(absPath);
  if (isWin) {
    const drive = absPath.slice(0, 2).toUpperCase() + "\\";
    const rest = absPath.slice(2).split(/[/\\]+/).filter(Boolean);
    return { root: drive, parts: rest };
  }
  return { root: "/", parts: absPath.split("/").filter(Boolean) };
}

function joinPathSegments(root: string, parts: readonly string[]): string {
  if (root === "/") return "/" + parts.join("/");
  return root + parts.join(path.win32.sep);
}

function commonDirectoryPrefix(a: string, b: string): string | undefined {
  const segA = splitPathSegments(a);
  const segB = splitPathSegments(b);
  const sameRoot =
    process.platform === "win32"
      ? segA.root.toLowerCase() === segB.root.toLowerCase()
      : segA.root === segB.root;
  if (!sameRoot) return undefined;

  const shared: string[] = [];
  const limit = Math.min(segA.parts.length, segB.parts.length);
  for (let i = 0; i < limit; i++) {
    const pa = segA.parts[i];
    const pb = segB.parts[i];
    if (pa === undefined || pb === undefined) break;
    const eq =
      process.platform === "win32"
        ? pa.toLowerCase() === pb.toLowerCase()
        : pa === pb;
    if (!eq) break;
    shared.push(pa);
  }
  if (shared.length === 0) return undefined;
  return joinPathSegments(segA.root, shared);
}

const GENERIC_HOME_CONTAINERS = new Set([
  "projects",
  "repos",
  "workspace",
  "workspaces",
  "code",
  "src",
  "desktop",
  "documents",
]);

function isPlausibleWorkspacePrefix(
  prefix: string,
  homeDir: string,
  tmpDir: string,
): boolean {
  const { parts } = splitPathSegments(prefix);
  if (parts.length === 0) return false;

  const pKey = normCompareKey(prefix);
  const hKey = normCompareKey(homeDir);
  const tKey = normCompareKey(tmpDir);
  if (pKey === hKey || pKey === tKey) return false;
  if (isSubOrEqualPath(homeDir, prefix) || isSubOrEqualPath(tmpDir, prefix)) {
    return false;
  }

  if (isSubOrEqualPath(prefix, tmpDir)) {
    const tmpParts = splitPathSegments(tmpDir).parts.length;
    return parts.length >= tmpParts + 1;
  }

  if (isSubOrEqualPath(prefix, homeDir)) {
    const homeParts = splitPathSegments(homeDir).parts.length;
    if (parts.length < homeParts + 1) return false;
    if (parts.length === homeParts + 1) {
      const child = parts[homeParts]?.toLowerCase() ?? "";
      if (GENERIC_HOME_CONTAINERS.has(child)) return false;
    }
    return true;
  }

  // Outside HOME and TMPDIR (e.g. `D:\My Project\beequant` or `/srv/my-app`):
  // require at least 2 segments below `/` or `D:\` so sibling repos under a
  // shared parent (`D:\My Project\repoA` and `D:\My Project\repoB`) never
  // collapse into `D:\My Project`.
  return parts.length >= 2;
}

function pickBestVote(votes: ReadonlyMap<string, number>): string | undefined {
  let bestPath: string | undefined;
  let bestScore = -1;
  for (const [candidate, score] of votes) {
    if (score > bestScore) {
      bestScore = score;
      bestPath = candidate;
    }
  }
  return bestPath;
}

/**
 * Infer a session's project `cwd` from its early steps when
 * `antigravity-index.jsonl` has no entry for the conversation.
 */
export function inferAntigravityCwdFromSteps(
  steps: readonly AntigravityStep[],
  homeDir?: string,
): string | undefined {
  const home = canonicalizeLocalPath(homeDir ?? os.homedir()) ?? os.homedir();
  const tmpDir = canonicalizeLocalPath(os.tmpdir()) ?? os.tmpdir();
  const stopKeys = new Set<string>([
    normCompareKey(home),
    normCompareKey(tmpDir),
  ]);

  const primaryCandidates: PathCandidate[] = [];
  const fileUriCandidates: PathCandidate[] = [];
  for (const step of steps) {
    extractCandidatesFromStep(step, primaryCandidates, fileUriCandidates);
  }

  const candidates =
    primaryCandidates.length > 0 ? primaryCandidates : fileUriCandidates;
  if (candidates.length === 0) return undefined;

  const markerVotes = new Map<string, number>();
  const dirEntries: { dir: string; weight: number }[] = [];

  for (const c of candidates) {
    const canon = canonicalizeLocalPath(c.rawPath);
    if (!canon || isIgnoredInternalPath(canon, home)) continue;

    if (c.explicitWorkspace) {
      markerVotes.set(canon, (markerVotes.get(canon) ?? 0) + c.weight);
      continue;
    }

    const inStrRoot = findInStringMarkerRoot(canon, stopKeys);
    if (inStrRoot && !isIgnoredInternalPath(inStrRoot, home)) {
      markerVotes.set(inStrRoot, (markerVotes.get(inStrRoot) ?? 0) + c.weight);
      continue;
    }

    let startDir: string;
    try {
      if (fs.existsSync(canon)) {
        startDir = fs.statSync(canon).isDirectory()
          ? canon
          : path.dirname(canon);
      } else {
        startDir = c.kind === "dir" ? canon : path.dirname(canon);
      }
    } catch {
      startDir = c.kind === "dir" ? canon : path.dirname(canon);
    }

    const markerRoot = walkUpForProjectMarker(startDir, stopKeys);
    if (markerRoot && !isIgnoredInternalPath(markerRoot, home)) {
      markerVotes.set(
        markerRoot,
        (markerVotes.get(markerRoot) ?? 0) + c.weight,
      );
      continue;
    }

    if (isPlausibleWorkspacePrefix(startDir, home, tmpDir)) {
      dirEntries.push({ dir: startDir, weight: c.weight });
    }
  }

  const topMarker = pickBestVote(markerVotes);
  if (topMarker) return topMarker;
  if (dirEntries.length === 0) return undefined;

  // Cluster non-marker directory candidates by longest plausible shared prefix.
  const clusters: { prefix: string; weight: number }[] = [];
  for (const entry of dirEntries) {
    let merged = false;
    for (const cluster of clusters) {
      const lcp = commonDirectoryPrefix(cluster.prefix, entry.dir);
      if (lcp && isPlausibleWorkspacePrefix(lcp, home, tmpDir)) {
        cluster.prefix = canonicalizeLocalPath(lcp) ?? lcp;
        cluster.weight += entry.weight;
        merged = true;
        break;
      }
    }
    if (!merged) {
      clusters.push({ prefix: entry.dir, weight: entry.weight });
    }
  }

  let bestCluster: { prefix: string; weight: number } | undefined;
  for (const cluster of clusters) {
    if (!bestCluster || cluster.weight > bestCluster.weight) {
      bestCluster = cluster;
    }
  }
  return bestCluster?.prefix;
}

// ---------- list ----------

const MAX_LIST_SCAN_LINES = 80;

interface ScannedSessionHead {
  created?: string;
  title?: string;
  inferredCwd?: string;
}

function scanTranscriptHead(
  transcriptPath: string,
  needCwd: boolean,
  needTitle: boolean,
  homeDir?: string,
): ScannedSessionHead {
  let created: string | undefined;
  let title: string | undefined;
  const headSteps: AntigravityStep[] = [];
  const truncatedHeadPatches: PendingPatch[] = [];
  let lineCount = 0;

  readJsonl<AntigravityStep>(transcriptPath, (obj) => {
    const curRecordIdx = lineCount++;
    if (!created && typeof obj.created_at === "string" && obj.created_at) {
      created = obj.created_at;
    }

    if (
      needTitle &&
      !title &&
      obj.type === "USER_INPUT" &&
      obj.source !== "SYSTEM" &&
      typeof obj.content === "string"
    ) {
      const cleaned = cleanAntigravityUserInput(obj.content);
      if (cleaned) title = summarizeTitle(cleaned);
    }

    if (
      needCwd &&
      (obj.type === "USER_INPUT" || obj.type === "PLANNER_RESPONSE")
    ) {
      const copy: AntigravityStep = { ...obj };
      headSteps.push(copy);
      const fields = relevantTruncatedFields(copy, ["content", "tool_calls"]);
      if (fields.length > 0) {
        truncatedHeadPatches.push({
          target: copy,
          fields,
          stepIndex:
            typeof copy.step_index === "number" ? copy.step_index : undefined,
          recordIndex: curRecordIdx,
          patched: false,
        });
      }
    }

    // Stop early as soon as all metadata required for `list` is satisfied.
    if (!needCwd && created && (!needTitle || title)) {
      return "stop";
    }
    if (lineCount >= MAX_LIST_SCAN_LINES) {
      return "stop";
    }
  });

  let inferredCwd: string | undefined;
  if (needCwd && headSteps.length > 0) {
    inferredCwd = inferAntigravityCwdFromSteps(headSteps, homeDir);
    if (!inferredCwd && truncatedHeadPatches.length > 0) {
      patchFromFullTranscript(transcriptPath, truncatedHeadPatches);
      inferredCwd = inferAntigravityCwdFromSteps(headSteps, homeDir);
    }
  }

  return { created, title, inferredCwd };
}

export function antigravityListSessions(
  f: MemFilter,
  _warnings?: MemWarning[],
  options?: AntigravityAdapterOptions,
): MemSessionInfo[] {
  const homeDir = options?.homeDir;
  const locations = discoverAntigravityTranscripts(homeDir);
  if (locations.length === 0) return [];

  const indexById = loadAntigravityIndex(homeDir);
  const out: MemSessionInfo[] = [];

  for (const loc of locations) {
    const idxEntry = indexById.get(loc.conversationId);
    const indexedCwd = idxEntry?.cwd;
    const indexedTitle = idxEntry?.title;

    // Fast path: if `antigravity-index.jsonl` already knows this session's cwd
    // and it doesn't match `f.cwd`, skip reading `transcript.jsonl` altogether!
    if (f.cwd && indexedCwd && !sameProject(indexedCwd, f.cwd)) {
      continue;
    }

    const scanned = scanTranscriptHead(
      loc.transcriptPath,
      indexedCwd === undefined,
      indexedTitle === undefined,
      homeDir,
    );

    const cwd = indexedCwd ?? scanned.inferredCwd;
    if (f.cwd && !sameProject(cwd, f.cwd)) continue;

    const created = scanned.created;
    const updated = new Date(loc.mtimeMs).toISOString();
    if (!inRangeOverlap(created, updated, f)) continue;

    out.push({
      platform: "antigravity",
      id: loc.conversationId,
      title: indexedTitle ?? scanned.title,
      cwd,
      created,
      updated,
      filePath: loc.transcriptPath,
    });
  }

  return out;
}

// ---------- extract / search / collect ----------

export function antigravityExtractDialogue(
  s: MemSessionInfo,
  _warnings?: MemWarning[],
): DialogueTurn[] {
  const steps = readAntigravityDialogueSteps(s.filePath, ["content"]);
  const turns: DialogueTurn[] = [];

  for (const step of steps) {
    if (step.type === "USER_INPUT") {
      if (typeof step.content !== "string") continue;
      const cleaned = cleanAntigravityUserInput(step.content);
      if (cleaned) turns.push({ role: "user", text: cleaned });
    } else if (step.type === "PLANNER_RESPONSE") {
      const cleaned = cleanAssistantContent(step.content);
      if (cleaned) turns.push({ role: "assistant", text: cleaned });
    }
  }

  return turns;
}

export function antigravitySearch(
  s: MemSessionInfo,
  kw: string,
  _warnings?: MemWarning[],
  options?: AntigravitySearchOptions,
): SearchHit {
  const includeThinking = options?.includeThinking ?? true;
  const neededFields: TruncatableField[] = includeThinking
    ? ["content", "thinking"]
    : ["content"];
  const steps = readAntigravityDialogueSteps(s.filePath, neededFields);

  const dialogueTurns: DialogueTurn[] = [];
  const thinkingTurns: DialogueTurn[] = [];

  for (const step of steps) {
    if (step.type === "USER_INPUT") {
      if (typeof step.content !== "string") continue;
      const cleaned = cleanAntigravityUserInput(step.content);
      if (cleaned) dialogueTurns.push({ role: "user", text: cleaned });
    } else if (step.type === "PLANNER_RESPONSE") {
      const cleanedContent = cleanAssistantContent(step.content);
      if (cleanedContent) {
        dialogueTurns.push({ role: "assistant", text: cleanedContent });
      }
      if (
        includeThinking &&
        typeof step.thinking === "string" &&
        step.thinking.trim().length > 0
      ) {
        const cleanedThinking = stripInjectionTags(step.thinking);
        if (cleanedThinking) {
          thinkingTurns.push({
            role: "assistant",
            text: `[thinking] ${cleanedThinking}`,
          });
        }
      }
    }
  }

  const contentHit = searchInDialogue(dialogueTurns, kw);
  if (!includeThinking || thinkingTurns.length === 0) {
    return contentHit;
  }

  const thinkingHit = searchInDialogue(thinkingTurns, kw);
  if (thinkingHit.count === 0) {
    return contentHit;
  }

  // Keep user excerpts first, then spoken assistant excerpts, then `[thinking]`
  // excerpts; preserve `dialogueTurns.length` as denominator so non-matching
  // internal tool-loop thoughts never dilute relevance scoring.
  const userExcerpts: SearchExcerpt[] = contentHit.excerpts.filter(
    (e) => e.role === "user",
  );
  const asstExcerpts: SearchExcerpt[] = [
    ...contentHit.excerpts.filter((e) => e.role === "assistant"),
    ...thinkingHit.excerpts,
  ];
  const mergedExcerpts = [...userExcerpts, ...asstExcerpts].slice(0, 3);
  const totalTurns =
    dialogueTurns.length > 0 ? dialogueTurns.length : thinkingHit.totalTurns;

  return {
    count: contentHit.count + thinkingHit.count,
    userCount: contentHit.userCount,
    asstCount: contentHit.asstCount + thinkingHit.asstCount,
    totalTurns,
    excerpts: mergedExcerpts,
  };
}

/**
 * Single-pass dual-track collector producing both cleaned dialogue turns and
 * `task.py create|start` events from `PLANNER_RESPONSE.tool_calls`
 * (`name === "run_command"` -> `args.CommandLine`) for `--phase` slicing.
 */
export function collectAntigravityTurnsAndEvents(
  s: MemSessionInfo,
  _warnings?: MemWarning[],
): {
  turns: DialogueTurn[];
  events: TaskPyEvent[];
} {
  const steps = readAntigravityDialogueSteps(s.filePath, [
    "content",
    "tool_calls",
  ]);
  const turns: DialogueTurn[] = [];
  const events: TaskPyEvent[] = [];

  for (const step of steps) {
    if (step.type === "USER_INPUT") {
      if (typeof step.content !== "string") continue;
      const cleaned = cleanAntigravityUserInput(step.content);
      if (cleaned) turns.push({ role: "user", text: cleaned });
      continue;
    }

    if (step.type === "PLANNER_RESPONSE") {
      if (Array.isArray(step.tool_calls)) {
        for (const tc of step.tool_calls) {
          if (tc.name !== "run_command") continue;
          const cmd = commandFromAntigravityToolArgs(tc.args);
          if (!cmd) continue;
          const parsedAll = parseTaskPyCommandsAll(cmd);
          for (const parsed of parsedAll) {
            const ev: TaskPyEvent = {
              action: parsed.action,
              timestamp: step.created_at ?? "",
              turnIndex: turns.length,
              ...(parsed.action === "create"
                ? { slug: parsed.slug }
                : { taskDir: parsed.taskDir }),
            };
            events.push(ev);
          }
        }
      }

      const cleaned = cleanAssistantContent(step.content);
      if (cleaned) turns.push({ role: "assistant", text: cleaned });
    }
  }

  return { turns, events };
}
