#!/usr/bin/env python3
"""Acquacotta MCP server — hosted, per-user, API-gateway access to plugin data.

A separate process from the Flask web app, speaking MCP over Streamable HTTP.
It stores nothing: every request carries a sealed bearer token (see
:mod:`mcp_tokens`) that it decrypts in memory to reach one user's own Google
Drive storage, through the exact same plugin functions the web app uses.

Auth: `Authorization: Bearer aqc_v1.<blob>` → unseal → check the per-user
Google Drive service → check the per-user revocation epoch (in the user's Drive) → dispatch.

Run: ``python3 mcp_server.py`` (host/port from MCP_HOST / MCP_PORT).
Behind the in-container Apache, `/mcp` proxies here; nothing else changes.
"""

import os

from fastmcp import FastMCP
from fastmcp.exceptions import ToolError
from fastmcp.server.dependencies import get_http_headers
from google.auth.transport.requests import Request
from google.oauth2.credentials import Credentials
from googleapiclient.discovery import build

import discussions_plugin
import json_google_drive_storage
import mcp_tokens
import plugin_registry
import pomodoro_tools
import rt_plugin
import settings_plugin
import sheets_storage
import todos_plugin
import travel_plugin

# OAuth scopes needed to exchange a refresh token for Drive access.
SCOPES = [
    "https://www.googleapis.com/auth/drive.file",
    "https://www.googleapis.com/auth/userinfo.email",
    "https://www.googleapis.com/auth/userinfo.profile",
    "openid",
]

# Register the plugins the MCP server exposes. Drive-backed storage is the MCP
# backend (tokens carry a folder_id). Pomodoro is a mandatory plugin (its tools are
# always available); Todos is an optional plugin (per-user gated). This mirrors the
# web app's registration but is self-contained so we never import Flask.
plugin_registry.register("storage", "sheets", sheets_storage, sheets_storage.PLUGIN_METADATA)
plugin_registry.register(
    "storage", "json-google-drive", json_google_drive_storage, json_google_drive_storage.PLUGIN_METADATA
)
plugin_registry.register("extension", "pomodoro", pomodoro_tools, pomodoro_tools.PLUGIN_METADATA)
plugin_registry.register("extension", "settings", settings_plugin, settings_plugin.PLUGIN_METADATA)
plugin_registry.register("extension", "todos", todos_plugin, todos_plugin.PLUGIN_METADATA)
plugin_registry.register("extension", "discussions", discussions_plugin, discussions_plugin.PLUGIN_METADATA)
plugin_registry.register("extension", "rt", rt_plugin, rt_plugin.PLUGIN_METADATA)
plugin_registry.register("extension", "travel", travel_plugin, travel_plugin.PLUGIN_METADATA)
plugin_registry.activate_storage("json-google-drive")

mcp = FastMCP(
    "acquacotta",
    instructions=(
        "Acquacotta productivity cockpit — per-user access to the caller's own todos, "
        "discussions, and pomodoro time-tracking data, stored in their Google Drive. Use "
        "list_todos/create_todo/complete_todo/update_todo to manage tasks, "
        "list_discussions/create_discussion/mark_discussed to manage conversations to have "
        "with people, list_tickets/get_ticket to read the caller's Request Tracker tickets "
        "(and reply/comment/set status on them), travel_summary/list_trips/create_trip/"
        "add_itinerary_item/travel_history to manage trips, get_pomodoros/get_time_summary to read "
        "tracked time, and get_settings/update_settings (plus get_rt_config/set_rt_config) to "
        "change the caller's preferences. All calls act only on the authenticated user's data."
    ),
)


def _build_drive_service(refresh_token):
    """Exchange a refresh token for a live Google Drive service (nothing persisted)."""
    client_id = os.environ.get("GOOGLE_CLIENT_ID")
    client_secret = os.environ.get("GOOGLE_CLIENT_SECRET")
    if not client_id or not client_secret:
        raise ToolError("Server is missing Google OAuth configuration")
    credentials = Credentials(
        token=None,
        refresh_token=refresh_token,
        token_uri="https://oauth2.googleapis.com/token",
        client_id=client_id,
        client_secret=client_secret,
        scopes=SCOPES,
    )
    try:
        credentials.refresh(Request())
    except Exception as exc:  # surface a clean re-auth hint to the agent
        raise ToolError(
            "Google credentials expired or revoked — re-enable MCP access in Acquacotta to mint a fresh token"
        ) from exc
    return build("drive", "v3", credentials=credentials)


def require_ctx():
    """Authenticate the current request and return {'service','folder_id','email'}.

    Raises ToolError (never touching storage) on any missing/invalid/revoked token.
    """
    # include_all=True is required: FastMCP 3.x strips `authorization` from the
    # default header view (2.x kept it), so ask for the full set explicitly.
    headers = get_http_headers(include_all=True)
    auth = headers.get("authorization", "")
    if not auth.lower().startswith("bearer "):
        raise ToolError("Missing bearer token — set Authorization: Bearer <acquacotta MCP token>")
    token = auth[len("bearer ") :].strip()

    try:
        payload = mcp_tokens.unseal(token)
    except mcp_tokens.TokenError as exc:
        raise ToolError(f"Invalid token: {exc}") from exc

    drive_service = _build_drive_service(payload["refresh_token"])
    state = json_google_drive_storage.get_mcp_state(drive_service, payload["folder_id"])
    if mcp_tokens.is_revoked(payload, state):
        raise ToolError("Token revoked — MCP access is disabled or this token was superseded")

    return {"service": drive_service, "folder_id": payload["folder_id"], "email": payload["email"]}


def _make_plugin_ctx(plugin_id):
    """Wrap require_ctx so a plugin's tools are gated on the CALLER's own choice.

    Extension enablement is per-user: a tool only works while the caller has that
    plugin enabled in their own settings (``plugin_state_<id>`` in their storage).
    A plugin is enabled unless the user has explicitly turned it off, so newly added
    plugins default on. Core tools (pomodoros) bypass this entirely.
    """

    def require_plugin_ctx():
        ctx = require_ctx()
        settings = json_google_drive_storage.get_settings(ctx["service"], ctx["folder_id"], {})
        if not settings.get(f"plugin_state_{plugin_id}", True):
            raise ToolError(
                f"The '{plugin_id}' plugin is disabled for your account — enable it in Acquacotta to use these tools"
            )
        return ctx

    return require_plugin_ctx


# Every plugin's tools register through the same path. Mandatory plugins (Pomodoro)
# use require_ctx directly — always available; optional plugins (Todos) are gated
# per-user on the calling user's own plugin choice (spec 008/009).
for plugin_id, registrar, mandatory in plugin_registry.get_mcp_tool_registrars():
    registrar(mcp, require_ctx if mandatory else _make_plugin_ctx(plugin_id))


def main():
    host = os.environ.get("MCP_HOST", "127.0.0.1")
    port = int(os.environ.get("MCP_PORT", "5001"))
    # FastMCP's DNS-rebinding host/origin protection assumes a localhost-browser
    # threat model: it rejects any Host header that isn't localhost with a 421.
    # Acquacotta runs the server bound to 127.0.0.1 behind a trusted reverse proxy
    # that terminates TLS and forwards the public Host, and every data operation
    # requires a bearer token — so Apache + token auth are the real controls and
    # this check only breaks the proxied /mcp path. Disable it.
    mcp.run(transport="streamable-http", host=host, port=port, host_origin_protection=False)


if __name__ == "__main__":
    main()
