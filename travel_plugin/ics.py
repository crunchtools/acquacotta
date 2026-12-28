"""The family calendar feed (RFC 5545)."""

from datetime import date, datetime, timedelta, timezone

from travel_plugin.model import CALENDAR_STEPS
from travel_plugin.queries import _sort_key

_ICS_LINE_OCTETS = 75  # RFC 5545 §3.1
_UTF8_CONTINUATION = 0x80  # 10xxxxxx
_UTF8_TAG_MASK = 0xC0  # the top two bits tell a continuation byte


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
