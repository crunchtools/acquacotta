"""Undoing one history entry."""

import copy

from travel_plugin.history import _tracked
from travel_plugin.model import _ROW_PATH, _now_iso, clean_item, clean_trip
from travel_plugin.rows import _find, insert_in_date_order
from travel_plugin.store import _write


def _revert_order(trip, before, after):
    rank = {item_id: n for n, item_id in enumerate(before)}
    if [i["id"] for i in trip["items"] if i["id"] in rank] != after:
        return False
    trip["items"].sort(key=lambda i: rank.get(i["id"], len(rank)))
    return True


def _revert_field(record, field, before, after):
    if record is None or record.get(field) != after:
        return False
    record[field] = before
    return True


def _revert_row(trip, item_id, before, after, following=None):
    """An added row (``before`` None) is removed while it is still as added; a
    removed one is put back where it was, before ``following``, or in date order
    when that row is gone too."""
    items = trip["items"]
    item = _find(items, item_id)
    if before is None and item is not None and item == after:
        items.remove(item)
        return True
    if before is not None and item is None:
        anchor = _find(items, following) if following else None
        if anchor is None:
            insert_in_date_order(items, clean_item(before))
        else:
            items.insert(items.index(anchor), clean_item(before))
        return True
    return False


def _revert_change(trip, change):
    """Undo one recorded change on ``trip`` in place; False if it changed again since."""
    path, before, after = change["path"], change["before"], change["after"]
    if path[0] == "item_order":
        return _revert_order(trip, before, after)
    if path[0] != "items":
        return _revert_field(trip, path[0], before, after)
    if len(path) == _ROW_PATH:
        return _revert_row(trip, path[1], before, after, change.get("next"))
    return _revert_field(_find(trip["items"], path[1]), path[2], before, after)


def revert_entry(trips, entry):
    """The trips with one history entry undone (a new list); raises ValueError when it
    cannot be: a field changed again since, the trip it names is gone or back, or a
    created trip has been edited since."""
    trips = copy.deepcopy(trips)
    trip = _find(trips, entry.get("trip_id"))
    action = entry.get("action")
    if action == "create":
        if trip is None:
            raise ValueError("that trip is already deleted")
        created = entry.get("snapshot") or {}
        if _tracked(trip) != _tracked(created) or trip["items"] != created.get("items"):
            raise ValueError("that trip was edited since; undo the later changes first")
        trips.remove(trip)
        return trips
    if action == "delete":
        if trip is not None:
            raise ValueError("that trip exists again")
        trips.append(clean_trip(entry["snapshot"]))
        return trips
    if trip is None:
        raise ValueError("that trip was deleted since; undo the delete first")
    stale = [".".join(c["path"][::2]) for c in reversed(entry.get("changes", [])) if not _revert_change(trip, c)]
    if stale:
        raise ValueError(f"changed again since ({', '.join(stale)}); undo the later change first")
    trip["updated_at"] = _now_iso()
    trips[trips.index(trip)] = clean_trip(trip)
    return trips


def undo_change(drive_service, folder_id, entry_id, source="mcp"):
    """Undo one history entry and record the undo. Returns the new entries, or None if
    no entry has that id; raises ValueError when it cannot be undone."""

    def build(trips, history, _checkpoint):
        entry = next((e for e in history if isinstance(e, dict) and e.get("id") == entry_id), None)
        if entry is None:
            return trips, None
        return revert_entry(trips, entry), True

    _trips, _history, found, added = _write(drive_service, folder_id, build, source, reverts=entry_id)
    return added if found else None
