"""What is on the Postiz calendar: open slots and the posts already there."""

import html
import re
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta

import social_plugin
from social_plugin.common import (
    _ID_RE,
    SocialError,
    _iso_z,
    _parse_bound,
    _parse_iso,
    _require_id,
    _require_iso_date,
    _safe_picture,
)

# Open-slot listing for the composer's slot sheet: days per request, and the
# most windows looked up in one day (Postiz posting times are a handful a day).
_SLOT_MAX_DAYS = 15
_SLOT_MAX_PER_DAY = 8
_SLOT_WORKERS = 7
# Posts listing for the Social tab's schedule view: the widest window per call.
_POSTS_MAX_DAYS = 62
_POST_STATES = frozenset({"QUEUE", "PUBLISHED", "ERROR", "DRAFT"})
_BLOCK_END_RE = re.compile(r"</p\s*>|<br\s*/?>", re.IGNORECASE)
_TAG_RE = re.compile(r"<[^>]*>")


def find_slot(config, integration_id, after=None):
    """Postiz's next free posting slot for a channel, as an ISO-8601 UTC string.

    With ``after`` (ISO-8601), the first free slot strictly after that instant,
    so the composer can step through open slots (crunchtools/postiz >= 0.7.0).
    """
    _require_id(integration_id)
    params = None
    if after:
        _require_iso_date(after)
        params = {"after": after}
    slot = str(
        social_plugin._postiz_request(config, "GET", f"/find-slot/{integration_id}", params=params).get("date") or ""
    )
    if not slot:
        raise SocialError("Postiz returned no free slot")
    # Postiz formats the slot in UTC without an offset ("YYYY-MM-DDTHH:mm:00").
    return slot if slot.endswith("Z") or "+" in slot[10:] else slot + "Z"


def list_slots(config, integration_id, start, end):
    """Every open Postiz slot in ``[start, end)``.

    The range is cut into 24-hour pieces walked in parallel, each with
    ``find_slot(after=...)`` until a slot falls past the piece, so a week costs
    about as long as one day. The pieces only split the work; the caller
    groups slots into its own local days.

    Args:
        config: the user's social config (Postiz URL and key).
        integration_id: the Postiz channel whose posting times to use.
        start, end: ISO-8601 instants with an offset or Z, normally the
            caller's local midnights (so a daylight-saving change in between
            is the caller's arithmetic, not ours). At most ``_SLOT_MAX_DAYS``
            days apart.

    Returns:
        list[str]: the open slots as ISO-8601 UTC strings, ascending, no repeats.

    Raises:
        ValueError: bad channel id, a bound not ISO-8601, or a range that is
            empty or too long.
        SocialError: Postiz unreachable or erroring.
    """
    _require_id(integration_id)
    first, last = _parse_bound(start, "start"), _parse_bound(end, "end")
    if not timedelta(0) < last - first <= timedelta(days=_SLOT_MAX_DAYS):
        raise ValueError(f"end must be after start and at most {_SLOT_MAX_DAYS} days later")
    pieces = []
    begin = first
    while begin < last:
        pieces.append((begin, min(begin + timedelta(days=1), last)))
        begin = pieces[-1][1]

    def walk(piece):
        begin, stop = piece
        found, after = [], begin - timedelta(seconds=1)
        for _ in range(_SLOT_MAX_PER_DAY):
            slot = _parse_iso(social_plugin.find_slot(config, integration_id, _iso_z(after)))
            if slot >= stop or slot <= after:
                break
            found.append(slot)
            after = slot
        return found

    with ThreadPoolExecutor(max_workers=min(len(pieces), _SLOT_WORKERS)) as pool:
        per_piece = list(pool.map(walk, pieces))
    return [_iso_z(slot) for slot in sorted({s for piece in per_piece for s in piece})]


def postiz_html_to_text(value):
    """The HTML Postiz stores back to plain text: paragraphs and breaks become newlines."""
    text = _TAG_RE.sub("", _BLOCK_END_RE.sub("\n", str(value or "")))
    return html.unescape(text).strip()


def _post_record(item):
    """One Postiz post as the schedule view's flat record, or None if malformed.

    Ids are the trust boundary (they reach the UI and Postiz URL paths), so a
    post or channel with an odd id is dropped; the release URL is kept only if
    it is http(s).
    """
    if not isinstance(item, dict):
        return None
    integration = item.get("integration") if isinstance(item.get("integration"), dict) else {}
    post_id, channel_id = str(item.get("id") or ""), str(integration.get("id") or "")
    group = str(item.get("group") or post_id)
    if not (_ID_RE.match(post_id) and _ID_RE.match(channel_id) and _ID_RE.match(group)):
        return None
    try:
        when = _iso_z(_parse_iso(item.get("publishDate")))
    except (TypeError, ValueError):
        return None
    state = str(item.get("state") or "").upper()
    release = str(item.get("releaseURL") or "")
    return {
        "id": post_id,
        "group": group,
        "date": when,
        "state": state if state in _POST_STATES else "QUEUE",
        "text": postiz_html_to_text(item.get("content")),
        "release_url": release if release.startswith(("https://", "http://")) else "",
        "channel": {
            "id": channel_id,
            "name": str(integration.get("name") or ""),
            "identifier": str(integration.get("providerIdentifier") or ""),
            "picture": _safe_picture(integration.get("picture")),
        },
    }


def posts_range(start, end):
    """Parse and check a posts window: ``(start, end)`` datetimes, or ValueError."""
    first, last = _parse_bound(start, "start"), _parse_bound(end, "end")
    if not timedelta(0) < last - first <= timedelta(days=_POSTS_MAX_DAYS):
        raise ValueError(f"end must be after start and at most {_POSTS_MAX_DAYS} days later")
    return first, last


def list_posts(config, start, end):
    """The user's Postiz posts, past and future, published in ``[start, end]``.

    Args:
        config: the user's social config (Postiz URL and key).
        start, end: ISO-8601 instants with an offset or Z, at most
            ``_POSTS_MAX_DAYS`` days apart.

    Returns:
        list[dict]: posts (see ``_post_record``) sorted by date, one per channel;
        posts sharing a ``group`` were created together. A repeating post
        appears once per occurrence, so occurrences share an ``id``.

    Raises:
        ValueError: a bound not ISO-8601, or a range that is empty or too long.
        SocialError: Postiz unreachable or erroring.
    """
    first, last = posts_range(start, end)
    raw = social_plugin._postiz_request(
        config, "GET", "/posts", params={"startDate": _iso_z(first), "endDate": _iso_z(last)}
    )
    items = raw.get("posts") if isinstance(raw, dict) else None
    posts = [p for p in map(_post_record, items if isinstance(items, list) else []) if p]
    return sorted(posts, key=lambda p: (p["date"], p["group"], p["channel"]["name"]))
