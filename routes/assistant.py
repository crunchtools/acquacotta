"""Assistant chat. It borrows Social's Gemini key, request check and error shape."""

from http import HTTPStatus

from flask import jsonify
from googleapiclient.errors import HttpError

import app as core
import assistant_plugin
import json_google_drive_storage
import social_plugin
from routes import AreaBlueprint
from routes.social import _social_error_response, _social_payload

bp = AreaBlueprint("assistant", __name__)


@bp.route("/api/assistant/chat", methods=["POST"])
def api_assistant_chat():
    """Answer a question from the caller's own dashboard data. Body: ``{"question": "..."}``.

    Returns ``{"answer": "..."}``. Nothing is stored.
    """
    drive_service, folder_id = core._plugin_drive_context()
    if not drive_service:
        return jsonify({"error": "Not logged in"}), HTTPStatus.UNAUTHORIZED
    try:
        payload = _social_payload()
        settings = json_google_drive_storage.get_settings(drive_service, folder_id, {})
        context = assistant_plugin.gather_context(
            drive_service, folder_id, enabled=lambda pid: settings.get(f"plugin_state_{pid}", True)
        )
        config = social_plugin.read_config(drive_service, folder_id)
        answer = assistant_plugin.chat(config, payload.get("question"), context)
    except (ValueError, social_plugin.SocialError) as exc:
        return _social_error_response(exc)
    except HttpError as e:
        return core._error_response(e)
    return jsonify({"answer": answer})
