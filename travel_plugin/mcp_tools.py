"""The travel tools on the MCP server."""

import deep_links
import travel_plugin
from travel_plugin.edits import add_item, add_trip, modify_item, modify_trip, move_item, remove_item, remove_trip
from travel_plugin.history import HISTORY_LIMIT, history_for, verify_history
from travel_plugin.ics import build_ics
from travel_plugin.model import _ITEM_FIELDS, _TRIP_SCALARS, TRIP_TEXT_FIELDS
from travel_plugin.queries import get_trip, query_trips, upcoming_summary
from travel_plugin.undo import undo_change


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
        return upcoming_summary(travel_plugin.read_travel(ctx["service"], ctx["folder_id"])["trips"])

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
        doc = travel_plugin.read_travel(ctx["service"], ctx["folder_id"])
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
        return build_ics(travel_plugin.read_travel(ctx["service"], ctx["folder_id"])["trips"])
