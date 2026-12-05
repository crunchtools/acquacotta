"""Conditional writes on /api/todos/sync and /api/discussions/sync (X-Acquacotta-Version)."""

import json
import uuid
from collections.abc import Callable
from typing import Any

import pytest

import app as app_module
import discussions_plugin
import plugin_common
import todos_plugin
from app import VERSION_HEADER as VERSION
from plugin_common import MISSING_VERSION, VersionConflict, check_version, document_version


class FakeDriveTransport:
    """Stands in for GoogleDriveTransport; every instance shares one dict of files."""

    files: dict = {}

    def __init__(self, service, folder_id):
        self.service = service
        self.folder_id = folder_id

    def download_file(self, name):
        return self.files.get(name)

    def upload_file(self, name, content):
        self.files[name] = content


@pytest.fixture
def drive(monkeypatch):
    """The fake Drive (filename -> text) behind both plugins."""
    files = {}
    transport = type("BoundFakeTransport", (FakeDriveTransport,), {"files": files})
    monkeypatch.setattr(app_module, "build", lambda *a, **k: object())
    for plugin in (todos_plugin, discussions_plugin):
        monkeypatch.setattr(plugin, "_ensure_plugin_folder", lambda t, folder_id: "plugin-folder-id")
        monkeypatch.setattr(plugin, "GoogleDriveTransport", transport)
    return files


def _todo(n):
    return {"id": f"todo-{n}", "title": f"Todo {n}"}


def _discussion(n):
    return {
        "id": str(uuid.UUID(int=n)),
        "person": f"Person {n}",
        "topic": f"Topic {n}",
        "talking_points": [],
        "status": "open",
        "priority": "none",
    }


# name -> (url, collection key, record factory, stored filename, payload extras)
KINDS: dict[str, tuple[str, str, Callable[[int], dict], str, dict[str, Any]]] = {
    "todos": ("/api/todos/sync", "todos", _todo, todos_plugin.TODOS_FILE, {"lists": []}),
    "discussions": (
        "/api/discussions/sync",
        "discussions",
        _discussion,
        discussions_plugin.DISCUSSIONS_FILE,
        {},
    ),
}


@pytest.fixture(params=sorted(KINDS))
def kind(request):
    return KINDS[request.param]


def _get(session, kind_spec):
    response = session.get(kind_spec[0])
    assert response.status_code == 200
    return response, response.get_json()


def _post(session, kind_spec, records, version=None):
    _, key, _, _, extras = kind_spec
    headers = {VERSION: version} if version is not None else {}
    return session.post(kind_spec[0], json={key: records, **extras}, headers=headers)


def _stored_ids(drive, kind_spec):
    return [r["id"] for r in json.loads(drive[kind_spec[3]])[kind_spec[1]]]


class TestConcurrentWriters:
    def test_stale_writer_gets_412_then_merges_and_nothing_is_lost(self, authenticated_session, drive, kind):
        _, key, make, filename, _ = kind
        base = [make(0)]
        assert _post(authenticated_session, kind, base).status_code == 200

        # Two clients read the same version.
        version_a = _get(authenticated_session, kind)[0].headers[VERSION]
        version_b = _get(authenticated_session, kind)[0].headers[VERSION]
        assert version_a == version_b

        # A writes first.
        a_doc = base + [make(1)]
        response_a = _post(authenticated_session, kind, a_doc, version_a)
        assert response_a.status_code == 200
        assert response_a.headers[VERSION] != version_a

        # B is stale: refused, and the stored document is still A's.
        stored_before = drive[filename]
        response_b = _post(authenticated_session, kind, base + [make(2)], version_b)
        assert response_b.status_code == 412
        assert drive[filename] == stored_before
        assert _stored_ids(drive, kind) == [r["id"] for r in a_doc]

        # B fetches again, merges its record in by id, and retries with the fresh version.
        fresh_response, fresh_doc = _get(authenticated_session, kind)
        fresh_version = fresh_response.headers[VERSION]
        assert fresh_version == response_a.headers[VERSION]
        merged = {r["id"]: r for r in fresh_doc[key]}
        merged.setdefault(make(2)["id"], make(2))
        assert _post(authenticated_session, kind, list(merged.values()), fresh_version).status_code == 200

        _, final = _get(authenticated_session, kind)
        assert {r["id"] for r in final[key]} == {make(n)["id"] for n in (0, 1, 2)}


class TestUnconditionalWrite:
    def test_post_without_a_version_overwrites_whatever_is_stored(self, authenticated_session, drive, kind):
        _, key, make, filename, _ = kind
        assert _post(authenticated_session, kind, [make(1)]).status_code == 200
        response = _post(authenticated_session, kind, [make(2)])
        assert response.status_code == 200
        assert response.get_json() == {"status": "ok"}
        assert _stored_ids(drive, kind) == [make(2)["id"]]


class TestProxiedETags:
    """Apache's DEFLATE appends -gzip to an ETag and Cloudflare weakens it, so the
    validators a client sees never match; only the version header counts."""

    def test_a_rewritten_if_match_does_not_refuse_a_current_version(self, authenticated_session, drive, kind):
        make = kind[2]
        version = _get(authenticated_session, kind)[0].headers[VERSION]
        headers = {VERSION: version, "If-Match": f'W/"{version}-gzip"'}
        response = authenticated_session.post(kind[0], json={kind[1]: [make(1)], **kind[4]}, headers=headers)
        assert response.status_code == 200

    def test_if_match_alone_is_a_blind_write(self, authenticated_session, drive, kind):
        make = kind[2]
        _post(authenticated_session, kind, [make(1)])
        headers = {"If-Match": '"stale-gzip"'}
        response = authenticated_session.post(kind[0], json={kind[1]: [make(2)], **kind[4]}, headers=headers)
        assert response.status_code == 200
        assert _stored_ids(drive, kind) == [make(2)["id"]]

    def test_a_stale_version_is_refused_whatever_the_if_match(self, authenticated_session, drive, kind):
        make = kind[2]
        version = _get(authenticated_session, kind)[0].headers[VERSION]
        _post(authenticated_session, kind, [make(1)])
        headers = {VERSION: version, "If-Match": "*"}
        response = authenticated_session.post(kind[0], json={kind[1]: [make(2)], **kind[4]}, headers=headers)
        assert response.status_code == 412
        assert _stored_ids(drive, kind) == [make(1)["id"]]


class TestVersionHeader:
    def test_get_version_tracks_stored_file_and_matches_post_version(self, authenticated_session, drive, kind):
        _, key, make, filename, _ = kind
        post_version = _post(authenticated_session, kind, [make(1)]).headers[VERSION]
        first = _get(authenticated_session, kind)[0].headers[VERSION]
        assert first == post_version

        # A change behind the app's back (MCP tool, hand edit) changes the version.
        drive[filename] = drive[filename] + "\n"
        second = _get(authenticated_session, kind)[0].headers[VERSION]
        assert second != first

        post_version_2 = _post(authenticated_session, kind, [make(2)], second).headers[VERSION]
        assert _get(authenticated_session, kind)[0].headers[VERSION] == post_version_2
        assert post_version_2 != post_version

    def test_version_is_the_document_version(self, authenticated_session, drive, kind):
        _post(authenticated_session, kind, [kind[2](1)])
        version = _get(authenticated_session, kind)[0].headers[VERSION]
        assert version == document_version(drive[kind[3]])


class TestMissingFile:
    def test_get_reports_missing_version(self, authenticated_session, drive, kind):
        response, doc = _get(authenticated_session, kind)
        assert response.headers[VERSION] == MISSING_VERSION
        assert doc[kind[1]] == []

    def test_write_conditioned_on_missing_succeeds_when_still_missing(self, authenticated_session, drive, kind):
        version = _get(authenticated_session, kind)[0].headers[VERSION]
        response = _post(authenticated_session, kind, [kind[2](1)], version)
        assert response.status_code == 200
        assert kind[3] in drive

    def test_write_conditioned_on_missing_conflicts_once_another_writer_created_it(
        self, authenticated_session, drive, kind
    ):
        version = _get(authenticated_session, kind)[0].headers[VERSION]
        assert _post(authenticated_session, kind, [kind[2](1)]).status_code == 200  # another writer
        stored = drive[kind[3]]
        response = _post(authenticated_session, kind, [kind[2](2)], version)
        assert response.status_code == 412
        assert drive[kind[3]] == stored


class TestPluginCommon:
    def test_document_version_is_stable_and_content_sensitive(self):
        assert document_version("a") == document_version("a")
        assert document_version("a") != document_version("b")
        assert document_version("") != MISSING_VERSION
        assert len(document_version("a")) == 32

    def test_document_version_of_none_is_missing(self):
        assert document_version(None) == MISSING_VERSION == "none"

    def test_check_version_none_is_a_no_op(self):
        class Boom:
            def download_file(self, name):
                raise AssertionError("must not read the file")

        check_version(Boom(), "f.json", None)

    def test_check_version_accepts_stored_version(self):
        transport = FakeDriveTransport(None, "x")
        transport.files = {"f.json": "hello"}
        check_version(transport, "f.json", document_version("hello"))

    def test_check_version_rejects_other_version(self):
        transport = FakeDriveTransport(None, "x")
        transport.files = {"f.json": "hello"}
        with pytest.raises(VersionConflict):
            check_version(transport, "f.json", document_version("other"))

    def test_check_version_missing_file(self):
        transport = FakeDriveTransport(None, "x")
        transport.files = {}
        check_version(transport, "f.json", MISSING_VERSION)
        with pytest.raises(VersionConflict):
            check_version(transport, "f.json", document_version("hello"))

    def test_version_conflict_is_exported(self):
        assert issubclass(plugin_common.VersionConflict, Exception)
