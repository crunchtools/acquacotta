"""Sign-in: the Google and pCloud OAuth flows, sign-out and auth status."""

import json
from http import HTTPStatus
from urllib.parse import parse_qs, urlencode, urlparse, urlunparse

import requests
from flask import current_app, jsonify, redirect, request, session
from googleapiclient.errors import HttpError
from itsdangerous import BadSignature, SignatureExpired, URLSafeTimedSerializer

import app as core
import json_pcloud_storage
import mcp_tokens
import plugin_common
import social_plugin
from routes import AreaBlueprint
from routes.pages import SHARED_URL_MAX_LENGTH, _decrypt_shared_url, _social_view_url
from transports import pcloud_transport

bp = AreaBlueprint("auth", __name__)

# OAuth state token expiry (in seconds)
OAUTH_STATE_MAX_AGE_SECONDS = 600


@bp.route("/auth/google")
def auth_google():
    """Initiate Google OAuth flow."""
    try:
        flow = core.get_google_flow()
        if not flow:
            return jsonify({"error": "Google OAuth not configured"}), HTTPStatus.INTERNAL_SERVER_ERROR
        authorization_url, state = flow.authorization_url(
            access_type="offline",
            include_granted_scopes="true",
            prompt="consent",  # Always get refresh_token for stateless architecture
        )

        # Bundle PKCE code_verifier + CSRF nonce into a signed state parameter.
        # Google echoes `state` back in the callback URL, so it survives the redirect
        # chain regardless of cookie behavior. No session/cookie dependency for PKCE.
        # The client sends the location id under the field matching its backend —
        # spreadsheet_id for Sheets, folder_id for JSON-on-Drive — never conflated.
        state_payload = {
            "s": state,  # Original CSRF nonce
            "cv": flow.code_verifier,  # PKCE code_verifier
        }
        requested_spreadsheet_id = request.args.get("spreadsheet_id", "").strip()
        requested_folder_id = request.args.get("folder_id", "").strip()
        if requested_spreadsheet_id:
            state_payload["sid"] = requested_spreadsheet_id
        if requested_folder_id:
            state_payload["fid"] = requested_folder_id
        # A link shared while signed out rides through Google in the signed state,
        # so the callback can land on the Social tab with it.
        # It is encrypted, not just signed: the state passes through Google, and
        # what the user is sharing is none of Google's business.
        shared_url = social_plugin.extract_shared_url(request.args.get("share", ""), "")
        if shared_url and len(shared_url) <= SHARED_URL_MAX_LENGTH:
            try:
                state_payload["shr"] = plugin_common.encrypt_secret(shared_url)
            except mcp_tokens.TokenError:
                current_app.logger.warning("No seal key: the shared link relies on the browser across sign-in")

        s = URLSafeTimedSerializer(current_app.config["SECRET_KEY"])
        signed_state = s.dumps(state_payload)

        # Replace the state parameter in the authorization URL with our signed blob
        parsed = urlparse(authorization_url)
        params = parse_qs(parsed.query)
        params["state"] = [signed_state]
        authorization_url = urlunparse(parsed._replace(query=urlencode(params, doseq=True)))

        return redirect(authorization_url)
    except Exception as e:
        return core._html_error_response(e)


def _validate_oauth_callback():
    """Validate and decode the signed OAuth state from the callback URL.

    Returns (state_data, code, error_response) — error_response is None on success.
    """
    callback_state = request.args.get("state")
    if not callback_state:
        current_app.logger.warning("OAuth callback: no state parameter in callback URL")
        return None, None, (jsonify({"error": "Missing OAuth state"}), HTTPStatus.BAD_REQUEST)

    s = URLSafeTimedSerializer(current_app.config["SECRET_KEY"])
    try:
        state_data = s.loads(callback_state, max_age=OAUTH_STATE_MAX_AGE_SECONDS)
    except SignatureExpired:
        current_app.logger.info("OAuth callback: state expired, restarting flow")
        return None, None, redirect("/auth/google")
    except BadSignature:
        current_app.logger.warning("OAuth callback: invalid state signature — possible CSRF")
        return None, None, (jsonify({"error": "Invalid OAuth state"}), HTTPStatus.BAD_REQUEST)

    code = request.args.get("code")
    if not code:
        return None, None, (jsonify({"error": "Missing authorization code"}), HTTPStatus.BAD_REQUEST)

    return state_data, code, None


def _script_json(value):
    """JSON safe to inline in a <script> block: '<' can't close the tag."""
    return json.dumps(value).replace("<", "\\u003c")


def _pending_auth_handoff(credentials_data, settings_data, message="Completing login...", next_url="/?view=settings"):
    """Hand an OAuth result off to storage.js via sessionStorage, then redirect.

    The callback deliberately does NOT open IndexedDB itself. storage.js is the
    single owner of the IndexedDB schema (store list + DB version); it picks up
    this pending login on load and writes it with the correct version. This
    removes the duplicated schema that previously let the callback's stale DB
    version throw VersionError and silently drop credentials, leaving the user
    logged out after a "successful" login.

    storage.js merges `credentials` into whatever is already stored, so linking
    pCloud does not evict the Google identity and vice versa.
    """
    pending_auth = {"credentials": credentials_data, "settings": settings_data}
    return f"""<!DOCTYPE html>
<html>
<head><title>Logging in...</title></head>
<body>
<p>{message}</p>
<script>
try {{
    sessionStorage.setItem('acquacotta_pending_auth', JSON.stringify({_script_json(pending_auth)}));
}} catch (e) {{
    console.error('Failed to stash pending auth:', e);
}}
window.location.href = {_script_json(next_url)};
</script>
</body>
</html>"""


@bp.route("/auth/callback")
def auth_callback():
    """Handle Google OAuth callback."""
    try:
        # Decode the signed state parameter — contains PKCE code_verifier and CSRF nonce.
        # The state travels through Google's redirect (not cookies), so it's guaranteed to
        # survive regardless of browser cookie behavior, privacy extensions, or session loss.
        state_data, code, error = _validate_oauth_callback()
        if error:
            return error

        code_verifier = state_data["cv"]
        requested_spreadsheet_id = state_data.get("sid")
        requested_folder_id = state_data.get("fid")

        flow = core.get_google_flow()
        if not flow:
            return jsonify({"error": "Google OAuth not configured"}), HTTPStatus.INTERNAL_SERVER_ERROR

        flow.code_verifier = code_verifier
        flow.fetch_token(code=code)
        credentials = flow.credentials

        # Store credentials in session
        session["credentials"] = {
            "token": credentials.token,
            "refresh_token": credentials.refresh_token,
            "token_uri": credentials.token_uri,
            "client_id": credentials.client_id,
            "client_secret": credentials.client_secret,
            "scopes": list(credentials.scopes),
        }

        # Check if we have all required scopes (user may have authorized with old scopes)
        required_scopes = {"https://www.googleapis.com/auth/drive.file"}
        granted_scopes = set(credentials.scopes) if credentials.scopes else set()
        if not required_scopes.issubset(granted_scopes):
            # Missing required scopes - clear session and re-authorize
            session.clear()
            flow = core.get_google_flow()
            authorization_url, state = flow.authorization_url(
                access_type="offline",
                include_granted_scopes="false",  # Request fresh scopes
                prompt="consent",  # Force consent screen to get new scopes
            )
            # Same signed-state pattern as auth_google()
            reauth_payload = {"s": state, "cv": flow.code_verifier}
            signed_state = URLSafeTimedSerializer(current_app.config["SECRET_KEY"]).dumps(reauth_payload)
            parsed = urlparse(authorization_url)
            params = parse_qs(parsed.query)
            params["state"] = [signed_state]
            authorization_url = urlunparse(parsed._replace(query=urlencode(params, doseq=True)))
            return redirect(authorization_url)

        # Get user info
        oauth2_service = core.build("oauth2", "v2", credentials=credentials)
        user_info = oauth2_service.userinfo().get().execute()
        user_email = user_info.get("email")
        session["user_email"] = user_email
        session["user_name"] = user_info.get("name")
        session["user_picture"] = user_info.get("picture")

        # Resolve THIS user's backend (their recorded choice, or the default for a
        # first-time user) and provision it with the id matching that backend.
        # The login form only offers a Google-side id, so pCloud users have nothing
        # to state here — their linked folder path comes from their stored location.
        active_storage_id = core._active_storage_id()
        requested_location_id = {
            "json-google-drive": requested_folder_id,
            "json-pcloud": None,
        }.get(active_storage_id, requested_spreadsheet_id)
        location_id, location_existed = core._provision_storage(
            active_storage_id, credentials, user_email, requested_location_id
        )
        # Record the backend as this user's authoritative choice (survives sign-out).
        core.set_user_backend(user_email, active_storage_id)

        # Build credentials data for frontend storage (AUTH store - ephemeral)
        credentials_data = {
            "token": credentials.token,
            "refresh_token": credentials.refresh_token,
            "token_uri": credentials.token_uri,
            "client_id": credentials.client_id,
            "client_secret": credentials.client_secret,
            "scopes": list(credentials.scopes),
            "user_email": user_email,
            "user_name": user_info.get("name"),
            "user_picture": user_info.get("picture"),
        }

        # Settings data (SETTINGS store - persistent)
        # Write the plugin's frontend_fields so the browser sends them with API requests
        backend = core._active_storage_backend()
        metadata = getattr(backend, "PLUGIN_METADATA", {})
        frontend_fields = metadata.get("frontend_fields", [])

        settings_data = {"storage_existed": location_existed}
        for field in frontend_fields:
            settings_data[field] = location_id

        # Clear server session - credentials will live in browser IndexedDB
        session.clear()

        shared_url = _decrypt_shared_url(state_data.get("shr"))
        if shared_url:
            return _pending_auth_handoff(credentials_data, settings_data, next_url=_social_view_url(shared_url))
        return _pending_auth_handoff(credentials_data, settings_data)
    except Exception as e:
        return core._html_error_response(e)


@bp.route("/auth/pcloud")
def auth_pcloud():
    """Start the pCloud link flow.

    pCloud is storage, not identity: the user is already signed in with Google,
    so the browser tells us which account is linking. That email is signed into
    the OAuth state (the same signed, short-lived blob the Google flow uses)
    rather than passed as a plain round-trip parameter, so it cannot be swapped
    for someone else's on the way back through pCloud.
    """
    if not core.PCLOUD_CLIENT_ID or not core.PCLOUD_CLIENT_SECRET:
        return jsonify({"error": "pCloud OAuth not configured"}), HTTPStatus.INTERNAL_SERVER_ERROR

    user_email = request.args.get("user_email", "").strip()
    if not user_email:
        return jsonify({"error": "Sign in with Google before linking pCloud"}), HTTPStatus.BAD_REQUEST

    state_payload = {"email": user_email}
    requested_path = request.args.get("pcloud_folder_path", "").strip()
    if requested_path:
        state_payload["path"] = requested_path
    signed_state = URLSafeTimedSerializer(current_app.config["SECRET_KEY"]).dumps(state_payload)

    params = {
        "client_id": core.PCLOUD_CLIENT_ID,
        "response_type": "code",
        "redirect_uri": core._oauth_redirect_uri("/auth/pcloud/callback"),
        "state": signed_state,
    }
    return redirect(f"{core.PCLOUD_AUTHORIZE_URL}?{urlencode(params)}")


def _provision_pcloud_folder(pcloud_client, user_email, requested_path):
    """Create the user's Acquacotta folder on pCloud. Returns (folder_path, existed).

    Only callable from the pCloud OAuth callback, which is the one place a pCloud
    token exists server-side. "Existed" means the folder already held data, so a
    returning user is not shown the first-run initial-sync prompt.
    """
    transport = pcloud_transport.PCloudTransport(pcloud_client, requested_path or core.PCLOUD_DEFAULT_FOLDER_PATH)
    folder_path = transport.ensure_directory()
    existed = transport.file_exists(json_pcloud_storage.POMODOROS_FILE)
    core.save_location(user_email, "json-pcloud", folder_path)
    return folder_path, existed


@bp.route("/auth/pcloud/callback")
def auth_pcloud_callback():
    """Exchange the pCloud code for a token, provision /Acquacotta, hand off."""
    try:
        if not core.PCLOUD_CLIENT_ID or not core.PCLOUD_CLIENT_SECRET:
            return jsonify({"error": "pCloud OAuth not configured"}), HTTPStatus.INTERNAL_SERVER_ERROR

        state_data, code, error = _validate_oauth_callback()
        if error:
            return error

        user_email = state_data.get("email")
        if not user_email:
            return jsonify({"error": "Invalid pCloud OAuth state"}), HTTPStatus.BAD_REQUEST

        # pCloud tells us in the callback which region minted the code; the token
        # is only valid against that region's API host, so it travels with it.
        # The host is derived from locationid via a fixed map only; a caller-supplied
        # hostname would receive PCLOUD_CLIENT_SECRET.
        api_host = pcloud_transport.API_HOSTS_BY_LOCATION_ID.get(
            request.args.get("locationid", type=int), pcloud_transport.US_API_HOST
        )

        token_response = requests.get(
            f"https://{api_host}/oauth2_token",
            params={
                "client_id": core.PCLOUD_CLIENT_ID,
                "client_secret": core.PCLOUD_CLIENT_SECRET,
                "code": code,
            },
            timeout=pcloud_transport.REQUEST_TIMEOUT_SECONDS,
        )
        token_response.raise_for_status()
        token_data = token_response.json()
        access_token = token_data.get("access_token")
        if not access_token:
            current_app.logger.error(f"pCloud token exchange failed: result={token_data.get('result')}")
            return jsonify({"error": "pCloud authorization failed"}), HTTPStatus.BAD_GATEWAY

        client = pcloud_transport.PCloudClient(access_token, api_host)
        folder_path, folder_existed = _provision_pcloud_folder(client, user_email, state_data.get("path"))
        # Linking pCloud is the act of choosing it — record it as authoritative.
        core.set_user_backend(user_email, "json-pcloud")

        # Merged into the browser's existing credentials record, so the Google
        # identity survives; only the pCloud half is written here.
        credentials_data = {"pcloud_token": access_token, "pcloud_api_host": api_host}
        settings_data = {"storage_existed": folder_existed, "pcloud_folder_path": folder_path}
        return _pending_auth_handoff(credentials_data, settings_data, message="Linking pCloud...")
    except Exception as e:
        current_app.logger.error(f"pCloud OAuth callback failed: {e}")
        return jsonify({"error": "pCloud authorization failed"}), HTTPStatus.INTERNAL_SERVER_ERROR


@bp.route("/auth/logout")
def auth_logout():
    """Log out and clear session."""
    session.clear()
    return redirect("/")


@bp.route("/api/auth/status")
def auth_status():
    """Get current authentication status."""
    if core.is_logged_in():
        return jsonify(
            {
                "logged_in": True,
                "email": session.get("user_email"),
                "name": session.get("user_name"),
                "picture": session.get("user_picture"),
                "spreadsheet_id": session.get("spreadsheet_id"),
                "needs_initial_sync": session.get("needs_initial_sync", False),
            }
        )
    return jsonify(
        {
            "logged_in": False,
            "google_configured": bool(core.GOOGLE_CLIENT_ID and core.GOOGLE_CLIENT_SECRET),
        }
    )


@bp.route("/api/auth/clear-initial-sync", methods=["POST"])
def clear_initial_sync():
    """Clear the needs_initial_sync flag after frontend has synced."""
    session["needs_initial_sync"] = False
    return jsonify({"status": "ok"})


def _google_service(api, version):
    """Build a Google API client from the current credentials, or None if unauthenticated."""
    credentials = core.get_credentials()
    if not credentials:
        return None
    return core.build(api, version, credentials=credentials)


@bp.route("/api/auth/spreadsheet", methods=["POST"])
def update_spreadsheet():
    """Update the spreadsheet ID for the current user."""
    if not core.is_logged_in():
        return jsonify({"error": "Not logged in"}), HTTPStatus.UNAUTHORIZED

    request_body = request.json
    new_id = request_body.get("spreadsheet_id", "").strip()
    if not new_id:
        return jsonify({"error": "Spreadsheet ID is required"}), HTTPStatus.BAD_REQUEST

    # Verify we can access this spreadsheet
    try:
        sheets_service = _google_service("sheets", "v4")
        sheets_service.spreadsheets().get(spreadsheetId=new_id).execute()
    except HttpError:
        return jsonify({"error": "Cannot access spreadsheet. Make sure you have edit access."}), HTTPStatus.BAD_REQUEST

    # Update session and persisted mapping
    session["spreadsheet_id"] = new_id
    if session.get("user_email"):
        core.save_location(session["user_email"], "sheets", new_id)

    return jsonify({"status": "ok", "spreadsheet_id": new_id})
