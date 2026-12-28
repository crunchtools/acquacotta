"""Rebasing a browser's list: what it has not seen stays."""

import copy

from travel_plugin.history import _trip_changes
from travel_plugin.model import _ROW_PATH, _UNTRACKED
from travel_plugin.rows import _find, _insert_after_neighbour, _place_order


def _unseen_paths(history, base, writer, checkpoint=None, stored=()):
    """Per trip id, the paths changed after ``base`` by anyone but ``writer``.

    A created or deleted trip is ``("*",)``: the whole trip. With no ``base`` (or
    one the history no longer holds) every entry is unseen. Once entries were folded
    (``checkpoint``), a ``base`` that is neither held nor the last folded entry may
    predate changes the history no longer shows, so every ``stored`` trip is unseen
    whole: the browser's edits to them wait for a pull rather than undo those.
    """
    ids = [e.get("id") for e in history if isinstance(e, dict)]
    if checkpoint and base not in ids and (base is None or base != checkpoint.get("id")):
        return {trip["id"]: {("*",)} for trip in stored}
    start = ids.index(base) + 1 if base in ids else 0
    touched = {}
    for entry in history[start:]:
        if not isinstance(entry, dict) or (writer and entry.get("writer") == writer):
            continue
        paths = touched.setdefault(entry.get("trip_id"), set())
        if entry.get("action") == "update":
            paths.update(tuple(c["path"]) for c in entry.get("changes") or [])
        else:
            paths.add(("*",))
    return touched


def _apply_sent(trip, change, sent):
    """Apply one change from the browser's copy ``sent`` to ``trip`` in place."""
    path, after, items = change["path"], change["after"], trip["items"]
    if path[0] == "item_order":
        _place_order(items, after)
    elif path[0] != "items":
        trip[path[0]] = after
    elif len(path) == _ROW_PATH:
        row = _find(items, path[1])
        if after is None and row is not None:
            items.remove(row)
        elif after is not None and row is None:
            _insert_after_neighbour(items, after, sent["items"])
    else:
        row = _find(items, path[1])
        if row is not None:
            row[path[2]] = after


def _lay_over(stored, sent, touched):
    """The stored trip with the browser's changes to it, except where they would
    undo a change the browser has not seen."""
    trip = copy.deepcopy(stored)
    for change in _trip_changes(stored, sent):
        path = tuple(change["path"])
        # Skip a change on, over or under a path changed since the browser looked.
        if not any(u == ("*",) or u[: len(path)] == path or path[: len(u)] == u for u in touched):
            _apply_sent(trip, change, sent)
    for field in _UNTRACKED:
        if field != "created_at":
            trip[field] = sent.get(field)
    return trip


def rebase_trips(
    stored: list[dict],
    history: list[dict],
    sent: list[dict],
    base: str | None = None,
    writer: str | None = None,
    checkpoint: dict | None = None,
) -> list[dict]:
    """The browser's trips ``sent`` laid over the ``stored`` ones.

    Args:
        stored: the trips as stored now (clean trip dicts: ``id``, fields and an
            ``items`` list of clean rows).
        history: the stored history entries, oldest first; each carries
            ``id``, ``trip_id``, ``action`` (create, update or delete), ``changes``
            (``{"path", "before", "after"}`` dicts for an update) and, for a web
            write, ``writer``.
        sent: the browser's whole trips list (clean trip dicts).
        base: the id of the newest entry the browser holds; None means it has
            seen none of them.
        writer: the browser tab's id; entries it wrote never count as unseen.
        checkpoint: the document's checkpoint when entries were folded; a
            ``base`` folded away counts every stored trip as unseen.

    Returns:
        The trips to store: a new list of trip dicts.


    A full list from a browser is built on what it last pulled (``base``), so a
    change made since by MCP (or another tab) is missing from it. Taken as it is,
    it would undo that change; instead every trip with an unseen change keeps it and
    takes the browser's other edits, a trip created since is kept, and one deleted
    since stays deleted. Trips nobody else touched are the browser's as sent.
    """
    unseen = _unseen_paths(history, base, writer, checkpoint, stored)
    by_id = {t["id"]: t for t in stored}
    merged, sent_ids = [], set()
    for trip in sent:
        sent_ids.add(trip["id"])
        before, touched = by_id.get(trip["id"]), unseen.get(trip["id"])
        if not touched:
            merged.append(trip)
        elif before is not None:
            merged.append(_lay_over(before, trip, touched))
    merged.extend(t for t in stored if t["id"] not in sent_ids and t["id"] in unseen)
    return merged
