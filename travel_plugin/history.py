"""The change history: diffs, the hash chain, compaction, and reading it by page."""

import hashlib
import json
import uuid

import travel_plugin
from travel_plugin.model import _UNTRACKED, _now_iso

HISTORY_LIMIT = 50  # entries a history read returns unless asked for more
_HISTORY_MAX = 1000  # past this many entries, the oldest are folded into the checkpoint
_HISTORY_KEEP = 750  # and this many are kept, so a compaction is not paid on every write
_HISTORY_PAGE = 200  # entries a browser gets when its last known one is not held


def _entry_hash(entry):
    body = {k: v for k, v in entry.items() if k != "hash"}
    return hashlib.sha256(json.dumps(body, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def verify_history(history, checkpoint=None):
    """Index of the first entry whose hash or link is wrong, or None if the chain holds.

    The chain starts from ``checkpoint["hash"]`` when entries were folded into one
    (``_fold_history``), else from "". A checkpoint that folded a broken chain reads as
    broken at 0, so compaction never launders an edit made by hand, and so does one
    without a string ``hash`` (an edited file), rather than raising.
    """
    if checkpoint and (checkpoint.get("broken") or not isinstance(checkpoint.get("hash"), str)):
        return 0
    prev = checkpoint["hash"] if checkpoint else ""
    for index, entry in enumerate(history):
        if not isinstance(entry, dict) or entry.get("prev") != prev or entry.get("hash") != _entry_hash(entry):
            return index
        prev = entry["hash"]
    return None


def _tracked(record):
    return {k: v for k, v in record.items() if k not in _UNTRACKED and k != "items"}


def _item_changes(old_items, new_items):
    """Field changes inside the itinerary, as ``{"path", "before", "after"}`` dicts."""
    old_by_id = {i["id"]: i for i in old_items}
    new_by_id = {i["id"]: i for i in new_items}
    changes = []
    for item_id, item in new_by_id.items():
        before = old_by_id.get(item_id)
        if before is None:
            changes.append({"path": ["items", item_id], "before": None, "after": item})
            continue
        for field, value in item.items():
            if before.get(field) != value:
                changes.append({"path": ["items", item_id, field], "before": before.get(field), "after": value})
    # "next" is the surviving row a removed one stood before, so an undo puts it
    # back in place; one pass from the end finds it for every row.
    following, survivor = {}, None
    for item in reversed(old_items):
        following[item["id"]] = survivor
        if item["id"] in new_by_id:
            survivor = item["id"]
    for item in old_items:
        if item["id"] not in new_by_id:
            changes.append(
                {"path": ["items", item["id"]], "before": item, "after": None, "next": following[item["id"]]}
            )
    return changes


def _order_change(old_items, new_items):
    """The row order, when rows both versions share were reordered."""
    new_ids = {i["id"] for i in new_items}
    old_order = [i["id"] for i in old_items if i["id"] in new_ids]
    shared = set(old_order)
    new_order = [i["id"] for i in new_items if i["id"] in shared]
    if old_order == new_order:
        return []
    return [{"path": ["item_order"], "before": old_order, "after": new_order}]


def _trip_changes(old, new):
    changes = []
    old_fields, new_fields = _tracked(old), _tracked(new)
    for field in sorted(set(old_fields) | set(new_fields)):
        if old_fields.get(field) != new_fields.get(field):
            changes.append({"path": [field], "before": old_fields.get(field), "after": new_fields.get(field)})
    old_items, new_items = old.get("items", []), new.get("items", [])
    return changes + _item_changes(old_items, new_items) + _order_change(old_items, new_items)


def diff_trips(old_trips, new_trips):
    """One ``(action, trip, changes)`` per trip that was created, updated or deleted.

    ``trip`` is the new record, or the old one for a delete. A created trip's
    changes are empty (the entry stores the whole record); a deleted one keeps its
    last state the same way, so nothing deleted is lost from the history.
    """
    old_by_id = {t["id"]: t for t in old_trips}
    new_ids = set()
    diffs = []
    for trip in new_trips:
        new_ids.add(trip["id"])
        before = old_by_id.get(trip["id"])
        if before is None:
            diffs.append(("create", trip, []))
        else:
            changes = _trip_changes(before, trip)
            if changes:
                diffs.append(("update", trip, changes))
    diffs.extend(("delete", trip, []) for trip in old_trips if trip["id"] not in new_ids)
    return diffs


def _append_history(history, diffs, source, reverts=None, writer=None):
    """Append one chained entry per diff to ``history`` (in place); return the new entries.

    ``reverts`` is the id of the entry an undo reverses, recorded on each new entry;
    ``writer`` is the browser tab that made a web write, so its own later syncs do not
    count it as a change they have not seen.
    """
    prev = history[-1]["hash"] if history else ""
    at = _now_iso()
    added = []
    for action, trip, changes in diffs:
        entry = {
            "id": str(uuid.uuid4()),
            "at": at,
            "source": source,
            "action": action,
            "trip_id": trip["id"],
            "trip_name": trip.get("name", ""),
            "changes": changes,
            "snapshot": trip if action in ("create", "delete") else None,
            "reverts": reverts,
            "prev": prev,
        }
        if writer:
            entry["writer"] = writer
        entry["hash"] = _entry_hash(entry)
        prev = entry["hash"]
        history.append(entry)
        added.append(entry)
    return added


def _fold_history(history, checkpoint):
    """Fold the oldest entries into the checkpoint once there are more than
    ``_HISTORY_MAX``; return ``(kept, checkpoint)``.

    The checkpoint keeps the folded count, the last folded entry's id and hash, and
    ``broken`` when the folded part did not verify. The first kept entry already
    names that hash as its ``prev``, so ``verify_history(kept, checkpoint)`` checks
    the rest of the chain exactly as before.
    """
    if len(history) <= travel_plugin._HISTORY_MAX:
        return history, checkpoint
    cut = len(history) - travel_plugin._HISTORY_KEEP
    folded, kept = history[:cut], history[cut:]
    broken = verify_history(folded, checkpoint) is not None
    last = folded[-1] if isinstance(folded[-1], dict) else {}
    earlier = (checkpoint or {}).get("folded")
    return kept, {
        "folded": (earlier if isinstance(earlier, int) else 0) + len(folded),
        "id": last.get("id"),
        "hash": last.get("hash", ""),
        "at": _now_iso(),
        "broken": broken,
    }


def _ids(history):
    return [e.get("id") if isinstance(e, dict) else None for e in history]


def history_since(history, base, limit=None):
    """What a browser holding entries up to ``base`` is missing, oldest first.

    Returns ``(entries, reset)``: the entries after ``base`` with ``reset`` False, or,
    when ``base`` is None or no longer held (folded, or never this file's), the newest
    ``limit`` (``_HISTORY_PAGE``) entries with ``reset`` True, for the browser to
    replace what it holds.
    """
    limit = limit or travel_plugin._HISTORY_PAGE
    ids = _ids(history)
    if isinstance(base, str) and base in ids:
        return history[ids.index(base) + 1 :], False
    return history[-limit:], True


def history_page(history, before, trip_id=None, limit=HISTORY_LIMIT, q=None):
    """Up to ``limit`` entries older than the entry ``before``, newest first, filtered
    like ``history_for``; returns ``(entries, more)``. An unknown ``before`` has none."""
    ids = _ids(history)
    if before not in ids:
        return [], False
    page = history_for(history[: ids.index(before)], trip_id, limit + 1, q)
    return page[:limit], len(page) > limit


def _entry_text(entry):
    """What a history search matches: names, action, source, fields and values."""
    searchable = {k: entry.get(k) for k in ("trip_name", "action", "source", "changes", "snapshot", "at")}
    return json.dumps(searchable, ensure_ascii=False).lower()


def history_for(history, trip_id=None, limit=HISTORY_LIMIT, q=None):
    """Newest-first entries, optionally for one trip and matching the text ``q``."""
    entries = [e for e in history if isinstance(e, dict) and (trip_id is None or e.get("trip_id") == trip_id)]
    if q:
        entries = [e for e in entries if q.lower() in _entry_text(e)]
    return list(reversed(entries))[:limit]
