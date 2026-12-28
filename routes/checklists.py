"""Checklists sync."""

from http import HTTPStatus

from flask import jsonify
from googleapiclient.errors import HttpError

import app as core
import checklists_plugin
from routes import AreaBlueprint

bp = AreaBlueprint("checklists", __name__)


@bp.route("/api/checklists/sync", methods=["GET"])
def api_get_checklists():
    """Return the checklists document plus a derived ``due`` list (computed now, never stored)."""
    if not core.is_logged_in():
        return jsonify({"error": "Not logged in"}), HTTPStatus.UNAUTHORIZED
    try:
        credentials = core.get_credentials()
        if not credentials:
            return jsonify({"error": "No credentials"}), HTTPStatus.UNAUTHORIZED
        request_creds = core.get_credentials_from_request()
        folder_id = request_creds.get("folder_id") if request_creds else None
        if not folder_id:
            doc = {"templates": [], "runs": []}
        else:
            drive_service = core.build("drive", "v3", credentials=credentials)
            doc = checklists_plugin.read_checklists(drive_service, folder_id)
        return jsonify({**doc, "due": checklists_plugin.due_status(doc)})
    except HttpError as e:
        return core._error_response(e)


@bp.route("/api/checklists/sync", methods=["POST"])
def api_save_checklists():
    """Upload the checklists document (full replace)."""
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
        try:
            doc = checklists_plugin.validate_sync_payload(payload)
        except ValueError:
            return jsonify({"error": "Invalid checklists payload"}), HTTPStatus.BAD_REQUEST
        drive_service = core.build("drive", "v3", credentials=credentials)
        checklists_plugin.write_checklists(drive_service, folder_id, doc)
        return jsonify({"status": "ok"})
    except HttpError as e:
        return core._error_response(e)
