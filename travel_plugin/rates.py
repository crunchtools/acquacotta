"""Exchange rates.

A trip keeps the rates it last fetched, so its costs total in one currency
offline, and a trip that is over keeps the rates of its time. They come from
the European Central Bank's daily reference rates (EUR-based, working days,
about 30 currencies, no key); the server fetches them so the browser talks to
nobody else, and holds them a few hours.
"""

import json
import os
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path

import requests

import travel_plugin

ECB_RATES_URL = "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml"
_RATES_TTL = timedelta(hours=6)
_RATES_TIMEOUT_S = 10
_RATES_MAX_BYTES = 64 * 1024  # the daily file is about 2 KB; anything far bigger is not it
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
    if not travel_plugin._rates_cache.get("at") or now - travel_plugin._rates_cache["at"] >= _RATES_TTL:
        travel_plugin._rates_cache.update(at=now, value=parse_ecb_rates(_download_ecb(get)))
    return travel_plugin._rates_cache["value"]


def _download_ecb(get):
    """The ECB's daily file as text, read no further than _RATES_MAX_BYTES (K1)."""
    with get(ECB_RATES_URL, timeout=_RATES_TIMEOUT_S, stream=True) as resp:
        resp.raise_for_status()
        body = resp.raw.read(_RATES_MAX_BYTES + 1, decode_content=True)
    if len(body) > _RATES_MAX_BYTES:
        raise ValueError("the ECB rates file is larger than expected")
    return body.decode("utf-8", "replace")
