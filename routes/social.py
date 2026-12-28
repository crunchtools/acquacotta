"""Social Share — draft per-channel posts for a shared link and schedule them.

Gemini drafts, the user's Postiz schedules. Same custody as RT: the config lives
in the user's Drive (plugins/social/config.json), is read per request, and is
used in memory; the Drive context is the one RT uses.
"""

from http import HTTPStatus

from flask import jsonify, request
from googleapiclient.errors import HttpError

import app as core
import social_plugin
from routes import AreaBlueprint

bp = AreaBlueprint("social", __name__)


def _social_error_response(exc):
    """424 for an upstream failure (Postiz, Gemini, the page), 400 for bad input.

    Not 502: Cloudflare swaps an origin 502 for its own text/plain "error code:
    502", so the page lost the message saying what went wrong.
    """
    status = HTTPStatus.FAILED_DEPENDENCY if isinstance(exc, social_plugin.SocialError) else HTTPStatus.BAD_REQUEST
    return jsonify({"error": core._client_message(exc)}), status


def _social_payload():
    payload = core.get_request_data()
    if not isinstance(payload, dict):
        raise ValueError("Request body must be a JSON object")
    return payload


@bp.route("/api/social/config", methods=["GET"])
def api_social_get_config():
    """The caller's social config, secrets masked."""
    drive_service, folder_id = core._plugin_drive_context()
    if not drive_service:
        return jsonify({"error": "Not logged in"}), HTTPStatus.UNAUTHORIZED
    try:
        config = social_plugin.read_config(drive_service, folder_id)
    except HttpError as e:
        return core._error_response(e)
    return jsonify({**social_plugin.public_config(config), "postiz_url": social_plugin.postiz_app_url(config)})


@bp.route("/api/social/config", methods=["POST"])
def api_social_save_config():
    """Save the caller's social config; an empty secret keeps the stored one."""
    drive_service, folder_id = core._plugin_drive_context()
    if not drive_service:
        return jsonify({"error": "Not logged in"}), HTTPStatus.UNAUTHORIZED
    try:
        clean = social_plugin.update_config(drive_service, folder_id, _social_payload())
    except ValueError as exc:
        return _social_error_response(exc)
    except HttpError as e:
        return core._error_response(e)
    return jsonify({**social_plugin.public_config(clean), "postiz_url": social_plugin.postiz_app_url(clean)})


@bp.route("/api/social/test", methods=["POST"])
def api_social_test():
    """Test the saved Postiz connection."""
    drive_service, folder_id = core._plugin_drive_context()
    if not drive_service:
        return jsonify({"error": "Not logged in"}), HTTPStatus.UNAUTHORIZED
    try:
        result = social_plugin.test_connection(social_plugin.read_config(drive_service, folder_id))
    except (ValueError, social_plugin.SocialError) as exc:
        return _social_error_response(exc)
    except HttpError as e:
        return core._error_response(e)
    return jsonify(result)


@bp.route("/api/social/integrations", methods=["GET"])
def api_social_integrations():
    """The caller's Postiz channels with their character limits."""
    drive_service, folder_id = core._plugin_drive_context()
    if not drive_service:
        return jsonify({"error": "Not logged in"}), HTTPStatus.UNAUTHORIZED
    try:
        config = social_plugin.read_config(drive_service, folder_id)
        if not social_plugin.postiz_configured(config):
            return jsonify({"configured": False, "integrations": []})
        integrations = social_plugin.list_integrations(config)
    except (ValueError, social_plugin.SocialError) as exc:
        return _social_error_response(exc)
    except HttpError as e:
        return core._error_response(e)
    return jsonify(
        {
            "configured": True,
            "integrations": integrations,
            "default_channels": config["default_channels"],
            "has_gemini_api_key": bool(config["gemini_api_key"]),
        }
    )


@bp.route("/api/social/slot", methods=["GET"])
def api_social_slot():
    """Postiz's next free posting slot for ``?channel=<integration id>``.

    ``&after=<ISO-8601>`` asks for the first free slot after that instant, which
    is how the composer's ‹ › buttons step through open slots. Returns
    ``{"date": ISO-8601 UTC}``.
    """
    drive_service, folder_id = core._plugin_drive_context()
    if not drive_service:
        return jsonify({"error": "Not logged in"}), HTTPStatus.UNAUTHORIZED
    try:
        config = social_plugin.read_config(drive_service, folder_id)
        date = social_plugin.find_slot(config, request.args.get("channel"), request.args.get("after") or None)
    except (ValueError, social_plugin.SocialError) as exc:
        return _social_error_response(exc)
    except HttpError as e:
        return core._error_response(e)
    return jsonify({"date": date})


@bp.route("/api/social/slots", methods=["GET"])
def api_social_slots():
    """Open Postiz slots for the composer's slot sheet.

    ``?channel=<integration id>&start=<ISO-8601>&end=<ISO-8601>``, normally the
    browser's local midnights a week apart. Returns ``{"slots": [ISO-8601 UTC,
    ...]}`` ascending.
    """
    drive_service, folder_id = core._plugin_drive_context()
    if not drive_service:
        return jsonify({"error": "Not logged in"}), HTTPStatus.UNAUTHORIZED
    try:
        config = social_plugin.read_config(drive_service, folder_id)
        slots = social_plugin.list_slots(
            config, request.args.get("channel"), request.args.get("start") or "", request.args.get("end") or ""
        )
    except (ValueError, social_plugin.SocialError) as exc:
        return _social_error_response(exc)
    except HttpError as e:
        return core._error_response(e)
    return jsonify({"slots": slots})


@bp.route("/api/social/posts", methods=["GET"])
def api_social_posts():
    """The caller's Postiz posts for the Social tab's schedule view.

    ``?start=<ISO-8601>&end=<ISO-8601>``, at most 62 days apart. Returns
    ``{"configured": bool, "posts": [...]}`` (see ``social_plugin.list_posts``).
    """
    drive_service, folder_id = core._plugin_drive_context()
    if not drive_service:
        return jsonify({"error": "Not logged in"}), HTTPStatus.UNAUTHORIZED
    start, end = request.args.get("start") or "", request.args.get("end") or ""
    try:
        social_plugin.posts_range(start, end)
        config = social_plugin.read_config(drive_service, folder_id)
        if not social_plugin.postiz_configured(config):
            return jsonify({"configured": False, "posts": []})
        posts = social_plugin.list_posts(config, start, end)
    except (ValueError, social_plugin.SocialError) as exc:
        return _social_error_response(exc)
    except HttpError as e:
        return core._error_response(e)
    return jsonify({"configured": True, "posts": posts, "postiz_url": social_plugin.postiz_app_url(config)})


@bp.route("/api/social/draft", methods=["POST"])
def api_social_draft():
    """Fetch the shared page and draft one post per channel.

    Body: ``{"url": "...", "channels": [{"id", "name", "identifier", "max_length"}]}``.
    """
    drive_service, folder_id = core._plugin_drive_context()
    if not drive_service:
        return jsonify({"error": "Not logged in"}), HTTPStatus.UNAUTHORIZED
    try:
        payload = _social_payload()
        config = social_plugin.read_config(drive_service, folder_id)
        page = social_plugin.fetch_page(payload.get("url"))
        drafts = social_plugin.draft_posts(config, page, payload.get("channels"))
    except (ValueError, social_plugin.SocialError) as exc:
        return _social_error_response(exc)
    except HttpError as e:
        return core._error_response(e)
    return jsonify({"page": page, "drafts": drafts})


@bp.route("/api/social/preview", methods=["POST"])
def api_social_preview():
    """A link card for the composer.

    Body: ``{"url": "..."}`` (a POST, so the URL stays out of access logs).
    Returns ``{"url", "title", "site", "image"}`` from ``social_plugin.link_preview``,
    with ``image`` a data: URI or "". 401 when not signed in, 400 for a missing,
    non-http(s) or non-public URL, 424 when the page can't be fetched.
    """
    drive_service, _folder_id = core._plugin_drive_context()
    if not drive_service:
        return jsonify({"error": "Not logged in"}), HTTPStatus.UNAUTHORIZED
    try:
        preview = social_plugin.link_preview(_social_payload().get("url"))
    except (ValueError, social_plugin.SocialError) as exc:
        return _social_error_response(exc)
    return jsonify(preview)


@bp.route("/api/social/schedule", methods=["POST"])
def api_social_schedule():
    """Create the edited posts in Postiz.

    Body: ``{"mode": "schedule"|"draft"|"now", "date"?: ISO-8601, "image_url"?: str,
    "posts": [{"integration_id", "identifier", "text"}]}``. With mode "schedule" and
    no date, Postiz's next free slot for the first channel is used.
    """
    drive_service, folder_id = core._plugin_drive_context()
    if not drive_service:
        return jsonify({"error": "Not logged in"}), HTTPStatus.UNAUTHORIZED
    try:
        payload = _social_payload()
        config = social_plugin.read_config(drive_service, folder_id)
        result = social_plugin.schedule(
            config,
            payload.get("mode", "schedule"),
            payload.get("posts"),
            date=payload.get("date") or None,
            image_url=payload.get("image_url") or None,
        )
    except (ValueError, social_plugin.SocialError) as exc:
        return _social_error_response(exc)
    except HttpError as e:
        return core._error_response(e)
    return jsonify(result)
