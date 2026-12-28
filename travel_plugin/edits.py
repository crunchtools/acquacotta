"""The changes MCP tools make to a trip and its itinerary."""

import uuid

from travel_plugin.model import _ITEM_FIELDS, _TRIP_SCALARS, TRIP_TEXT_FIELDS, _now_iso, clean_item, clean_trip
from travel_plugin.rows import _find, insert_in_date_order, move_in_items
from travel_plugin.store import _mutate


def _new_trip(fields):
    now = _now_iso()
    trip = {"id": str(uuid.uuid4()), "items": [], "created_at": now, "updated_at": now, **fields}
    return clean_trip(trip)


def add_trip(drive_service, folder_id, fields):
    """Create a trip from ``fields`` (name required). Returns the new trip."""
    trip = _new_trip(fields)

    def change(trips):
        trips.append(trip)
        return trip

    return _mutate(drive_service, folder_id, change)


def modify_trip(drive_service, folder_id, trip_id, fields):
    """Apply the non-None ``fields`` to a trip. Returns it, or None if not found."""
    allowed = {*TRIP_TEXT_FIELDS, *_TRIP_SCALARS}
    updates = {k: v for k, v in fields.items() if k in allowed and v is not None}

    def change(trips):
        trip = _find(trips, trip_id)
        if trip is None:
            return None
        cleaned = clean_trip({**trip, **updates, "updated_at": _now_iso()})
        trip.clear()
        trip.update(cleaned)
        return trip

    return _mutate(drive_service, folder_id, change)


def remove_trip(drive_service, folder_id, trip_id):
    """Delete a trip (its last state stays in the history). True if it existed."""

    def change(trips):
        trip = _find(trips, trip_id)
        if trip is None:
            return None
        trips.remove(trip)
        return True

    return bool(_mutate(drive_service, folder_id, change))


def add_item(drive_service, folder_id, trip_id, fields):
    """Add an itinerary row to a trip. Returns the row, or None if the trip is missing."""
    item = clean_item({"id": str(uuid.uuid4()), **fields})

    def change(trips):
        trip = _find(trips, trip_id)
        if trip is None:
            return None
        insert_in_date_order(trip["items"], item)
        trip["updated_at"] = _now_iso()
        return item

    return _mutate(drive_service, folder_id, change)


def modify_item(drive_service, folder_id, trip_id, item_id, fields):
    """Apply the non-None ``fields`` to one itinerary row. Returns it, or None."""
    allowed = set(_ITEM_FIELDS)
    updates = {k: v for k, v in fields.items() if k in allowed and v is not None}

    def change(trips):
        trip = _find(trips, trip_id)
        item = _find(trip["items"], item_id) if trip else None
        if item is None:
            return None
        cleaned = clean_item({**item, **updates})
        moved = cleaned["date"] != item["date"]
        item.clear()
        item.update(cleaned)
        if moved:  # a new date puts it at the end of that day
            trip["items"].remove(item)
            insert_in_date_order(trip["items"], item)
        trip["updated_at"] = _now_iso()
        return item

    return _mutate(drive_service, folder_id, change)


def move_item(drive_service, folder_id, trip_id, item_id, before_item_id=None):
    """Reorder one row (see ``move_in_items``). Returns the trip's items, or None."""

    def change(trips):
        trip = _find(trips, trip_id)
        if trip is None or not move_in_items(trip["items"], item_id, before_item_id):
            return None
        trip["updated_at"] = _now_iso()
        return trip["items"]

    return _mutate(drive_service, folder_id, change)


def remove_item(drive_service, folder_id, trip_id, item_id):
    """Delete one itinerary row. True if it existed."""

    def change(trips):
        trip = _find(trips, trip_id)
        item = _find(trip["items"], item_id) if trip else None
        if item is None:
            return None
        trip["items"].remove(item)
        trip["updated_at"] = _now_iso()
        return True

    return bool(_mutate(drive_service, folder_id, change))
