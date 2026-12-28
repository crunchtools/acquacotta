"""Travel: trip sync and history, sharing, exchange rates and the calendar file."""

from http import HTTPStatus

import requests
from flask import Response, current_app, jsonify, render_template, request
from googleapiclient.errors import HttpError

import app as core
import mcp_tokens
import travel_plugin
from routes import AreaBlueprint

bp = AreaBlueprint("travel", __name__)


@bp.route("/api/travel/sync", methods=["GET"])
def api_get_travel():
    """The caller's trips and the history entries they have not seen.

    Query: ``incremental=1`` and ``base``, the newest history entry id the browser
    holds. Response: ``{"trips": [...], "history": [...], "reset": bool}``, where
    ``history`` is the entries after ``base``, or with ``reset`` the newest page when
    ``base`` is missing or no longer held (``travel_plugin.history_since``). Without
    ``incremental`` (a page loaded before it existed) ``history`` is every kept
    entry, which that page replaces its own with. 401 without a
    session and credentials; an empty document when no Drive folder is configured;
    500 on a Drive API error.
    """
    if not core.is_logged_in():
        return jsonify({"error": "Not logged in"}), HTTPStatus.UNAUTHORIZED
    try:
        drive_service, folder_id = core._plugin_drive_context()
        if not folder_id:
            return jsonify({"trips": [], "history": [], "reset": True})
        doc = travel_plugin.read_travel(drive_service, folder_id)
        if not request.args.get("incremental"):
            return jsonify({"trips": doc["trips"], "history": doc["history"]})
        entries, reset = travel_plugin.history_since(doc["history"], request.args.get("base"))
        return jsonify({"trips": doc["trips"], "history": entries, "reset": reset})
    except HttpError as e:
        return core._error_response(e)


@bp.route("/api/travel/history", methods=["GET"])
def api_travel_history():
    """Older history entries, a page at a time, for the trip history view.

    Query: ``before`` (required), the oldest entry id the browser holds; ``trip_id``
    and ``q`` filter as ``travel_plugin.history_for`` does; ``limit`` (1-200,
    default 50). Response: ``{"entries": [...] newest first, "more": bool}``. 401
    without a session; 400 without ``before`` or a Drive folder; 500 on a Drive
    API error.
    """
    if not core.is_logged_in():
        return jsonify({"error": "Not logged in"}), HTTPStatus.UNAUTHORIZED
    before = request.args.get("before")
    if not before:
        return jsonify({"error": "before is required"}), HTTPStatus.BAD_REQUEST
    try:
        limit = max(1, min(int(request.args.get("limit", travel_plugin.HISTORY_LIMIT)), 200))
    except ValueError:
        return jsonify({"error": "limit must be a number"}), HTTPStatus.BAD_REQUEST
    try:
        drive_service, folder_id = core._plugin_drive_context()
        if not folder_id:
            return jsonify({"error": "No folder_id configured"}), HTTPStatus.BAD_REQUEST
        history = travel_plugin.read_travel(drive_service, folder_id)["history"]
        entries, more = travel_plugin.history_page(
            history, before, request.args.get("trip_id") or None, limit, request.args.get("q") or None
        )
        return jsonify({"entries": entries, "more": more})
    except HttpError as e:
        return core._error_response(e)


@bp.route("/api/travel/sync", methods=["POST"])
def api_save_travel():
    """Replace the caller's trips (full replace, like /api/discussions/sync).

    Request body: ``{"trips": [...], "base", "writer"}``; any ``history`` sent is
    ignored, because the server writes the history itself from the diff. ``base`` is
    the newest history entry id the browser holds and ``writer`` its tab's id: with
    them the list is laid over the stored one without undoing changes the browser
    has not seen (``travel_plugin.rebase_trips``), and the response carries the
    merged ``trips``. Without ``base`` (a page loaded before rebasing) it is a plain
    replace. Response: ``{"status": "ok", "history": [...], "reset": bool}`` plus
    ``trips`` when rebased; with ``"incremental": true`` in the body, ``history`` is
    only what the browser has not seen (``travel_plugin.history_since``). A page
    loaded before that sends no marker and replaces its whole history with the
    answer, so it gets every kept entry and no ``reset``. 400 on a malformed payload or no Drive folder; 500 on a Drive API error;
    503 while another write to the same file holds it too long.
    """
    if not core.is_logged_in():
        return jsonify({"error": "Not logged in"}), HTTPStatus.UNAUTHORIZED
    try:
        drive_service, folder_id = core._plugin_drive_context()
        if not folder_id:
            return jsonify({"error": "No folder_id configured"}), HTTPStatus.BAD_REQUEST
        sync_request = core.get_request_data()
        try:
            trips = travel_plugin.validate_sync_payload(sync_request)
        except ValueError as ve:
            return jsonify({"error": core._client_message(ve)}), HTTPStatus.BAD_REQUEST
        if "base" not in sync_request:
            history = travel_plugin.save_trips(drive_service, folder_id, trips, "web")
            return jsonify({"status": "ok", "history": history})
        synced = travel_plugin.sync_from_web(
            drive_service,
            folder_id,
            trips,
            sync_request.get("base"),
            sync_request.get("writer"),
            sync_request.get("incremental") is True,
        )
        return jsonify({"status": "ok", **synced})
    except TimeoutError as e:
        current_app.logger.warning("Travel write timed out: %s", core._log_safe(e))
        return jsonify({"error": "Your trips are being saved elsewhere; try again"}), HTTPStatus.SERVICE_UNAVAILABLE
    except HttpError as e:
        current_app.logger.error("Saving trips to Drive failed: %s", core._log_safe(e))
        return jsonify({"error": "Google Drive request failed"}), HTTPStatus.INTERNAL_SERVER_ERROR


@bp.route("/api/travel/sample", methods=["GET"])
def api_travel_sample():
    """Sample trips for a dev server (TRAVEL_SAMPLE_FILE), so the Travel tab can be
    seen populated; 404 when unset, which is every real deployment."""
    try:
        trips = travel_plugin.read_sample()
    except ValueError as ve:
        return jsonify({"error": core._client_message(ve)}), HTTPStatus.INTERNAL_SERVER_ERROR
    if trips is None:
        return jsonify({"error": "No sample data"}), HTTPStatus.NOT_FOUND
    return jsonify({"trips": trips})


@bp.route("/api/travel/share", methods=["POST"])
def api_travel_share():
    """A read-only link to one trip, ``{"path"}``, from ``{"trip_id", "share_id"}``.

    The browser puts a fresh share id on the trip (and syncs it) before asking;
    the link seals the caller's Drive credentials with the trip and that id, so
    it stays live as the trip changes and stops working once the trip's share id
    is cleared. A dev server's sample trips are shared without credentials.
    """
    link_request = request.get_json(silent=True) or {}
    trip_id, share_id = link_request.get("trip_id"), link_request.get("share_id")
    if not isinstance(trip_id, str) or not isinstance(share_id, str) or not trip_id or not share_id:
        return jsonify({"error": "trip_id and share_id are required"}), HTTPStatus.BAD_REQUEST
    creds = core.get_credentials_from_request() or {}
    if not (creds.get("refresh_token") and creds.get("folder_id")) and not travel_plugin.read_sample():
        return jsonify({"error": "Sharing needs Google Drive storage: sign in to share a trip"}), HTTPStatus.BAD_REQUEST
    try:
        token = mcp_tokens.seal_share(trip_id, share_id, creds.get("refresh_token"), creds.get("folder_id"))
    except mcp_tokens.TokenError as e:
        return core._error_response(e)
    # A path, not a URL: behind the proxy only the browser knows the address it used.
    # The token rides in the fragment, which browsers never send, so no request
    # line (and no access log) ever carries it.
    return jsonify({"path": f"/travel/shared#{token}"})


@bp.route("/travel/shared")
def travel_share_page():
    """The read-only trip page a share link opens; it posts the link's token to
    /api/travel/shared for the trip."""
    return render_template("travel_share.html")


@bp.route("/api/travel/shared", methods=["POST"])
def api_travel_shared():
    """The one trip a share link reaches, from ``{"token"}``: ``{"trip": {...}}``,
    read from the owner's Drive. 404 once the link is turned off (or was never
    valid); 502 when Drive or Google sign-in fails."""
    gone = jsonify({"error": "This trip is no longer shared."}), HTTPStatus.NOT_FOUND
    token = (request.get_json(silent=True) or {}).get("token")
    try:
        link = mcp_tokens.unseal(
            token if isinstance(token, str) else "", mcp_tokens.SHARE_PREFIX, mcp_tokens.SHARE_FIELDS
        )
    except mcp_tokens.TokenError:
        return gone
    try:
        if link.get("refresh_token"):
            trips = travel_plugin.read_travel(mcp_tokens.drive_service(link["refresh_token"]), link["folder_id"])[
                "trips"
            ]
            trip = travel_plugin.shared_trip(trips, link["trip_id"], link["share_id"])
        else:  # a dev server's sample trip: the sample file has no share ids
            trip = next((t for t in travel_plugin.read_sample() or [] if t["id"] == link["trip_id"]), None)
    except Exception as e:
        current_app.logger.warning("Shared trip unreachable: %s", core._log_safe(e))
        return jsonify({"error": "The trip can't be reached right now."}), HTTPStatus.BAD_GATEWAY
    if not trip:
        return gone
    return jsonify({"trip": travel_plugin.shared_view(trip)})


@bp.route("/api/travel/rates", methods=["GET"])
def api_travel_rates():
    """Today's ECB reference rates, ``{"date", "rates": {CODE: per EUR}}`` (with
    ``"source": "sample"`` from a dev server's TRAVEL_RATES_FILE). Public
    data, no login; the server caches them, so this never fans out. When the ECB
    can't be reached both are null: not an error for the browser, which keeps
    using the rates its trips hold (and so logs nothing in the console)."""
    try:
        return jsonify(travel_plugin.ecb_rates())
    except (requests.RequestException, ValueError) as exc:
        current_app.logger.warning("ECB rates unavailable: %s", core._log_safe(exc))
        return jsonify({"date": None, "rates": None})


@bp.route("/api/travel/calendar.ics", methods=["POST"])
def api_travel_calendar():
    """Format the posted ``{"trips": [...]}`` as an iCalendar file.

    A pure formatter over what the browser already holds, so it needs no login and
    works in local-only mode; it reads and stores nothing.
    """
    try:
        trips = travel_plugin.validate_sync_payload(request.get_json(silent=True) or {})
    except ValueError as ve:
        return jsonify({"error": core._client_message(ve)}), HTTPStatus.BAD_REQUEST
    return Response(
        travel_plugin.build_ics(trips),
        mimetype="text/calendar",
        headers={"Content-Disposition": 'attachment; filename="acquacotta-travel.ics"'},
    )
