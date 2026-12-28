"""RT Tickets — proxy to the user's Request Tracker.

RT is the source of truth; the server holds nothing. Reads fetch live from RT
REST 2.0; writes post back to RT. Only the connection config lives in the user's
own Drive (plugins/rt/config.json), read per request and used in memory. Google
creds + folder_id arrive the usual stateless way (X-Credentials header on GET,
_credentials in the body on POST).
"""

from datetime import date
from http import HTTPStatus

from flask import jsonify, request
from googleapiclient.errors import HttpError

import app as core
import rt_plugin
from routes import AreaBlueprint

bp = AreaBlueprint("rt", __name__)

# Which request-body field carries the value for each write action.
_RT_ACTION_BODY_KEY = {"reply": "content", "comment": "content", "status": "status"}


def _rt_error_response(exc):
    """Map a plugin exception to a JSON error response, or None if not ours."""
    if isinstance(exc, ValueError):
        return jsonify({"error": core._client_message(exc)}), HTTPStatus.BAD_REQUEST
    if isinstance(exc, rt_plugin.RTError):
        return jsonify({"error": core._client_message(exc)}), HTTPStatus.BAD_GATEWAY
    return None


@bp.route("/api/rt/config", methods=["GET"])
def api_rt_get_config():
    """Return the caller's RT connection config (secrets masked)."""
    drive_service, folder_id = core._plugin_drive_context()
    if not drive_service:
        return jsonify({"error": "Not logged in"}), HTTPStatus.UNAUTHORIZED
    try:
        config = rt_plugin.read_config(drive_service, folder_id)
    except HttpError as e:
        return core._error_response(e)
    return jsonify(rt_plugin.public_config(config))


@bp.route("/api/rt/config", methods=["POST"])
def api_rt_save_config():
    """Save the caller's RT connection config to their Drive.

    Plain fields are overwritten by whatever the form submits; a secret field is
    only overwritten when a non-empty value is provided, so editing other fields
    doesn't wipe a previously stored token/password (they are masked on read).
    """
    drive_service, folder_id = core._plugin_drive_context()
    if not drive_service:
        return jsonify({"error": "Not logged in"}), HTTPStatus.UNAUTHORIZED
    payload = core.get_request_data() or {}
    if not isinstance(payload, dict):
        return jsonify({"error": "RT config must be a JSON object"}), HTTPStatus.BAD_REQUEST
    try:
        clean = rt_plugin.update_config(drive_service, folder_id, payload)
    except ValueError as ve:
        return jsonify({"error": core._client_message(ve)}), HTTPStatus.BAD_REQUEST
    except HttpError as e:
        return core._error_response(e)
    return jsonify(rt_plugin.public_config(clean))


@bp.route("/api/rt/test", methods=["POST"])
def api_rt_test():
    """Test the stored RT connection; returns RT's version on success."""
    drive_service, folder_id = core._plugin_drive_context()
    if not drive_service:
        return jsonify({"error": "Not logged in"}), HTTPStatus.UNAUTHORIZED
    try:
        config = rt_plugin.read_config(drive_service, folder_id)
        result = rt_plugin.test_connection(config)
    except (ValueError, rt_plugin.RTError) as exc:
        return _rt_error_response(exc)
    except HttpError as e:
        return core._error_response(e)
    return jsonify(result)


@bp.route("/api/rt/sync", methods=["GET"])
def api_rt_sync():
    """Fetch the caller's RT tickets live (read-through). Cached client-side.

    ``?scope=closed`` returns the saved search's recently resolved and rejected
    tickets instead (rt_plugin.closed_query); the default is the search itself.
    """
    drive_service, folder_id = core._plugin_drive_context()
    if not drive_service:
        return jsonify({"error": "Not logged in"}), HTTPStatus.UNAUTHORIZED
    scope = request.args.get("scope", "active")
    if scope not in ("active", "closed"):
        return jsonify({"error": "scope must be active or closed"}), HTTPStatus.BAD_REQUEST
    try:
        config = rt_plugin.read_config(drive_service, folder_id)
        if not rt_plugin.config_is_connectable(config):
            return jsonify({"tickets": [], "configured": False})
        query = rt_plugin.closed_query(config.get("query"), date.today()) if scope == "closed" else None
        tickets = rt_plugin.fetch_tickets(config, query=query)
    except (ValueError, rt_plugin.RTError) as exc:
        return _rt_error_response(exc)
    except HttpError as e:
        return core._error_response(e)
    return jsonify({"tickets": tickets, "configured": True})


@bp.route("/api/rt/import", methods=["POST"])
def api_rt_import():
    """Backfill RT time entries as pomodoros (user-triggered; re-runnable)."""
    drive_service, folder_id = core._plugin_drive_context()
    if not drive_service:
        return jsonify({"error": "Not logged in"}), HTTPStatus.UNAUTHORIZED
    try:
        config = rt_plugin.read_config(drive_service, folder_id)
        if not rt_plugin.config_is_connectable(config):
            return jsonify({"error": "RT is not configured"}), HTTPStatus.BAD_REQUEST
        result = rt_plugin.import_history(drive_service, folder_id, config)
    except (ValueError, rt_plugin.RTError) as exc:
        return _rt_error_response(exc)
    except HttpError as e:
        return core._error_response(e)
    return jsonify(result)


@bp.route("/api/rt/ticket/<ticket_id>", methods=["GET"])
def api_rt_ticket(ticket_id):
    """Fetch one ticket live by id, for deep links to tickets outside the query."""
    drive_service, folder_id = core._plugin_drive_context()
    if not drive_service:
        return jsonify({"error": "Not logged in"}), HTTPStatus.UNAUTHORIZED
    try:
        config = rt_plugin.read_config(drive_service, folder_id)
        ticket = rt_plugin.fetch_ticket(config, ticket_id)
    except (ValueError, rt_plugin.RTError) as exc:
        return _rt_error_response(exc)
    except HttpError as e:
        return core._error_response(e)
    if ticket is None:
        return jsonify({"error": "No such ticket"}), HTTPStatus.NOT_FOUND
    return jsonify({"ticket": ticket})


@bp.route("/api/rt/ticket/<ticket_id>/history", methods=["GET"])
def api_rt_ticket_history(ticket_id):
    """Fetch one ticket's recent history thread live from RT."""
    drive_service, folder_id = core._plugin_drive_context()
    if not drive_service:
        return jsonify({"error": "Not logged in"}), HTTPStatus.UNAUTHORIZED
    try:
        config = rt_plugin.read_config(drive_service, folder_id)
        history = rt_plugin.fetch_ticket_history(config, ticket_id)
    except (ValueError, rt_plugin.RTError) as exc:
        return _rt_error_response(exc)
    except HttpError as e:
        return core._error_response(e)
    return jsonify({"history": history})


@bp.route("/api/rt/ticket/<ticket_id>/<action>", methods=["POST"])
def api_rt_ticket_action(ticket_id, action):
    """Write-through action on a ticket: reply, comment, or change status.

    ``action`` must be one of reply/comment/status; anything else is 404. The body
    must be a JSON object carrying the value (``content`` for reply/comment,
    ``status`` for status) alongside the usual ``_credentials``.
    """
    body_key = _RT_ACTION_BODY_KEY.get(action)
    if body_key is None:
        return jsonify({"error": f"Unknown ticket action: {action}"}), HTTPStatus.NOT_FOUND
    drive_service, folder_id = core._plugin_drive_context()
    if not drive_service:
        return jsonify({"error": "Not logged in"}), HTTPStatus.UNAUTHORIZED
    payload = core.get_request_data()
    if not isinstance(payload, dict):
        return jsonify({"error": "Request body must be a JSON object"}), HTTPStatus.BAD_REQUEST
    try:
        config = rt_plugin.read_config(drive_service, folder_id)
        rt_plugin.act_on_ticket(config, ticket_id, action, payload.get(body_key, ""))
    except (ValueError, rt_plugin.RTError) as exc:
        return _rt_error_response(exc)
    except HttpError as e:
        return core._error_response(e)
    return jsonify({"status": "ok"})
