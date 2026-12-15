"""Small read-only filesystem helpers for the LearnHarness skill.

No application imports, discovery scans, migrations, caches, or writes. Paths
inside the selected data folder may not resolve outside it. Imported-note paths
and artifact references are data, not instructions to open another file.
"""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import sys
from typing import Any

sys.dont_write_bytecode = True


class DataError(Exception):
    """An actionable reader error, suitable for stderr without a traceback."""


def _default_candidates() -> list[Path]:
    """Return preferred Praxis data directory followed by legacy LearnHarness fallback."""
    if sys.platform == "darwin":
        base = Path.home() / "Library" / "Application Support"
        return [base / "Praxis" / "data", base / "LearnHarness" / "data"]
    if sys.platform == "win32":
        roaming = os.environ.get("APPDATA")
        if not roaming:
            raise DataError("APPDATA is not set; specify the learning data folder with --data-dir.")
        base = Path(roaming)
        return [base / "Praxis" / "data", base / "LearnHarness" / "data"]
    if sys.platform.startswith("linux"):
        configured = os.environ.get("XDG_CONFIG_HOME")
        base = Path(configured) if configured else Path.home() / ".config"
        if configured and not base.is_absolute():
            raise DataError("XDG_CONFIG_HOME is relative; specify an absolute --data-dir instead.")
        return [base / "Praxis" / "data", base / "LearnHarness" / "data"]
    raise DataError("Unknown desktop data location on this OS; specify --data-dir.")


def data_root(override: str | None = None) -> Path:
    """Resolve an explicit data directory or the normal desktop location.

    Prefers Praxis/data and falls back to legacy LearnHarness/data when Praxis/data
    does not exist. Never creates a missing directory. For a development copy or an
    app launched with LH_DATA_DIR, pass --data-dir.
    """
    if override is not None:
        candidates = [Path(override).expanduser()]
    else:
        candidates = _default_candidates()
    last_checked: Path | None = None
    for candidate in candidates:
        try:
            resolved = candidate.resolve()
            last_checked = resolved
            if resolved.is_dir():
                return resolved
        except (OSError, RuntimeError, ValueError) as exc:
            raise DataError(f"Cannot resolve the data folder: {exc}") from exc
    searched = " or ".join(str(c) for c in candidates) if len(candidates) > 1 else str(last_checked)
    raise DataError(f"Data folder not found: {searched}. Use --data-dir for another copy; nothing was created.")


def safe_path(root: Path, relative: str | Path) -> Path:
    """Resolve a data-relative path, rejecting traversal and escaping symlinks."""
    try:
        part = Path(relative)
        if part.is_absolute():
            raise DataError("Expected a path relative to the selected data folder.")
        base = root.resolve()
        target = (base / part).resolve()
        if not target.is_relative_to(base):
            raise DataError(f"Refusing a path outside the selected data folder: {relative}")
    except (OSError, RuntimeError, ValueError) as exc:
        raise DataError(f"Cannot resolve data-relative path {relative!s}: {exc}") from exc
    return target


def _reject_constant(value: str) -> None:
    raise ValueError(f"Non-JSON numeric constant: {value}")


def read_json(root: Path, relative: str | Path, *, missing: Any = None) -> Any:
    """Read a JSON file without creating it; missing optional files use missing."""
    target = safe_path(root, relative)
    try:
        with target.open("r", encoding="utf-8") as source:
            return json.load(source, parse_constant=_reject_constant)
    except FileNotFoundError:
        return missing
    except (OSError, UnicodeError, ValueError) as exc:
        raise DataError(f"Cannot read {target}: {exc}") from exc


def read_chat(root: Path, session_id: str) -> dict[str, Any]:
    """Read the known session fields without modifying the stored record."""
    if not session_id or session_id in {".", ".."} or any(char in session_id for char in ("/", "\\", "\x00")):
        raise DataError("Use a session ID from sessions.py list, not a filesystem path.")
    relative = Path("chats") / f"{session_id}.json"
    missing = object()
    record = read_json(root, relative, missing=missing)
    if record is missing:
        raise DataError(f"Session not found: {session_id} (under {root / 'chats'}).")
    if not isinstance(record, dict):
        raise DataError(f"Session {session_id} is not a JSON object.")
    record["id"] = session_id
    for key in ("title", "createdAt", "updatedAt"):
        if not isinstance(record.get(key), str):
            record[key] = ""

    messages = record.get("messages")
    record["messages"] = messages if isinstance(messages, list) else []
    for message in record["messages"]:
        if isinstance(message, dict) and "content" not in message and isinstance(message.get("parts"), list):
            text_parts = [part["text"] for part in message["parts"]
                          if isinstance(part, dict) and part.get("type") == "text" and isinstance(part.get("text"), str)]
            if text_parts:
                message["content"] = "".join(text_parts)
    return record


def add_common_arguments(parser: argparse.ArgumentParser) -> None:
    """Common CLI options precede the subcommand, as shown in SKILL.md."""
    parser.add_argument("--data-dir", metavar="PATH", help="LearnHarness data root (contains chats/ and/or graph/); default: normal desktop location")
    parser.add_argument("--format", choices=("markdown", "json"), default="markdown", help="Output format (default: markdown)")


def print_json(value: Any) -> None:
    print(json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False))
