"""The public pages, the PWA files and the Android share target."""

from urllib.parse import urlencode

from flask import redirect, render_template, request, send_from_directory

import app as core
import mcp_tokens
import plugin_common
import social_plugin
from routes import AreaBlueprint

bp = AreaBlueprint("pages", __name__)

SHARED_URL_MAX_LENGTH = 2048


@bp.route("/")
def index():
    """Main page with timer."""
    return render_template("index.html")


@bp.route("/privacy")
def privacy():
    """Privacy policy page."""
    return render_template("privacy.html")


@bp.route("/terms")
def terms():
    """Terms of service page."""
    return render_template("terms.html")


@bp.route("/manifest.webmanifest")
def web_manifest():
    """The web app manifest, with the MIME type browsers expect."""
    resp = send_from_directory(core.STATIC_DIR, "manifest.webmanifest", mimetype="application/manifest+json")
    resp.headers["Cache-Control"] = "no-cache"
    return resp


@bp.route("/sw.js")
def service_worker():
    """The service worker (network first, the shell kept for offline). Never cached
    itself, so a new worker is picked up at once."""
    resp = send_from_directory(core.STATIC_DIR / "js", "sw.js", mimetype="text/javascript")
    resp.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
    resp.headers["Service-Worker-Allowed"] = "/"
    return resp


def _shared_url_from_request():
    """The shared link from a share-target request ('' if there is none)."""
    url = social_plugin.extract_shared_url(request.args.get("url", ""), request.args.get("text", ""))
    return url if len(url) <= SHARED_URL_MAX_LENGTH else ""


def _decrypt_shared_url(sealed):
    """The shared link sealed into the OAuth state, or '' if absent or unreadable."""
    try:
        url = plugin_common.decrypt_secret(sealed or "")
    except mcp_tokens.TokenError:
        return ""
    return social_plugin.extract_shared_url(url, "")


def _social_view_url(shared_url):
    """Where to land with a shared link: the Social tab, link prefilled."""
    params = {"view": "social"}
    if shared_url:
        params["share"] = shared_url
    return "/?" + urlencode(params)


@bp.route("/share")
def share_target():
    """Android share-sheet entry point (manifest share_target, GET).

    The server cannot tell whether the browser is signed in: credentials live in
    the browser's IndexedDB and a navigation carries none. So this always lands on
    the Social tab with the link in the query string; the page drafts at once when
    signed in, or keeps the link and sends it through Google sign-in (as signed
    OAuth state, see auth_google) when not.
    """
    return redirect(_social_view_url(_shared_url_from_request()))
