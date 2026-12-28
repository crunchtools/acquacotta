"""The travel document in Drive: reading it, and writing it under the user's lock."""

import contextlib
import copy
import fcntl
import hashlib
import json
import tempfile
import time
from pathlib import Path
from typing import Any

import plugin_common
import travel_plugin
from travel_plugin.history import _append_history, _fold_history, diff_trips, history_since
from travel_plugin.model import PLUGIN_ID, _safe_trips
from travel_plugin.rebase import rebase_trips

TRAVEL_FILE = "data.json"
PLUGIN_FOLDER = "plugins/travel"


def _empty_doc():
    """A fresh document. Never share one: callers mutate the lists in place."""
    return {"trips": [], "history": [], "checkpoint": None}


def _load(drive_service, folder_id):
    """The raw stored document (or an empty one)."""
    stored = plugin_common.read_json_object(
        plugin_common.config_transport(drive_service, folder_id, PLUGIN_ID), TRAVEL_FILE
    )
    if stored is None:
        return _empty_doc()
    history = stored.get("history")
    checkpoint = stored.get("checkpoint")
    return {
        "trips": stored.get("trips") or [],
        "history": history if isinstance(history, list) else [],
        "checkpoint": checkpoint if isinstance(checkpoint, dict) else None,
    }


def read_travel(drive_service, folder_id):
    """The user's document, ``{"trips": [...], "history": [...], "checkpoint"}``, with
    any trip that fails validation dropped. A missing or unparseable file reads as
    empty; ``checkpoint`` is None until history was first compacted."""
    doc = _load(drive_service, folder_id)
    return {"trips": _safe_trips(doc["trips"]), "history": doc["history"], "checkpoint": doc["checkpoint"]}


# One writer at a time per user: the web app's workers and the MCP server share
# this container, so a lock file there serializes them.
_LOCK_DIR = Path(tempfile.gettempdir()) / "acquacotta-travel-locks"
_LOCK_TIMEOUT_S = 60
_LOCK_POLL_S = 0.05
_MAX_WRITER = 64


@contextlib.contextmanager
def _writer_lock(folder_id):
    """Hold the user's travel lock; raises TimeoutError after _LOCK_TIMEOUT_S (K1)."""
    travel_plugin._LOCK_DIR.mkdir(exist_ok=True)
    path = travel_plugin._LOCK_DIR / (hashlib.sha256(str(folder_id).encode()).hexdigest()[:32] + ".lock")
    with open(path, "a", encoding="utf-8") as handle:
        deadline = time.monotonic() + travel_plugin._LOCK_TIMEOUT_S
        while True:
            try:
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() > deadline:
                    raise TimeoutError("the travel file is busy; try again") from None
                time.sleep(_LOCK_POLL_S)
        try:
            yield
        finally:
            fcntl.flock(handle, fcntl.LOCK_UN)


def _write(drive_service, folder_id, build, source, reverts=None, writer=None):
    """Read, change and write the document under the user's lock.

    ``build(trips, history, checkpoint)`` gets the stored trips (a copy it may
    change), history and checkpoint and returns ``(new_trips, result)``. The diff is
    recorded in the history, the history compacted (``_fold_history``) and the
    document uploaded; nothing is written when nothing changed. Returns
    ``(trips, history, result, added)`` as they stand after the write, with
    ``history`` the entries kept and ``added`` the entries this write made.
    """
    with _writer_lock(folder_id):
        doc = _load(drive_service, folder_id)
        current = _safe_trips(doc["trips"])
        trips, result = build(copy.deepcopy(current), doc["history"], doc["checkpoint"])
        diffs = diff_trips(current, trips)
        added = []
        if diffs:
            added = _append_history(doc["history"], diffs, source, reverts, writer)
            doc["history"], doc["checkpoint"] = _fold_history(doc["history"], doc["checkpoint"])
            doc["trips"] = trips
            content = json.dumps(doc, indent=2, ensure_ascii=False)
            plugin_common.config_transport(drive_service, folder_id, PLUGIN_ID).upload_file(TRAVEL_FILE, content)
        return trips, doc["history"], result, added


def save_trips(drive_service, folder_id, trips, source, reverts=None):
    """Replace the stored trips with ``trips`` (already clean) and append the history.

    A plain replace, for a client that sends no history cursor (a page loaded
    before rebasing existed). ``source`` ("web" or "mcp") is recorded on each
    entry, and ``reverts`` when the write is an undo. Returns the history kept.
    """
    return _write(drive_service, folder_id, lambda _stored, _history, _checkpoint: (trips, None), source, reverts)[1]


def sync_from_web(
    drive_service: Any,
    folder_id: str,
    trips: list[dict],
    base: str | None,
    writer: str | None,
    incremental: bool = True,
) -> dict[str, Any]:
    """A browser's whole trips list, laid over the stored trips (``rebase_trips``).

    Args:
        drive_service: the user's Google Drive API client.
        folder_id: the user's Acquacotta folder in that Drive.
        trips: the browser's trips, each already passed through ``clean_trip``.
        base: the id of the newest history entry the browser holds, or None
            before its first pull. Anything but a string counts as None.
        writer: the browser tab's id (at most 64 characters), recorded on the
            entries this write makes; anything else counts as None.
        incremental: False for a page loaded before incremental reads, which
            replaces its whole history with the answer: it gets every kept entry.

    Returns:
        ``{"trips": [trip, ...], "history": [entry, ...], "reset": bool}``: the
        trips as stored after the write and the history entries after ``base``
        (``history_since``), so the browser takes in what it had not seen without
        the whole log. ``reset`` means ``base`` was not held and ``history`` is the
        newest page instead, to replace what the browser holds. A history entry is
        ``{"id", "at", "source", "action", "trip_id", "trip_name", "changes",
        "snapshot", "reverts", "prev", "hash"}`` plus ``"writer"`` on a web write.

    Raises:
        TimeoutError: another write to the same file held it past _LOCK_TIMEOUT_S.
    """
    base = base if isinstance(base, str) else None
    writer = writer if isinstance(writer, str) and len(writer) <= _MAX_WRITER else None
    merged, history, _, _ = _write(
        drive_service,
        folder_id,
        lambda stored, log, checkpoint: (rebase_trips(stored, log, trips, base, writer, checkpoint), None),
        "web",
        writer=writer,
    )
    if not incremental:
        return {"trips": merged, "history": history}
    entries, reset = history_since(history, base)
    return {"trips": merged, "history": entries, "reset": reset}


def _mutate(drive_service, folder_id, change):
    """Apply ``change(trips)`` to the stored trips under the lock, as an MCP write.

    ``change`` returns the value handed back to the caller; returning None means
    "not found" and writes nothing.
    """

    def build(trips, _history, _checkpoint):
        untouched = copy.deepcopy(trips)
        result = change(trips)
        return (trips if result is not None else untouched), result

    return _write(drive_service, folder_id, build, "mcp")[2]
