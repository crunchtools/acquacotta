"""Acquacotta Travel Plugin — trips, their itinerary, a change history and a family calendar.

It replaces a trip spreadsheet (an Itinerary of Country, City, Date, Event, Map,
Reservation, Cost, Description and Notes rows) and the Travel list in Todos that held
the hotel room, the airport parking spot and the dates of each trip. A trip carries
those as real fields, and its itinerary rows live inside it.

The document is ``plugins/travel/data.json`` in the user's Drive, as
``{"trips": [...], "history": [...]}``. The web UI pushes the whole ``trips`` list
(full replace, like Discussions); MCP tools read, mutate and write it back.

History is the server's, never the client's. Every write goes through
``save_trips``, which diffs the stored trips against the new ones and appends one
entry per created, changed or deleted trip. A sync payload's own ``history`` is
ignored, so no client can drop or rewrite an entry. Each entry carries the hash of
the one before it, so an edit made to the Drive file by hand shows up as a broken
chain (``verify_history``).
"""

import copy
import hashlib
import json
import logging
import re
import uuid
from datetime import date, datetime, timedelta, timezone
from urllib.parse import urlparse

import deep_links
import plugin_common

PLUGIN_ID = "travel"

PLUGIN_METADATA = {
    "id": PLUGIN_ID,
    "name": "Travel",
    "description": "Trips with an itinerary, hotel and parking details, a change history and a family calendar",
    "version": "1.0.0",
    "type": "extension",
    "author": "Crunchtools",
    "has_tab": True,
    "tab_label": "Travel",
    "tab_id": "travel",
    "has_counts": True,
    "has_sync": True,
    "has_import_export": True,
    "local_stores": ["trips", "travel_history"],
}

TRAVEL_FILE = "data.json"
PLUGIN_FOLDER = "plugins/travel"

# The spreadsheet's Event dropdown, in its order.
EVENTS = ("Arrive", "Depart", "Check In", "Check Out", "Rent Car", "Return Car", "Activity")
STATUSES = ("planned", "booked", "done", "cancelled")
# Itinerary events that put a timed entry on the family calendar beside the trip itself.
CALENDAR_EVENTS = ("Arrive", "Depart")

TRIP_TEXT_FIELDS = (
    "name",
    "destination",
    "purpose",
    "hotel",
    "hotel_address",
    "room",
    "hotel_confirmation",
    "airport",
    "parking",
    "flight",
    "rental_car",
    "notes",
)
ITEM_TEXT_FIELDS = ("country", "city", "reservation", "description", "notes")
# The non-text fields an MCP tool may set on a trip or an itinerary row.
_TRIP_SCALARS = ("status", "start_date", "end_date", "on_family_calendar")
_ITEM_FIELDS = (*ITEM_TEXT_FIELDS, "date", "time", "event", "map", "cost")
# Fields a diff ignores: bookkeeping, not something the user changed.
_UNTRACKED = ("updated_at", "created_at")

_UUID_RE = re.compile(r"\A[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\Z")
_DATE_RE = re.compile(r"\A\d{4}-\d{2}-\d{2}\Z")
_TIME_RE = re.compile(r"\A([01]\d|2[0-3]):[0-5]\d\Z")
_MAX_STR = 2000
_MAX_TRIPS = 2000
_MAX_ITEMS = 500
_HISTORY_LIMIT = 50
_ICS_LINE_OCTETS = 75  # RFC 5545 §3.1
_UTF8_CONTINUATION = 0x80  # 10xxxxxx
_UTF8_TAG_MASK = 0xC0  # the top two bits tell a continuation byte

logger = logging.getLogger(__name__)


def _empty_doc():
    """A fresh document. Never share one: callers mutate the lists in place."""
    return {"trips": [], "history": []}


def _now_iso():
    return datetime.now(timezone.utc).isoformat()


# Validation
#
# The clean functions are the trust boundary for the frontend, which puts ids into
# inline handlers and text into HTML. They run on the sync write path, on every MCP
# write and on read (the Drive file is editable out of band), and return a copy
# holding only known fields.


def _clean_id(value, name="id"):
    if not isinstance(value, str) or not _UUID_RE.match(value):
        raise ValueError(f"{name} must be a UUID")
    return value


def _clean_text(value, name):
    if value is None:
        return ""
    if not isinstance(value, str) or len(value) > _MAX_STR:
        raise ValueError(f"{name} must be a string up to {_MAX_STR} characters")
    return value


def _clean_date(value, name):
    """``YYYY-MM-DD`` naming a real date, or None for unset."""
    if value in (None, ""):
        return None
    if not isinstance(value, str) or not _DATE_RE.match(value):
        raise ValueError(f"{name} must be YYYY-MM-DD")
    try:
        date.fromisoformat(value)
    except ValueError as exc:
        raise ValueError(f"{name} is not a real date") from exc
    return value


def _clean_time(value):
    if value in (None, ""):
        return ""
    if not isinstance(value, str) or not _TIME_RE.match(value):
        raise ValueError("time must be HH:MM (24-hour)")
    return value


def _clean_url(value):
    """An http(s) URL or ''. Anything else (javascript:, data:) is refused."""
    url = _clean_text(value, "map").strip()
    if url and urlparse(url).scheme not in ("http", "https"):
        raise ValueError("map must be an http(s) URL")
    return url


def _clean_cost(value):
    if value in (None, ""):
        return None
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError("cost must be a number")
    return round(float(value), 2)


def clean_item(item):
    """Validate one itinerary row; return a clean copy or raise ValueError."""
    if not isinstance(item, dict):
        raise ValueError("each itinerary item must be an object")
    event = item.get("event") or "Activity"
    if event not in EVENTS:
        raise ValueError(f"event must be one of {EVENTS}")
    clean = {
        "id": _clean_id(item.get("id"), "item id"),
        "date": _clean_date(item.get("date"), "item date"),
        "time": _clean_time(item.get("time")),
        "event": event,
        "map": _clean_url(item.get("map")),
        "cost": _clean_cost(item.get("cost")),
    }
    for field in ITEM_TEXT_FIELDS:
        clean[field] = _clean_text(item.get(field), field)
    return clean


def clean_trip(trip):
    """Validate one trip and its itinerary; return a clean copy or raise ValueError."""
    if not isinstance(trip, dict):
        raise ValueError("each trip must be an object")
    status = trip.get("status") or "planned"
    if status not in STATUSES:
        raise ValueError(f"status must be one of {STATUSES}")
    items = trip.get("items") or []
    if not isinstance(items, list) or len(items) > _MAX_ITEMS:
        raise ValueError(f"items must be a list of at most {_MAX_ITEMS}")
    clean = {
        "id": _clean_id(trip.get("id")),
        "status": status,
        "start_date": _clean_date(trip.get("start_date"), "start_date"),
        "end_date": _clean_date(trip.get("end_date"), "end_date"),
        "on_family_calendar": bool(trip.get("on_family_calendar", True)),
        "items": [clean_item(i) for i in items],
        "created_at": _clean_text(trip.get("created_at"), "created_at") or None,
        "updated_at": _clean_text(trip.get("updated_at"), "updated_at") or None,
    }
    for field in TRIP_TEXT_FIELDS:
        clean[field] = _clean_text(trip.get(field), field)
    if not clean["name"].strip():
        raise ValueError("name is required")
    if clean["start_date"] and clean["end_date"] and clean["end_date"] < clean["start_date"]:
        raise ValueError("end_date is before start_date")
    if len({i["id"] for i in clean["items"]}) != len(clean["items"]):
        raise ValueError("itinerary item ids must be unique")
    return clean


def validate_sync_payload(payload):
    """Validate the web client's full-replace payload; return the clean trips list.

    Only ``trips`` is read. A ``history`` key is ignored: history is written by the
    server alone (see ``save_trips``).
    """
    if not isinstance(payload, dict):
        raise ValueError("payload must be an object")
    trips = payload.get("trips", [])
    if not isinstance(trips, list) or len(trips) > _MAX_TRIPS:
        raise ValueError(f"trips must be a list of at most {_MAX_TRIPS}")
    clean = [clean_trip(t) for t in trips]
    if len({t["id"] for t in clean}) != len(clean):
        raise ValueError("trip ids must be unique")
    return clean


def _safe_trips(trips):
    """The stored trips that pass ``clean_trip``; a bad one is dropped on its own."""
    kept, dropped = [], 0
    for trip in trips if isinstance(trips, list) else []:
        try:
            kept.append(clean_trip(trip))
        except ValueError:
            dropped += 1
    if dropped:
        logger.warning("Dropped %d invalid stored trip(s)", dropped)
    return kept


# History


def _entry_hash(entry):
    body = {k: v for k, v in entry.items() if k != "hash"}
    return hashlib.sha256(json.dumps(body, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def verify_history(history):
    """Index of the first entry whose hash or link is wrong, or None if the chain holds."""
    prev = ""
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
    for item_id, item in old_by_id.items():
        if item_id not in new_by_id:
            changes.append({"path": ["items", item_id], "before": item, "after": None})
    return changes


def _trip_changes(old, new):
    changes = []
    old_fields, new_fields = _tracked(old), _tracked(new)
    for field in sorted(set(old_fields) | set(new_fields)):
        if old_fields.get(field) != new_fields.get(field):
            changes.append({"path": [field], "before": old_fields.get(field), "after": new_fields.get(field)})
    return changes + _item_changes(old.get("items", []), new.get("items", []))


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


def _append_history(history, diffs, source):
    """Append one chained entry per diff to ``history`` (in place); return the new entries."""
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
            "prev": prev,
        }
        entry["hash"] = _entry_hash(entry)
        prev = entry["hash"]
        history.append(entry)
        added.append(entry)
    return added


# Storage


def _load(drive_service, folder_id):
    """The raw stored document (or an empty one)."""
    stored = plugin_common.read_json_object(
        plugin_common.config_transport(drive_service, folder_id, PLUGIN_ID), TRAVEL_FILE
    )
    if stored is None:
        return _empty_doc()
    history = stored.get("history")
    return {"trips": stored.get("trips") or [], "history": history if isinstance(history, list) else []}


def read_travel(drive_service, folder_id):
    """The user's document, ``{"trips": [...], "history": [...]}``, with any trip that
    fails validation dropped. A missing or unparseable file reads as empty."""
    doc = _load(drive_service, folder_id)
    return {"trips": _safe_trips(doc["trips"]), "history": doc["history"]}


def save_trips(drive_service, folder_id, trips, source):
    """Replace the stored trips with ``trips`` (already clean) and append the history.

    ``source`` ("web" or "mcp") is recorded on each entry. Nothing is written when
    nothing changed. Returns the full history after the write.
    """
    doc = _load(drive_service, folder_id)
    diffs = diff_trips(_safe_trips(doc["trips"]), trips)
    if diffs:
        _append_history(doc["history"], diffs, source)
        doc["trips"] = trips
        content = json.dumps(doc, indent=2, ensure_ascii=False)
        plugin_common.config_transport(drive_service, folder_id, PLUGIN_ID).upload_file(TRAVEL_FILE, content)
    return doc["history"]


def _mutate(drive_service, folder_id, change):
    """Read the trips, apply ``change(trips)`` to a copy, and save it as an MCP write.

    ``change`` returns the value handed back to the caller; returning None means
    "not found" and writes nothing.
    """
    trips = copy.deepcopy(read_travel(drive_service, folder_id)["trips"])
    result = change(trips)
    if result is not None:
        save_trips(drive_service, folder_id, trips, "mcp")
    return result


# Queries


def _today():
    return datetime.now(timezone.utc).date()


def trip_total(trip):
    return round(sum(i["cost"] or 0 for i in trip.get("items", [])), 2)


def is_upcoming(trip, today=None):
    """Not cancelled or done, and not over (a trip with no dates counts as upcoming)."""
    today = (today or _today()).isoformat()
    if trip.get("status") in ("cancelled", "done"):
        return False
    last = trip.get("end_date") or trip.get("start_date")
    return last is None or last >= today


def _sort_key(trip):
    return (trip.get("start_date") or "9999-99-99", trip.get("name", "").lower())


def query_trips(drive_service, folder_id, upcoming=False, q=None):
    """Trips sorted by start date; ``upcoming`` keeps those not yet over, ``q`` matches
    name, destination, hotel, notes and the itinerary's city, country and description."""
    trips = read_travel(drive_service, folder_id)["trips"]
    if upcoming:
        trips = [t for t in trips if is_upcoming(t)]
    if q:
        needle = q.lower()

        def matches(trip):
            fields = [trip.get(f, "") for f in ("name", "destination", "hotel", "notes")]
            for item in trip.get("items", []):
                fields += [item.get("city", ""), item.get("country", ""), item.get("description", "")]
            return any(needle in (f or "").lower() for f in fields)

        trips = [t for t in trips if matches(t)]
    return sorted(trips, key=_sort_key)


def get_trip(drive_service, folder_id, trip_id):
    return next((t for t in read_travel(drive_service, folder_id)["trips"] if t["id"] == trip_id), None)


def upcoming_summary(trips, today=None):
    """What the Todo travel list used to hold, per upcoming trip: dates, hotel and room,
    airport and parking, plus days until departure and the itinerary's total cost."""
    today = today or _today()
    summary = []
    for trip in sorted((t for t in trips if is_upcoming(t, today)), key=_sort_key):
        start = trip.get("start_date")
        summary.append(
            {
                "id": trip["id"],
                "name": trip["name"],
                "status": trip["status"],
                "start_date": start,
                "end_date": trip.get("end_date"),
                "days_until": (date.fromisoformat(start) - today).days if start else None,
                "destination": trip.get("destination", ""),
                "hotel": trip.get("hotel", ""),
                "room": trip.get("room", ""),
                "airport": trip.get("airport", ""),
                "parking": trip.get("parking", ""),
                "flight": trip.get("flight", ""),
                "total_cost": trip_total(trip),
            }
        )
    return summary


def history_for(history, trip_id=None, limit=_HISTORY_LIMIT):
    """Newest-first entries, optionally for one trip."""
    entries = [e for e in history if isinstance(e, dict) and (trip_id is None or e.get("trip_id") == trip_id)]
    return list(reversed(entries))[:limit]


# Mutations (MCP)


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


def _find(trips, trip_id):
    return next((t for t in trips if t["id"] == trip_id), None)


def modify_trip(drive_service, folder_id, trip_id, fields):
    """Apply the non-None ``fields`` to a trip. Returns it, or None if not found."""
    allowed = {*TRIP_TEXT_FIELDS, "status", "start_date", "end_date", "on_family_calendar"}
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
        trip["items"].append(item)
        trip["updated_at"] = _now_iso()
        return item

    return _mutate(drive_service, folder_id, change)


def modify_item(drive_service, folder_id, trip_id, item_id, fields):
    """Apply the non-None ``fields`` to one itinerary row. Returns it, or None."""
    allowed = {*ITEM_TEXT_FIELDS, "date", "time", "event", "map", "cost"}
    updates = {k: v for k, v in fields.items() if k in allowed and v is not None}

    def change(trips):
        trip = _find(trips, trip_id)
        item = _find(trip["items"], item_id) if trip else None
        if item is None:
            return None
        cleaned = clean_item({**item, **updates})
        item.clear()
        item.update(cleaned)
        trip["updated_at"] = _now_iso()
        return item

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


# Calendar (RFC 5545)


def _ics_text(value):
    return value.replace("\\", "\\\\").replace(";", "\\;").replace(",", "\\,").replace("\n", "\\n")


def _ics_fold(line):
    """Fold a content line at 75 octets, never splitting a UTF-8 character."""
    raw = line.encode()
    if len(raw) <= _ICS_LINE_OCTETS:
        return line
    parts, start, limit = [], 0, _ICS_LINE_OCTETS
    while start < len(raw):
        end = min(start + limit, len(raw))
        while end < len(raw) and (raw[end] & _UTF8_TAG_MASK) == _UTF8_CONTINUATION:
            end -= 1
        parts.append(raw[start:end].decode())
        start, limit = end, _ICS_LINE_OCTETS - 1  # continuation lines lose one octet to the leading space
    return "\r\n ".join(parts)


def _trip_description(trip):
    lines = []
    for label, field in (
        ("Hotel", "hotel"),
        ("Room", "room"),
        ("Address", "hotel_address"),
        ("Flight", "flight"),
        ("Airport", "airport"),
        ("Parking", "parking"),
        ("Rental car", "rental_car"),
    ):
        if trip.get(field):
            lines.append(f"{label}: {trip[field]}")
    return "\n".join(lines)


def _compact(day):
    return day.replace("-", "")


def build_ics(trips, calendar_name="Travel"):
    """An iCalendar feed of the trips marked ``on_family_calendar``.

    Each trip with a start date is an all-day event across its dates, carrying the
    hotel, room, flight and parking in its description. Arrive and Depart rows
    with a date become their own events too, timed in local (floating) time when
    they have a time. Cancelled trips are left out.
    """
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    lines = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//Crunchtools//Acquacotta Travel//EN",
        "CALSCALE:GREGORIAN",
        f"X-WR-CALNAME:{_ics_text(calendar_name)}",
    ]
    for trip in sorted(trips, key=_sort_key):
        if trip.get("status") == "cancelled" or not trip.get("on_family_calendar", True) or not trip.get("start_date"):
            continue
        last = date.fromisoformat(trip.get("end_date") or trip["start_date"])
        summary = trip["name"] + (f" ({trip['destination']})" if trip.get("destination") else "")
        lines += [
            "BEGIN:VEVENT",
            f"UID:{trip['id']}@acquacotta",
            f"DTSTAMP:{stamp}",
            f"DTSTART;VALUE=DATE:{_compact(trip['start_date'])}",
            f"DTEND;VALUE=DATE:{(last + timedelta(days=1)).strftime('%Y%m%d')}",
            f"SUMMARY:{_ics_text(summary)}",
        ]
        if trip.get("destination"):
            lines.append(f"LOCATION:{_ics_text(trip['destination'])}")
        if description := _trip_description(trip):
            lines.append(f"DESCRIPTION:{_ics_text(description)}")
        lines.append("END:VEVENT")
        for item in trip.get("items", []):
            if item["event"] not in CALENDAR_EVENTS or not item.get("date"):
                continue
            where = ", ".join(p for p in (item.get("city"), item.get("country")) if p)
            lines += ["BEGIN:VEVENT", f"UID:{item['id']}@acquacotta", f"DTSTAMP:{stamp}"]
            if item.get("time"):
                lines.append(f"DTSTART:{_compact(item['date'])}T{item['time'].replace(':', '')}00")
            else:
                lines.append(f"DTSTART;VALUE=DATE:{_compact(item['date'])}")
            lines.append(f"SUMMARY:{_ics_text(item['event'] + (' ' + where if where else '') + ' · ' + trip['name'])}")
            if item.get("description"):
                lines.append(f"DESCRIPTION:{_ics_text(item['description'])}")
            lines.append("END:VEVENT")
    lines.append("END:VCALENDAR")
    return "\r\n".join(_ics_fold(line) for line in lines) + "\r\n"


# MCP tools


def register_mcp_tools(mcp, require_ctx):
    """Register the travel tools on a FastMCP instance.

    ``require_ctx`` authenticates the request and returns ``{"service", "folder_id",
    "email"}``. Every write records an ``mcp`` entry in the trip history.
    """
    from fastmcp.exceptions import ToolError

    def _link(trip):
        return deep_links.with_link(trip, "travel", "trip")

    def _call(fn, *args):
        ctx = require_ctx()
        try:
            return fn(ctx["service"], ctx["folder_id"], *args)
        except ValueError as exc:
            raise ToolError(str(exc)) from exc

    @mcp.tool()
    def list_trips(upcoming: bool = False, q: str | None = None) -> list[dict]:
        """List the user's trips, earliest first, each with its itinerary.

        Args:
            upcoming: Only trips that are not over, done or cancelled.
            q: Text search over name, destination, hotel, notes and the itinerary's
                city, country and description.

        Returns:
            Trip records: id, name, status (planned|booked|done|cancelled),
            start_date, end_date, destination, purpose, hotel, hotel_address, room,
            hotel_confirmation, airport, parking, flight, rental_car, notes,
            on_family_calendar, items (itinerary rows: id, date, time, event,
            country, city, map, reservation, cost, description, notes) and link.
        """
        return [_link(t) for t in _call(query_trips, upcoming, q)]

    @mcp.tool()
    def get_trip_details(trip_id: str) -> dict:
        """One trip with its itinerary (see list_trips for the fields)."""
        trip = _call(get_trip, trip_id)
        if trip is None:
            raise ToolError(f"No trip found with id {trip_id}")
        return _link(trip)

    @mcp.tool()
    def travel_summary() -> list[dict]:
        """The upcoming trips at a glance, soonest first: dates, days until departure,
        destination, hotel and room, airport and parking, flight and total cost.
        This is what the old Todo "Travel" list held."""
        ctx = require_ctx()
        return upcoming_summary(read_travel(ctx["service"], ctx["folder_id"])["trips"])

    @mcp.tool()
    def create_trip(
        name: str,
        start_date: str | None = None,
        end_date: str | None = None,
        destination: str = "",
        purpose: str = "",
        hotel: str = "",
        hotel_address: str = "",
        room: str = "",
        hotel_confirmation: str = "",
        airport: str = "",
        parking: str = "",
        flight: str = "",
        rental_car: str = "",
        notes: str = "",
        status: str = "planned",
        on_family_calendar: bool = True,
    ) -> dict:
        """Create a trip. Dates are YYYY-MM-DD; status is planned, booked, done or
        cancelled; on_family_calendar puts it in the shared calendar feed.
        Add itinerary rows afterwards with add_itinerary_item."""
        fields = {k: v for k, v in locals().items() if k in TRIP_TEXT_FIELDS or k in _TRIP_SCALARS}
        return _link(_call(add_trip, fields))

    @mcp.tool()
    def update_trip(
        trip_id: str,
        name: str | None = None,
        start_date: str | None = None,
        end_date: str | None = None,
        destination: str | None = None,
        purpose: str | None = None,
        hotel: str | None = None,
        hotel_address: str | None = None,
        room: str | None = None,
        hotel_confirmation: str | None = None,
        airport: str | None = None,
        parking: str | None = None,
        flight: str | None = None,
        rental_car: str | None = None,
        notes: str | None = None,
        status: str | None = None,
        on_family_calendar: bool | None = None,
    ) -> dict:
        """Change fields on a trip; only the ones given change. Pass "" to clear a
        text field. Every change is recorded in the trip's history."""
        fields = {k: v for k, v in locals().items() if k in TRIP_TEXT_FIELDS or k in _TRIP_SCALARS}
        trip = _call(modify_trip, trip_id, fields)
        if trip is None:
            raise ToolError(f"No trip found with id {trip_id}")
        return _link(trip)

    @mcp.tool()
    def delete_trip(trip_id: str) -> dict:
        """Delete a trip. Its last state stays in the history and can be read back."""
        if not _call(remove_trip, trip_id):
            raise ToolError(f"No trip found with id {trip_id}")
        return {"status": "ok", "deleted": trip_id}

    @mcp.tool()
    def add_itinerary_item(
        trip_id: str,
        date: str,
        event: str = "Activity",
        city: str = "",
        country: str = "",
        time: str = "",
        map: str = "",
        reservation: str = "",
        cost: float | None = None,
        description: str = "",
        notes: str = "",
    ) -> dict:
        """Add a row to a trip's itinerary.

        Args:
            trip_id: The trip.
            date: YYYY-MM-DD.
            event: Arrive, Depart, Check In, Check Out, Rent Car, Return Car or Activity.
            city, country: Where.
            time: Local time as HH:MM (24-hour), or "".
            map: An http(s) map link.
            reservation: Confirmation number or booking reference.
            cost: Amount, a number.
            description, notes: Free text.
        """
        fields = {k: v for k, v in locals().items() if k in _ITEM_FIELDS}
        item = _call(add_item, trip_id, fields)
        if item is None:
            raise ToolError(f"No trip found with id {trip_id}")
        return item

    @mcp.tool()
    def update_itinerary_item(
        trip_id: str,
        item_id: str,
        date: str | None = None,
        event: str | None = None,
        city: str | None = None,
        country: str | None = None,
        time: str | None = None,
        map: str | None = None,
        reservation: str | None = None,
        cost: float | None = None,
        description: str | None = None,
        notes: str | None = None,
    ) -> dict:
        """Change fields on one itinerary row; only the ones given change."""
        fields = {k: v for k, v in locals().items() if k in _ITEM_FIELDS}
        item = _call(modify_item, trip_id, item_id, fields)
        if item is None:
            raise ToolError(f"No itinerary item {item_id} on trip {trip_id}")
        return item

    @mcp.tool()
    def delete_itinerary_item(trip_id: str, item_id: str) -> dict:
        """Remove one row from a trip's itinerary (the history keeps it)."""
        if not _call(remove_item, trip_id, item_id):
            raise ToolError(f"No itinerary item {item_id} on trip {trip_id}")
        return {"status": "ok", "deleted": item_id}

    @mcp.tool()
    def travel_history(trip_id: str | None = None, limit: int = _HISTORY_LIMIT) -> dict:
        """The change history, newest first: who changed what (source web or mcp),
        when, with before and after values. Created and deleted trips carry a full
        snapshot. chain_intact is false if the stored log was edited by hand."""
        ctx = require_ctx()
        history = read_travel(ctx["service"], ctx["folder_id"])["history"]
        return {
            "entries": history_for(history, trip_id, max(1, min(limit, 500))),
            "chain_intact": verify_history(history) is None,
        }

    @mcp.tool()
    def travel_calendar_ics() -> str:
        """The upcoming trips as an iCalendar (.ics) document, the same feed the family
        calendar gets."""
        ctx = require_ctx()
        return build_ics(read_travel(ctx["service"], ctx["folder_id"])["trips"])
