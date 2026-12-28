"""The full route map, and a smoke test for every route.

The routes live in the routes/ package, one file per area. This table is the map
as it stood when app.py held them all: method, URL, endpoint name (what url_for
takes) and the status a signed-out caller gets. A route that is lost, renamed or
left unregistered fails here, and so does one that stops checking for a sign-in.
"""

from unittest.mock import MagicMock

import pytest

import app as app_module
import json_google_drive_storage
import mcp_tokens
import rt_plugin
import sheets_storage
import travel_plugin
from tests.test_container_image import ROOT, _copied_paths, _required_local_modules

ROUTES = [
    ("GET", "/", "index", 200),
    ("POST", "/api/assistant/chat", "api_assistant_chat", 401),
    ("POST", "/api/auth/clear-initial-sync", "clear_initial_sync", 200),
    ("POST", "/api/auth/spreadsheet", "update_spreadsheet", 401),
    ("GET", "/api/auth/status", "auth_status", 200),
    ("GET", "/api/checklists/sync", "api_get_checklists", 401),
    ("POST", "/api/checklists/sync", "api_save_checklists", 401),
    ("GET", "/api/discussions/sync", "api_get_discussions", 401),
    ("POST", "/api/discussions/sync", "api_save_discussions", 401),
    ("POST", "/api/mcp/disable", "api_mcp_disable", 401),
    ("POST", "/api/mcp/enable", "api_mcp_enable", 401),
    ("POST", "/api/mcp/regenerate", "api_mcp_regenerate", 401),
    ("GET", "/api/mcp/status", "api_mcp_status", 401),
    ("POST", "/api/migrate-to-json", "api_migrate_to_json", 401),
    ("GET", "/api/plugins", "api_list_plugins", 200),
    ("POST", "/api/plugins/toggle", "api_toggle_plugin", 400),
    ("GET", "/api/rt/config", "api_rt_get_config", 401),
    ("POST", "/api/rt/config", "api_rt_save_config", 401),
    ("POST", "/api/rt/import", "api_rt_import", 401),
    ("GET", "/api/rt/sync", "api_rt_sync", 401),
    ("POST", "/api/rt/test", "api_rt_test", 401),
    ("GET", "/api/rt/ticket/<ticket_id>", "api_rt_ticket", 401),
    ("POST", "/api/rt/ticket/<ticket_id>/<action>", "api_rt_ticket_action", 401),
    ("GET", "/api/rt/ticket/<ticket_id>/history", "api_rt_ticket_history", 401),
    ("POST", "/api/sheets/clear", "proxy_clear_sheets", 401),
    ("POST", "/api/sheets/deduplicate", "proxy_deduplicate_pomodoros", 401),
    ("GET", "/api/sheets/export", "proxy_export_csv", 401),
    ("GET", "/api/sheets/pomodoros", "proxy_get_pomodoros", 401),
    ("POST", "/api/sheets/pomodoros", "proxy_create_pomodoro", 401),
    ("DELETE", "/api/sheets/pomodoros/<pomodoro_id>", "proxy_delete_pomodoro", 401),
    ("PUT", "/api/sheets/pomodoros/<pomodoro_id>", "proxy_update_pomodoro", 401),
    ("POST", "/api/sheets/pomodoros/batch", "proxy_create_pomodoros_batch", 401),
    ("GET", "/api/sheets/pomodoros/count", "proxy_get_pomodoro_count", 401),
    ("GET", "/api/sheets/settings", "proxy_get_settings", 401),
    ("POST", "/api/sheets/settings", "proxy_save_settings", 401),
    ("GET", "/api/social/config", "api_social_get_config", 401),
    ("POST", "/api/social/config", "api_social_save_config", 401),
    ("POST", "/api/social/draft", "api_social_draft", 401),
    ("GET", "/api/social/integrations", "api_social_integrations", 401),
    ("GET", "/api/social/posts", "api_social_posts", 401),
    ("POST", "/api/social/preview", "api_social_preview", 401),
    ("POST", "/api/social/schedule", "api_social_schedule", 401),
    ("GET", "/api/social/slot", "api_social_slot", 401),
    ("GET", "/api/social/slots", "api_social_slots", 401),
    ("POST", "/api/social/test", "api_social_test", 401),
    ("POST", "/api/storage/provision", "api_provision_storage", 401),
    ("GET", "/api/timer-sync", "api_get_timer_sync", 401),
    ("POST", "/api/timer-sync", "api_save_timer_sync", 401),
    ("GET", "/api/todos/sync", "api_get_todos", 401),
    ("POST", "/api/todos/sync", "api_save_todos", 401),
    ("POST", "/api/travel/calendar.ics", "api_travel_calendar", 200),
    ("GET", "/api/travel/history", "api_travel_history", 401),
    ("GET", "/api/travel/rates", "api_travel_rates", 200),
    ("GET", "/api/travel/sample", "api_travel_sample", 404),
    ("POST", "/api/travel/share", "api_travel_share", 400),
    ("POST", "/api/travel/shared", "api_travel_shared", 404),
    ("GET", "/api/travel/sync", "api_get_travel", 401),
    ("POST", "/api/travel/sync", "api_save_travel", 401),
    ("GET", "/auth/callback", "auth_callback", 400),
    ("GET", "/auth/google", "auth_google", 500),
    ("GET", "/auth/logout", "auth_logout", 302),
    ("GET", "/auth/pcloud", "auth_pcloud", 500),
    ("GET", "/auth/pcloud/callback", "auth_pcloud_callback", 500),
    ("GET", "/manifest.webmanifest", "web_manifest", 200),
    ("GET", "/privacy", "privacy", 200),
    ("GET", "/share", "share_target", 302),
    ("GET", "/static/<path:filename>", "static", None),
    ("GET", "/sw.js", "service_worker", 200),
    ("GET", "/terms", "terms", 200),
    ("GET", "/travel/shared", "travel_share_page", 200),
]

PATH_VALUES = {"<pomodoro_id>": "p1", "<ticket_id>": "1", "<action>": "reply"}


def _raise_offline():
    raise ValueError("no network in tests")


def test_route_map_is_unchanged():
    """Same URLs, methods and endpoint names, with nothing added or dropped."""
    actual = {
        (method, rule.rule, rule.endpoint)
        for rule in app_module.app.url_map.iter_rules()
        for method in rule.methods - {"HEAD", "OPTIONS"}
    }
    assert actual == {route[:3] for route in ROUTES}


@pytest.mark.parametrize(
    ("method", "url", "status"),
    [(method, url, status) for method, url, _endpoint, status in ROUTES if status],
)
def test_signed_out_status(client, monkeypatch, method, url, status):
    """Every route answers a signed-out caller as it always has."""
    monkeypatch.setattr(travel_plugin, "ecb_rates", _raise_offline)
    for name in ("GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "PCLOUD_CLIENT_ID", "PCLOUD_CLIENT_SECRET"):
        monkeypatch.setattr(app_module, name, None)
    for placeholder, value in PATH_VALUES.items():
        url = url.replace(placeholder, value)
    response = client.open(url, method=method, json=None if method == "GET" else {})
    assert response.status_code == status


class FakeDrive:
    """A Drive folder in memory, standing in for GoogleDriveTransport."""

    files: dict = {}

    def __init__(self, _service, folder_id):
        self.folder_id = folder_id

    def ensure_directory(self):
        return self.folder_id or "new-folder"

    def download_file(self, name):
        return self.files.get(name)

    def upload_file(self, name, content):
        self.files[name] = content


@pytest.fixture
def drive(monkeypatch):
    """Every Google client is a stub, and the user's Drive folder is a dict."""
    monkeypatch.setattr(FakeDrive, "files", {})
    monkeypatch.setattr(app_module, "build", lambda *_a, **_k: MagicMock())
    monkeypatch.setattr(json_google_drive_storage, "build", lambda *_a, **_k: MagicMock())
    monkeypatch.setattr(json_google_drive_storage, "_transport", FakeDrive)
    monkeypatch.setattr("transports.google_drive_transport.GoogleDriveTransport", FakeDrive)
    return FakeDrive.files


@pytest.fixture
def signed_in(authenticated_session, drive):
    """A signed-in client whose requests also name the account, as the browser's do."""
    credentials = {**authenticated_session._credentials, "user_email": "test@example.com"}
    return type(authenticated_session)(authenticated_session._client, credentials)


class TestSignedInSmoke:
    """Handlers that had no signed-in test before the routes were split up."""

    def test_logout_clears_the_session(self, signed_in):
        response = signed_in.get("/auth/logout")
        assert (response.status_code, response.headers["Location"]) == (302, "/")
        with signed_in.session_transaction() as session:
            assert "user_email" not in session

    def test_update_spreadsheet_remembers_the_id(self, signed_in):
        response = signed_in.post("/api/auth/spreadsheet", json={"spreadsheet_id": " sheet-2 "})
        assert response.get_json() == {"status": "ok", "spreadsheet_id": "sheet-2"}
        assert app_module.get_stored_location("test@example.com", "sheets") == "sheet-2"

    def test_provision_returns_the_new_folder(self, signed_in):
        response = signed_in.post("/api/storage/provision", json={})
        assert response.get_json() == {
            "status": "ok",
            "existed": False,
            "plugin_id": "json-google-drive",
            "folder_id": "new-folder",
        }

    def test_migrate_copies_the_sheet_and_switches_backend(self, signed_in, monkeypatch, sample_pomodoro, drive):
        app_module.set_user_backend("test@example.com", "sheets")
        monkeypatch.setattr(sheets_storage, "build_context", lambda *_a: {"service": None, "location": "sheet"})
        monkeypatch.setattr(sheets_storage, "get_pomodoros", lambda *_a: [sample_pomodoro])
        monkeypatch.setattr(sheets_storage, "get_settings", lambda *_a: {"clock_format": "24"})
        response = signed_in.post("/api/migrate-to-json", json={})
        assert response.get_json() == {"status": "ok", "pomodoro_count": 1, "folder_id": "new-folder"}
        assert app_module.get_user_backend("test@example.com") == "json-google-drive"
        assert sample_pomodoro["id"] in drive["pomodoros.json"]
        assert "clock_format" in drive["settings.json"]

    def test_pomodoro_batch_count_deduplicate_and_clear(self, signed_in, sample_pomodoro):
        second = {**sample_pomodoro, "id": "second", "start_time": "2024-01-16T10:00:00Z"}
        response = signed_in.post("/api/sheets/pomodoros/batch", json={"pomodoros": [sample_pomodoro, second]})
        assert response.get_json() == {"status": "ok", "count": 2}
        assert signed_in.get("/api/sheets/pomodoros/count").get_json() == {"count": 2}
        assert signed_in.post("/api/sheets/deduplicate", json={}).status_code == 200
        assert signed_in.post("/api/sheets/clear", json={}).status_code == 200
        assert signed_in.get("/api/sheets/pomodoros/count").get_json() == {"count": 0}

    def test_rt_ticket_found_and_missing(self, signed_in, monkeypatch):
        monkeypatch.setattr(rt_plugin, "read_config", lambda *_a: {})
        monkeypatch.setattr(rt_plugin, "fetch_ticket", lambda _c, tid: {"id": tid} if tid == "7" else None)
        assert signed_in.get("/api/rt/ticket/7").get_json() == {"ticket": {"id": "7"}}
        assert signed_in.get("/api/rt/ticket/8").status_code == 404

    def test_mcp_enable_regenerate_status_disable(self, signed_in, monkeypatch):
        monkeypatch.setattr(mcp_tokens, "seal", lambda email, *_a, **_k: f"token-for-{email}")
        for action in ("enable", "regenerate"):
            minted = signed_in.post(f"/api/mcp/{action}", json={}).get_json()
            assert (minted["enabled"], minted["token"]) == (True, "token-for-test@example.com")
            assert minted["endpoint"].endswith("/mcp")
        assert signed_in.get("/api/mcp/status").get_json()["enabled"] is True
        assert signed_in.post("/api/mcp/disable", json={}).get_json() == {"status": "ok", "enabled": False}
        assert signed_in.get("/api/mcp/status").get_json()["enabled"] is False


def test_every_module_the_routes_import_is_in_the_image():
    """The image guard follows app.py's imports but not into packages, so check routes/ too."""
    roots = [str(path.relative_to(ROOT)) for path in (ROOT / "routes").glob("*.py")]
    copied = _copied_paths()
    missing = {name for name in _required_local_modules(roots) if f"{name}.py" not in copied and name not in copied}
    assert not missing
