"""What the Social Share files share: the error type, ids and times."""

import re
from datetime import datetime, timezone

_DEFAULT_LIMIT = 3000

_ID_RE = re.compile(r"\A[A-Za-z0-9_-]{1,64}\Z")
_PAGE_FIELD_CHARS = 500
_MAX_CHANNELS = 20


class SocialError(Exception):
    """An upstream call failed (Postiz, Gemini, or the shared page).

    Routes map it to 502; ValueError (bad input or config) maps to 400.
    """


def _safe_picture(value):
    return value if isinstance(value, str) and value.startswith(("https://", "http://")) else ""


def _parse_iso(value):
    return datetime.fromisoformat(str(value).replace("Z", "+00:00"))


def _iso_z(when):
    return when.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")


def _parse_bound(value, name):
    try:
        when = _parse_iso(value)
    except ValueError as exc:
        raise ValueError(f"{name} must be an ISO-8601 string") from exc
    if when.tzinfo is None:
        raise ValueError(f"{name} needs a UTC offset")
    return when


def _require_id(value):
    if not isinstance(value, str) or not _ID_RE.match(value):
        raise ValueError("invalid channel id")


def _utc_now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")


def _require_iso_date(date):
    try:
        datetime.fromisoformat(str(date).replace("Z", "+00:00"))
    except ValueError as exc:
        raise ValueError("date must be an ISO-8601 string") from exc
