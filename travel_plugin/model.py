"""What a trip and an itinerary row are: their vocabulary, limits and validation.

The clean functions are the trust boundary for the frontend, which puts ids into
inline handlers and text into HTML. They run on the sync write path, on every MCP
write and on read (the Drive file is editable out of band), and return a copy
holding only known fields.
"""

import json
import logging
import os
import re
from datetime import date, datetime, timezone
from pathlib import Path
from urllib.parse import urlparse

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

# A row's type follows schema.org's Reservation subtypes (FlightReservation,
# LodgingReservation, ...), shortened. A booking has a start and an end, each its
# own row: its step. Food and Activity are one moment and have no step.
TYPES = ("Flight", "Train", "Bus", "Boat", "Car", "Taxi", "Lodging", "Food", "Activity")
_TRANSPORT_STEPS = ("Depart", "Arrive")
_HIRE_STEPS = ("Pick Up", "Drop Off")
STEPS = {
    "Flight": _TRANSPORT_STEPS,
    "Train": _TRANSPORT_STEPS,
    "Bus": _TRANSPORT_STEPS,
    "Boat": _TRANSPORT_STEPS,
    "Car": _HIRE_STEPS,
    "Taxi": _HIRE_STEPS,
    "Lodging": ("Check In", "Check Out"),
    "Food": (),
    "Activity": (),
}
ITEM_STATUSES = ("Idea", "Booked", "Paid", "Cancelled")
_RETIRED_STATUSES = {"To book": "Idea"}
# The first spreadsheet's Event column, and what each becomes (see _from_event).
LEGACY_EVENTS = {
    "Depart": (None, "Depart"),
    "Arrive": (None, "Arrive"),
    "Check In": ("Lodging", "Check In"),
    "Check Out": ("Lodging", "Check Out"),
    "Rent Car": ("Car", "Pick Up"),
    "Return Car": ("Car", "Drop Off"),
    "Activity": ("Activity", ""),
}
# A Depart or Arrive names its mode in the text, if anywhere; first match wins.
_MODE_WORDS = (("flight", "Flight"), ("train", "Train"), ("bus", "Bus"), ("ferry", "Boat"), ("boat", "Boat"))
STATUSES = ("planned", "booked", "done", "cancelled")
# Steps that put a timed entry on the family calendar beside the trip itself.
CALENDAR_STEPS = _TRANSPORT_STEPS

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
_TRIP_SCALARS = ("status", "start_date", "end_date", "on_family_calendar", "trip_map")
_ITEM_FIELDS = (
    *ITEM_TEXT_FIELDS,
    "date",
    "time",
    "type",
    "step",
    "status",
    "map",
    "cost",
    "currency",
    "done",
)
# Fields a diff ignores: bookkeeping, not something the user changed.
_UNTRACKED = ("updated_at", "created_at", "rates")  # rates refresh on their own (see ecb_rates)

_UUID_RE = re.compile(r"\A[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\Z")
_DATE_RE = re.compile(r"\A\d{4}-\d{2}-\d{2}\Z")
_TIME_RE = re.compile(r"\A([01]\d|2[0-3]):[0-5]\d\Z")
_MAX_STR = 2000
_MAX_TRIPS = 2000
_MAX_ITEMS = 500
_CURRENCY_RE = re.compile(r"\A[A-Z]{3}\Z")
_ROW_PATH = 2  # ["items", <id>]: a whole row added or removed

logger = logging.getLogger(__package__)


def _now_iso():
    return datetime.now(timezone.utc).isoformat()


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


def _clean_url(value, name):
    """An http(s) URL or ''. Anything else (javascript:, data:) is refused."""
    url = _clean_text(value, name).strip()
    if url and urlparse(url).scheme not in ("http", "https"):
        raise ValueError(f"{name} must be an http(s) URL")
    return url


def _clean_cost(value):
    if value in (None, ""):
        return None
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError("cost must be a number")
    return round(float(value), 2)


def _clean_choice(value, choices, name, default):
    """One of ``choices``; unset (None or '') is ``default``."""
    unset = value in (None, "")
    if not unset and value not in choices:
        raise ValueError(f"{name} must be one of {choices}")
    return default if unset else value


def _clean_bool(value, name, default):
    """True or False; unset (None) is ``default``. A string such as "false" is refused,
    not read as true."""
    if value is None:
        return default
    if not isinstance(value, bool):
        raise ValueError(f"{name} must be true or false")
    return value


def _clean_done(value):
    """A row's done mark: None follows the clock (done once its time passes),
    True is ticked done early, False keeps a passed row showing."""
    return None if value is None else _clean_bool(value, "done", None)


def _clean_texts(record, fields):
    """The text ``fields`` of a trip or row, each checked by _clean_text."""
    return {field: _clean_text(record.get(field), field) for field in fields}


def _from_event(item):
    """The type, step and status a row from the first spreadsheet (an Event
    column, no type) stands for. utils.js normalizeTravelItem does the same."""
    if item["event"] not in LEGACY_EVENTS:
        raise ValueError(f"event must be one of {tuple(LEGACY_EVENTS)}")
    kind, step = LEGACY_EVENTS[item["event"]]
    text = f"{item.get('reservation') or ''} {item.get('description') or ''}".lower()
    if kind is None:
        kind = next((mode for word, mode in _MODE_WORDS if word in text), "Flight")
    status = item.get("status") or ("Idea" if "tbd" in text else "Booked")
    return kind, step, status


def _clean_step(kind, step):
    """A type with steps always has one (its first when unset); one without, none."""
    steps = STEPS[kind]
    return _clean_choice(step, steps, f"step for {kind}", steps[0]) if steps else ""


def _clean_currency(value):
    """An ISO 4217 code, upper-cased; unset is USD."""
    currency = value or "USD"
    if not isinstance(currency, str) or not _CURRENCY_RE.match(currency.upper()):
        raise ValueError("currency must be a three-letter ISO 4217 code")
    return currency.upper()


def clean_item(item):
    """Validate one itinerary row; return a clean copy or raise ValueError."""
    if not isinstance(item, dict):
        raise ValueError("each itinerary item must be an object")
    if not item.get("type") and item.get("event"):
        kind, step, status = _from_event(item)
    else:
        kind = _clean_choice(item.get("type"), TYPES, "type", "Activity")
        step, status = item.get("step") or "", item.get("status")
    clean = {
        "id": _clean_id(item.get("id"), "item id"),
        "date": _clean_date(item.get("date"), "item date"),
        "time": _clean_time(item.get("time")),
        "type": kind,
        "step": _clean_step(kind, step),
        "status": _clean_choice(_RETIRED_STATUSES.get(status, status), ITEM_STATUSES, "status", "Idea"),
        # A place to look up (GVA, CERN, ULB Solbosch) or a link; the UI turns a
        # place into a map search and only ever links http(s).
        "map": _clean_text(item.get("map"), "map").strip(),
        "cost": _clean_cost(item.get("cost")),
        "currency": _clean_currency(item.get("currency")),
        "done": _clean_done(item.get("done")),
    }
    clean.update(_clean_texts(item, ITEM_TEXT_FIELDS))
    return clean


def clean_trip(trip):
    """Validate one trip and its itinerary; return a clean copy or raise ValueError."""
    if not isinstance(trip, dict):
        raise ValueError("each trip must be an object")
    items = trip.get("items") or []
    if not isinstance(items, list) or len(items) > _MAX_ITEMS:
        raise ValueError(f"items must be a list of at most {_MAX_ITEMS}")
    clean = {
        "id": _clean_id(trip.get("id")),
        "status": _clean_choice(trip.get("status"), STATUSES, "status", "planned"),
        "start_date": _clean_date(trip.get("start_date"), "start_date"),
        "end_date": _clean_date(trip.get("end_date"), "end_date"),
        "on_family_calendar": _clean_bool(trip.get("on_family_calendar"), "on_family_calendar", True),
        "trip_map": _clean_url(trip.get("trip_map"), "trip_map"),
        "rates": _clean_rates(trip.get("rates")),
        # Set while the trip has a read-only share link; clearing it turns the links off.
        "share_id": _clean_id(trip["share_id"], "share_id") if trip.get("share_id") else "",
        "items": [clean_item(i) for i in items],
        "created_at": _clean_text(trip.get("created_at"), "created_at") or None,
        "updated_at": _clean_text(trip.get("updated_at"), "updated_at") or None,
    }
    clean.update(_clean_texts(trip, TRIP_TEXT_FIELDS))
    if not clean["name"].strip():
        raise ValueError("name is required")
    if clean["start_date"] and clean["end_date"] and clean["end_date"] < clean["start_date"]:
        raise ValueError("end_date is before start_date")
    if len({i["id"] for i in clean["items"]}) != len(clean["items"]):
        raise ValueError("itinerary item ids must be unique")
    return clean


_MAX_RATES = 60


def _clean_rates(value):
    """A trip's cached rates: ``{"date", "fetched_at", "source", "rates": {CODE: rate}}``
    or None. source is "ecb", or "sample" for a dev server's fixed rates."""
    if value in (None, ""):
        return None
    rates = value.get("rates") if isinstance(value, dict) else None
    if not isinstance(rates, dict) or not rates or len(rates) > _MAX_RATES:
        raise ValueError("rates must hold a rates map")
    clean = {}
    for code, rate in rates.items():
        if not isinstance(code, str) or not _CURRENCY_RE.match(code):
            raise ValueError("rates are keyed by ISO 4217 codes")
        if isinstance(rate, bool) or not isinstance(rate, (int, float)) or rate <= 0:
            raise ValueError("each rate must be a positive number")
        clean[code] = float(rate)
    return {
        "date": _clean_date(value.get("date"), "rates date"),
        "fetched_at": _clean_text(value.get("fetched_at"), "rates fetched_at") or None,
        "source": _clean_choice(value.get("source"), ("ecb", "sample"), "rates source", "ecb"),
        "rates": clean,
    }


SAMPLE_ENV = "TRAVEL_SAMPLE_FILE"


def read_sample():
    """Trips from the file TRAVEL_SAMPLE_FILE names, for a dev server to offer as
    sample data; None when unset. Raises ValueError on an unreadable or invalid file."""
    path = os.environ.get(SAMPLE_ENV, "").strip()
    try:
        return validate_sync_payload(json.loads(Path(path).read_text(encoding="utf-8"))) if path else None
    except (OSError, json.JSONDecodeError) as exc:
        raise ValueError(f"{SAMPLE_ENV} is not a readable JSON file") from exc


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
