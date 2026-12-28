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

The package keeps one file per area and publishes the plugin from here:

- ``model.py``: What a trip and an itinerary row are: their vocabulary, limits and validation.
- ``rates.py``: Exchange rates.
- ``history.py``: The change history: diffs, the hash chain, compaction, and reading it by page.
- ``rows.py``: Itinerary rows in a list: finding, placing and moving them.
- ``rebase.py``: Rebasing a browser's list: what it has not seen stays.
- ``store.py``: The travel document in Drive: reading it, and writing it under the user's lock.
- ``queries.py``: Reading trips: search, totals, the upcoming summary and the share-link view.
- ``undo.py``: Undoing one history entry.
- ``edits.py``: The changes MCP tools make to a trip and its itinerary.
- ``ics.py``: The family calendar feed (RFC 5545).
- ``mcp_tools.py``: The travel tools on the MCP server.

A name the tests replace on the package (``_HISTORY_MAX``, ``read_travel``, ...) is read as
``travel_plugin.<name>`` inside it too, so replacing it reaches every caller.
"""

import plugin_common
from travel_plugin.edits import add_item, add_trip, modify_item, modify_trip, move_item, remove_item, remove_trip
from travel_plugin.history import (
    _HISTORY_KEEP,
    _HISTORY_MAX,
    _HISTORY_PAGE,
    HISTORY_LIMIT,
    _append_history,
    diff_trips,
    history_for,
    history_page,
    history_since,
    verify_history,
)
from travel_plugin.ics import build_ics
from travel_plugin.mcp_tools import register_mcp_tools
from travel_plugin.model import (
    CALENDAR_STEPS,
    ITEM_STATUSES,
    ITEM_TEXT_FIELDS,
    LEGACY_EVENTS,
    PLUGIN_ID,
    PLUGIN_METADATA,
    SAMPLE_ENV,
    STATUSES,
    STEPS,
    TRIP_TEXT_FIELDS,
    TYPES,
    clean_item,
    clean_trip,
    logger,
    read_sample,
    validate_sync_payload,
)
from travel_plugin.queries import (
    get_trip,
    is_upcoming,
    query_trips,
    shared_trip,
    shared_view,
    trip_total,
    upcoming_summary,
)
from travel_plugin.rates import ECB_RATES_URL, RATES_ENV, _rates_cache, ecb_rates, parse_ecb_rates
from travel_plugin.rebase import rebase_trips
from travel_plugin.rows import insert_in_date_order, move_in_items
from travel_plugin.store import (
    _LOCK_DIR,
    _LOCK_TIMEOUT_S,
    PLUGIN_FOLDER,
    TRAVEL_FILE,
    _empty_doc,
    _writer_lock,
    read_travel,
    save_trips,
    sync_from_web,
)
from travel_plugin.undo import revert_entry, undo_change
