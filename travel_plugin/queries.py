"""Reading trips: search, totals, the upcoming summary and the share-link view."""

from datetime import date, datetime, timezone

import travel_plugin
from travel_plugin.rows import _find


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
    trips = travel_plugin.read_travel(drive_service, folder_id)["trips"]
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
    return next((t for t in travel_plugin.read_travel(drive_service, folder_id)["trips"] if t["id"] == trip_id), None)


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
