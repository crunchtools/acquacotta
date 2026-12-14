"""Acquacotta Travel Plugin — trips, their itinerary, a change history and a family calendar.

It replaces a trip spreadsheet (an Itinerary of Country, City, Date, Event, Map,
Reservation, Cost, Description and Notes rows) and the Travel list in Todos that held
the hotel room, the airport parking spot and the dates of each trip. A trip carries
those as real fields, and its itinerary rows live inside it.

The document is ``plugins/travel/data.json`` in the user's Drive, as
``{"trips": [...], "history": [...]}``. The web UI pushes its whole ``trips`` list
and MCP tools read, mutate and write it back. The two are separate processes and
Drive has no conditional write, so every read-modify-write holds a per-user lock
(``_writer_lock``), and a browser's list is laid over the stored one without
undoing changes it has not seen yet (``rebase_trips``).

History is the server's, never the client's. Every write goes through ``_write``,
which diffs the stored trips against the new ones and appends one entry per
created, changed or deleted trip. A sync payload's own ``history`` is
ignored, so no client can drop or rewrite an entry. Each entry carries the hash of
the one before it, so an edit made to the Drive file by hand shows up as a broken
chain (``verify_history``).

History is bounded. Past ``_HISTORY_MAX`` entries the oldest are folded into the
document's ``checkpoint`` (``_fold_history``), which keeps the hash of the last folded
entry; the first kept entry names that hash as its ``prev``, so the chain still
verifies from the checkpoint on. A file written before checkpoints existed has none
and is compacted on its first write. A sync answers with the entries after the
browser's last known one (``history_since``), never the whole log; older ones come
a page at a time (``history_page``).
"""

import contextlib
import copy
import fcntl
import hashlib
import json
import logging
import os
import re
import tempfile
import time
import uuid
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import requests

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
HISTORY_LIMIT = 50  # entries a history read returns unless asked for more
_HISTORY_MAX = 1000  # past this many entries, the oldest are folded into the checkpoint
_HISTORY_KEEP = 750  # and this many are kept, so a compaction is not paid on every write
_HISTORY_PAGE = 200  # entries a browser gets when its last known one is not held
_ROW_PATH = 2  # ["items", <id>]: a whole row added or removed
_ICS_LINE_OCTETS = 75  # RFC 5545 §3.1
_UTF8_CONTINUATION = 0x80  # 10xxxxxx
_UTF8_TAG_MASK = 0xC0  # the top two bits tell a continuation byte

logger = logging.getLogger(__name__)


def _empty_doc():
    """A fresh document. Never share one: callers mutate the lists in place."""
    return {"trips": [], "history": [], "checkpoint": None}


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


# Exchange rates
#
# A trip keeps the rates it last fetched, so its costs total in one currency
# offline, and a trip that is over keeps the rates of its time. They come from
# the European Central Bank's daily reference rates (EUR-based, working days,
# about 30 currencies, no key); the server fetches them so the browser talks to
# nobody else, and holds them a few hours.

ECB_RATES_URL = "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml"
_RATES_TTL = timedelta(hours=6)
_RATES_TIMEOUT_S = 10
_RATES_MAX_BYTES = 64 * 1024  # the daily file is about 2 KB; anything far bigger is not it
_MAX_RATES = 60
_ECB_TIME_RE = re.compile(r"time=['\"](\d{4}-\d{2}-\d{2})['\"]")
_ECB_RATE_RE = re.compile(r"currency=['\"]([A-Z]{3})['\"]\s+rate=['\"]([0-9.]+)['\"]")
_rates_cache: dict = {}
# A dev server that can't reach the ECB names a file of fixed rates here
# (``{"date", "rates"}``); they are labelled sample rates wherever they show.
RATES_ENV = "TRAVEL_RATES_FILE"


def parse_ecb_rates(xml):
    """``{"date", "rates"}`` from the ECB daily file, EUR included at 1. Read with
    two patterns rather than an XML parser: the file is flat and only these
    attributes matter. Raises ValueError if it holds no rates."""
    when = _ECB_TIME_RE.search(xml)
    rates = {code: float(rate) for code, rate in _ECB_RATE_RE.findall(xml)}
    if not when or not rates:
        raise ValueError("no exchange rates in the ECB response")
    return {"date": when.group(1), "rates": {"EUR": 1.0, **rates}}


def ecb_rates(get=requests.get):
    """Today's reference rates, cached for _RATES_TTL. Raises ValueError (or a
    requests error) when they can't be had and nothing is cached.

    A dev server reads TRAVEL_RATES_FILE or has none: it never calls the ECB,
    because a dev site reaches nothing outside itself (constitution K5)."""
    path = os.environ.get(RATES_ENV, "").strip()
    if path:
        try:
            value = json.loads(Path(path).read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise ValueError(f"{RATES_ENV} is not a readable JSON file") from exc
        return {"date": value.get("date"), "rates": value.get("rates"), "source": "sample"}
    if os.environ.get("FLASK_ENV") == "development":
        raise ValueError(f"a dev server has rates only from {RATES_ENV}")
    now = datetime.now(timezone.utc)
    if not _rates_cache.get("at") or now - _rates_cache["at"] >= _RATES_TTL:
        _rates_cache.update(at=now, value=parse_ecb_rates(_download_ecb(get)))
    return _rates_cache["value"]


def _download_ecb(get):
    """The ECB's daily file as text, read no further than _RATES_MAX_BYTES (K1)."""
    with get(ECB_RATES_URL, timeout=_RATES_TIMEOUT_S, stream=True) as resp:
        resp.raise_for_status()
        body = resp.raw.read(_RATES_MAX_BYTES + 1, decode_content=True)
    if len(body) > _RATES_MAX_BYTES:
        raise ValueError("the ECB rates file is larger than expected")
    return body.decode("utf-8", "replace")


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


# History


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
    if len(history) <= _HISTORY_MAX:
        return history, checkpoint
    cut = len(history) - _HISTORY_KEEP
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
    limit = limit or _HISTORY_PAGE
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


# Storage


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
    _LOCK_DIR.mkdir(exist_ok=True)
    path = _LOCK_DIR / (hashlib.sha256(str(folder_id).encode()).hexdigest()[:32] + ".lock")
    with open(path, "a", encoding="utf-8") as handle:
        deadline = time.monotonic() + _LOCK_TIMEOUT_S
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


# Rebasing a browser's list: what it has not seen stays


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


# Queries


def _today():
    return datetime.now(timezone.utc).date()


def trip_total(trip):
    """A trip's itinerary costs per currency, ``{"USD": 1470.0, "EUR": 580.0}``,
    rounded to cents. Cancelled rows don't count, as in the app's total."""
    totals = {}
    for item in trip.get("items", []):
        if item["cost"] is not None and item["status"] != "Cancelled":
            totals[item["currency"]] = totals.get(item["currency"], 0) + item["cost"]
    return {currency: round(amount, 2) for currency, amount in totals.items()}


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
    """The trip ``trip_id`` from the user's travel file in Drive, or None."""
    return next((t for t in read_travel(drive_service, folder_id)["trips"] if t["id"] == trip_id), None)


# What a share link shows: the trip's dates, room, parking and notes and its
# itinerary rows, nothing else (no booking references kept on the trip, no costs,
# no share id).
_SHARED_TRIP_FIELDS = ("id", "name", "start_date", "end_date", "destination", "room", "parking", "notes")
_SHARED_ITEM_FIELDS = (
    "id",
    "date",
    "time",
    "type",
    "step",
    "status",
    "city",
    "country",
    "map",
    "reservation",
    "description",
    "notes",
)


def shared_view(trip):
    """The part of ``trip`` a share link may show (``_SHARED_TRIP_FIELDS``)."""
    view = {field: trip.get(field) for field in _SHARED_TRIP_FIELDS}
    view["items"] = [{field: item.get(field) for field in _SHARED_ITEM_FIELDS} for item in trip.get("items", [])]
    return view


def shared_trip(trips, trip_id, share_id):
    """The trip a share link names, while it still carries that link's share id; else None."""
    trip = _find(trips, trip_id)
    return trip if trip and trip.get("share_id") and trip["share_id"] == share_id else None


def upcoming_summary(trips, today=None):
    """What the Todo travel list used to hold, per upcoming trip: dates, hotel and room,
    airport and parking, plus days until departure and the itinerary's cost per currency."""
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


# Itinerary order and undo
#
# Rows keep the order they were entered in, as the spreadsheet does: on a day
# with a check-out, a train and a check-in, that order is the plan. A new row
# goes after the last row on or before its date.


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


# Calendar (RFC 5545)


def _ics_text(value):
    # A carriage return is a line break to some clients, so every line ending
    # becomes an escaped newline and no field can start a property of its own.
    value = value.replace("\r\n", "\n").replace("\r", "\n")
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
            if item["step"] not in CALENDAR_STEPS or item["status"] == "Cancelled" or not item.get("date"):
                continue
            where = ", ".join(p for p in (item.get("city"), item.get("country")) if p)
            lines += ["BEGIN:VEVENT", f"UID:{item['id']}@acquacotta", f"DTSTAMP:{stamp}"]
            if item.get("time"):
                lines.append(f"DTSTART:{_compact(item['date'])}T{item['time'].replace(':', '')}00")
            else:
                lines.append(f"DTSTART;VALUE=DATE:{_compact(item['date'])}")
            what = f"{item['type']} {item['step'].lower()}" + (f" {where}" if where else "")
            lines.append(f"SUMMARY:{_ics_text(what + ' · ' + trip['name'])}")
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
            on_family_calendar, items (itinerary rows: id, date, time, type,
            step, status, country, city, map, reservation, cost, currency,
            description, notes, done) and link. done is null while a row follows
            the clock, true when ticked done early, false when kept showing.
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
        destination, hotel and room, airport and parking, flight and the itinerary's cost per currency.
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
        trip_map: str = "",
    ) -> dict:
        """Create a trip. start_date is the departure date and end_date the return
        date, as YYYY-MM-DD; status is planned, booked, done or cancelled;
        on_family_calendar puts it in the shared calendar feed; trip_map is a link
        to a map of the trip. Add itinerary rows afterwards with add_itinerary_item."""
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
        trip_map: str | None = None,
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
    def list_itinerary(trip_id: str, date: str | None = None) -> list[dict]:
        """A trip's itinerary rows in plan order, optionally only those on one date
        (YYYY-MM-DD). Rows on a day keep the order they were planned in (check out,
        then the train, then check in), which move_itinerary_item changes."""
        trip = _call(get_trip, trip_id)
        if trip is None:
            raise ToolError(f"No trip found with id {trip_id}")
        return [i for i in trip["items"] if date is None or i["date"] == date]

    @mcp.tool()
    def move_itinerary_item(trip_id: str, item_id: str, before_item_id: str | None = None) -> list[dict]:
        """Reorder a row: put it just before before_item_id, or with no
        before_item_id at the end of its own date. Returns the itinerary."""
        items = _call(move_item, trip_id, item_id, before_item_id)
        if items is None:
            raise ToolError(f"No such item on trip {trip_id}")
        return items

    @mcp.tool()
    def add_itinerary_item(
        trip_id: str,
        date: str,
        type: str = "Activity",
        step: str = "",
        status: str = "Idea",
        city: str = "",
        country: str = "",
        time: str = "",
        map: str = "",
        reservation: str = "",
        cost: float | None = None,
        currency: str = "USD",
        description: str = "",
        notes: str = "",
    ) -> dict:
        """Add a row to a trip's itinerary, after the rows already on that date.

        Args:
            trip_id: The trip.
            date: YYYY-MM-DD.
            type: Flight, Train, Bus, Boat, Car, Taxi, Lodging, Food or Activity
                (schema.org's reservation types).
            step: Which end of the booking this row is: Depart or Arrive (Flight,
                Train, Bus, Boat), Pick Up or Drop Off (Car, Taxi), Check In or
                Check Out (Lodging); none for Food and Activity. A booking is
                usually two rows, one per step.
            status: Idea, Booked, Paid or Cancelled.
            city, country: Where.
            time: Local time as HH:MM (24-hour), or "".
            map: The Location column: a place to look up on a map (an airport code,
                a venue), or [place](https://...) to link it somewhere of its own.
            reservation: Provider, booking detail and confirmation number.
            cost: Amount, a number, in currency (ISO 4217, default USD).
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
        type: str | None = None,
        step: str | None = None,
        status: str | None = None,
        city: str | None = None,
        country: str | None = None,
        time: str | None = None,
        map: str | None = None,
        reservation: str | None = None,
        cost: float | None = None,
        currency: str | None = None,
        description: str | None = None,
        notes: str | None = None,
        done: bool | None = None,
    ) -> dict:
        """Change fields on one itinerary row; only the ones given change (see
        add_itinerary_item). done: true marks the row done before its time (the
        app hides it); false keeps it showing after its time has passed."""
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
    def travel_history(trip_id: str | None = None, q: str | None = None, limit: int = HISTORY_LIMIT) -> dict:
        """The change history, newest first: who changed what (source web or mcp),
        when, with before and after values; path names the field (["room"]), a row
        (["items", id]) or a row's field (["items", id, "city"]). Created and
        deleted trips carry a full snapshot; an undo names the entry it reverts.
        q searches names, fields and values. chain_intact is false if the stored
        log was edited by hand. folded counts the oldest entries compacted away (only
        the newest are kept). Any entry's id can be passed to undo_travel_change."""
        ctx = require_ctx()
        doc = read_travel(ctx["service"], ctx["folder_id"])
        return {
            "entries": history_for(doc["history"], trip_id, max(1, min(limit, 500)), q),
            "chain_intact": verify_history(doc["history"], doc["checkpoint"]) is None,
            "folded": (doc["checkpoint"] or {}).get("folded", 0),
        }

    @mcp.tool()
    def undo_travel_change(entry_id: str) -> list[dict]:
        """Undo one history entry: restore a deleted trip, delete a created one, or
        put changed fields and rows back. Refused if something it touched changed
        again since (undo the later entry first). The undo is itself recorded,
        naming the entry it reverts, so it can be undone too."""
        entries = _call(undo_change, entry_id)
        if entries is None:
            raise ToolError(f"No history entry with id {entry_id}")
        return entries

    @mcp.tool()
    def travel_calendar_ics() -> str:
        """The upcoming trips as an iCalendar (.ics) document, the same feed the family
        calendar gets."""
        ctx = require_ctx()
        return build_ics(read_travel(ctx["service"], ctx["folder_id"])["trips"])
