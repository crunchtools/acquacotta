"""Pomodoros and settings, proxied to the user's storage backend.

The URLs say "sheets" for history's sake; the active storage plugin answers them.
"""

from http import HTTPStatus

from flask import Response, jsonify, request
from googleapiclient.errors import HttpError

import app as core
import storage_api
from routes import AreaBlueprint
from storage_api import StorageUnavailable

bp = AreaBlueprint("sheets", __name__)


@bp.route("/api/sheets/pomodoros", methods=["GET"])
def proxy_get_pomodoros():
    """Proxy read from Google Sheets - stateless, credentials from request."""
    if not core.is_logged_in():
        return jsonify({"error": "Not logged in"}), HTTPStatus.UNAUTHORIZED

    try:
        ctx = core._storage_context()
        start_date = request.args.get("start_date")
        end_date = request.args.get("end_date")
        pomodoros = storage_api.get_pomodoros(ctx, start_date, end_date)
        return jsonify(pomodoros)
    except HttpError as e:
        return core._error_response(e)


@bp.route("/api/sheets/pomodoros/count")
def proxy_get_pomodoro_count():
    """Get count of pomodoros - efficient, only fetches IDs."""
    if not core.is_logged_in():
        return jsonify({"error": "Not logged in"}), HTTPStatus.UNAUTHORIZED

    try:
        ctx = core._storage_context()
        count = storage_api.count_pomodoros(ctx)
        return jsonify({"count": count})
    except (HttpError, StorageUnavailable) as e:
        return core._error_response(e)


@bp.route("/api/sheets/pomodoros", methods=["POST"])
def proxy_create_pomodoro():
    """Proxy write to Google Sheets - stateless, credentials from request."""
    if not core.is_logged_in():
        return jsonify({"error": "Not logged in"}), HTTPStatus.UNAUTHORIZED

    try:
        ctx = core._storage_context()
        if not ctx.get("service"):
            return jsonify({"error": "Failed to create storage service - invalid credentials"}), HTTPStatus.UNAUTHORIZED
        if not ctx.get("location"):
            return jsonify({"error": "No storage location provided"}), HTTPStatus.BAD_REQUEST
        pomodoro = core.get_request_data()
        storage_api.save_pomodoro(ctx, pomodoro)
        return jsonify({"status": "ok", "id": pomodoro.get("id")})
    except Exception as e:
        return core._error_response(e)


@bp.route("/api/sheets/pomodoros/batch", methods=["POST"])
def proxy_create_pomodoros_batch():
    """Batch upload pomodoros to Google Sheets - stateless."""
    if not core.is_logged_in():
        return jsonify({"error": "Not logged in"}), HTTPStatus.UNAUTHORIZED

    try:
        ctx = core._storage_context()
        if not ctx.get("service"):
            return jsonify({"error": "Failed to create storage service"}), HTTPStatus.UNAUTHORIZED
        if not ctx.get("location"):
            return jsonify({"error": "No storage location provided"}), HTTPStatus.BAD_REQUEST
        batch_request = core.get_request_data()
        pomodoros = batch_request.get("pomodoros", [])
        count = storage_api.save_pomodoros_batch(ctx, pomodoros)
        return jsonify({"status": "ok", "count": count})
    except Exception as e:
        return core._error_response(e)


@bp.route("/api/sheets/pomodoros/<pomodoro_id>", methods=["PUT"])
def proxy_update_pomodoro(pomodoro_id):
    """Proxy update to Google Sheets - stateless, credentials from request."""
    if not core.is_logged_in():
        return jsonify({"error": "Not logged in"}), HTTPStatus.UNAUTHORIZED

    try:
        ctx = core._storage_context()
        update_fields = core.get_request_data()
        success = storage_api.update_pomodoro(ctx, pomodoro_id, update_fields)
        if success:
            return jsonify({"status": "ok"})
        return jsonify({"error": "Pomodoro not found"}), HTTPStatus.NOT_FOUND
    except HttpError as e:
        return core._error_response(e)


@bp.route("/api/sheets/pomodoros/<pomodoro_id>", methods=["DELETE"])
def proxy_delete_pomodoro(pomodoro_id):
    """Proxy delete to storage backend - stateless, credentials from request."""
    if not core.is_logged_in():
        return jsonify({"error": "Not logged in"}), HTTPStatus.UNAUTHORIZED

    try:
        ctx = core._storage_context()
        success = storage_api.delete_pomodoro(ctx, pomodoro_id)
        if success:
            return jsonify({"status": "ok"})
        return jsonify({"error": "Pomodoro not found"}), HTTPStatus.NOT_FOUND
    except HttpError as e:
        return core._error_response(e)


@bp.route("/api/sheets/settings", methods=["GET"])
def proxy_get_settings():
    """Proxy settings read from Google Sheets - stateless."""
    if not core.is_logged_in():
        return jsonify({"error": "Not logged in"}), HTTPStatus.UNAUTHORIZED

    try:
        ctx = core._storage_context()
        settings = storage_api.get_settings(ctx, core.DEFAULT_SETTINGS)
        return jsonify(settings)
    except HttpError as e:
        return core._error_response(e)


@bp.route("/api/sheets/settings", methods=["POST"])
def proxy_save_settings():
    """Proxy settings write to storage backend - stateless."""
    if not core.is_logged_in():
        return jsonify({"error": "Not logged in"}), HTTPStatus.UNAUTHORIZED

    try:
        ctx = core._storage_context()
        settings_payload = core.get_request_data()
        # Check for replace_all flag (used by "Overwrite Google" button)
        replace_all = settings_payload.pop("_replace_all", False) if isinstance(settings_payload, dict) else False
        storage_api.save_settings(ctx, settings_payload, replace_all=replace_all)
        return jsonify({"status": "ok"})
    except HttpError as e:
        return core._error_response(e)


@bp.route("/api/sheets/deduplicate", methods=["POST"])
def proxy_deduplicate_pomodoros():
    """Remove duplicate pomodoros from Google Sheets - stateless."""
    if not core.is_logged_in():
        return jsonify({"error": "Not logged in"}), HTTPStatus.UNAUTHORIZED

    try:
        ctx = core._storage_context()
        dedup_result = storage_api.deduplicate_pomodoros(ctx)
        return jsonify(dedup_result)
    except HttpError as e:
        return core._error_response(e)


@bp.route("/api/sheets/export")
def proxy_export_csv():
    """Export pomodoros as CSV from Google Sheets - stateless."""
    if not core.is_logged_in():
        return jsonify({"error": "Not logged in"}), HTTPStatus.UNAUTHORIZED

    try:
        ctx = core._storage_context()
        pomodoros = storage_api.get_pomodoros(ctx)

        lines = ["id,name,type,start_time,end_time,duration_minutes,notes"]
        for p in pomodoros:
            name = (p["name"] or "").replace('"', '""')
            notes = (p.get("notes") or "").replace('"', '""')
            lines.append(
                f'"{p["id"]}","{name}","{p["type"]}","{p["start_time"]}",'
                f'"{p["end_time"]}",{p["duration_minutes"]},"{notes}"'
            )

        return Response(
            "\n".join(lines),
            mimetype="text/csv",
            headers={"Content-Disposition": "attachment;filename=pomodoros.csv"},
        )
    except HttpError as e:
        return core._error_response(e)


@bp.route("/api/sheets/clear", methods=["POST"])
def proxy_clear_sheets():
    """Clear all pomodoro data from Google Sheets (keeps headers) - stateless."""
    if not core.is_logged_in():
        return jsonify({"error": "Not logged in"}), HTTPStatus.UNAUTHORIZED

    try:
        ctx = core._storage_context()
        if not ctx:
            return jsonify({"error": "No storage backend active"}), HTTPStatus.BAD_REQUEST
        clear_response = storage_api.clear_pomodoros(ctx)
        if clear_response.get("error"):
            return jsonify({"error": clear_response["error"]}), HTTPStatus.NOT_FOUND
        return jsonify(clear_response)
    except Exception as e:
        return core._error_response(e)
