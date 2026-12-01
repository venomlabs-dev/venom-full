"""Venom reminders for Hermes Agent.

Adds short Venom guidance to the model's context at the right moments. The texts
come from guidance.json, the same file every Venom agent package shares.

Hermes hook            What it adds
pre_llm_call           session start text on the first turn of a session, the subagent text in
                       a subagent, and the compaction text on the first turn after a compaction
post_tool_call         notes commits, pushes, pull requests, merges, releases and deploys after
                       a shell command, and clears the pending question when Venom is logged to;
                       signed in, tells Venom which task this session reads or writes and which
                       files it edits, and keeps what Venom answers for the tool result
transform_tool_result  appends the milestone note (or Venom's answer) to the result the model reads
pre_verify             asks once before finishing, after a merge, release, workflow, deploy or
                       publish with no Venom log call after it
post_compaction        remembers that the session was compacted

Every callback catches its own errors and returns None, so Venom never breaks a turn.
"""

from __future__ import annotations

import json
import logging
import os
import re
import subprocess
import threading
import time
from pathlib import Path
from typing import Any, Callable, Dict, Optional

logger = logging.getLogger(__name__)

GUIDANCE_PATH = Path(__file__).resolve().parent / "guidance.json"
CORE_PATH = Path(__file__).resolve().parent / "hooks" / "venom-hook.sh"


def signed_in_text(session_id: str) -> str:
    """The session-start text from the shared script (venom-hook.sh
    session-start): the Venom server's text when signed in (projects, mentions,
    where to find the task), otherwise the fixed text and, once a day, how to
    sign in. "" on any failure; the script caps its own wait at about 3 seconds."""
    env = dict(
        os.environ,
        VENOM_HOOK_FORMAT="text",
        VENOM_HOOK_SESSION=session_id or "",
        VENOM_HOOK_AGENT="hermes",
    )
    try:
        done = subprocess.run(
            ["sh", str(CORE_PATH), "session-start"],
            input="",
            capture_output=True,
            text=True,
            timeout=5,
            env=env,
        )
    except (OSError, subprocess.SubprocessError):
        return ""
    return done.stdout.strip() if done.returncode == 0 else ""


def report_tool(session_id: str, tool_name: str, args: Any, result: Any) -> str:
    """After a Venom task read or write, or a file edit: the shared script
    (venom-hook.sh post-tool) tells Venom which task this session is on and
    which files it changes, and returns what Venom answers (another of the
    user's sessions on the task or the file). "" when signed out or on any
    failure; the script caps each call at about 3 seconds."""
    if not isinstance(result, str):
        try:
            result = json.dumps(result)
        except (TypeError, ValueError):
            result = ""
    payload = json.dumps(
        {"tool_name": tool_name, "tool_input": args if isinstance(args, dict) else {}, "tool_response": result}
    )
    env = dict(
        os.environ,
        VENOM_HOOK_FORMAT="text",
        VENOM_HOOK_SESSION=session_id or "",
        VENOM_HOOK_AGENT="hermes",
        VENOM_HOOK_TOOL=str(tool_name or ""),
    )
    try:
        done = subprocess.run(
            ["sh", str(CORE_PATH), "post-tool"],
            input=payload,
            capture_output=True,
            text=True,
            timeout=5,
            env=env,
        )
    except (OSError, subprocess.SubprocessError):
        return ""
    return done.stdout.strip() if done.returncode == 0 else ""


SHELL_TOOLS = {"terminal", "shell", "bash", "execute_command"}
# Venom tools whose reply names the task, and Hermes's file-editing tools.
TASK_TOOLS = ("append_task_log", "append_project_log", "edit_log_entry", "read_task", "create_task", "save_artifact")
EDIT_TOOLS = {"write_file", "patch"}
STOP_EXPIRY_MINUTES = 60
LOG_TOOLS = ("append_task_log", "append_project_log", "edit_log_entry")

# Checked in this order, like shared/venom-hook.sh: outcomes outrank the steps to them.
_ORDER = ("merge", "release", "workflow", "deploy", "publish", "commit", "push", "pr", "issue")
# A command starts after a separator, then optional VAR=value assignments and sudo, time,
# then, do, else, exec, nohup, command or ! (as in the shared script).
_S = r"(?:^|[;&|({]\s*)(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S*|sudo|time|then|do|else|exec|nohup|command|!)\s+)*"
_E = r"(?=[\s;&|)}]|$)"
_G = _S + r"git(?:\s+(?:-[Cc]\s+\S+|-\S+))*\s+"
_H = _S + r"gh(?:\s+(?:-R\s*\S+|--repo[= ]\S+))*\s+"
_PATTERNS = {
    "commit": _G + r"commit" + _E,
    "push": _G + r"push" + _E,
    "pr": _H + r"pr\s+create" + _E,
    "merge": _H + r"pr\s+merge" + _E,
    "release": _H + r"release\s+create" + _E,
    "issue": _H + r"issue\s+close" + _E,
    "workflow": _H + r"workflow\s+run" + _E,
    "deploy": (
        _S + r"(?:npx\s+)?(?:(?:vercel|netlify|fly|flyctl|firebase|wrangler|cdk|serverless|sls)\s+(?:[^;&|]*\s)?deploy"
        + _E + r"|vercel\s+(?:[^;&|]*\s)?--prod" + _E + r")"
        + "|" + _S + r"(?:terraform\s+apply|kubectl\s+apply|helm\s+upgrade)" + _E
    ),
    "publish": _S + r"(?:(?:npm|pnpm|yarn|cargo)\s+publish|docker\s+push|twine\s+upload)" + _E,
}
_COMPILED = {kind: re.compile(p) for kind, p in _PATTERNS.items()}
_ESCAPED_QUOTES = re.compile(r'\\"(?:[^"\\]|\\.)*\\"')
_DOUBLE_QUOTES = re.compile(r'"[^"]*"')
_SINGLE_QUOTES = re.compile(r"'[^']*'")


def load_guidance(path: Path = GUIDANCE_PATH) -> Dict[str, Any]:
    with open(path, encoding="utf-8") as handle:
        return json.load(handle)


def milestone(command: Any) -> Optional[str]:
    """The milestone a shell command reaches, or None. Quoted text is data."""
    if not isinstance(command, str):
        return None
    line = command.split("<<", 1)[0]  # a heredoc body is data
    line = _ESCAPED_QUOTES.sub("", line)
    line = _DOUBLE_QUOTES.sub("", line)
    line = _SINGLE_QUOTES.sub("", line)
    line = line.replace("\r", "").replace("\n", ";")
    if "--dry-run" in line or "--help" in line:  # not a milestone
        return None
    for kind in _ORDER:
        if _COMPILED[kind].search(line):
            return kind
    return None


class Venom:
    """Per-process memory of what each session has been told."""

    def __init__(
        self,
        guidance: Dict[str, Any],
        clock: Callable[[], float] = time.monotonic,
        signed_in: Callable[[str], str] = signed_in_text,
        report: Callable[[str, str, Any, Any], str] = report_tool,
    ):
        self.g = guidance
        self.clock = clock
        self.signed_in = signed_in
        self.report = report
        self.lock = threading.Lock()
        self.told: set = set()
        self.compacted: set = set()
        self.pending: Dict[str, tuple] = {}  # session -> (kind, time)
        self.last_milestone: Dict[str, float] = {}
        self.last_stop: Dict[str, float] = {}
        self.notes: Dict[str, str] = {}

    def _what(self, kind: str) -> str:
        return self.g["milestones"].get(kind, "you finished a step")

    def _recent(self, table: Dict[str, float], key: str, minutes: float) -> bool:
        last = table.get(key)
        return last is not None and self.clock() - last < minutes * 60

    # pre_llm_call
    def before_turn(self, session_id: str, parent_session_id: str = "", is_first_turn: bool = False) -> Optional[str]:
        sid = session_id or ""
        parts = []
        first = False
        with self.lock:
            if sid not in self.told:
                self.told.add(sid)
                first = not parent_session_id
                if parent_session_id:
                    parts.append(self.g["subagent"])
            if sid in self.compacted:
                self.compacted.discard(sid)
                parts.append(self.g["compacted"])
        if first:
            # Signed in, the Venom server's text with the person's projects
            # and mentions (outside the lock; the script waits about 3 seconds
            # at most); otherwise the fixed text.
            parts.insert(0, self.signed_in(sid) or self.g["session_start"])
        return "\n\n".join(parts) or None

    # post_compaction
    def after_compaction(self, session_id: str, old_session_id: str = "") -> None:
        with self.lock:
            for sid in (session_id, old_session_id):
                if sid:
                    self.compacted.add(sid)
                    self.told.add(sid)  # a compacted session already had its start

    # post_tool_call
    def after_tool(
        self, session_id: str, tool_name: str, args: Any, call_id: str = "", ok: bool = True, result: Any = None
    ) -> None:
        sid = session_id or ""
        haystack = str(tool_name or "")
        if haystack.startswith("tool_") or haystack == "mcp_tool_call":
            haystack += " " + str(args)[:2000]
        if any(name in haystack for name in LOG_TOOLS):
            with self.lock:
                self.pending.pop(sid, None)
        if any(name in haystack for name in TASK_TOOLS) or tool_name in EDIT_TOOLS:
            # Which task this session is on and which files it edits (outside
            # the lock: the script waits about 3 seconds at most). A generic
            # MCP call names its server and tool in its arguments.
            name = str(tool_name or "")
            if name == "mcp_tool_call" and isinstance(args, dict):
                server = args.get("server") or args.get("server_name") or ""
                inner = args.get("tool") or args.get("tool_name") or args.get("name") or ""
                name = f"mcp__{server}__{inner}" if inner else name
            note = self.report(sid, name, args, result) if ok else ""
            if note:
                with self.lock:
                    key = call_id or f"{sid}:last"
                    self.notes[key] = f"{self.notes[key]}\n\n{note}" if key in self.notes else note
            return
        if not ok or tool_name not in SHELL_TOOLS or not isinstance(args, dict):
            return
        kind = milestone(args.get("command") or args.get("cmd"))
        if not kind:
            return
        with self.lock:
            if kind in self.g["stop_kinds"]:
                self.pending[sid] = (kind, self.clock())
            key = f"{sid}:{kind}"
            if self._recent(self.last_milestone, key, self.g["milestone_gap_minutes"]):
                return
            self.last_milestone[key] = self.clock()
            if len(self.notes) > 200:
                self.notes.clear()
            self.notes[call_id or f"{sid}:last"] = self.g["milestone"].replace("{what}", self._what(kind))

    # transform_tool_result
    def rewrite_result(self, call_id: str, session_id: str, result: Any) -> Optional[str]:
        with self.lock:
            note = self.notes.pop(call_id or f"{session_id or ''}:last", None)
        if not note or not isinstance(result, str):
            return None
        try:
            data = json.loads(result)
        except ValueError:
            data = None
        if isinstance(data, dict) and isinstance(data.get("output"), str):
            data["output"] = f"{data['output']}\n\n{note}" if data["output"] else note
            return json.dumps(data, ensure_ascii=False)
        return f"{result}\n\n{note}"

    # pre_verify
    def before_finish(self, session_id: str, attempt: int = 0) -> Optional[Dict[str, str]]:
        sid = session_id or ""
        if attempt:
            return None
        with self.lock:
            entry = self.pending.pop(sid, None)
            # An outcome from more than an hour ago isn't "this turn" any more.
            if not entry or self.clock() - entry[1] > STOP_EXPIRY_MINUTES * 60:
                return None
            kind = entry[0]
            if self._recent(self.last_stop, sid, self.g["stop_gap_minutes"]):
                return None
            self.last_stop[sid] = self.clock()
        return {"action": "continue", "message": self.g["stop"].replace("{what}", self._what(kind))}


def _guarded(fn: Callable[..., Any]) -> Callable[..., Any]:
    def run(*args: Any, **kwargs: Any) -> Any:
        try:
            return fn(*args, **kwargs)
        except Exception:  # Venom must never break a turn
            logger.debug("venom hook failed", exc_info=True)
            return None

    return run


def register(ctx: Any, venom: Optional[Venom] = None) -> None:
    v = venom or Venom(load_guidance())

    def pre_llm_call(session_id="", parent_session_id="", is_first_turn=False, **_kw):
        text = v.before_turn(session_id, parent_session_id or "", is_first_turn)
        return {"context": text} if text else None

    def post_tool_call(tool_name="", args=None, session_id="", tool_call_id="", status="ok", result=None, **_kw):
        v.after_tool(session_id, tool_name, args, tool_call_id or "", status in (None, "ok", "success"), result)

    def transform_tool_result(result=None, session_id="", tool_call_id="", **_kw):
        return v.rewrite_result(tool_call_id or "", session_id, result)

    def pre_verify(session_id="", attempt=0, **_kw):
        return v.before_finish(session_id, attempt or 0)

    def post_compaction(session_id="", old_session_id="", **_kw):
        v.after_compaction(session_id, old_session_id or "")

    ctx.register_hook("pre_llm_call", _guarded(pre_llm_call))
    ctx.register_hook("post_tool_call", _guarded(post_tool_call))
    ctx.register_hook("transform_tool_result", _guarded(transform_tool_result))
    ctx.register_hook("pre_verify", _guarded(pre_verify))
    ctx.register_hook("post_compaction", _guarded(post_compaction))
