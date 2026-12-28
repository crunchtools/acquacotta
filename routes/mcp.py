"""MCP Access — enable/disable the hosted MCP endpoint and mint per-user tokens.

The token seals the user's refresh_token + folder_id (see mcp_tokens). The
revocation state (enabled flag + epoch) lives in the user's own Drive, not on
the server — the server stays stateless. Regenerate/disable advance the epoch
to invalidate previously issued tokens.
"""

import os
import time
from http import HTTPStatus

from flask import jsonify, request

import app as core
import json_google_drive_storage
import mcp_tokens
from routes import AreaBlueprint

bp = AreaBlueprint("mcp", __name__)


def _public_base_url():
    """Best-effort public base URL from proxy headers (for the MCP endpoint)."""
    oauth_base = os.environ.get("OAUTH_REDIRECT_BASE")
    if oauth_base:
        return oauth_base.rstrip("/")
    proto = request.headers.get("X-Forwarded-Proto", request.scheme).split(",")[0].strip()
    host = request.headers.get("X-Forwarded-Host", request.host).split(",")[0].strip()
    return f"{proto}://{host}"


def _mcp_endpoint():
    return f"{_public_base_url()}/mcp"


def _mcp_drive_context():
    """Return (drive_service, folder_id, email) for the logged-in user.

    drive_service is None when credentials or the Drive folder aren't available
    (MCP access requires the JSON-on-Drive backend).
    """
    request_creds = core.get_credentials_from_request()
    if not request_creds:
        return None, None, None
    email = request_creds.get("user_email")
    folder_id = request_creds.get("folder_id")
    credentials = core.get_credentials()
    if not credentials or not folder_id:
        return None, folder_id, email
    return core.build("drive", "v3", credentials=credentials), folder_id, email


@bp.route("/api/mcp/status", methods=["GET"])
def api_mcp_status():
    """Report whether MCP access is enabled for the requesting user."""
    drive_service, folder_id, email = _mcp_drive_context()
    if not email:
        return jsonify({"error": "Not logged in"}), HTTPStatus.UNAUTHORIZED
    enabled = bool(drive_service) and json_google_drive_storage.get_mcp_state(drive_service, folder_id)["enabled"]
    return jsonify({"enabled": enabled, "endpoint": _mcp_endpoint()})


def _mint_mcp_token():
    """Shared enable/regenerate logic. Returns (response, status)."""
    request_creds = core.get_credentials_from_request()
    if not request_creds:
        return jsonify({"error": "Not logged in"}), HTTPStatus.UNAUTHORIZED
    email = request_creds.get("user_email")
    refresh_token = request_creds.get("refresh_token")
    folder_id = request_creds.get("folder_id")
    if not email:
        return jsonify({"error": "No user email in credentials"}), HTTPStatus.BAD_REQUEST
    if not refresh_token:
        return jsonify(
            {"error": "No Google refresh token available — sign out and sign in again to grant offline access"}
        ), HTTPStatus.BAD_REQUEST
    if not folder_id:
        return jsonify(
            {"error": "MCP access requires the JSON-on-Google-Drive backend (no folder_id configured)"}
        ), HTTPStatus.BAD_REQUEST

    credentials = core.get_credentials()
    if not credentials:
        return jsonify({"error": "Not logged in"}), HTTPStatus.UNAUTHORIZED
    drive_service = core.build("drive", "v3", credentials=credentials)
    epoch = int(time.time())
    json_google_drive_storage.set_mcp_state(drive_service, folder_id, enabled=True, epoch=epoch)
    try:
        token = mcp_tokens.seal(email, refresh_token, folder_id, issued_at=epoch)
    except mcp_tokens.TokenError as e:
        return core._error_response(e)
    return jsonify({"status": "ok", "enabled": True, "token": token, "endpoint": _mcp_endpoint()})


@bp.route("/api/mcp/enable", methods=["POST"])
def api_mcp_enable():
    """Enable MCP access and mint a bearer token (shown once)."""
    return _mint_mcp_token()


@bp.route("/api/mcp/regenerate", methods=["POST"])
def api_mcp_regenerate():
    """Rotate the token: advance the epoch (invalidating old tokens) and mint a new one."""
    return _mint_mcp_token()


@bp.route("/api/mcp/disable", methods=["POST"])
def api_mcp_disable():
    """Disable MCP access. Existing tokens stop working immediately."""
    drive_service, folder_id, email = _mcp_drive_context()
    if not email:
        return jsonify({"error": "Not logged in"}), HTTPStatus.UNAUTHORIZED
    if drive_service:
        state = json_google_drive_storage.get_mcp_state(drive_service, folder_id)
        json_google_drive_storage.set_mcp_state(drive_service, folder_id, enabled=False, epoch=state["epoch"])
    return jsonify({"status": "ok", "enabled": False})
