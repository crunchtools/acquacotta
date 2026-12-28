"""Itinerary rows in a list: finding, placing and moving them.

Rows keep the order they were entered in, as the spreadsheet does: on a day
with a check-out, a train and a check-in, that order is the plan. A new row
goes after the last row on or before its date.
"""

import copy


def _place_order(items, order):
    """Put the rows ``order`` names into the slots they hold, in that order; rows it
    does not name (added since) stay where they are."""
    wanted = [item_id for item_id in order if _find(items, item_id)]
    named = set(wanted)
    slots = [n for n, item in enumerate(items) if item["id"] in named]
    by_id = {item["id"]: item for item in items}
    for slot, item_id in zip(slots, wanted, strict=True):
        items[slot] = by_id[item_id]


def _insert_after_neighbour(items, row, sent_items):
    """Insert ``row`` after the row it follows in the browser's list, or first."""
    ids = [i["id"] for i in sent_items]
    earlier = ids[: ids.index(row["id"])]
    anchor = next((_find(items, i) for i in reversed(earlier) if _find(items, i)), None)
    items.insert(items.index(anchor) + 1 if anchor else 0, copy.deepcopy(row))


def insert_in_date_order(items, item):
    """Insert ``item`` after the last row dated on or before it (at the end if undated)."""
    index = len(items)
    if item.get("date"):
        later = [n for n, other in enumerate(items) if (other.get("date") or "") > item["date"]]
        index = later[0] if later else len(items)
    items.insert(index, item)


def move_in_items(items, item_id, before_item_id=None):
    """Move a row before another one, or to the end of its own date. False if missing."""
    item = _find(items, item_id)
    if item is None or (before_item_id and _find(items, before_item_id) is None):
        return False
    items.remove(item)
    if before_item_id:
        items.insert(items.index(_find(items, before_item_id)), item)
    else:
        insert_in_date_order(items, item)
    return True


def _find(trips, trip_id):
    return next((t for t in trips if t["id"] == trip_id), None)
