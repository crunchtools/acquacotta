#!/usr/bin/env python3
"""Acquacotta - Pomodoro Time Tracking Application

Sovereign Sandbox v2: Stateless Server + IndexedDB

The server is stateless - it only handles:
1. OAuth authentication with Google
2. Proxying API calls to the active storage plugin (JSON on Drive, Google Sheets, etc.)

All user data lives in the browser's IndexedDB and optionally on the user's Google Drive.
The server never stores any user pomodoro data.

This file is the app itself: the plugin registrations, the configuration and the
helpers the routes share. The routes are in routes/, one file per area.

Credit: kirkjerk (localStorage approach idea, extended to IndexedDB)
"""

import base64
import hashlib
import json
import os
import sys
import traceback
import uuid
from functools import cache
from http import HTTPStatus
from pathlib import Path
from types import SimpleNamespace

# Allow OAuth scope changes (users may have previously granted different scopes)
os.environ["OAUTHLIB_RELAX_TOKEN_SCOPE"] = "1"

# Under `python app.py` this module is __main__. The route modules import it as
# `app`, which must be this copy and not a second one.
if __name__ == "__main__":
    sys.modules["app"] = sys.modules[__name__]

from flask import Flask, jsonify, request, session, url_for
from google.oauth2.credentials import Credentials
from google_auth_oauthlib.flow import Flow
from googleapiclient.discovery import build
from werkzeug.middleware.proxy_fix import ProxyFix

import assistant_plugin
import checklists_plugin
import discussions_plugin
import json_google_drive_storage
import json_pcloud_storage
import plugin_registry
import pomodoro_tools
import rt_plugin
import settings_plugin
import sheets_storage
import social_plugin
import timer_sync_plugin
import todos_plugin
import travel_plugin
from routes import (
    assistant,
    auth,
    checklists,
    mcp,
    pages,
    plugins,
    rt,
    sheets,
    social,
    storage,
    timer_sync,
    todos,
    travel,
)
from transports import pcloud_transport

# Register built-in plugins
plugin_registry.register("storage", "sheets", sheets_storage, sheets_storage.PLUGIN_METADATA)
plugin_registry.register(
    "storage", "json-google-drive", json_google_drive_storage, json_google_drive_storage.PLUGIN_METADATA
)
plugin_registry.register("storage", "json-pcloud", json_pcloud_storage, json_pcloud_storage.PLUGIN_METADATA)

# Mandatory feature plugins — always registered, always enabled, never toggleable.
# Both carry MCP tools (pomodoro data; the user's settings).
plugin_registry.register("extension", "pomodoro", pomodoro_tools, pomodoro_tools.PLUGIN_METADATA)
plugin_registry.register("extension", "settings", settings_plugin, settings_plugin.PLUGIN_METADATA)

# Todos — optional plugin, per-user enable/disable (spec 008). activate_extension sets
# the registry default to on; the per-user choice (plugin_state_todos) governs actual
# enablement on web and MCP.
plugin_registry.register("extension", "todos", todos_plugin, todos_plugin.PLUGIN_METADATA)
plugin_registry.activate_extension("todos")

# Discussions — optional plugin, per-user enable/disable (spec 008), same lifecycle as
# Todos. It was broken out of the Todos "Discussions" list into its own tab.
plugin_registry.register("extension", "discussions", discussions_plugin, discussions_plugin.PLUGIN_METADATA)
plugin_registry.activate_extension("discussions")

# Travel — optional plugin, per-user (spec 017). Trips and their itinerary in
# plugins/travel/data.json; the server alone appends the change history.
plugin_registry.register("extension", "travel", travel_plugin, travel_plugin.PLUGIN_METADATA)
plugin_registry.activate_extension("travel")

# RT Tickets — optional plugin, per-user enable/disable (spec 008). Unlike the
# Drive-owned plugins above, it mirrors an external Request Tracker: the server
# proxies RT REST 2.0 per request using the user's connection config (stored in
# their own Drive), and nothing from RT is persisted server-side.
plugin_registry.register("extension", "rt", rt_plugin, rt_plugin.PLUGIN_METADATA)
plugin_registry.activate_extension("rt")

# Social Share — optional plugin, per-user (spec 012). The installed PWA is an
# Android share target: /share hands the link to the Social tab, which drafts a
# post per channel with Gemini and schedules them through the user's Postiz. Like
# RT, the connection config lives in the user's own Drive and nothing is stored
# server-side.
plugin_registry.register("extension", "social", social_plugin, social_plugin.PLUGIN_METADATA)
plugin_registry.activate_extension("social")

# Assistant — optional plugin, per-user. Read-only Q&A over the user's own data via
# the registry; uses the Gemini key from the Social config. No tab yet.
plugin_registry.register("extension", "assistant", assistant_plugin, assistant_plugin.PLUGIN_METADATA)
plugin_registry.activate_extension("assistant")

# Timer Sync — optional plugin, per-user. Advertises the running timer through
# plugins/timer-sync/synchronization.json in the user's own Drive; no tab.
plugin_registry.register("extension", "timer-sync", timer_sync_plugin, timer_sync_plugin.PLUGIN_METADATA)
plugin_registry.activate_extension("timer-sync")

# Checklists — optional plugin, per-user. Recurring checklists stored in
# plugins/checklists/data.json; "due" is derived at read time, never stored.
plugin_registry.register("extension", "checklists", checklists_plugin, checklists_plugin.PLUGIN_METADATA)
plugin_registry.activate_extension("checklists")

# MCP access appears in the plugin list. It has no server-side module contract —
# enable/disable and per-user state live in the /api/mcp/* routes + the user's Drive, so a
# metadata-only registration is enough. `has_mcp` flags the frontend to render its
# token UI and route its toggle to the MCP endpoints instead of the generic toggle.
MCP_PLUGIN_METADATA = {
    "id": "mcp",
    "name": "MCP Access",
    "description": "Let AI agents (Claude, Kagetora, Takeda) read and manage your todos and time data over MCP.",
    "version": "1.0.0",
    "type": "integration",
    "author": "crunchtools",
    "has_mcp": True,
}
plugin_registry.register("integration", "mcp", SimpleNamespace(), MCP_PLUGIN_METADATA)
# Default backend for users with no recorded choice (post-migration standard).
DEFAULT_STORAGE_BACKEND = "json-google-drive"
# The active backend is resolved per-user (see _active_storage_id); this only sets a
# harmless registry default for the no-user case, matching DEFAULT_STORAGE_BACKEND.
plugin_registry.activate_storage(DEFAULT_STORAGE_BACKEND)

app = Flask(__name__)
# ProxyFix wraps the WSGI callable in place. This is Flask's documented
# idiom; mypy reads it as assigning over a method.
app.wsgi_app = ProxyFix(  # type: ignore[method-assign]
    app.wsgi_app, x_for=1, x_proto=1, x_host=1, x_port=1
)

# Session configuration — uses Flask's built-in signed-cookie sessions (no filesystem required)
secret_key = os.environ.get("FLASK_SECRET_KEY")
if not secret_key:
    if os.environ.get("FLASK_ENV") == "development":
        secret_key = "dev-secret-key-for-local-development-only"
    else:
        raise ValueError("FLASK_SECRET_KEY environment variable must be set in production")
app.config["SECRET_KEY"] = secret_key
# Only require HTTPS cookies in production (localhost uses HTTP)
# Can be overridden via SESSION_COOKIE_SECURE env var (set to "false" for dev)
session_cookie_secure = os.environ.get("SESSION_COOKIE_SECURE", "").lower()
if session_cookie_secure in ("false", "0", "no"):
    app.config["SESSION_COOKIE_SECURE"] = False
elif session_cookie_secure in ("true", "1", "yes"):
    app.config["SESSION_COOKIE_SECURE"] = True
else:
    # Default: secure in production, not secure in development
    app.config["SESSION_COOKIE_SECURE"] = os.environ.get("FLASK_ENV") != "development"
app.config["SESSION_COOKIE_HTTPONLY"] = True  # Prevent JavaScript access
app.config["SESSION_COOKIE_SAMESITE"] = "Lax"  # CSRF protection


def _log_safe(value):
    """Strip CR/LF so a user-controlled value cannot forge log lines."""
    return str(value).replace("\r", " ").replace("\n", " ")


def _log_exception(exc):
    """Log an exception and its traceback on one sanitized line; return a correlation id.

    The traceback is flattened and CR/LF-stripped rather than passed as exc_info,
    because a user-controlled exception message would otherwise be written raw.
    """
    correlation_id = uuid.uuid4().hex[:12]
    chunks = traceback.format_exception(type(exc), exc, exc.__traceback__)
    tb_text = " | ".join(line.rstrip() for chunk in chunks for line in chunk.splitlines())
    app.logger.error("Request failed [%s]: %s", correlation_id, _log_safe(tb_text))
    return correlation_id


def _error_response(exc):
    """Log the real exception server-side; return a generic message and a correlation id."""
    correlation_id = _log_exception(exc)
    return (
        jsonify({"error": "An internal error occurred", "correlation_id": correlation_id}),
        HTTPStatus.INTERNAL_SERVER_ERROR,
    )


def _html_error_response(exc):
    """Browser-facing (non-API) variant of _error_response: plain text, no exception details."""
    correlation_id = _log_exception(exc)
    return (
        f"An internal error occurred. Reference: {correlation_id}",
        HTTPStatus.INTERNAL_SERVER_ERROR,
        {"Content-Type": "text/plain; charset=utf-8"},
    )


def _client_message(exc, default="Request could not be processed"):
    """Return the message a plugin deliberately raised for the client.

    Plugin ValueError/RTError/SocialError messages are written for the user
    (validation errors, "Postiz rejected the API key"); only the first string
    argument is used, never a repr or traceback.
    """
    return exc.args[0] if exc.args and isinstance(exc.args[0], str) else default


@app.errorhandler(Exception)
def handle_exception(e):
    """Return JSON for API errors instead of HTML."""
    if request.path.startswith("/api/"):
        # Log the actual error server-side, but don't expose details to client
        return _error_response(e)
    # For non-API routes, re-raise to get default handling
    raise e


# Google OAuth configuration
GOOGLE_CLIENT_ID = os.environ.get("GOOGLE_CLIENT_ID")
GOOGLE_CLIENT_SECRET = os.environ.get("GOOGLE_CLIENT_SECRET")
SCOPES = [
    "https://www.googleapis.com/auth/drive.file",
    "https://www.googleapis.com/auth/userinfo.email",
    "https://www.googleapis.com/auth/userinfo.profile",
    "openid",
]

# pCloud OAuth configuration. pCloud is a storage backend only — Google stays the
# identity provider — so this credential pair is optional; without it the
# json-pcloud plugin simply cannot be linked.
PCLOUD_CLIENT_ID = os.environ.get("PCLOUD_CLIENT_ID")
PCLOUD_CLIENT_SECRET = os.environ.get("PCLOUD_CLIENT_SECRET")
PCLOUD_AUTHORIZE_URL = "https://my.pcloud.com/oauth2/authorize"
PCLOUD_DEFAULT_FOLDER_PATH = pcloud_transport.ACQUACOTTA_FOLDER_PATH

# OAuth requires HTTPS by default (secure)
# For local development, set OAUTHLIB_INSECURE_TRANSPORT=1 in your environment

# Data directory for user-to-spreadsheet mapping only (no user data stored)
DATA_DIR = Path(os.environ.get("XDG_DATA_HOME", Path.home() / ".local/share")) / "acquacotta"
DATA_DIR.mkdir(parents=True, exist_ok=True)

# Timer duration constants (in minutes)
DEFAULT_POMODORO_DURATION = 25
DEFAULT_SHORT_BREAK = 5
DEFAULT_LONG_BREAK = 15
TIMER_PRESET_MEDIUM = 10

# Default daily goal (in minutes)
DEFAULT_DAILY_GOAL = 300  # 5 hours

# Default pomodoros before long break
DEFAULT_POMODOROS_UNTIL_LONG_BREAK = 4

DEFAULT_POMODORO_TYPES = [
    "Content",
    "Customer/Partner/Community",
    "Learn/Train",
    "Product",
    "PTO",
    "Queued",
    "Social Media",
    "Team",
    "Travel",
    "Unqueued",
]

# Default settings for Sheets
DEFAULT_SETTINGS = {
    "timer_preset_1": DEFAULT_SHORT_BREAK,
    "timer_preset_2": TIMER_PRESET_MEDIUM,
    "timer_preset_3": DEFAULT_LONG_BREAK,
    "timer_preset_4": DEFAULT_POMODORO_DURATION,
    "short_break_minutes": DEFAULT_SHORT_BREAK,
    "long_break_minutes": DEFAULT_LONG_BREAK,
    "pomodoros_until_long_break": DEFAULT_POMODOROS_UNTIL_LONG_BREAK,
    "always_use_short_break": False,
    "sound_enabled": True,
    "notifications_enabled": True,
    "pomodoro_types": DEFAULT_POMODORO_TYPES,
    "auto_start_after_break": False,
    "tick_sound_during_breaks": False,
    "bell_at_pomodoro_end": True,
    "bell_at_break_end": True,
    "show_notes_field": False,
    "pip_timer_enabled": False,
    "working_hours_start": "08:00",
    "working_hours_end": "17:00",
    "clock_format": "auto",
    "period_labels": "auto",
    "daily_minutes_goal": DEFAULT_DAILY_GOAL,
}


# Flask default port
DEFAULT_PORT = 5000


# Per-user storage preference file. Holds ONLY routing metadata (each user's chosen
# backend + the location pointer for each backend) — never user content or PII beyond
# the account email used as the key. Shape:
#   {email: {"backend": "<id>", "sheets": "<spreadsheet_id>", "json-google-drive": "<folder_id>"}}
_BACKEND_KEY = "backend"


def _user_mapping_path():
    """Path to the per-user storage-preference file (migrates the legacy name)."""
    new_path = DATA_DIR / "user_storage.json"
    if not new_path.exists():
        legacy_path = DATA_DIR / "user_spreadsheets.json"
        if legacy_path.exists():
            legacy_path.rename(new_path)
    return new_path


def _read_user_mapping():
    path = _user_mapping_path()
    if path.exists():
        try:
            with open(path) as f:
                return json.load(f)
        except (json.JSONDecodeError, OSError):
            return {}
    return {}


def _write_user_mapping(mapping):
    with open(_user_mapping_path(), "w") as f:
        json.dump(mapping, f)


def _user_entry(mapping, email):
    """The per-user dict, upgrading the legacy bare-spreadsheet-id form."""
    entry = mapping.get(email, {})
    if isinstance(entry, str):  # legacy value was always a Sheets spreadsheet id
        return {"sheets": entry}
    return entry


def get_stored_location(email, plugin_id):
    """Get the stored location id for a user's given backend, or None."""
    return _user_entry(_read_user_mapping(), email).get(plugin_id)


def save_location(email, plugin_id, location_id):
    """Persist a user's location id for a backend."""
    mapping = _read_user_mapping()
    entry = _user_entry(mapping, email)
    entry[plugin_id] = location_id
    mapping[email] = entry
    _write_user_mapping(mapping)


def get_user_backend(email):
    """Return the user's authoritative chosen storage backend id, or None if unset."""
    return _user_entry(_read_user_mapping(), email).get(_BACKEND_KEY)


def set_user_backend(email, plugin_id):
    """Persist the user's authoritative storage-backend choice."""
    mapping = _read_user_mapping()
    entry = _user_entry(mapping, email)
    entry[_BACKEND_KEY] = plugin_id
    mapping[email] = entry
    _write_user_mapping(mapping)


def _oauth_redirect_uri(path):
    """Absolute redirect URI for an OAuth callback path, honoring the proxy."""
    # Allow override via env var for development (e.g., OAUTH_REDIRECT_BASE=http://localhost:5000)
    oauth_base = os.environ.get("OAUTH_REDIRECT_BASE")
    if oauth_base:
        return f"{oauth_base.rstrip('/')}{path}"
    # Build redirect URI from X-Forwarded headers or fall back to request host
    # Take first value if multiple proxies added headers (comma-separated)
    proto = request.headers.get("X-Forwarded-Proto", request.scheme).split(",")[0].strip()
    host = request.headers.get("X-Forwarded-Host", request.host).split(",")[0].strip()
    return f"{proto}://{host}{path}"


def get_google_flow():
    """Create Google OAuth flow."""
    if not GOOGLE_CLIENT_ID or not GOOGLE_CLIENT_SECRET:
        return None
    redirect_uri = _oauth_redirect_uri("/auth/callback")

    return Flow.from_client_config(
        {
            "web": {
                "client_id": GOOGLE_CLIENT_ID,
                "client_secret": GOOGLE_CLIENT_SECRET,
                "auth_uri": "https://accounts.google.com/o/oauth2/auth",
                "token_uri": "https://oauth2.googleapis.com/token",
            }
        },
        scopes=SCOPES,
        redirect_uri=redirect_uri,
    )


def get_credentials_from_request():
    """Extract credentials from request header or body (stateless approach)."""
    # Try X-Credentials header (for GET/DELETE)
    creds_header = request.headers.get("X-Credentials")
    if creds_header:
        try:
            creds_data = json.loads(base64.b64decode(creds_header))
            return creds_data
        except Exception as e:
            app.logger.error("Failed to decode X-Credentials header: %s", _log_safe(e))
            return None

    # Try _credentials in request body (for POST/PUT)
    if request.is_json:
        body = request.get_json(silent=True)
        if body and "_credentials" in body:
            return body["_credentials"]

    return None


def get_spreadsheet_id_from_request():
    """Extract spreadsheet_id from request credentials."""
    creds = get_credentials_from_request()
    if creds:
        return creds.get("spreadsheet_id")
    return None


def get_credentials():
    """Get Google credentials from request (stateless)."""
    creds_data = get_credentials_from_request()
    if not creds_data:
        return None

    try:
        credentials = Credentials(
            token=creds_data.get("token"),
            refresh_token=creds_data.get("refresh_token"),
            token_uri=creds_data.get("token_uri", "https://oauth2.googleapis.com/token"),
            client_id=creds_data.get("client_id"),
            client_secret=creds_data.get("client_secret"),
            scopes=creds_data.get("scopes", []),
        )

        # Only attempt refresh if we have the necessary fields
        if credentials.expired and credentials.refresh_token and credentials.client_id:
            from google.auth.transport.requests import Request

            credentials.refresh(Request())

        return credentials
    except Exception as e:
        has_token = bool(creds_data.get("token"))
        has_refresh = bool(creds_data.get("refresh_token"))
        has_client = bool(creds_data.get("client_id"))
        app.logger.error(
            f"Error creating credentials: {e} (token={has_token}, refresh_token={has_refresh}, client_id={has_client})"
        )
        return None


def _request_user_email():
    """Email of the user making the current request — from the OAuth session (during
    the callback) or the credentials the client sends (stateless API requests)."""
    if session.get("user_email"):
        return session["user_email"]
    creds = get_credentials_from_request()
    return creds.get("user_email") if creds else None


def _active_storage_id():
    """The storage backend for THIS request's user: their authoritative recorded
    choice, never a shared global. Users with no recorded choice get the default."""
    email = _request_user_email()
    if email:
        backend = get_user_backend(email)
        if backend:
            return backend
    return DEFAULT_STORAGE_BACKEND


def _active_storage_backend():
    """The storage backend module for this request's user, or None if unregistered."""
    return plugin_registry.get_plugin("storage", _active_storage_id())


def _storage_context():
    """Build storage context for the requesting user's backend, or None.

    The resolved per-user backend is carried in the context so the data layer
    dispatches to THIS user's backend — never a shared global.
    """
    backend = _active_storage_backend()
    if backend is None:
        return None
    credentials = get_credentials()
    if not credentials:
        return None
    request_creds = get_credentials_from_request()
    if not request_creds:
        return None
    ctx = backend.build_context(credentials, request_creds)
    ctx["backend"] = backend
    return ctx


def is_logged_in():
    """Check if request has valid credentials (stateless)."""
    creds = get_credentials_from_request()
    if not creds or not creds.get("token"):
        return False
    backend = _active_storage_backend()
    if backend is None:
        return True
    metadata = getattr(backend, "PLUGIN_METADATA", {})
    required_fields = metadata.get("frontend_fields", [])
    return all(creds.get(f) for f in required_fields)


# PWA: the manifest makes Acquacotta installable and registers it as an Android
# share target; the service worker exists only because Chrome requires one for
# installability. Both are served from the root so the worker's scope is "/".
STATIC_DIR = Path(__file__).resolve().parent / "static"


@cache
def _asset_version(filename):
    """First 10 hex of the file's SHA-256, computed once per process."""
    return hashlib.sha256((STATIC_DIR / filename).read_bytes()).hexdigest()[:10]


@app.context_processor
def _asset_url_helper():
    """``asset_url('js/storage.js')`` -> ``/static/js/storage.js?v=<content hash>``.

    The hash changes whenever the file does, so a deploy can't leave browsers
    (or Cloudflare, which caches /static for hours) running stale JS.
    """
    return {"asset_url": lambda filename: f"{url_for('static', filename=filename)}?v={_asset_version(filename)}"}


def get_request_data():
    """Get request JSON data, stripping _credentials if present."""
    request_body = request.json
    if request_body and "_credentials" in request_body:
        request_body = {k: v for k, v in request_body.items() if k != "_credentials"}
    return request_body


def _plugin_drive_context():
    """(drive_service, folder_id) for the logged-in user, or (None, None).

    Shared by the plugins that keep their config in the user's Drive (RT, Social).
    """
    if not is_logged_in():
        return None, None
    credentials = get_credentials()
    if not credentials:
        return None, None
    request_creds = get_credentials_from_request()
    folder_id = request_creds.get("folder_id") if request_creds else None
    if not folder_id:
        return None, None
    return build("drive", "v3", credentials=credentials), folder_id


for area in (pages, auth, storage, plugins, sheets, todos, travel, checklists, timer_sync, rt, social, assistant, mcp):
    app.register_blueprint(area.bp)

# Moved to routes/, but still reached as attributes of this module: auth and
# storage call _provision_storage through it, and the tests use the rest.
requests = auth.requests
VERSION_HEADER = todos.VERSION_HEADER
_decrypt_shared_url = pages._decrypt_shared_url
_pending_auth_handoff = auth._pending_auth_handoff
_provision_storage = storage._provision_storage
_social_view_url = pages._social_view_url


if __name__ == "__main__":
    host = os.environ.get("FLASK_HOST", "127.0.0.1")
    app.run(host=host, port=DEFAULT_PORT)
