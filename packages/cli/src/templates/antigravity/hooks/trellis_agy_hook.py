#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Antigravity 2.0 lifecycle bridge hook for Trellis.

Supports four Antigravity 2.0 lifecycle events (invoked with CWD at `.agents/`
or `<plugin_dir>/`):
  - session-start   -> SessionStart
  - pre-invocation  -> PreInvocation
  - pre-tool-use    -> PreToolUse (matcher: "run_command")
  - stop            -> Stop
"""
from __future__ import annotations

import sys

for _stream_name in ("stdin", "stdout", "stderr"):
    _stream = getattr(sys, _stream_name, None)
    _reconf = getattr(_stream, "reconfigure", None)
    if callable(_reconf):
        try:
            _reconf(encoding="utf-8", errors="replace")
        except Exception:
            # Optional stream reconfiguration; keep hook startup non-fatal.
            pass

import hashlib
import json
import os
import queue
import re
import shlex
import subprocess
import tempfile
import threading
import time
import urllib.parse
import warnings
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

warnings.filterwarnings("ignore")

DIR_WORKFLOW = ".trellis"
DIR_WORKFLOWS = "workflows"
DIR_RUNTIME = ".runtime"
DIR_SESSIONS = "sessions"
DIR_SHELL_TICKETS = "shell-tickets"
DIR_AGY_HOOK_STATE = "agy-hook-state"
SHELL_TICKET_TTL_SECONDS = 30
DEFAULT_SKIP_KEYWORD = "no-trellis"
DEFAULT_PRETOOL_MODE = "strict"
_VALID_PRETOOL_MODES = frozenset({"strict", "light", "ticket-only"})
TASK_SESSION_SUBCOMMANDS = {"create", "start", "current", "finish"}
WORKFLOW_ID_RE = re.compile(r"^[A-Za-z0-9_-]+$")

_WORKFLOW_STATE_TAG_RE = re.compile(
    r"\[workflow-state:([A-Za-z0-9_-]+)\]\s*\n(.*?)\n\s*\[/workflow-state:\1\]",
    re.DOTALL,
)

# Optional global flags between `git` and the git subcommand (e.g. `git -C "d:\My Project" status`).
_GIT_OPT = (
    r"(?:\s+(?:"
    r"-C\s+(?:\"[^\"]*\"|'[^']*'|[^\s;&|]+)"
    r"|--(?:git-dir|work-tree)(?:=|\s+)(?:\"[^\"]*\"|'[^']*'|[^\s;&|]+)"
    r"|-c\s+(?:\"[^\"]*\"|'[^']*'|[^\s;&|]+)"
    r"|--no-pager"
    r"|-P"
    r"))*"
)
_GIT_CMD = r"(?:^|[;&|\n]\s*)\bgit" + _GIT_OPT + r"\s+"

_DENY_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(_GIT_CMD + r"reset\b[^;&|\n]*\s--hard(?:\s|$|[;&|])"),
    re.compile(_GIT_CMD + r"clean\b[^;&|\n]*\s(?:-[a-zA-Z]*f[a-zA-Z]*|--force)(?:\s|$|[;&|])"),
    re.compile(_GIT_CMD + r"checkout\s+(?:--\s+)?\.(?:\s|$|[;&|])"),
    re.compile(_GIT_CMD + r"restore\s+(?:(?:--staged|--worktree|-S|-W)\s+)*\.(?:\s|$|[;&|])"),
    re.compile(
        _GIT_CMD
        + r"push\b[^;&|\n]*\s(?:--force(?:-with-lease|-if-includes)?|-f)(?:\s|$|[;&|])"
    ),
    re.compile(r"\bDROP\s+DATABASE\b", re.IGNORECASE),
    re.compile(r"\bTRUNCATE\s+TABLE\b", re.IGNORECASE),
)

_FORCE_ASK_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(_GIT_CMD + r"(?:commit|push|merge|rebase|cherry-pick|tag)\b"),
    re.compile(_GIT_CMD + r"branch\b[^;&|\n]*\s-D(?:\s|$|[;&|])"),
    re.compile(_GIT_CMD + r"stash\s+(?:drop|clear)\b"),
)

_READONLY_GIT_RE = re.compile(
    r"^\s*git"
    + _GIT_OPT
    + r"\s+(?:"
    r"status(?:\s+.*)?|"
    r"diff(?:\s+(?!--output\b).*)?|"
    r"log(?:\s+.*)?|"
    r"show(?:\s+.*)?|"
    r"branch\s+--show-current(?:\s*)?|"
    r"check-ignore(?:\s+.*)?"
    r")\s*$"
)

_ALLOWED_TRELLIS_SCRIPTS = {"task.py", "get_context.py", "get_developer.py"}


def _utc_now() -> str:
    return (
        datetime.now(timezone.utc)
        .replace(microsecond=0)
        .isoformat()
        .replace("+00:00", "Z")
    )


def _string_value(value: Any) -> str | None:
    if isinstance(value, str):
        stripped = value.strip()
        return stripped or None
    return None


def _sanitize_key(raw: str) -> str:
    safe = re.sub(r"[^A-Za-z0-9._-]+", "_", raw.strip())
    safe = safe.strip("._-")
    return safe[:160] if safe else ""


def _hash_value(raw: str) -> str:
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:24]


def _normalize_windows_shell_path(path_str: str) -> str:
    """Normalize URI and MSYS/Cygwin/WSL paths while preserving spaces."""
    if not isinstance(path_str, str) or not path_str:
        return path_str

    p = path_str.strip()
    if p.startswith("file://"):
        parsed = urllib.parse.urlparse(p)
        unquoted = urllib.parse.unquote(parsed.path or "")
        if sys.platform.startswith("win") and re.match(r"^/[A-Za-z]:", unquoted):
            unquoted = unquoted[1:]
        p = unquoted

    if not sys.platform.startswith("win"):
        return p

    if re.match(r"^[A-Za-z]:[\\/]", p):
        return p

    for prefix in (r"^/([A-Za-z])/(.*)", r"^/cygdrive/([A-Za-z])/(.*)", r"^/mnt/([A-Za-z])/(.*)"):
        m = re.match(prefix, p)
        if m:
            drive = m.group(1).upper()
            rest = m.group(2).replace("/", "\\")
            return f"{drive}:\\{rest}"

    return p


def _load_hook_input(timeout_sec: float = 0.2) -> dict[str, Any]:
    """Read stdin JSON on a daemon thread so non-closing runners never hang."""
    result_queue: queue.Queue[str | Exception] = queue.Queue(maxsize=1)

    def _reader() -> None:
        try:
            result_queue.put(sys.stdin.read())
        except Exception as exc:
            result_queue.put(exc)

    thread = threading.Thread(target=_reader, daemon=True)
    thread.start()
    try:
        raw = result_queue.get(timeout=timeout_sec)
    except queue.Empty:
        return {}

    if isinstance(raw, Exception) or not isinstance(raw, str):
        return {}
    stripped = raw.strip()
    if not stripped:
        return {}
    try:
        parsed = json.loads(stripped)
    except (json.JSONDecodeError, ValueError):
        return {}
    return parsed if isinstance(parsed, dict) else {}


def _default_noop_response(event: str) -> dict[str, Any]:
    if event == "pre-tool-use":
        return {"decision": "ask"}
    if event == "stop":
        return {"decision": "stop"}
    return {}


def _is_hooks_disabled() -> bool:
    return (
        os.environ.get("TRELLIS_HOOKS") == "0"
        or os.environ.get("TRELLIS_DISABLE_HOOKS") == "1"
    )


def _is_trellis_project_dir(trellis_dir: Path) -> bool:
    """Distinguish a project `.trellis/` root from global `~/.trellis/` (`mem/`, `.runtime/`)."""
    if not trellis_dir.is_dir():
        return False
    return any(
        (trellis_dir / marker).exists()
        for marker in ("workflow.md", "config.yaml", "scripts", "workflows", "tasks", "spec", "workspace")
    )


def _find_trellis_root_from(start: Path) -> Path | None:
    try:
        cur = start.resolve()
    except OSError:
        return None
    if cur.is_file():
        cur = cur.parent
    while True:
        if _is_trellis_project_dir(cur / DIR_WORKFLOW):
            return cur
        if cur == cur.parent:
            return None
        cur = cur.parent


def _resolve_repo_root(payload: dict[str, Any]) -> Path | None:
    """Locate `.trellis/` walking upward from camelCase `cwd` / `workspacePaths`."""
    candidates: list[str] = []
    cwd = _string_value(payload.get("cwd"))
    if cwd:
        candidates.append(cwd)

    ws_paths = payload.get("workspacePaths")
    if isinstance(ws_paths, list):
        for entry in ws_paths:
            s = _string_value(entry)
            if s:
                candidates.append(s)

    if not candidates:
        try:
            candidates.append(os.getcwd())
        except OSError:
            pass

    for raw in candidates:
        normalized = _normalize_windows_shell_path(raw)
        if not normalized:
            continue
        root = _find_trellis_root_from(Path(normalized))
        if root is not None:
            return root
    return None


def _ensure_scripts_on_syspath(repo_root: Path) -> None:
    scripts_dir = repo_root / DIR_WORKFLOW / "scripts"
    scripts_str = str(scripts_dir)
    if scripts_str not in sys.path:
        sys.path.insert(0, scripts_str)


def _resolve_context_key_pure(payload: dict[str, Any]) -> str | None:
    override = _string_value(os.environ.get("TRELLIS_CONTEXT_ID"))
    if override:
        return _sanitize_key(override) or _hash_value(override)

    for key in ("sessionId", "session_id", "sessionID", "conversationId", "conversation_id", "conversationID"):
        val = _string_value(payload.get(key))
        if val:
            safe = _sanitize_key(val)
            return f"antigravity_{safe}" if safe else f"antigravity_{_hash_value(val)}"

    for key in ("transcriptPath", "transcript_path", "transcript"):
        val = _string_value(payload.get(key))
        if val:
            return f"antigravity_transcript_{_hash_value(val)}"

    env_conv = _string_value(os.environ.get("ANTIGRAVITY_CONVERSATION_ID"))
    if env_conv:
        safe = _sanitize_key(env_conv)
        return f"antigravity_{safe}" if safe else f"antigravity_{_hash_value(env_conv)}"

    return None


def _read_json_dict(path: Path) -> dict[str, Any] | None:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def _write_json_atomic(path: Path, data: dict[str, Any]) -> None:
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp_name = tempfile.mkstemp(
            dir=str(path.parent), prefix=f".{path.name}.", suffix=".tmp"
        )
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                json.dump(data, handle, indent=2, ensure_ascii=False)
                handle.write("\n")
            os.replace(tmp_name, path)
        except Exception:
            try:
                os.unlink(tmp_name)
            except OSError:
                # Best-effort cleanup of temp file.
                pass
    except OSError:
        # Runtime state persistence is non-fatal for hooks.
        pass


def _resolve_task_dir_safe(repo_root: Path, task_ref: str) -> Path | None:
    normalized = task_ref.strip().replace("\\", "/")
    while normalized.startswith("./"):
        normalized = normalized[2:]
    if not normalized:
        return None

    try:
        root = repo_root.resolve()
    except OSError:
        return None

    p = Path(normalized)
    if p.is_absolute():
        candidate = p
    elif normalized.startswith(f"{DIR_WORKFLOW}/"):
        candidate = root / p
    elif normalized.startswith("tasks/"):
        candidate = root / DIR_WORKFLOW / p
    else:
        candidate = root / DIR_WORKFLOW / "tasks" / p

    try:
        resolved = candidate.resolve()
        workflow_real = (root / DIR_WORKFLOW).resolve()
    except OSError:
        return None

    try:
        resolved.relative_to(root)
        return resolved
    except ValueError:
        pass

    try:
        rel = resolved.relative_to(workflow_real)
        return root / DIR_WORKFLOW / rel
    except ValueError:
        return None


def _read_simple_config_values(repo_root: Path) -> tuple[str, str | None, str]:
    """Fast pure-file scan of `.trellis/config.yaml` for hook settings."""
    config_path = repo_root / DIR_WORKFLOW / "config.yaml"
    skip_keyword = DEFAULT_SKIP_KEYWORD
    default_workflow: str | None = None
    pretool_mode = DEFAULT_PRETOOL_MODE
    try:
        lines = config_path.read_text(encoding="utf-8").splitlines()
    except OSError:
        return skip_keyword, default_workflow, pretool_mode

    in_prompt_injection = False
    for raw_line in lines:
        stripped_comment = raw_line.split("#", 1)[0].rstrip()
        if not stripped_comment.strip():
            continue
        indent = len(stripped_comment) - len(stripped_comment.lstrip(" "))
        line = stripped_comment.strip()
        if indent == 0:
            in_prompt_injection = line.startswith("prompt_injection:")
            if line.startswith("default_workflow:"):
                val = line.split(":", 1)[1].strip().strip("\"'")
                if val:
                    default_workflow = val
            elif line.startswith("antigravity_pretool_mode:"):
                val = line.split(":", 1)[1].strip().strip("\"'").lower()
                pretool_mode = val if val in _VALID_PRETOOL_MODES else DEFAULT_PRETOOL_MODE
        elif in_prompt_injection and line.startswith("skip_keyword:"):
            raw_val = line.split(":", 1)[1].strip()
            if raw_val in ('""', "''"):
                skip_keyword = ""
            else:
                skip_keyword = raw_val.strip("\"'")
    return skip_keyword, default_workflow, pretool_mode


def _read_developer_workflow_id(repo_root: Path) -> str | None:
    dev_file = repo_root / DIR_WORKFLOW / ".developer"
    try:
        for line in dev_file.read_text(encoding="utf-8").splitlines():
            stripped = line.strip()
            if stripped.startswith("workflow="):
                val = stripped.split("=", 1)[1].strip()
                return val or None
    except OSError:
        return None
    return None


def _resolve_workflow_pure(
    repo_root: Path,
    task_data: dict[str, Any] | None,
    default_workflow_cfg: str | None,
) -> tuple[str, Path]:
    """Pure-file 4-layer workflow resolution matching `common.workflow_selection`."""
    workflows_dir = repo_root / DIR_WORKFLOW / DIR_WORKFLOWS
    global_wf = repo_root / DIR_WORKFLOW / "workflow.md"

    if isinstance(task_data, dict):
        pin_id = _string_value(task_data.get("workflow"))
        if pin_id and WORKFLOW_ID_RE.match(pin_id):
            pin_file = workflows_dir / f"{pin_id}.md"
            if pin_file.is_file():
                return pin_id, pin_file

    dev_id = _read_developer_workflow_id(repo_root)
    if dev_id and WORKFLOW_ID_RE.match(dev_id):
        dev_file = workflows_dir / f"{dev_id}.md"
        if dev_file.is_file():
            return dev_id, dev_file

    if default_workflow_cfg and WORKFLOW_ID_RE.match(default_workflow_cfg):
        cfg_file = workflows_dir / f"{default_workflow_cfg}.md"
        if cfg_file.is_file():
            return default_workflow_cfg, cfg_file
        return default_workflow_cfg, global_wf

    return "native", global_wf


def _inspect_session_state_pure(
    repo_root: Path,
    context_key: str | None,
    default_workflow_cfg: str | None,
) -> tuple[str | None, str, str, Path, Path | None]:
    """Return `(task_id_or_none, workflow_id, status, workflow_path, task_dir)`."""
    task_dir: Path | None = None
    task_data: dict[str, Any] | None = None
    task_id: str | None = None
    status = "no_task"

    if context_key:
        session_file = repo_root / DIR_WORKFLOW / DIR_RUNTIME / DIR_SESSIONS / f"{context_key}.json"
        session_data = _read_json_dict(session_file)
        task_ref = _string_value((session_data or {}).get("current_task"))
        if task_ref:
            resolved_dir = _resolve_task_dir_safe(repo_root, task_ref)
            if resolved_dir is None or not resolved_dir.is_dir():
                task_id = Path(task_ref.replace("\\", "/")).name or task_ref
                status = "stale_session"
            else:
                task_dir = resolved_dir
                task_json = resolved_dir / "task.json"
                task_data = _read_json_dict(task_json)
                if task_data is None:
                    task_id = resolved_dir.name
                    status = "task_error"
                else:
                    raw_status = _string_value(task_data.get("status"))
                    if not raw_status:
                        task_id = resolved_dir.name
                        status = "task_error"
                    else:
                        task_id = _string_value(task_data.get("id")) or resolved_dir.name
                        status = raw_status

    workflow_id, workflow_path = _resolve_workflow_pure(
        repo_root, task_data, default_workflow_cfg
    )
    return task_id, workflow_id, status, workflow_path, task_dir


def _make_fingerprint(task_id: str | None, workflow_id: str, status: str) -> str:
    return f"{task_id or 'none'}:{workflow_id}:{status}"


def _hook_state_path(repo_root: Path, context_key: str | None) -> Path:
    key = context_key or "default"
    return repo_root / DIR_WORKFLOW / DIR_RUNTIME / DIR_AGY_HOOK_STATE / f"{key}.json"


def _prompt_has_skip_keyword(prompt: str, keyword: str) -> bool:
    if not keyword or not isinstance(prompt, str):
        return False
    pattern = r"(?<![\w-])" + re.escape(keyword) + r"(?![\w-])"
    return re.search(pattern, prompt, re.IGNORECASE) is not None


def _load_breadcrumbs(workflow_path: Path) -> dict[str, str]:
    try:
        content = workflow_path.read_text(encoding="utf-8")
    except OSError:
        return {}
    result: dict[str, str] = {}
    for match in _WORKFLOW_STATE_TAG_RE.finditer(content):
        tag_status = match.group(1)
        body = match.group(2).strip()
        if body:
            result[tag_status] = body
    return result


def _build_breadcrumb_block(
    task_id: str | None,
    workflow_id: str,
    status: str,
    workflow_path: Path,
) -> str:
    templates = _load_breadcrumbs(workflow_path)
    body = templates.get(f"{status}-inline") or templates.get(status)
    if body is None:
        body = "Refer to workflow.md for current step."
    header = (
        f"Status: {status} (workflow: {workflow_id})"
        if task_id is None
        else f"Task: {task_id} ({status}, workflow: {workflow_id})"
    )
    return f"<workflow-state>\n{header}\n{body}\n</workflow-state>"


def _format_git_porcelain_v2(repo_root: Path) -> str:
    """Run a single `git status --porcelain=v2 --branch` for branch + dirty count."""
    try:
        res = subprocess.run(
            ["git", "status", "--porcelain=v2", "--branch"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=3,
            cwd=str(repo_root),
        )
    except (subprocess.TimeoutExpired, FileNotFoundError, PermissionError, OSError):
        return "Git: unavailable."
    if res.returncode != 0:
        return "Git: not a git repository."

    branch = "(detached)"
    dirty = 0
    for line in res.stdout.splitlines():
        if line.startswith("# branch.head "):
            head = line[len("# branch.head ") :].strip()
            if head:
                branch = head
        elif line and not line.startswith("#"):
            dirty += 1
    dirty_text = "clean" if dirty == 0 else f"dirty {dirty} paths"
    return f"Git: branch {branch}; {dirty_text}."


def _extract_phase_index_overview(workflow_path: Path, repo_root: Path) -> str:
    try:
        content = workflow_path.read_text(encoding="utf-8")
    except OSError:
        return "No workflow.md found."

    try:
        rel_wf = workflow_path.resolve().relative_to(repo_root.resolve()).as_posix()
    except (OSError, ValueError):
        rel_wf = ".trellis/workflow.md"

    lines = content.splitlines()
    start_idx: int | None = None
    end_idx = len(lines)
    for idx, raw in enumerate(lines):
        stripped = raw.strip()
        if start_idx is None and stripped == "## Phase Index":
            start_idx = idx
            continue
        if start_idx is not None and stripped.startswith("## "):
            end_idx = idx
            break

    header = [
        "# Development Workflow - Session Summary",
        f"Active guide: `{rel_wf}`. Step detail: `python3 ./.trellis/scripts/get_context.py --mode phase --step <X.Y>`.",
    ]
    if start_idx is None:
        return "\n".join(header)

    section = "\n".join(lines[start_idx:end_idx])
    stripped_section = _WORKFLOW_STATE_TAG_RE.sub("", section)
    stripped_section = re.sub(r"<!--.*?-->", "", stripped_section, flags=re.DOTALL)
    try:
        _ensure_scripts_on_syspath(repo_root)
        from common.workflow_phase import filter_platform, resolve_effective_platform  # type: ignore[import-not-found]

        stripped_section = filter_platform(
            stripped_section, resolve_effective_platform("antigravity", {})
        )
    except Exception:
        stripped_section = re.sub(
            r"^\[(?!/?workflow-state:)/?[^\]\n]+\]\s*\n?",
            "",
            stripped_section,
            flags=re.MULTILINE,
        )
    stripped_section = re.sub(r"\n{3,}", "\n\n", stripped_section).strip()
    if stripped_section:
        header.append("")
        header.append(stripped_section)
    return "\n".join(header)


def _collect_spec_indexes(trellis_dir: Path) -> list[str]:
    paths: list[str] = []
    spec_dir = trellis_dir / "spec"
    if not spec_dir.is_dir():
        return paths

    if (spec_dir / "index.md").is_file():
        paths.append(".trellis/spec/index.md")
    if (spec_dir / "guides" / "index.md").is_file():
        paths.append(".trellis/spec/guides/index.md")

    for sub in sorted(spec_dir.iterdir()):
        if not sub.is_dir() or sub.name.startswith(".") or sub.name == "guides":
            continue
        if (sub / "index.md").is_file():
            paths.append(f".trellis/spec/{sub.name}/index.md")
            continue
        for nested in sorted(sub.iterdir()):
            if nested.is_dir() and (nested / "index.md").is_file():
                paths.append(f".trellis/spec/{sub.name}/{nested.name}/index.md")
    return paths


def _antigravity_mem_index_path() -> Path:
    trellis_home = _string_value(os.environ.get("TRELLIS_HOME"))
    if trellis_home:
        return Path(trellis_home) / "mem" / "antigravity-index.jsonl"
    return Path.home() / ".trellis" / "mem" / "antigravity-index.jsonl"


def _update_antigravity_mem_index(repo_root: Path, payload: dict[str, Any]) -> None:
    """Append or update `{conversationId, cwd, transcriptPath, updatedAt}`."""
    conv_id = _string_value(payload.get("conversationId"))
    if not conv_id:
        return

    index_path = _antigravity_mem_index_path()
    entry: dict[str, Any] = {
        "conversationId": conv_id,
        "cwd": str(repo_root),
        "transcriptPath": _string_value(payload.get("transcriptPath")) or "",
        "updatedAt": _utc_now(),
    }

    rows: list[dict[str, Any]] = []
    replaced = False
    try:
        if index_path.is_file():
            for raw_line in index_path.read_text(encoding="utf-8", errors="replace").splitlines():
                s = raw_line.strip()
                if not s:
                    continue
                try:
                    item = json.loads(s)
                except (json.JSONDecodeError, ValueError):
                    continue
                if isinstance(item, dict):
                    if item.get("conversationId") == conv_id:
                        rows.append(entry)
                        replaced = True
                    else:
                        rows.append(item)
        if not replaced:
            rows.append(entry)

        index_path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp_name = tempfile.mkstemp(
            dir=str(index_path.parent), prefix=".agy-idx.", suffix=".tmp"
        )
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                for row in rows:
                    handle.write(json.dumps(row, ensure_ascii=False) + "\n")
            os.replace(tmp_name, index_path)
        except Exception:
            try:
                os.unlink(tmp_name)
            except OSError:
                # Best-effort cleanup of temp index file.
                pass
    except OSError:
        # Index maintenance is optional and must never break SessionStart.
        pass


def _rel_posix(repo_root: Path, target: Path) -> str:
    try:
        return target.resolve().relative_to(repo_root.resolve()).as_posix()
    except (OSError, ValueError):
        try:
            return target.relative_to(repo_root).as_posix()
        except ValueError:
            return target.as_posix()


def _handle_session_start(repo_root: Path, payload: dict[str, Any]) -> dict[str, Any]:
    trellis_dir = repo_root / DIR_WORKFLOW
    _ensure_scripts_on_syspath(repo_root)

    context_key = _resolve_context_key_pure(payload)
    _, default_wf_cfg, _ = _read_simple_config_values(repo_root)
    task_id, workflow_id, status, workflow_path, task_dir = _inspect_session_state_pure(
        repo_root, context_key, default_wf_cfg
    )

    try:
        from common.active_task import resolve_active_task, resolve_context_key  # type: ignore[import-not-found]

        resolved_key = resolve_context_key(payload, platform="antigravity")
        if resolved_key:
            context_key = resolved_key
        active = resolve_active_task(repo_root, payload, platform="antigravity")
    except Exception:
        active = None

    try:
        from common.workflow_selection import resolve_workflow_selection  # type: ignore[import-not-found]

        workflow_id, workflow_path = resolve_workflow_selection(
            repo_root, payload, platform="antigravity"
        )
    except Exception:
        # Fall back to pure-file workflow selection computed above.
        pass

    developer: str | None = None
    task_count: int | None = None
    try:
        from common.paths import get_developer, get_tasks_dir  # type: ignore[import-not-found]
        from common.tasks import iter_active_tasks  # type: ignore[import-not-found]

        developer = get_developer(repo_root)
        task_count = sum(1 for _ in iter_active_tasks(get_tasks_dir(repo_root)))
    except Exception:
        # Developer/task count summary is optional.
        pass

    spec_indexes = _collect_spec_indexes(trellis_dir)
    git_line = _format_git_porcelain_v2(repo_root)

    state_lines = [
        f"Developer: {developer or '(not initialized)'}",
        git_line,
        f"Active workflow: {workflow_id} ({_rel_posix(repo_root, workflow_path)})",
    ]
    if task_dir is not None and task_id is not None:
        rel_task = _rel_posix(repo_root, task_dir)
        state_lines.append(f"Current task: {rel_task}; status={status}.")
    elif status.startswith("stale_") and task_id:
        state_lines.append(f"Current task: {task_id} (stale pointer).")
    elif status == "task_error" and task_id:
        state_lines.append(f"Current task: {task_id} (unreadable task.json).")
    else:
        state_lines.append("Current task: none.")

    if task_count is not None:
        state_lines.append(f"Active tasks: {task_count} total.")
    if spec_indexes:
        state_lines.append(f"Spec indexes: {len(spec_indexes)} available.")

    work_summary = ""
    try:
        from common.packages_context import get_work_context_text  # type: ignore[import-not-found]

        task_ref = active.task_path if active and active.task_path else ""
        work_summary = get_work_context_text(
            repo_root, task_dir=task_ref, summary=True
        )
    except Exception:
        work_summary = ""

    spec_block = ""
    if spec_indexes:
        spec_block = "## Available spec indexes (read on demand)\n" + "\n".join(
            f"- {p}" for p in spec_indexes
        )

    breadcrumb = _build_breadcrumb_block(task_id, workflow_id, status, workflow_path)
    workflow_overview = _extract_phase_index_overview(workflow_path, repo_root)

    sections = [
        "<session-context>\nTrellis Antigravity 2.0 SessionStart context loaded. Follow active workflow and load detailed specs on demand.\n</session-context>",
        "<current-state>\n" + "\n".join(state_lines) + "\n</current-state>",
        "<trellis-workflow>\n" + workflow_overview + "\n</trellis-workflow>",
    ]

    guideline_parts: list[str] = []
    if work_summary:
        guideline_parts.append(work_summary)
    if spec_block:
        guideline_parts.append(spec_block)
    if guideline_parts:
        sections.append("<guidelines>\n" + "\n\n".join(guideline_parts) + "\n</guidelines>")

    sections.append(breadcrumb)

    fingerprint = _make_fingerprint(task_id, workflow_id, status)
    _write_json_atomic(
        _hook_state_path(repo_root, context_key),
        {
            "last_fingerprint": fingerprint,
            "task_id": task_id,
            "workflow_id": workflow_id,
            "status": status,
            "injected_specs": [],
            "updated_at": _utc_now(),
        },
    )
    _update_antigravity_mem_index(repo_root, payload)

    return {
        "injectSteps": [
            {
                "systemMessage": {
                    "systemMessage": "\n\n".join(sections),
                }
            }
        ]
    }


def _collect_prompt_spec_hints(
    repo_root: Path,
    prompt: str,
    already_injected: set[str] | None = None,
) -> tuple[str, list[str]]:
    """Optionally resolve lightweight path-matched spec pointers via `spec_match.py`."""
    if not prompt or ("/" not in prompt and "\\" not in prompt):
        return "", []
    candidates = re.findall(r"[A-Za-z0-9_./\\-]+\.[A-Za-z0-9]{1,8}", prompt)
    if not candidates:
        return "", []
    try:
        _ensure_scripts_on_syspath(repo_root)
        from common.spec_match import match_specs_for_file  # type: ignore[import-not-found]
    except Exception:
        return "", []

    matched_specs: list[str] = []
    matched_paths: list[str] = []
    seen: set[str] = set(already_injected or ())
    for raw_path in candidates[:8]:
        cleaned = raw_path.strip(".,:;()[]\"'")
        norm_cleaned = cleaned.replace("\\", "/")
        while norm_cleaned.startswith("./"):
            norm_cleaned = norm_cleaned[2:]
        if not norm_cleaned or norm_cleaned.startswith(".trellis/"):
            continue
        for match in match_specs_for_file(repo_root, cleaned):
            if match.rel_path not in seen:
                seen.add(match.rel_path)
                matched_paths.append(match.rel_path)
                desc = f" — {match.description}" if match.description else ""
                matched_specs.append(f"- {match.rel_path}{desc}")
    if not matched_specs:
        return "", []
    return (
        "<spec-hints>\nPath-matched specs (read before editing):\n"
        + "\n".join(matched_specs)
        + "\n</spec-hints>",
        matched_paths,
    )


def _handle_pre_invocation(repo_root: Path, payload: dict[str, Any]) -> dict[str, Any]:
    skip_keyword, default_wf_cfg, _ = _read_simple_config_values(repo_root)
    prompt = _string_value(payload.get("lastUserInput")) or _string_value(payload.get("prompt")) or ""
    if _prompt_has_skip_keyword(prompt, skip_keyword):
        return {}

    context_key = _resolve_context_key_pure(payload)
    task_id, workflow_id, status, workflow_path, task_dir = _inspect_session_state_pure(
        repo_root, context_key, default_wf_cfg
    )
    fingerprint = _make_fingerprint(task_id, workflow_id, status)

    state_file = _hook_state_path(repo_root, context_key)
    prev_state = _read_json_dict(state_file)
    fingerprint_changed = (
        prev_state is None or prev_state.get("last_fingerprint") != fingerprint
    )

    raw_prev_specs = prev_state.get("injected_specs") if isinstance(prev_state, dict) else None
    injected_specs: list[str] = (
        [s for s in raw_prev_specs if isinstance(s, str)]
        if isinstance(raw_prev_specs, list)
        else []
    )

    parts: list[str] = []
    if fingerprint_changed:
        parts.append(_build_breadcrumb_block(task_id, workflow_id, status, workflow_path))
        if task_dir is not None:
            try:
                _ensure_scripts_on_syspath(repo_root)
                from common.packages_context import get_work_context_text  # type: ignore[import-not-found]

                rel_task = _rel_posix(repo_root, task_dir)
                work_text = get_work_context_text(repo_root, task_dir=rel_task, summary=True)
                if work_text:
                    parts.append(f"<work-context>\n{work_text}\n</work-context>")
            except Exception:
                # Optional work-context summary; breadcrumb alone is sufficient.
                pass

    spec_hints, new_specs = _collect_prompt_spec_hints(
        repo_root, prompt, already_injected=set(injected_specs)
    )
    if spec_hints:
        parts.append(spec_hints)

    if not fingerprint_changed and not new_specs:
        return {}

    updated_specs = injected_specs + [s for s in new_specs if s not in injected_specs]
    _write_json_atomic(
        state_file,
        {
            "last_fingerprint": fingerprint,
            "task_id": task_id,
            "workflow_id": workflow_id,
            "status": status,
            "injected_specs": updated_specs,
            "updated_at": _utc_now(),
        },
    )

    return {
        "injectSteps": [
            {
                "systemMessage": {
                    "systemMessage": "\n\n".join(parts),
                }
            }
        ]
    }


def _extract_command_line(payload: dict[str, Any]) -> str:
    tool_call = payload.get("toolCall")
    if isinstance(tool_call, dict):
        args = tool_call.get("args")
        if isinstance(args, str):
            try:
                args = json.loads(args)
            except (json.JSONDecodeError, ValueError):
                args = None
        if isinstance(args, dict):
            cmd = _string_value(args.get("CommandLine")) or _string_value(args.get("command"))
            if cmd:
                return cmd

    for key in ("tool_input", "toolInput"):
        ti = payload.get(key)
        if isinstance(ti, dict):
            cmd = _string_value(ti.get("CommandLine")) or _string_value(ti.get("command"))
            if cmd:
                return cmd

    return _string_value(payload.get("CommandLine")) or _string_value(payload.get("command")) or ""


def _has_unquoted_shell_operators(cmd: str) -> bool:
    """Detect command chaining, pipes, redirection, or subshells outside quotes."""
    in_single = False
    in_double = False
    escaped = False
    length = len(cmd)
    i = 0
    while i < length:
        ch = cmd[i]
        if escaped:
            escaped = False
            i += 1
            continue
        if ch == "\\" and not in_single:
            escaped = True
            i += 1
            continue
        if ch == "'" and not in_double:
            in_single = not in_single
            i += 1
            continue
        if ch == '"' and not in_single:
            in_double = not in_double
            i += 1
            continue
        if not in_single and not in_double:
            if ch in (";", "|", "&", ">", "<", "`", "\n", "\r"):
                return True
            if ch == "$" and i + 1 < length and cmd[i + 1] == "(":
                return True
        i += 1
    return False


def _split_command_segments(cmd: str) -> list[str]:
    return [seg.strip() for seg in re.split(r"[;&|\n]+", cmd) if seg.strip()]


def _segment_touches_committing_trellis_script(segment: str) -> bool:
    try:
        tokens = shlex.split(segment, posix=os.name != "nt")
    except ValueError:
        tokens = segment.split()

    cleaned = [t.strip("\"'") for t in tokens]
    for idx, tok in enumerate(cleaned):
        name = Path(tok.replace("\\", "/")).name
        if name == "add_session.py":
            if "--no-commit" not in cleaned[idx + 1 :]:
                return True
        if name == "task.py" and idx + 1 < len(cleaned):
            sub = cleaned[idx + 1]
            if sub == "archive" and "--no-commit" not in cleaned[idx + 2 :]:
                return True
    return False


def _is_python_invoker(token: str) -> bool:
    base = Path(token.strip("\"'").replace("\\", "/")).name.lower()
    if base.endswith(".exe"):
        base = base[:-4]
    return bool(re.match(r"^(?:python(?:3(?:\.\d+)?)?|py)$", base))


def _parse_single_trellis_script_call(
    cmd: str,
    repo_root: Path,
) -> tuple[str, list[str]] | None:
    """If `cmd` is a single safe local `.trellis/scripts/{task,get_context,get_developer}.py` call, return `(script_name, rest_args)`."""
    try:
        tokens = shlex.split(cmd, posix=os.name != "nt")
    except ValueError:
        return None
    if len(tokens) < 2:
        return None

    first = tokens[0].strip("\"'")
    if not _is_python_invoker(first):
        return None

    idx = 1
    while idx < len(tokens):
        tok = tokens[idx].strip("\"'")
        if tok in ("-3", "-u", "-B", "-S", "-E"):
            idx += 1
            continue
        if tok in ("-X", "-W") and idx + 1 < len(tokens):
            idx += 2
            continue
        if tok.startswith(("-X", "-W")) and len(tok) > 2:
            idx += 1
            continue
        break

    if idx >= len(tokens):
        return None

    script_raw = _normalize_windows_shell_path(tokens[idx].strip("\"'"))
    script_norm = script_raw.replace("\\", "/")
    while script_norm.startswith("./"):
        script_norm = script_norm[2:]

    script_path = Path(script_raw)
    if script_path.is_absolute():
        try:
            rel = script_path.resolve().relative_to(repo_root.resolve()).as_posix()
        except (OSError, ValueError):
            return None
    else:
        rel = script_norm

    if not rel.startswith(".trellis/scripts/"):
        return None
    script_name = Path(rel).name
    if script_name not in _ALLOWED_TRELLIS_SCRIPTS:
        return None
    if rel != f".trellis/scripts/{script_name}":
        return None

    rest_args = [t.strip("\"'") for t in tokens[idx + 1 :]]
    return script_name, rest_args


def _repo_has_native_agy_env(repo_root: Path) -> bool:
    active_task_py = repo_root / DIR_WORKFLOW / "scripts" / "common" / "active_task.py"
    try:
        return "ANTIGRAVITY_CONVERSATION_ID" in active_task_py.read_text(encoding="utf-8")
    except OSError:
        return False


def _cleanup_expired_shell_tickets(repo_root: Path, now: float | None = None) -> None:
    ticket_dir = repo_root / DIR_WORKFLOW / DIR_RUNTIME / DIR_SHELL_TICKETS
    if not ticket_dir.is_dir():
        return
    current_time = now if now is not None else time.time()
    for ticket_path in ticket_dir.glob("*.json"):
        data = _read_json_dict(ticket_path)
        if data is None:
            continue
        expires_at = data.get("expires_at_epoch")
        created_at = data.get("created_at_epoch")
        expired = False
        if isinstance(expires_at, (int, float)) and expires_at < current_time:
            expired = True
        elif isinstance(created_at, (int, float)) and (
            current_time - created_at > SHELL_TICKET_TTL_SECONDS
        ):
            expired = True
        if expired:
            try:
                ticket_path.unlink()
            except OSError:
                # Best-effort ticket cleanup.
                pass


def _write_shell_ticket(
    repo_root: Path,
    payload: dict[str, Any],
    context_key: str,
    cmd: str,
    subcommand: str,
    rest_args: list[str],
) -> None:
    now = time.time()
    _cleanup_expired_shell_tickets(repo_root, now)
    ticket_dir = repo_root / DIR_WORKFLOW / DIR_RUNTIME / DIR_SHELL_TICKETS
    try:
        ticket_dir.mkdir(parents=True, exist_ok=True)
    except OSError:
        return

    item: dict[str, str] = {"name": subcommand}
    if subcommand == "start":
        task_ref = next((a for a in rest_args if not a.startswith("-")), None)
        if task_ref:
            item["task_ref"] = task_ref

    digest = hashlib.sha256(f"{context_key}\0{cmd}\0{now}".encode("utf-8")).hexdigest()[:16]
    ticket_path = ticket_dir / f"{int(now * 1000)}-{digest}.json"
    _write_json_atomic(
        ticket_path,
        {
            "platform": "antigravity",
            "context_key": context_key,
            "conversation_id": _string_value(payload.get("conversationId")),
            "cwd": str(repo_root),
            "host_cwd": _string_value(payload.get("cwd")),
            "command": cmd,
            "subcommands": [item],
            "created_at_epoch": now,
            "expires_at_epoch": now + SHELL_TICKET_TTL_SECONDS,
        },
    )


def _handle_pre_tool_use(repo_root: Path, payload: dict[str, Any]) -> dict[str, Any]:
    cmd = _extract_command_line(payload)
    if not cmd:
        return {"decision": "ask"}

    _, _, pretool_mode = _read_simple_config_values(repo_root)

    # Tier 1: Hard deny destructive worktree, force-push, and DB wipe commands.
    if pretool_mode in ("strict", "light"):
        for pattern in _DENY_PATTERNS:
            if pattern.search(cmd):
                return {
                    "decision": "deny",
                    "reason": "Blocked by Trellis safety gate: destructive worktree, force-push, or database wipe operation is forbidden.",
                }

    # Tier 2: Force user confirmation for Git write/history operations & committing archives.
    if pretool_mode == "strict":
        for pattern in _FORCE_ASK_PATTERNS:
            if pattern.search(cmd):
                return {
                    "decision": "force_ask",
                    "reason": "Trellis safety gate: Git write/history operations require explicit user authorization.",
                }
        for segment in _split_command_segments(cmd):
            if _segment_touches_committing_trellis_script(segment):
                return {
                    "decision": "force_ask",
                    "reason": "Trellis safety gate: archiving or recording a session with auto-commit requires explicit user authorization (or pass --no-commit).",
                }

    # Tier 3: Allow pure single-command read-only Git or local Trellis helper scripts.
    if not _has_unquoted_shell_operators(cmd):
        if _READONLY_GIT_RE.match(cmd):
            return {"decision": "allow"}

        trellis_call = _parse_single_trellis_script_call(cmd, repo_root)
        if trellis_call is not None:
            script_name, script_args = trellis_call
            response: dict[str, Any] = {"decision": "allow"}
            if script_name == "task.py" and script_args:
                sub = script_args[0]
                rest = script_args[1:]
                context_key = _resolve_context_key_pure(payload)
                if sub in TASK_SESSION_SUBCOMMANDS and context_key:
                    _write_shell_ticket(repo_root, payload, context_key, cmd, sub, rest)
                    if (
                        not _repo_has_native_agy_env(repo_root)
                        and "TRELLIS_CONTEXT_ID" not in cmd
                    ):
                        needs_env_inject = (
                            sub == "create" and "--no-start" not in rest
                        ) or (
                            sub == "start"
                            and bool(rest)
                            and rest[0].startswith("-")
                        )
                        if needs_env_inject:
                            if os.name == "nt":
                                rewritten = f"$env:TRELLIS_CONTEXT_ID='{context_key}'; {cmd}"
                            else:
                                rewritten = f"TRELLIS_CONTEXT_ID='{context_key}' {cmd}"
                            response["overwrite"] = {"CommandLine": rewritten}
            return response

    # Tier 4: Default fallback respects user's permission settings & Always Allow cache.
    return {"decision": "ask"}


def _handle_stop(repo_root: Path, payload: dict[str, Any]) -> dict[str, Any]:
    _cleanup_expired_shell_tickets(repo_root)

    if (
        payload.get("continuationActive")
        or payload.get("terminationReason") != "NO_TOOL_CALL"
        or not payload.get("fullyIdle")
    ):
        return {"decision": "stop"}

    context_key = _resolve_context_key_pure(payload)
    if not context_key:
        return {"decision": "stop"}

    session_file = (
        repo_root / DIR_WORKFLOW / DIR_RUNTIME / DIR_SESSIONS / f"{context_key}.json"
    )
    session_data = _read_json_dict(session_file)
    task_ref = _string_value((session_data or {}).get("current_task"))
    if not task_ref:
        return {"decision": "stop"}

    task_dir = _resolve_task_dir_safe(repo_root, task_ref)
    if task_dir is None or not task_dir.is_dir():
        return {"decision": "stop"}

    task_json = task_dir / "task.json"
    if not task_json.is_file():
        return {"decision": "stop"}

    try:
        parsed = json.loads(task_json.read_text(encoding="utf-8"))
        if not isinstance(parsed, dict):
            raise ValueError("task.json root must be a JSON object")
    except (json.JSONDecodeError, ValueError):
        return {
            "decision": "continue",
            "reason": f"Active task metadata ({task_ref}/task.json) has malformed JSON syntax; repair it to a valid JSON object before finishing.",
        }
    except OSError:
        return {"decision": "stop"}

    return {"decision": "stop"}


def _normalize_event_name(raw_arg: str | None, payload: dict[str, Any]) -> str:
    if raw_arg:
        lowered = raw_arg.strip().lower()
        mapping = {
            "session-start": "session-start",
            "sessionstart": "session-start",
            "pre-invocation": "pre-invocation",
            "preinvocation": "pre-invocation",
            "pre-tool-use": "pre-tool-use",
            "pretooluse": "pre-tool-use",
            "stop": "stop",
        }
        if lowered in mapping:
            return mapping[lowered]

    hook_event = (_string_value(payload.get("hookEventName")) or "").lower()
    return {
        "sessionstart": "session-start",
        "preinvocation": "pre-invocation",
        "pretooluse": "pre-tool-use",
        "stop": "stop",
    }.get(hook_event, "")


def main() -> int:
    payload = _load_hook_input()
    arg_event = sys.argv[1] if len(sys.argv) > 1 else None
    event = _normalize_event_name(arg_event, payload)

    if _is_hooks_disabled():
        print(json.dumps(_default_noop_response(event), ensure_ascii=False), flush=True)
        return 0

    repo_root = _resolve_repo_root(payload)
    if repo_root is None:
        print(json.dumps(_default_noop_response(event), ensure_ascii=False), flush=True)
        return 0

    try:
        if event == "session-start":
            out = _handle_session_start(repo_root, payload)
        elif event == "pre-invocation":
            out = _handle_pre_invocation(repo_root, payload)
        elif event == "pre-tool-use":
            out = _handle_pre_tool_use(repo_root, payload)
        elif event == "stop":
            out = _handle_stop(repo_root, payload)
        else:
            out = {}
    except Exception:
        out = _default_noop_response(event)

    print(json.dumps(out, ensure_ascii=False), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
