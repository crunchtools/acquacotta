"""Creating a user's storage, and moving it from Sheets to JSON on Drive."""

from http import HTTPStatus

from flask import current_app, jsonify
from googleapiclient.errors import HttpError

import app as core
import json_google_drive_storage
import sheets_storage
from routes import AreaBlueprint

bp = AreaBlueprint("storage", __name__)


def _provision_sheets(credentials, user_email, requested_id):
    """Provision a Google Sheets backend. Returns (spreadsheet_id, existed)."""
    stored_id = core.get_stored_location(user_email, "sheets")
    id_to_use = requested_id or stored_id

    if id_to_use:
        try:
            sheets_service = core.build("sheets", "v4", credentials=credentials)
            sheets_service.spreadsheets().get(spreadsheetId=id_to_use).execute()
            core.save_location(user_email, "sheets", id_to_use)
            return id_to_use, True
        except HttpError:
            id_to_use = None

    if not id_to_use:
        drive_service = core.build("drive", "v3", credentials=credentials)
        spreadsheet = (
            drive_service.files()
            .create(
                body={"name": "Acquacotta - Pomodoro Tracker", "mimeType": "application/vnd.google-apps.spreadsheet"},
                fields="id",
            )
            .execute()
        )
        new_id = spreadsheet["id"]
        core.save_location(user_email, "sheets", new_id)

        sheets_service = core.build("sheets", "v4", credentials=credentials)
        sheets_service.spreadsheets().batchUpdate(
            spreadsheetId=new_id,
            body={
                "requests": [
                    {"updateSheetProperties": {"properties": {"sheetId": 0, "title": "Pomodoros"}, "fields": "title"}},
                    {"addSheet": {"properties": {"title": "Settings"}}},
                ]
            },
        ).execute()
        sheets_service.spreadsheets().values().update(
            spreadsheetId=new_id,
            range="Pomodoros!A1:G1",
            valueInputOption="RAW",
            body={"values": [["id", "name", "type", "start_time", "end_time", "duration_minutes", "notes"]]},
        ).execute()
        sheets_service.spreadsheets().values().update(
            spreadsheetId=new_id,
            range="Settings!A1:B1",
            valueInputOption="RAW",
            body={"values": [["key", "value"]]},
        ).execute()
        return new_id, False

    return id_to_use, True


def _provision_json_google_drive(credentials, user_email, requested_id):
    """Provision a JSON-on-Google-Drive backend. Returns (folder_id, existed)."""
    from transports.google_drive_transport import GoogleDriveTransport

    stored_id = core.get_stored_location(user_email, "json-google-drive")
    hint_id = requested_id or stored_id
    try:
        drive_service = core.build("drive", "v3", credentials=credentials)
        transport = GoogleDriveTransport(drive_service, hint_id)
        folder_id = transport.ensure_directory()
    except Exception as e:
        current_app.logger.error(f"Failed to provision Google Drive storage: {e}")
        raise
    existed = hint_id == folder_id and hint_id is not None
    core.save_location(user_email, "json-google-drive", folder_id)
    return folder_id, existed


def _provision_json_pcloud(credentials, user_email, requested_id):
    """Resolve the JSON-on-pCloud backend during a Google sign-in.

    Creating the folder needs a pCloud token, and a Google sign-in doesn't carry
    one — that work happens once, in the pCloud OAuth callback. So this only
    restates the path the user already linked, letting a returning pCloud user
    sign in with Google and land back on their own folder without re-linking.
    """
    stored_path = core.get_stored_location(user_email, "json-pcloud")
    folder_path = requested_id or stored_path or core.PCLOUD_DEFAULT_FOLDER_PATH
    core.save_location(user_email, "json-pcloud", folder_path)
    return folder_path, bool(stored_path)


def _provision_storage(plugin_id, credentials, user_email, requested_id):
    """Provision the active storage backend. Returns (location_id, existed)."""
    provisioners = {
        "sheets": _provision_sheets,
        "json-google-drive": _provision_json_google_drive,
        "json-pcloud": _provision_json_pcloud,
    }
    provisioner = provisioners.get(plugin_id)
    if not provisioner:
        raise ValueError(f"No provisioner for storage plugin: {plugin_id}")
    return provisioner(credentials, user_email, requested_id)


@bp.route("/api/storage/provision", methods=["POST"])
def api_provision_storage():
    """Provision the active storage backend using existing credentials.

    Called automatically when the frontend detects a plugin switch — the user
    has valid Google tokens but is missing the new plugin's location field
    (e.g., has spreadsheet_id but not folder_id). This endpoint provisions the
    new backend (creates the Drive folder, etc.) and returns the location fields
    the frontend should store in IndexedDB.
    """
    credentials = core.get_credentials()
    if not credentials:
        return jsonify({"error": "Not authenticated"}), HTTPStatus.UNAUTHORIZED

    request_creds = core.get_credentials_from_request()
    user_email = request_creds.get("user_email") if request_creds else None
    if not user_email:
        return jsonify({"error": "No user email in credentials"}), HTTPStatus.BAD_REQUEST

    active_id = core._active_storage_id()
    if not active_id:
        return jsonify({"error": "No storage plugin active"}), HTTPStatus.BAD_REQUEST

    try:
        location_id, existed = core._provision_storage(active_id, credentials, user_email, None)
    except Exception as e:
        return core._error_response(e)

    backend = core._active_storage_backend()
    metadata = getattr(backend, "PLUGIN_METADATA", {})
    frontend_fields = metadata.get("frontend_fields", [])

    provisioning_response = {"status": "ok", "existed": existed, "plugin_id": active_id}
    for field in frontend_fields:
        provisioning_response[field] = location_id

    return jsonify(provisioning_response)


@bp.route("/api/migrate-to-json", methods=["POST"])
def api_migrate_to_json():
    """Migrate data from Sheets backend to JSON-on-Drive.

    Reads all pomodoros and settings from Google Sheets, writes them to
    JSON files on Google Drive, then switches the active storage backend.
    The original Sheet is preserved as a backup.
    """
    credentials = core.get_credentials()
    request_creds = core.get_credentials_from_request()
    user_email = request_creds.get("user_email") if request_creds else None

    if not credentials or not user_email:
        status = HTTPStatus.UNAUTHORIZED if not credentials else HTTPStatus.BAD_REQUEST
        msg = "Not authenticated" if not credentials else "No user email in credentials"
        return jsonify({"error": msg}), status

    if core._active_storage_id() != "sheets":
        return jsonify({"error": "Migration is only available when using the Sheets backend"}), HTTPStatus.BAD_REQUEST

    try:
        # Read the existing data out of Sheets before touching anything else.
        sheets_ctx = sheets_storage.build_context(credentials, request_creds)
        pomodoros = sheets_storage.get_pomodoros(sheets_ctx["service"], sheets_ctx["location"])
        user_settings = sheets_storage.get_settings(
            sheets_ctx["service"], sheets_ctx["location"], core.DEFAULT_SETTINGS
        )

        # Provision the destination Drive folder for the JSON backend.
        folder_id, _existed = _provision_json_google_drive(credentials, user_email, None)

        # Write the data into the JSON backend. This is merge-safe — won't destroy
        # existing Drive files: save_pomodoros_batch deduplicates by ID and
        # save_settings merges keys instead of overwriting.
        json_ctx = json_google_drive_storage.build_context(credentials, {"folder_id": folder_id})
        if pomodoros:
            json_google_drive_storage.save_pomodoros_batch(json_ctx["service"], json_ctx["location"], pomodoros)
        json_google_drive_storage.save_settings(
            json_ctx["service"], json_ctx["location"], user_settings, replace_all=False
        )
    except Exception as e:
        return core._error_response(e)

    # Only flip this user's active backend after the JSON write above has succeeded.
    core.save_location(user_email, "json-google-drive", folder_id)
    core.set_user_backend(user_email, "json-google-drive")

    return jsonify(
        {
            "status": "ok",
            "pomodoro_count": len(pomodoros),
            "folder_id": folder_id,
        }
    )
