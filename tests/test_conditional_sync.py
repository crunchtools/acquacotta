"""Conditional writes on /api/todos/sync and /api/discussions/sync (X-Acquacotta-Version)."""

import asyncio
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


def _browser_push(session, kind_spec, record):
    """The storage.js push: fetch the document and its version, add ``record``, post it back."""
    response, doc = _get(session, kind_spec)
    records = doc[kind_spec[1]] + [record]
    assert _post(session, kind_spec, records, response.headers[VERSION]).status_code == 200


def _push_after_reads(monkeypatch, plugin, reader, push, times=1):
    """Run ``push`` right after each of the helper's first ``times`` reads, so it lands
    between the helper's read and its write."""
    real = getattr(plugin, reader)
    pending = [times]
    pushing = [False]  # the push's own GET reads through this reader too

    def racing_read(*args, **kwargs):
        result = real(*args, **kwargs)
        if pending[0] and not pushing[0]:
            pending[0] -= 1
            pushing[0] = True
            try:
                push()
            finally:
                pushing[0] = False
        return result

    monkeypatch.setattr(plugin, reader, racing_read)


TODOS, DISCUSSIONS = KINDS["todos"], KINDS["discussions"]
make_todo, make_discussion = TODOS[2], DISCUSSIONS[2]


class TestMcpHelperRacingSyncPost:
    """An MCP helper's read-modify-write and a browser push that lands inside it: both survive."""

    @pytest.fixture
    def race_todos(self, authenticated_session, drive, monkeypatch):
        assert _post(authenticated_session, TODOS, [make_todo(0)]).status_code == 200

        def arm(times=1):
            pushes = iter(range(100, 100 + times))
            _push_after_reads(
                monkeypatch,
                todos_plugin,
                "read_todos_versioned",
                lambda: _browser_push(authenticated_session, TODOS, make_todo(next(pushes))),
                times,
            )

        return arm

    @pytest.fixture
    def race_discussions(self, authenticated_session, drive, monkeypatch):
        assert _post(authenticated_session, DISCUSSIONS, [make_discussion(1)]).status_code == 200

        def arm(times=1):
            pushes = iter(range(100, 100 + times))
            _push_after_reads(
                monkeypatch,
                discussions_plugin,
                "read_discussions_versioned",
                lambda: _browser_push(authenticated_session, DISCUSSIONS, make_discussion(next(pushes))),
                times,
            )

        return arm

    def _stored_todos(self, drive):
        return {t["id"]: t for t in json.loads(drive[todos_plugin.TODOS_FILE])["todos"]}

    def _stored_discussions(self, drive):
        return {d["id"]: d for d in json.loads(drive[discussions_plugin.DISCUSSIONS_FILE])["discussions"]}

    def test_add_todo_keeps_the_browser_push(self, drive, race_todos):
        race_todos()
        todo = todos_plugin.add_todo(None, "root", "From the agent")
        assert set(self._stored_todos(drive)) == {"todo-0", "todo-100", todo["id"]}

    def test_modify_todo_keeps_the_browser_push(self, drive, race_todos):
        race_todos()
        todos_plugin.modify_todo(None, "root", "todo-0", {"title": "Renamed"})
        stored = self._stored_todos(drive)
        assert set(stored) == {"todo-0", "todo-100"}
        assert stored["todo-0"]["title"] == "Renamed"

    def test_set_todo_status_keeps_the_browser_push(self, drive, race_todos):
        race_todos()
        assert todos_plugin.set_todo_status(None, "root", "todo-0", "completed")["status"] == "completed"
        stored = self._stored_todos(drive)
        assert set(stored) == {"todo-0", "todo-100"}
        assert stored["todo-0"]["status"] == "completed"

    def test_remove_todo_keeps_the_browser_push(self, drive, race_todos):
        race_todos()
        assert todos_plugin.remove_todo(None, "root", "todo-0") is True
        assert set(self._stored_todos(drive)) == {"todo-100"}

    def test_add_list_keeps_the_browser_push(self, drive, race_todos):
        race_todos()
        listing = todos_plugin.add_list(None, "root", "Errands")
        assert set(self._stored_todos(drive)) == {"todo-0", "todo-100"}
        assert [entry["id"] for entry in json.loads(drive[todos_plugin.TODOS_FILE])["lists"]] == [listing["id"]]

    def test_add_discussion_keeps_the_browser_push(self, drive, race_discussions):
        race_discussions()
        discussion = discussions_plugin.add_discussion(None, "root", "From the agent")
        assert set(self._stored_discussions(drive)) == {make_discussion(n)["id"] for n in (1, 100)} | {discussion["id"]}

    def test_modify_discussion_keeps_the_browser_push(self, drive, race_discussions):
        race_discussions()
        target = make_discussion(1)["id"]
        discussions_plugin.modify_discussion(None, "root", target, {"topic": "Retitled"})
        stored = self._stored_discussions(drive)
        assert set(stored) == {make_discussion(n)["id"] for n in (1, 100)}
        assert stored[target]["topic"] == "Retitled"

    def test_remove_discussion_keeps_the_browser_push(self, drive, race_discussions):
        race_discussions()
        assert discussions_plugin.remove_discussion(None, "root", make_discussion(1)["id"]) is True
        assert set(self._stored_discussions(drive)) == {make_discussion(100)["id"]}

    def test_a_push_on_every_attempt_gives_up_and_writes_nothing_of_its_own(self, drive, race_todos):
        race_todos(times=plugin_common.UPDATE_ATTEMPTS)
        with pytest.raises(VersionConflict):
            todos_plugin.add_todo(None, "root", "From the agent")
        assert set(self._stored_todos(drive)) == {"todo-0"} | {
            f"todo-{100 + n}" for n in range(plugin_common.UPDATE_ATTEMPTS)
        }

    def test_two_pushes_then_a_clean_attempt_succeeds(self, drive, race_todos):
        race_todos(times=plugin_common.UPDATE_ATTEMPTS - 1)
        todo = todos_plugin.add_todo(None, "root", "From the agent")
        assert todo["id"] in self._stored_todos(drive)
        assert len(self._stored_todos(drive)) == plugin_common.UPDATE_ATTEMPTS + 1

    @pytest.fixture
    def call_tool(self):
        """Call an MCP tool the way an agent does, through a FastMCP instance."""
        from fastmcp import FastMCP

        mcp = FastMCP("test")
        for plugin in (todos_plugin, discussions_plugin):
            plugin.register_mcp_tools(mcp, lambda: {"service": None, "folder_id": "root", "email": "x@example.com"})
        return lambda tool, **kwargs: asyncio.run(mcp.call_tool(tool, kwargs))

    @pytest.mark.parametrize(
        "case",
        [
            (todos_plugin, "write_todos", "create_todo", {"title": "From the agent"}),
            (discussions_plugin, "write_discussions", "create_discussion", {"topic": "From the agent"}),
        ],
    )
    def test_a_tool_that_runs_out_of_attempts_says_to_retry(self, drive, monkeypatch, call_tool, case):
        from fastmcp.exceptions import ToolError

        plugin, writer, tool, kwargs = case
        attempts = []

        def always_overtaken(*_args, **_kwargs):
            attempts.append(1)
            raise VersionConflict("0123abcd")

        monkeypatch.setattr(plugin, writer, always_overtaken)
        with pytest.raises(ToolError, match="changed elsewhere since it was read; retry") as raised:
            call_tool(tool, **kwargs)
        assert "0123abcd" not in str(raised.value)
        assert len(attempts) == plugin_common.UPDATE_ATTEMPTS

    def test_a_helper_that_changes_nothing_does_not_write(self, drive, monkeypatch):
        drive[todos_plugin.TODOS_FILE] = json.dumps({"todos": [make_todo(0)], "lists": []})
        monkeypatch.setattr(todos_plugin, "write_todos", lambda *a, **k: pytest.fail("must not write"))
        assert todos_plugin.remove_todo(None, "root", "missing") is False
        assert todos_plugin.modify_todo(None, "root", "missing", {"title": "x"}) is None


class TestEmptyDocumentIsPerUser:
    """A user with no stored file gets a fresh empty document, never a shared one."""

    @pytest.fixture
    def per_user_drive(self, monkeypatch):
        """A fake Drive with one set of files per user (root folder id)."""
        drives: dict[str, dict] = {}

        class PerUserTransport(FakeDriveTransport):
            @property
            def files(self):
                return drives.setdefault(self.folder_id, {})

        for plugin in (todos_plugin, discussions_plugin):
            monkeypatch.setattr(plugin, "_ensure_plugin_folder", lambda t, folder_id: folder_id)
            monkeypatch.setattr(plugin, "GoogleDriveTransport", PerUserTransport)
        return drives

    def test_a_todo_one_user_adds_does_not_reach_another(self, per_user_drive):
        todos_plugin.add_list(None, "alice", "Alice's list")
        todos_plugin.add_todo(None, "alice", "Alice's todo")
        assert todos_plugin.read_todos(None, "bob") == {"todos": [], "lists": []}

    def test_a_discussion_one_user_adds_does_not_reach_another(self, per_user_drive):
        discussions_plugin.add_discussion(None, "alice", "Alice's topic")
        assert discussions_plugin.read_discussions(None, "bob")["discussions"] == []
