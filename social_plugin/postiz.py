"""Postiz public API client: the request itself, the connection test and the channels."""

from concurrent.futures import ThreadPoolExecutor
from http import HTTPStatus
from urllib.parse import urlparse

import requests

import plugin_common
import social_plugin
from social_plugin.common import _DEFAULT_LIMIT, _ID_RE, _MAX_CHANNELS, SocialError, _safe_picture
from social_plugin.config import normalize_postiz_base, postiz_configured

# Postiz reports each channel's limit through /integration-settings/:id. These
# cover a channel whose settings call fails; anything unlisted gets the default.
_FALLBACK_LIMITS = {
    "x": 280,
    "bluesky": 300,
    "threads": 500,
    "mastodon": 500,
    "linkedin": 3000,
    "linkedin-page": 3000,
    "instagram": 2200,
    "instagram-standalone": 2200,
    "facebook": 63206,
}

# Operator-trusted Postiz hosts that may resolve to private addresses.
_POSTIZ_ALLOWLIST_ENV = "SOCIAL_ALLOWED_HOSTS"
_HTTP_TIMEOUT = 15
_SETTINGS_WORKERS = 5


def _postiz_request(config, method, path, **kwargs):
    if not postiz_configured(config):
        raise ValueError("Postiz is not configured: set its URL and API key in Social settings")
    base = normalize_postiz_base(config["postiz_base_url"])
    plugin_common.check_destination(base, _POSTIZ_ALLOWLIST_ENV)
    # The API key travels in a header, so plain http is only for a host the
    # operator allowlisted (a Postiz on the same machine or LAN).
    parsed = urlparse(base)
    if parsed.scheme != "https" and (parsed.hostname or "").lower() not in plugin_common.allowed_hosts(
        _POSTIZ_ALLOWLIST_ENV
    ):
        raise ValueError("The Postiz API URL must use https")
    headers = {"Authorization": config["postiz_api_key"], "Accept": "application/json"}
    try:
        resp = plugin_common.session_for(base, _POSTIZ_ALLOWLIST_ENV).request(
            method, f"{base}{path}", headers=headers, timeout=_HTTP_TIMEOUT, allow_redirects=False, **kwargs
        )
    except requests.RequestException as exc:
        raise SocialError("Could not reach Postiz") from exc
    if resp.status_code in (HTTPStatus.UNAUTHORIZED, HTTPStatus.FORBIDDEN):
        raise SocialError("Postiz rejected the API key")
    if HTTPStatus.MULTIPLE_CHOICES <= resp.status_code < HTTPStatus.BAD_REQUEST:
        raise SocialError(
            f"Postiz redirected the API call (HTTP {resp.status_code}); the URL should end in /api/public/v1"
        )
    if resp.status_code >= HTTPStatus.BAD_REQUEST:
        raise SocialError(f"Postiz returned HTTP {resp.status_code}: {resp.text[:300]}")
    try:
        return resp.json()
    except ValueError as exc:
        raise SocialError("Postiz did not return JSON; check the base URL ends in /api/public/v1") from exc


def test_connection(config):
    """Confirm the URL and key work; returns how many channels Postiz has."""
    social_plugin._postiz_request(config, "GET", "/is-connected")
    return {"ok": True, "channels": len(list_integrations(config, with_limits=False))}


def _channel_limit(config, integration_id, identifier):
    try:
        settings = social_plugin._postiz_request(config, "GET", f"/integration-settings/{integration_id}")
        limit = int((settings.get("output") or {}).get("maxLength") or 0)
    except (SocialError, ValueError, TypeError, AttributeError):
        limit = 0
    return limit or _FALLBACK_LIMITS.get(identifier, _DEFAULT_LIMIT)


def list_integrations(config, with_limits=True):
    """The Postiz channels, each with id, name, identifier, picture, disabled, max_length.

    Channels whose id is not a plain token are dropped: ids are interpolated into
    the UI and into Postiz URL paths.
    """
    raw = social_plugin._postiz_request(config, "GET", "/integrations")
    channels = []
    for item in raw if isinstance(raw, list) else []:
        if not isinstance(item, dict) or not _ID_RE.match(str(item.get("id", ""))):
            continue
        channels.append(
            {
                "id": str(item["id"]),
                "name": str(item.get("name") or ""),
                "identifier": str(item.get("identifier") or ""),
                "picture": _safe_picture(item.get("picture")),
                "disabled": bool(item.get("disabled")),
                "max_length": _FALLBACK_LIMITS.get(str(item.get("identifier") or ""), _DEFAULT_LIMIT),
            }
        )
    # Postiz has no bulk settings call, so limits cost one request per channel:
    # only for enabled channels, bounded, and in parallel.
    wanted = [c for c in channels if not c["disabled"]][:_MAX_CHANNELS] if with_limits else []
    if wanted:
        with ThreadPoolExecutor(max_workers=_SETTINGS_WORKERS) as pool:
            limits = pool.map(lambda c: _channel_limit(config, c["id"], c["identifier"]), wanted)
        for channel, limit in zip(wanted, limits, strict=True):
            channel["max_length"] = limit
    return channels
