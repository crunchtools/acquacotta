"""Per-user connection config, stored in the user's own Google Drive."""

import json
import re
from urllib.parse import urlparse

import plugin_common
import social_plugin
from social_plugin.common import _ID_RE, _MAX_CHANNELS

PLUGIN_METADATA = {
    "id": "social",
    "name": "Social Share",
    "description": "Share a link from your phone, draft a post per channel with AI, and schedule it through Postiz",
    "version": "1.0.0",
    "type": "extension",
    "author": "Crunchtools",
    "has_tab": True,
    "tab_label": "Social",
    "tab_id": "social",
    "has_counts": False,
    "has_sync": False,
    "has_import_export": False,
    "local_stores": ["social_cache"],
}

CONFIG_FILE = plugin_common.CONFIG_FILE

DEFAULT_GEMINI_MODEL = "gemini-3.8-flash"
POSTIZ_API_SUFFIX = "/public/v1"
_MODEL_RE = re.compile(r"\A[a-z0-9][a-z0-9.\-]{0,63}\Z")
_URL_SCHEME = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*://")

_SECRET_CONFIG_FIELDS = ("postiz_api_key", "gemini_api_key")
_PLAIN_CONFIG_FIELDS = ("postiz_base_url", "gemini_model")
_LIST_CONFIG_FIELDS = ("default_channels",)


def _empty_config():
    """A fresh, fully-defaulted config. Never share one instance."""
    return {
        "postiz_base_url": "",
        "postiz_api_key": "",
        "gemini_api_key": "",
        "gemini_model": DEFAULT_GEMINI_MODEL,
        "default_channels": [],
    }


def _clean_channels(value):
    if not isinstance(value, list) or len(value) > _MAX_CHANNELS:
        raise ValueError(f"default_channels must be a list of at most {_MAX_CHANNELS} channel ids")
    if not all(isinstance(item, str) and _ID_RE.match(item) for item in value):
        raise ValueError("default_channels must contain Postiz channel ids")
    return list(dict.fromkeys(value))


def normalize_postiz_base(value):
    """Turn what a user types into the public API base.

    "postiz.example.com", "postiz.example.com/api" and
    "https://postiz.example.com/api/public/v1" all become
    "https://postiz.example.com/api/public/v1". A bare host gets ``/api``: a
    self-hosted Postiz serves its frontend at the root and the backend under
    ``/api``, and the frontend answers ``/public/v1`` with a redirect. Configs
    saved before this rule (``https://host/public/v1``) are repaired the same way.
    """
    base = (value or "").strip().rstrip("/")
    if not base:
        return ""
    if not _URL_SCHEME.match(base):
        base = "https://" + base
    parsed = urlparse(base)
    path = parsed.path.rstrip("/").removesuffix(POSTIZ_API_SUFFIX) or "/api"
    return f"{parsed.scheme}://{parsed.netloc}{path}{POSTIZ_API_SUFFIX}"


def validate_config(config):
    """Return a clean, fully-defaulted config from caller input. Raises ValueError."""
    if not isinstance(config, dict):
        raise ValueError("config must be an object")
    clean = _empty_config()
    for field in _PLAIN_CONFIG_FIELDS + _SECRET_CONFIG_FIELDS:
        value = config.get(field)
        if value is None:
            continue
        if not isinstance(value, str):
            raise ValueError(f"{field} must be a string")
        clean[field] = value.strip()
    if config.get("default_channels") is not None:
        clean["default_channels"] = _clean_channels(config["default_channels"])
    clean["postiz_base_url"] = normalize_postiz_base(clean["postiz_base_url"])
    if not clean["gemini_model"]:
        clean["gemini_model"] = DEFAULT_GEMINI_MODEL
    if not _MODEL_RE.match(clean["gemini_model"]):
        raise ValueError("gemini_model must be a model name such as " + DEFAULT_GEMINI_MODEL)
    return clean


def read_config(drive_service, folder_id):
    """Read the user's config from their Drive; a missing or corrupt file gives defaults."""
    content = plugin_common.config_transport(drive_service, folder_id, PLUGIN_METADATA["id"]).download_file(CONFIG_FILE)
    if content is None:
        return _empty_config()
    try:
        stored = json.loads(content)
        config = validate_config(stored)
    except (json.JSONDecodeError, TypeError, ValueError):
        return _empty_config()
    for field in _SECRET_CONFIG_FIELDS:
        config[field] = plugin_common.decrypt_secret(config[field])
    return config


def write_config(drive_service, folder_id, config):
    """Persist the config to the user's Drive (full replace), secrets encrypted."""
    clean = validate_config(config)
    return plugin_common.save_config(drive_service, folder_id, PLUGIN_METADATA["id"], clean, _SECRET_CONFIG_FIELDS)


def public_config(config):
    """Config safe for a browser: secrets replaced by ``has_<field>`` flags."""
    public = {field: config.get(field, "") for field in _PLAIN_CONFIG_FIELDS}
    public["default_channels"] = list(config.get("default_channels") or [])
    for field in _SECRET_CONFIG_FIELDS:
        public[f"has_{field}"] = bool((config.get(field) or "").strip())
    return public


def update_config(drive_service, folder_id, changes):
    """Merge ``changes`` into the stored config and persist it.

    A plain or list field is overwritten when present; a secret only when a
    non-empty value is given, so saving the form never wipes a masked key.
    """
    merged = social_plugin.read_config(drive_service, folder_id)
    for field in _PLAIN_CONFIG_FIELDS + _LIST_CONFIG_FIELDS:
        if changes.get(field) is not None:
            merged[field] = changes[field]
    for field in _SECRET_CONFIG_FIELDS:
        if changes.get(field):
            merged[field] = changes[field]
    return social_plugin.write_config(drive_service, folder_id, merged)


def postiz_configured(config):
    """True when the config has both a Postiz API URL and an API key."""
    return bool(config.get("postiz_base_url") and config.get("postiz_api_key"))


def postiz_app_url(config):
    """The Postiz web app root, for an "open in Postiz" link."""
    base = (config.get("postiz_base_url") or "").removesuffix(POSTIZ_API_SUFFIX)
    return base.removesuffix("/api") or ""
