"""Timer Sync: the running timer, shared between a user's devices."""

from http import HTTPStatus

from flask import jsonify
from googleapiclient.errors import HttpError

import app as core
import timer_sync_plugin
from routes import AreaBlueprint

bp = AreaBlueprint("timer_sync", __name__)


@bp.route("/api/timer-sync", methods=["GET"])
def api_get_timer_sync():
    """Return the shared timer as seen now: running (with computed remaining_seconds) or idle."""
    if not core.is_logged_in():
        return jsonify({"error": "Not logged in"}), HTTPStatus.UNAUTHORIZED
    try:
        credentials = core.get_credentials()
        if not credentials:
            return jsonify({"error": "No credentials"}), HTTPStatus.UNAUTHORIZED
        request_creds = core.get_credentials_from_request()
        folder_id = request_creds.get("folder_id") if request_creds else None
        if not folder_id:
            return jsonify({"version": timer_sync_plugin.SCHEMA_VERSION, "timer": {"state": "idle"}})
        drive_service = core.build("drive", "v3", credentials=credentials)
        return jsonify(timer_sync_plugin.read_sync(drive_service, folder_id))
    except HttpError:
        return jsonify({"error": "Google Drive request failed"}), HTTPStatus.INTERNAL_SERVER_ERROR


@bp.route("/api/timer-sync", methods=["POST"])
def api_save_timer_sync():
    """Record a client's check-in (last writer wins; the stale-owner rule recovers)."""
    if not core.is_logged_in():
        return jsonify({"error": "Not logged in"}), HTTPStatus.UNAUTHORIZED
    try:
        credentials = core.get_credentials()
        if not credentials:
            return jsonify({"error": "No credentials"}), HTTPStatus.UNAUTHORIZED
        payload = core.get_request_data()
        request_creds = core.get_credentials_from_request()
        folder_id = request_creds.get("folder_id") if request_creds else None
        if not folder_id:
            return jsonify({"error": "No folder_id configured"}), HTTPStatus.BAD_REQUEST
        drive_service = core.build("drive", "v3", credentials=credentials)
        try:
            doc = timer_sync_plugin.write_sync(drive_service, folder_id, payload.get("timer"))
        except ValueError:
            return jsonify({"error": "Invalid timer payload"}), HTTPStatus.BAD_REQUEST
        return jsonify(doc)
    except HttpError:
        return jsonify({"error": "Google Drive request failed"}), HTTPStatus.INTERNAL_SERVER_ERROR
