"""Todos and Discussions sync, which share the stored-version check."""

from http import HTTPStatus

from flask import jsonify, request
from googleapiclient.errors import HttpError

import app as core
import discussions_plugin
import plugin_common
import todos_plugin
from routes import AreaBlueprint

bp = AreaBlueprint("todos", __name__)

# Todos and Discussions answer GET with the stored version in this header; a
# client that sends it back on POST gets 412 instead of overwriting a newer copy.
# Not ETag/If-Match: Apache's DEFLATE appends "-gzip" to an ETag and Cloudflare
# weakens it, so the validator a client sees never matches the stored version.
VERSION_HEADER = "X-Acquacotta-Version"


def _expected_version():
    """The version a document write was based on, None for a blind write (a
    client from before conditional writes)."""
    return request.headers.get(VERSION_HEADER) or None


def _versioned(body, version):
    response = jsonify(body)
    response.headers[VERSION_HEADER] = version
    return response


def _version_conflict():
    return jsonify({"error": "Changed elsewhere since it was read; fetch it again"}), HTTPStatus.PRECONDITION_FAILED


@bp.route("/api/todos/sync", methods=["GET"])
def api_get_todos():
    """Download todos from Google Drive — stateless."""
    if not core.is_logged_in():
        return jsonify({"error": "Not logged in"}), HTTPStatus.UNAUTHORIZED
    try:
        credentials = core.get_credentials()
        if not credentials:
            return jsonify({"error": "No credentials"}), HTTPStatus.UNAUTHORIZED
        request_creds = core.get_credentials_from_request()
        folder_id = request_creds.get("folder_id") if request_creds else None
        if not folder_id:
            return jsonify({"todos": [], "lists": []})
        drive_service = core.build("drive", "v3", credentials=credentials)
        todos_snapshot, version = todos_plugin.read_todos_versioned(drive_service, folder_id)
        return _versioned(todos_snapshot, version)
    except HttpError as e:
        return core._error_response(e)


@bp.route("/api/todos/sync", methods=["POST"])
def api_save_todos():
    """Upload todos to Google Drive (full replace) — stateless.

    Conditional on X-Acquacotta-Version when sent (see _expected_version): 412 if
    the stored copy changed.
    """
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
        todos_payload = {"todos": payload.get("todos", []), "lists": payload.get("lists", [])}
        try:
            version = todos_plugin.write_todos(
                drive_service, folder_id, todos_payload, expected_version=_expected_version()
            )
        except plugin_common.VersionConflict:
            return _version_conflict()
        return _versioned({"status": "ok"}, version)
    except HttpError as e:
        return core._error_response(e)


@bp.route("/api/discussions/sync", methods=["GET"])
def api_get_discussions():
    """Download the caller's discussions document from their Google Drive.

    Auth: requires a logged-in session AND per-request Google credentials (the
    server is stateless — see get_credentials_from_request). 401 if either is
    missing.

    Response (200): the full document, ``{"discussions": [<record>, ...]}``, with
    its stored version in X-Acquacotta-Version (send it back on POST). Each
    record carries id, person, topic, context, talking_points (list), status
    ("open"|"discussed"), priority ("none"|"low"|"medium"|"high"), outcome,
    source, due_date, sort_order, created_at, discussed_at. A user with no
    configured Drive folder gets ``{"discussions": []}``. 500 on a Drive API error.
    """
    if not core.is_logged_in():
        return jsonify({"error": "Not logged in"}), HTTPStatus.UNAUTHORIZED
    try:
        credentials = core.get_credentials()
        if not credentials:
            return jsonify({"error": "No credentials"}), HTTPStatus.UNAUTHORIZED
        request_creds = core.get_credentials_from_request()
        folder_id = request_creds.get("folder_id") if request_creds else None
        if not folder_id:
            return jsonify({"discussions": []})
        drive_service = core.build("drive", "v3", credentials=credentials)
        snapshot, version = discussions_plugin.read_discussions_versioned(drive_service, folder_id)
        return _versioned(snapshot, version)
    except HttpError as e:
        return core._error_response(e)


@bp.route("/api/discussions/sync", methods=["POST"])
def api_save_discussions():
    """Upload the caller's discussions document (full replace) to their Google Drive.

    Auth: requires a logged-in session AND per-request Google credentials. 401 if
    either is missing; 400 if no Drive folder is configured or the payload is
    malformed.

    Request body: ``{"discussions": [<record>, ...]}`` — the complete document
    that replaces what's stored (same full-replace contract as /api/todos/sync).
    The payload is validated (discussions must be a list of objects, each with an
    id and valid priority/status/talking_points) before anything is written;
    validate_sync_payload rejects a bad shape with 400.

    X-Acquacotta-Version (optional): the version from the GET this write is based on. When the
    stored document has changed since, answers 412 and writes nothing; the client
    fetches again, merges and retries. Without it the write is unconditional.

    Response: ``{"status": "ok"}`` with the new version in X-Acquacotta-Version,
    412 on a version mismatch, 500 on a Drive API error.
    """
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
            discussions_payload = discussions_plugin.validate_sync_payload(payload)
        except ValueError as ve:
            return jsonify({"error": core._client_message(ve)}), HTTPStatus.BAD_REQUEST
        drive_service = core.build("drive", "v3", credentials=credentials)
        try:
            version = discussions_plugin.write_discussions(
                drive_service, folder_id, discussions_payload, expected_version=_expected_version()
            )
        except plugin_common.VersionConflict:
            return _version_conflict()
        return _versioned({"status": "ok"}, version)
    except HttpError:
        return jsonify({"error": "Google Drive request failed"}), HTTPStatus.INTERNAL_SERVER_ERROR
