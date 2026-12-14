"""Tests for the Travel plugin: validation, server-side history, summary and calendar."""

import asyncio
import copy
import json
import threading
import time
import uuid
from datetime import date

import pytest

import travel_plugin as tp


class FakeTransport:
    """The plugin folder in Drive, as one in-memory file."""

    def __init__(self, state):
        self.state = state

    def download_file(self, filename):
        return self.state["files"].get(filename)

    def upload_file(self, filename, content):
        self.state["files"][filename] = content


@pytest.fixture
def store(monkeypatch):
    """Drive I/O replaced by an in-memory file; ``store["doc"]`` is the parsed document."""
    state = {"files": {}}
    monkeypatch.setattr(tp.plugin_common, "config_transport", lambda service, folder, plugin_id: FakeTransport(state))

    class View(dict):
        def __getitem__(self, key):
            if key == "doc":
                raw = state["files"].get(tp.TRAVEL_FILE)
                return json.loads(raw) if raw else tp._empty_doc()
            return super().__getitem__(key)

    return View()


def _trip(**overrides):
    trip = {"id": str(uuid.uuid4()), "name": "Fool's Ride", "start_date": "2027-04-22", "end_date": "2027-04-25"}
    trip.update(overrides)
    return trip


def _item(**overrides):
    item = {"id": str(uuid.uuid4()), "date": "2027-04-22", "event": "Arrive", "city": "Cleveland"}
    item.update(overrides)
    return item


class TestValidation:
    def test_clean_trip_fills_defaults_and_drops_unknown_fields(self):
        clean = tp.clean_trip(_trip(bogus="x"))
        assert clean["status"] == "planned"
        assert clean["room"] == "" and clean["items"] == []
        assert clean["on_family_calendar"] is True
        assert "bogus" not in clean

    @pytest.mark.parametrize(
        "overrides",
        [
            {"id": "not-a-uuid"},
            {"name": "  "},
            {"status": "maybe"},
            {"start_date": "2027-02-30"},
            {"start_date": "2027-04-25", "end_date": "2027-04-22"},
            {"notes": 5},
            {"items": "nope"},
        ],
    )
    def test_clean_trip_rejects(self, overrides):
        with pytest.raises(ValueError):
            tp.clean_trip(_trip(**overrides))

    @pytest.mark.parametrize(
        "overrides",
        [
            {"event": "Teleport"},
            {"type": "Rocket"},
            {"type": "Flight", "step": "Check In"},
            {"status": "Maybe"},
            {"currency": "euro"},
            {"time": "25:00"},
            {"cost": "12"},
            {"cost": True},
        ],
    )
    def test_clean_item_rejects(self, overrides):
        with pytest.raises(ValueError):
            tp.clean_item(_item(**overrides))

    @pytest.mark.parametrize(
        ("event", "reservation", "expected"),
        [
            ("Depart", "Flight: TBD", ("Flight", "Depart", "Idea")),
            ("Depart", "Train/flight: TBD", ("Flight", "Depart", "Idea")),
            ("Arrive", "Train 9312", ("Train", "Arrive", "Booked")),
            ("Check Out", "", ("Lodging", "Check Out", "Booked")),
            ("Rent Car", "Hertz", ("Car", "Pick Up", "Booked")),
            ("Activity", "", ("Activity", "", "Booked")),
        ],
    )
    def test_clean_item_migrates_the_old_event_column(self, event, reservation, expected):
        clean = tp.clean_item(_item(event=event, reservation=reservation))
        assert (clean["type"], clean["step"], clean["status"]) == expected
        assert "event" not in clean

    def test_clean_item_retires_to_book(self):
        assert tp.clean_item({"id": str(uuid.uuid4()), "status": "To book"})["status"] == "Idea"

    def test_clean_item_defaults_steps(self):
        clean = tp.clean_item({"id": str(uuid.uuid4()), "type": "Lodging", "who": ["Scott"]})
        assert (clean["step"], clean["status"], clean["currency"]) == ("Check In", "Idea", "USD")
        assert "who" not in clean  # unknown fields are dropped
        assert tp.clean_item({"id": str(uuid.uuid4()), "type": "Food", "step": "Depart"})["step"] == ""

    def test_clean_item_done_is_unset_true_or_false(self):
        assert tp.clean_item(_item())["done"] is None
        assert tp.clean_item(_item(done=True))["done"] is True
        assert tp.clean_item(_item(done=False))["done"] is False
        with pytest.raises(ValueError):
            tp.clean_item(_item(done="yes"))

    def test_clean_item_rounds_cost_and_keeps_the_map_place(self):
        clean = tp.clean_item(_item(cost=12.345, map=" ULB Solbosch ", time="09:30"))
        assert clean["cost"] == 12.35
        assert clean["map"] == "ULB Solbosch"

    def test_trip_map_must_be_a_link(self):
        assert tp.clean_trip(_trip(trip_map="https://maps.example.com/x"))["trip_map"] == "https://maps.example.com/x"
        with pytest.raises(ValueError):
            tp.clean_trip(_trip(trip_map="javascript:alert(1)"))

    def test_duplicate_item_ids_rejected(self):
        item = _item()
        with pytest.raises(ValueError):
            tp.clean_trip(_trip(items=[item, dict(item)]))

    def test_sync_payload_ignores_client_history(self):
        trips = tp.validate_sync_payload({"trips": [_trip()], "history": [{"forged": True}]})
        assert len(trips) == 1

    def test_sync_payload_rejects_duplicate_trip_ids(self):
        trip = _trip()
        with pytest.raises(ValueError):
            tp.validate_sync_payload({"trips": [trip, dict(trip)]})


class TestHistory:
    def test_create_update_delete_are_recorded_and_chained(self, store):
        trip = tp.clean_trip(_trip())
        tp.save_trips(None, "f", [trip], "web")
        changed = {**trip, "room": "707", "items": [tp.clean_item(_item())]}
        tp.save_trips(None, "f", [changed], "web")
        history = tp.save_trips(None, "f", [], "mcp")

        assert [e["action"] for e in history] == ["create", "update", "delete"]
        assert history[0]["snapshot"]["name"] == "Fool's Ride"
        paths = [c["path"] for c in history[1]["changes"]]
        assert ["room"] in paths
        assert any(p[0] == "items" and len(p) == 2 for p in paths)
        assert history[2]["snapshot"]["room"] == "707"  # a deleted trip is kept whole
        assert history[2]["source"] == "mcp"
        assert tp.verify_history(history) is None

    def test_no_change_writes_nothing(self, store):
        trip = tp.clean_trip(_trip())
        tp.save_trips(None, "f", [trip], "web")
        before = store["doc"]
        tp.save_trips(None, "f", [{**trip, "updated_at": "2030-01-01T00:00:00+00:00"}], "web")
        assert store["doc"] == before

    def test_client_cannot_remove_history(self, store):
        trip = tp.clean_trip(_trip())
        tp.save_trips(None, "f", [trip], "web")
        trips = tp.validate_sync_payload({"trips": [{**trip, "room": "1"}], "history": []})
        history = tp.save_trips(None, "f", trips, "web")
        assert len(history) == 2

    def test_tampering_breaks_the_chain(self, store):
        trip = tp.clean_trip(_trip())
        tp.save_trips(None, "f", [trip], "web")
        history = tp.save_trips(None, "f", [{**trip, "room": "707"}], "web")
        history[0]["trip_name"] = "Edited by hand"
        assert tp.verify_history(history) == 0
        assert tp.verify_history(history[1:]) == 0  # a dropped entry breaks the link too

    def test_item_field_change_is_one_precise_change(self):
        item = tp.clean_item(_item())
        old = tp.clean_trip(_trip(items=[item]))
        new = copy.deepcopy(old)
        new["items"][0]["city"] = "Akron"
        [(action, _trip_rec, changes)] = tp.diff_trips([old], [new])
        assert action == "update"
        assert changes == [{"path": ["items", item["id"], "city"], "before": "Cleveland", "after": "Akron"}]


class TestBoundedHistory:
    """History stops growing: the oldest entries fold into a checkpoint the chain
    continues from, and a sync carries only what the browser has not seen."""

    @pytest.fixture
    def small(self, monkeypatch):
        monkeypatch.setattr(tp, "_HISTORY_MAX", 10)
        monkeypatch.setattr(tp, "_HISTORY_KEEP", 6)

    def _edits(self, n, trip=None):
        trip = trip or tp.clean_trip(_trip())
        for k in range(n):
            tp.save_trips(None, "f", [{**trip, "room": str(k)}], "web")
        return trip

    def test_compaction_bounds_history_and_the_chain_still_verifies(self, store, small):
        self._edits(25)
        doc = store["doc"]
        assert len(doc["history"]) <= tp._HISTORY_MAX
        checkpoint = doc["checkpoint"]
        assert checkpoint["folded"] + len(doc["history"]) == 25
        assert doc["history"][0]["prev"] == checkpoint["hash"]
        assert tp.verify_history(doc["history"], checkpoint) is None
        assert tp.verify_history(doc["history"]) == 0  # without the checkpoint the link is dangling

    def test_tampering_after_compaction_still_shows(self, store, small):
        self._edits(25)
        doc = store["doc"]
        doc["history"][2]["trip_name"] = "Edited by hand"
        assert tp.verify_history(doc["history"], doc["checkpoint"]) == 2
        forged = {**doc["checkpoint"], "hash": "0" * 64}
        assert tp.verify_history(store["doc"]["history"], forged) == 0

    def test_a_broken_chain_stays_broken_once_folded(self, store, small):
        self._edits(5)
        doc = store["doc"]
        doc["history"][0]["trip_name"] = "Edited by hand"
        store_file = json.dumps(doc)
        tp.plugin_common.config_transport(None, "f", tp.PLUGIN_ID).upload_file(tp.TRAVEL_FILE, store_file)
        trip = tp.clean_trip(doc["trips"][0])
        self._edits(20, trip)
        doc = store["doc"]
        assert doc["checkpoint"]["broken"] is True
        assert tp.verify_history(doc["history"], doc["checkpoint"]) == 0

    def test_an_old_file_reads_and_migrates_on_first_write(self, store, small):
        trip = tp.clean_trip(_trip())
        history = []
        for k in range(30):
            tp._append_history(history, [("update", trip, [{"path": ["room"], "before": k, "after": k + 1}])], "web")
        legacy = json.dumps({"trips": [trip], "history": history})  # no checkpoint key
        tp.plugin_common.config_transport(None, "f", tp.PLUGIN_ID).upload_file(tp.TRAVEL_FILE, legacy)

        doc = tp.read_travel(None, "f")
        assert doc["checkpoint"] is None and len(doc["history"]) == 30
        assert tp.verify_history(doc["history"], doc["checkpoint"]) is None

        tp.save_trips(None, "f", [{**trip, "room": "new"}], "web")
        migrated = store["doc"]
        assert len(migrated["history"]) == tp._HISTORY_KEEP
        assert migrated["checkpoint"]["folded"] == 31 - tp._HISTORY_KEEP
        assert migrated["checkpoint"]["id"] == history[31 - tp._HISTORY_KEEP - 1]["id"]
        assert tp.verify_history(migrated["history"], migrated["checkpoint"]) is None
        assert migrated["history"][-1]["changes"][0]["after"] == "new"

    def test_a_save_answers_only_what_the_browser_has_not_seen(self, store):
        trip = tp.add_trip(None, "f", {"name": "London"})
        for k in range(5):
            tp.modify_trip(None, "f", trip["id"], {"room": str(k)})
        history = tp.read_travel(None, "f")["history"]
        base = history[-1]["id"]
        sent = tp.read_travel(None, "f")["trips"]
        synced = tp.sync_from_web(None, "f", [{**sent[0], "parking": "3B"}], base, "tab")
        assert synced["reset"] is False
        assert [e["id"] for e in synced["history"]] != [e["id"] for e in history]
        assert len(synced["history"]) == 1 and synced["history"][0]["prev"] == history[-1]["hash"]

    def test_an_unknown_base_gets_the_newest_page(self, store, monkeypatch):
        monkeypatch.setattr(tp, "_HISTORY_PAGE", 3)
        trip = self._edits(8)
        synced = tp.sync_from_web(None, "f", [{**trip, "room": "x"}], "folded-long-ago", "tab")
        held = store["doc"]["history"]
        assert synced["reset"] is True
        assert synced["history"] == held[-3:]

    def test_a_folded_base_never_drops_or_reverts_another_writers_change(self, store, small):
        trip = tp.add_trip(None, "f", {"name": "London", "hotel": ""})
        phone = tp.read_travel(None, "f")
        base = phone["history"][-1]["id"]
        japan = tp.add_trip(None, "f", {"name": "Japan"})
        tp.modify_trip(None, "f", trip["id"], {"hotel": "Hotel Fictiva"})
        for k in range(tp._HISTORY_MAX):
            tp.modify_trip(None, "f", japan["id"], {"notes": str(k)})
        doc = store["doc"]
        assert base not in [e["id"] for e in doc["history"]] and doc["checkpoint"]["id"] != base

        synced = tp.sync_from_web(None, "f", phone["trips"], base, "phone")
        by_name = {t["name"]: t for t in synced["trips"]}
        assert "Japan" in by_name, "a trip created after the browser's base is not dropped"
        assert by_name["London"]["hotel"] == "Hotel Fictiva", "an edit after the base is not reverted"
        assert synced["reset"] is True

    def test_a_base_at_the_checkpoint_saw_everything_folded(self, store, small):
        trip = self._edits(tp._HISTORY_MAX + 1)
        doc = store["doc"]
        base = doc["checkpoint"]["id"]
        stale = [{**trip, "room": "from the checkpoint", "flight": "ZZ 101"}]
        tp.sync_from_web(None, "f", stale, base, "tab")
        stored = store["doc"]["trips"][0]
        assert stored["room"] == str(tp._HISTORY_MAX), "a kept change after the checkpoint is not undone"
        assert stored["flight"] == "ZZ 101", "the browser's other edits land: it saw everything folded"

    def test_an_undo_that_folds_still_returns_its_entries(self, store, small):
        trip = tp.add_trip(None, "f", {"name": "London"})
        for k in range(tp._HISTORY_MAX - 1):
            tp.modify_trip(None, "f", trip["id"], {"room": str(k)})
        last = store["doc"]["history"][-1]
        assert len(store["doc"]["history"]) == tp._HISTORY_MAX
        entries = tp.undo_change(None, "f", last["id"])
        assert [e["reverts"] for e in entries] == [last["id"]]
        assert entries[0]["id"] == store["doc"]["history"][-1]["id"]

    @pytest.mark.parametrize("checkpoint", [{"folded": 3}, {"hash": None}, {"hash": 7, "folded": "x"}])
    def test_a_malformed_checkpoint_reads_broken_and_never_raises(self, store, small, checkpoint):
        trip = self._edits(3)
        doc = store["doc"]
        doc["checkpoint"] = checkpoint
        tp.plugin_common.config_transport(None, "f", tp.PLUGIN_ID).upload_file(tp.TRAVEL_FILE, json.dumps(doc))
        assert tp.verify_history(doc["history"], checkpoint) == 0
        self._edits(tp._HISTORY_MAX, trip)  # past the cap: the fold must not raise
        folded = store["doc"]["checkpoint"]
        assert folded["broken"] is True and isinstance(folded["folded"], int)

    def test_older_pages_walk_back_to_the_start(self, store):
        trip = tp.clean_trip(_trip())
        other = tp.clean_trip(_trip(name="Other"))
        for k in range(7):
            tp.save_trips(None, "f", [{**trip, "room": str(k)}, {**other, "room": str(k)}], "web")
        history = tp.read_travel(None, "f")["history"]
        page, more = tp.history_page(history, history[-1]["id"], trip["id"], limit=3)
        assert more is True and all(e["trip_id"] == trip["id"] for e in page)
        seen = list(page)
        while more:
            page, more = tp.history_page(history, seen[-1]["id"], trip["id"], limit=3)
            seen += page
        assert [e["id"] for e in seen] == [e["id"] for e in reversed(history) if e["trip_id"] == trip["id"]]
        assert tp.history_page(history, "gone", trip["id"]) == ([], False)


class TestQueries:
    def test_upcoming_summary(self):
        today = date(2027, 4, 1)
        trips = [
            tp.clean_trip(_trip(name="Past", start_date="2027-01-01", end_date="2027-01-03")),
            tp.clean_trip(
                _trip(
                    room="707",
                    parking="3B North",
                    airport="CLE",
                    items=[
                        _item(cost=100),
                        _item(cost=20.5),
                        _item(cost=580, currency="EUR"),
                        _item(cost=999, status="Cancelled"),
                    ],
                )
            ),
            tp.clean_trip(_trip(name="Cancelled", status="cancelled")),
            tp.clean_trip(_trip(name="Someday", start_date=None, end_date=None)),
        ]
        summary = tp.upcoming_summary(trips, today)
        assert [s["name"] for s in summary] == ["Fool's Ride", "Someday"]
        assert summary[0]["days_until"] == 21
        assert summary[0]["room"] == "707" and summary[0]["parking"] == "3B North"
        assert summary[0]["total_cost"] == {"USD": 120.5, "EUR": 580}

    def test_query_trips_text_search_reaches_itinerary(self, store):
        tp.save_trips(None, "f", [tp.clean_trip(_trip(items=[_item(city="Reykjavik")])), tp.clean_trip(_trip())], "web")
        assert len(tp.query_trips(None, "f", q="reykjavik")) == 1

    def test_history_for_one_trip_newest_first(self, store):
        a, b = tp.clean_trip(_trip()), tp.clean_trip(_trip(name="Other"))
        tp.save_trips(None, "f", [a, b], "web")
        history = tp.save_trips(None, "f", [{**a, "room": "9"}, b], "web")
        entries = tp.history_for(history, a["id"])
        assert [e["action"] for e in entries] == ["update", "create"]


class TestMutations:
    def test_add_modify_remove_trip_and_items(self, store):
        trip = tp.add_trip(None, "f", {"name": "Boston", "start_date": "2027-05-01"})
        item = tp.add_item(None, "f", trip["id"], {"date": "2027-05-01", "event": "Depart", "time": "07:15"})
        assert tp.modify_item(None, "f", trip["id"], item["id"], {"city": "CLE", "cost": None})["city"] == "CLE"
        assert tp.modify_trip(None, "f", trip["id"], {"room": "707", "name": None})["name"] == "Boston"
        assert tp.remove_item(None, "f", trip["id"], item["id"]) is True
        assert tp.remove_trip(None, "f", trip["id"]) is True
        actions = [e["action"] for e in store["doc"]["history"]]
        assert actions == ["create", "update", "update", "update", "update", "delete"]
        assert all(e["source"] == "mcp" for e in store["doc"]["history"])

    def test_done_is_set_by_modify_and_logged(self, store):
        trip = tp.add_trip(None, "f", {"name": "Boston"})
        item = tp.add_item(None, "f", trip["id"], {"date": "2027-05-01"})
        assert item["done"] is None
        assert tp.modify_item(None, "f", trip["id"], item["id"], {"done": True})["done"] is True
        assert tp.modify_item(None, "f", trip["id"], item["id"], {"city": "CLE", "done": None})["done"] is True
        change = store["doc"]["history"][-2]["changes"]
        assert change == [{"path": ["items", item["id"], "done"], "before": None, "after": True}]

    def test_missing_ids_write_nothing(self, store):
        missing = str(uuid.uuid4())
        assert tp.modify_trip(None, "f", missing, {"room": "1"}) is None
        assert tp.add_item(None, "f", missing, {"date": "2027-05-01"}) is None
        assert tp.remove_trip(None, "f", missing) is False
        assert store["doc"]["history"] == []

    def test_invalid_update_raises_and_writes_nothing(self, store):
        trip = tp.add_trip(None, "f", {"name": "Boston"})
        with pytest.raises(ValueError):
            tp.modify_trip(None, "f", trip["id"], {"status": "teleported"})
        assert len(store["doc"]["history"]) == 1


class TestCalendar:
    def test_trip_and_flight_events(self):
        trip = tp.clean_trip(
            _trip(
                destination="Cleveland, OH",
                room="707",
                parking="3B North",
                items=[_item(time="14:05"), _item(event="Activity"), _item(event="Depart", date="2027-04-25")],
            )
        )
        ics = tp.build_ics([trip])
        assert ics.startswith("BEGIN:VCALENDAR\r\n") and ics.endswith("END:VCALENDAR\r\n")
        assert "DTSTART;VALUE=DATE:20270422" in ics
        assert "DTEND;VALUE=DATE:20270426" in ics  # exclusive end, the day after
        assert "SUMMARY:Fool's Ride (Cleveland\\, OH)" in ics
        assert "Room: 707\\nParking: 3B North" in ics
        assert "DTSTART:20270422T140500" in ics
        assert ics.count("BEGIN:VEVENT") == 3  # the trip, Arrive and Depart, not Activity

    def test_excluded_trips(self):
        trips = [
            tp.clean_trip(_trip(status="cancelled")),
            tp.clean_trip(_trip(on_family_calendar=False)),
            tp.clean_trip(_trip(start_date=None, end_date=None)),
        ]
        assert "BEGIN:VEVENT" not in tp.build_ics(trips)

    def test_long_lines_fold_at_75_octets(self):
        ics = tp.build_ics([tp.clean_trip(_trip(name="Ü" * 100))])
        assert all(len(line.encode()) <= 75 for line in ics.split("\r\n"))


class TestMcpTools:
    @pytest.fixture
    def tools(self, store):
        from fastmcp import FastMCP

        mcp = FastMCP("test")
        tp.register_mcp_tools(mcp, lambda: {"service": None, "folder_id": "f", "email": "x@example.com"})

        def call(tool, **kwargs):
            result = asyncio.run(mcp.call_tool(tool, kwargs))
            return result.structured_content.get("result", result.structured_content)

        return call

    def test_round_trip(self, tools):
        trip = tools("create_trip", name="Fool's Ride", start_date="2027-04-22", end_date="2027-04-25", room="707")
        tools(
            "add_itinerary_item",
            trip_id=trip["id"],
            date="2027-04-22",
            type="Flight",
            step="Arrive",
            city="Cleveland",
        )
        tools("update_trip", trip_id=trip["id"], parking="3B North")
        [row] = tools("list_itinerary", trip_id=trip["id"], date="2027-04-22")
        assert (row["city"], row["type"], row["step"]) == ("Cleveland", "Flight", "Arrive")
        [summary] = tools("travel_summary")
        assert summary["room"] == "707" and summary["parking"] == "3B North"
        history = tools("travel_history", trip_id=trip["id"])
        assert history["chain_intact"] is True
        assert [e["action"] for e in history["entries"]] == ["update", "update", "create"]
        [undone] = tools("undo_travel_change", entry_id=history["entries"][0]["id"])
        assert undone["reverts"] == history["entries"][0]["id"]

    def test_errors_are_tool_errors(self, tools):
        from fastmcp.exceptions import ToolError

        with pytest.raises(ToolError):
            tools("create_trip", name="x", status="maybe")
        with pytest.raises(ToolError):
            tools("delete_trip", trip_id=str(uuid.uuid4()))


def test_unreadable_file_reads_empty_and_bad_trips_are_dropped(store, monkeypatch):
    good = tp.clean_trip(_trip())
    state = {"files": {tp.TRAVEL_FILE: json.dumps({"trips": [good, {"id": "x"}], "history": "junk"})}}
    monkeypatch.setattr(tp.plugin_common, "config_transport", lambda *a: FakeTransport(state))
    assert tp.read_travel(None, "f") == {"trips": [good], "history": [], "checkpoint": None}
    state["files"][tp.TRAVEL_FILE] = "{not json"
    assert tp.read_travel(None, "f") == tp._empty_doc()


class TestOrderAndUndo:
    def _brussels_day(self):
        """01/27 in the FOSDEM sheet: check out, depart, arrive, check in."""
        rows = [
            _item(date="2027-01-27", event=e, city=c)
            for e, c in (
                ("Check Out", "Geneva"),
                ("Depart", "Geneva"),
                ("Arrive", "Brussels"),
                ("Check In", "Brussels"),
            )
        ]
        return [tp.clean_item(r) for r in rows]

    def test_a_new_row_goes_after_its_day_and_before_later_days(self):
        items = self._brussels_day() + [tp.clean_item(_item(date="2027-01-28", event="Activity"))]
        row = tp.clean_item(_item(date="2027-01-27", event="Activity"))
        tp.insert_in_date_order(items, row)
        assert items.index(row) == 4

    def test_move_and_its_undo(self, store):
        trip = tp.clean_trip(_trip(items=self._brussels_day()))
        tp.save_trips(None, "f", [trip], "web")
        check_in = trip["items"][3]["id"]
        tp.move_item(None, "f", trip["id"], check_in, trip["items"][0]["id"])
        moved = tp.get_trip(None, "f", trip["id"])
        assert moved["items"][0]["id"] == check_in
        entry = store["doc"]["history"][-1]
        assert entry["changes"][0]["path"] == ["item_order"]
        tp.undo_change(None, "f", entry["id"])
        assert [i["id"] for i in tp.get_trip(None, "f", trip["id"])["items"]] == [i["id"] for i in trip["items"]]

    def test_undo_each_kind_of_change(self, store):
        trip = tp.add_trip(None, "f", {"name": "FOSDEM", "start_date": "2027-01-24"})
        row = tp.add_item(None, "f", trip["id"], {"date": "2027-01-25", "event": "Arrive", "map": "GVA"})
        tp.modify_item(None, "f", trip["id"], row["id"], {"reservation": "Flight: LX 23"})
        tp.modify_trip(None, "f", trip["id"], {"room": "707"})
        history = store["doc"]["history"]
        room, reservation, added = history[-1], history[-2], history[-3]

        tp.undo_change(None, "f", room["id"])
        assert tp.get_trip(None, "f", trip["id"])["room"] == ""
        tp.undo_change(None, "f", reservation["id"])
        assert tp.get_trip(None, "f", trip["id"])["items"][0]["reservation"] == ""
        tp.undo_change(None, "f", added["id"])
        assert tp.get_trip(None, "f", trip["id"])["items"] == []

        latest = store["doc"]["history"][-1]
        assert latest["reverts"] == added["id"]
        tp.undo_change(None, "f", latest["id"])  # an undo can be undone
        assert tp.get_trip(None, "f", trip["id"])["items"][0]["map"] == "GVA"
        assert tp.verify_history(store["doc"]["history"]) is None

    def test_undo_delete_and_create(self, store):
        trip = tp.add_trip(None, "f", {"name": "FOSDEM"})
        tp.remove_trip(None, "f", trip["id"])
        tp.undo_change(None, "f", store["doc"]["history"][-1]["id"])
        assert tp.get_trip(None, "f", trip["id"])["name"] == "FOSDEM"
        tp.undo_change(None, "f", store["doc"]["history"][0]["id"])
        assert tp.get_trip(None, "f", trip["id"]) is None

    def test_undo_refuses_when_changed_again(self, store):
        trip = tp.add_trip(None, "f", {"name": "FOSDEM"})
        tp.modify_trip(None, "f", trip["id"], {"room": "707"})
        first = store["doc"]["history"][-1]
        tp.modify_trip(None, "f", trip["id"], {"room": "708"})
        with pytest.raises(ValueError, match="changed again since"):
            tp.undo_change(None, "f", first["id"])
        assert tp.get_trip(None, "f", trip["id"])["room"] == "708"
        assert tp.undo_change(None, "f", str(uuid.uuid4())) is None

    def test_history_search(self, store):
        trip = tp.add_trip(None, "f", {"name": "FOSDEM"})
        tp.add_item(None, "f", trip["id"], {"date": "2027-01-26", "event": "Activity", "map": "CERN"})
        tp.modify_trip(None, "f", trip["id"], {"room": "707"})
        hits = tp.history_for(store["doc"]["history"], trip["id"], q="cern")
        assert len(hits) == 1 and hits[0]["changes"][0]["after"]["map"] == "CERN"


def test_sample_file_is_off_unless_set(tmp_path, monkeypatch):
    monkeypatch.delenv(tp.SAMPLE_ENV, raising=False)
    assert tp.read_sample() is None
    sample = tmp_path / "sample.json"
    sample.write_text(json.dumps({"trips": [_trip()]}))
    monkeypatch.setenv(tp.SAMPLE_ENV, str(sample))
    assert tp.read_sample()[0]["name"] == "Fool's Ride"
    sample.write_text("{not json")
    with pytest.raises(ValueError):
        tp.read_sample()


class TestRates:
    ECB = (
        "<gesmes:Envelope><Cube><Cube time='2026-12-03'>"
        "<Cube currency='USD' rate='1.0805'/><Cube currency='CHF' rate='0.9412'/>"
        "</Cube></Cube></gesmes:Envelope>"
    )

    def test_parse_ecb_rates(self):
        assert tp.parse_ecb_rates(self.ECB) == {
            "date": "2026-12-03",
            "rates": {"EUR": 1.0, "USD": 1.0805, "CHF": 0.9412},
        }
        with pytest.raises(ValueError):
            tp.parse_ecb_rates("<html>maintenance</html>")

    def test_a_dev_server_never_calls_the_ecb(self, monkeypatch):
        monkeypatch.delenv(tp.RATES_ENV, raising=False)
        monkeypatch.setenv("FLASK_ENV", "development")

        def get(url, timeout, stream):
            raise AssertionError("a dev server reached the ECB")

        with pytest.raises(ValueError):
            tp.ecb_rates(get)

    def test_ecb_rates_are_cached(self, monkeypatch):
        monkeypatch.delenv("FLASK_ENV", raising=False)
        monkeypatch.delenv(tp.RATES_ENV, raising=False)
        monkeypatch.setattr(tp, "_rates_cache", {})
        calls = []

        ecb = self.ECB

        class Resp:
            class raw:
                @staticmethod
                def read(limit, decode_content):
                    return ecb.encode()[:limit]

            def raise_for_status(self):
                pass

            def __enter__(self):
                return self

            def __exit__(self, *exc):
                return False

        def get(url, timeout, stream):
            calls.append(url)
            return Resp()

        assert tp.ecb_rates(get)["rates"]["USD"] == 1.0805
        tp.ecb_rates(get)
        assert len(calls) == 1

    def test_dev_rates_file_is_labelled_sample(self, monkeypatch, tmp_path):
        path = tmp_path / "rates.json"
        path.write_text(json.dumps({"date": "2026-12-03", "rates": {"EUR": 1, "USD": 1.05}}))
        monkeypatch.setenv(tp.RATES_ENV, str(path))
        assert tp.ecb_rates(get=None) == {"date": "2026-12-03", "rates": {"EUR": 1, "USD": 1.05}, "source": "sample"}

    def test_trip_rates_are_validated_and_not_history(self):
        trip = _trip(
            rates={"date": "2026-12-03", "fetched_at": "2026-12-03T10:00:00Z", "rates": {"EUR": 1, "USD": 1.08}}
        )
        clean = tp.clean_trip(trip)
        assert clean["rates"]["rates"] == {"EUR": 1.0, "USD": 1.08}
        later = {**clean, "rates": {**clean["rates"], "rates": {"EUR": 1.0, "USD": 1.09}}}
        assert tp.diff_trips([clean], [later]) == []
        with pytest.raises(ValueError):
            tp.clean_trip(_trip(rates={"rates": {"usd": 1}}))
        with pytest.raises(ValueError):
            tp.clean_trip(_trip(rates={"rates": {"USD": -1}}))


class TestShare:
    """A trip's read-only share link: sealed, one trip, off once its share id is cleared."""

    @pytest.fixture(autouse=True)
    def key(self, monkeypatch):
        from cryptography.fernet import Fernet

        monkeypatch.setenv("MCP_TOKEN_SEAL_KEY", Fernet.generate_key().decode())

    @pytest.fixture
    def shared(self, monkeypatch):
        """One shared trip in a fake Drive; returns (trip, share_id)."""
        import mcp_tokens

        share_id = str(uuid.uuid4())
        trip = tp.clean_trip(_trip(share_id=share_id, hotel_confirmation="EXP-1", items=[_item(cost=100)]))
        other = tp.clean_trip(_trip(name="Other"))
        monkeypatch.setattr(mcp_tokens, "drive_service", lambda refresh_token: f"drive:{refresh_token}")
        monkeypatch.setattr(tp, "read_travel", lambda service, folder: {"trips": [trip, other], "history": []})
        return trip, share_id, other

    def test_share_id_is_a_uuid_or_empty(self):
        assert tp.clean_trip(_trip())["share_id"] == ""
        with pytest.raises(ValueError):
            tp.clean_trip(_trip(share_id="guessable"))

    def test_shared_trip_needs_the_matching_share_id(self):
        sid = str(uuid.uuid4())
        trip = tp.clean_trip(_trip(share_id=sid))
        assert tp.shared_trip([trip], trip["id"], sid) is trip
        assert tp.shared_trip([trip], trip["id"], str(uuid.uuid4())) is None
        unshared = tp.clean_trip(_trip())
        assert tp.shared_trip([unshared], unshared["id"], "") is None

    def test_link_round_trip(self, authenticated_session, client, shared):
        trip, share_id, _ = shared
        res = authenticated_session.post("/api/travel/share", json={"trip_id": trip["id"], "share_id": share_id})
        path = res.get_json()["path"]
        assert res.status_code == 200 and path.startswith("/travel/shared#aqs_v1.")
        page, token = path.split("#")
        assert "fake-refresh-token" not in token  # sealed, not encoded
        assert client.get(page).status_code == 200
        got = client.post("/api/travel/shared", json={"token": token})
        assert got.status_code == 200 and got.get_json()["trip"]["name"] == trip["name"]
        shown = got.get_json()["trip"]
        assert not {"share_id", "hotel_confirmation", "flight", "rental_car", "rates"} & set(shown)
        assert shown["items"] and all("cost" not in item for item in shown["items"])

    def test_link_dies_with_the_share_id(self, authenticated_session, client, shared, monkeypatch):
        trip, share_id, _ = shared
        token = (
            authenticated_session.post("/api/travel/share", json={"trip_id": trip["id"], "share_id": share_id})
            .get_json()["path"]
            .split("#")[1]
        )
        stopped = {**trip, "share_id": ""}
        monkeypatch.setattr(tp, "read_travel", lambda service, folder: {"trips": [stopped], "history": []})
        assert client.post("/api/travel/shared", json={"token": token}).status_code == 404

    def test_a_link_reaches_only_its_trip(self, authenticated_session, client, shared):
        _, share_id, other = shared
        token = (
            authenticated_session.post("/api/travel/share", json={"trip_id": other["id"], "share_id": share_id})
            .get_json()["path"]
            .split("#")[1]
        )
        assert client.post("/api/travel/shared", json={"token": token}).status_code == 404

    def test_tampered_or_mcp_tokens_are_refused(self, client):
        import mcp_tokens

        assert client.post("/api/travel/shared", json={"token": "aqs_v1.junk"}).status_code == 404
        assert client.post("/api/travel/shared", json={}).status_code == 404
        mcp = mcp_tokens.seal("x@example.com", "rt", "folder")
        assert client.post("/api/travel/shared", json={"token": mcp}).status_code == 404

    def test_sharing_needs_drive_storage(self, client, monkeypatch):
        monkeypatch.delenv(tp.SAMPLE_ENV, raising=False)
        res = client.post("/api/travel/share", json={"trip_id": str(uuid.uuid4()), "share_id": str(uuid.uuid4())})
        assert res.status_code == 400

    def test_drive_failure_is_a_502(self, authenticated_session, client, shared, monkeypatch):
        trip, share_id, _ = shared
        token = (
            authenticated_session.post("/api/travel/share", json={"trip_id": trip["id"], "share_id": share_id})
            .get_json()["path"]
            .split("#")[1]
        )

        def refused(refresh_token):
            raise RuntimeError("invalid_grant")

        import mcp_tokens

        monkeypatch.setattr(mcp_tokens, "drive_service", refused)
        assert client.post("/api/travel/shared", json={"token": token}).status_code == 502


def test_update_trip_sets_the_trip_map(store):
    trip = tp.add_trip(None, "f", {"name": "FOSDEM"})
    tp.modify_trip(None, "f", trip["id"], {"trip_map": "https://maps.example.com/fosdem"})
    assert tp.get_trip(None, "f", trip["id"])["trip_map"] == "https://maps.example.com/fosdem"


class TestTravelRoutes:
    """The travel endpoints: login, Drive folder, validation and Drive errors."""

    @pytest.fixture
    def drive(self, monkeypatch, store):
        import app as app_module

        monkeypatch.setattr(app_module, "_plugin_drive_context", lambda: ("svc", "folder"))
        return store

    def test_sync_needs_a_login(self, client):
        assert client.get("/api/travel/sync").status_code == 401
        assert client.post("/api/travel/sync", json={"trips": []}).status_code == 401

    def test_sync_round_trip(self, authenticated_session, drive):
        trip = tp.clean_trip(_trip())
        res = authenticated_session.post("/api/travel/sync", json={"trips": [trip]})
        assert res.status_code == 200 and res.get_json()["history"][0]["action"] == "create"
        got = authenticated_session.get("/api/travel/sync").get_json()
        assert [t["name"] for t in got["trips"]] == [trip["name"]]

    def test_save_response_is_not_the_whole_history(self, authenticated_session, drive):
        trip = tp.clean_trip(_trip())
        for k in range(4):
            authenticated_session.post("/api/travel/sync", json={"trips": [{**trip, "room": str(k)}]})
        held = drive["doc"]["history"]
        sent = {"trips": [{**trip, "room": "9"}], "base": held[-1]["id"], "writer": "t", "incremental": True}
        res = authenticated_session.post("/api/travel/sync", json=sent).get_json()
        assert res["reset"] is False and len(res["history"]) == 1
        assert res["history"][0]["prev"] == held[-1]["hash"]
        got = authenticated_session.get(f"/api/travel/sync?incremental=1&base={res['history'][0]['id']}").get_json()
        assert got["history"] == [] and got["reset"] is False

    def test_a_page_from_before_incremental_reads_still_gets_every_kept_entry(self, authenticated_session, drive):
        trip = tp.clean_trip(_trip())
        for k in range(3):
            authenticated_session.post("/api/travel/sync", json={"trips": [{**trip, "room": str(k)}]})
        held = drive["doc"]["history"]
        old_tab = {"trips": [{**trip, "room": "old tab"}], "base": held[-1]["id"], "writer": "t"}
        res = authenticated_session.post("/api/travel/sync", json=old_tab).get_json()
        assert [e["id"] for e in res["history"]] == [e["id"] for e in drive["doc"]["history"]]
        assert "reset" not in res
        got = authenticated_session.get(f"/api/travel/sync?base={held[-1]['id']}").get_json()
        assert len(got["history"]) == len(drive["doc"]["history"])

    def test_older_history_route(self, authenticated_session, drive):
        trip = tp.clean_trip(_trip())
        for k in range(4):
            authenticated_session.post("/api/travel/sync", json={"trips": [{**trip, "room": str(k)}]})
        held = drive["doc"]["history"]
        res = authenticated_session.get(f"/api/travel/history?before={held[-1]['id']}&trip_id={trip['id']}&limit=2")
        body = res.get_json()
        assert body["more"] is True and [e["id"] for e in body["entries"]] == [held[2]["id"], held[1]["id"]]
        assert authenticated_session.get("/api/travel/history").status_code == 400
        assert authenticated_session.get("/api/travel/history?before=x&limit=z").status_code == 400

    def test_sync_without_a_folder(self, authenticated_session, monkeypatch):
        import app as app_module

        monkeypatch.setattr(app_module, "_plugin_drive_context", lambda: (None, None))
        assert authenticated_session.get("/api/travel/sync").get_json() == {"trips": [], "history": [], "reset": True}
        assert authenticated_session.post("/api/travel/sync", json={"trips": []}).status_code == 400

    def test_sync_refuses_a_bad_trip(self, authenticated_session, drive):
        res = authenticated_session.post("/api/travel/sync", json={"trips": [{"id": "x", "name": "Bad"}]})
        assert res.status_code == 400

    def test_drive_error_on_save_is_a_500(self, authenticated_session, drive, monkeypatch):
        from googleapiclient.errors import HttpError

        def fail(*args, **kwargs):
            raise HttpError(type("Resp", (), {"status": 503, "reason": "down"})(), b"down")

        monkeypatch.setattr(tp, "save_trips", fail)
        assert authenticated_session.post("/api/travel/sync", json={"trips": []}).status_code == 500

    def test_sample_is_404_unless_configured(self, client, monkeypatch, tmp_path):
        monkeypatch.delenv(tp.SAMPLE_ENV, raising=False)
        assert client.get("/api/travel/sample").status_code == 404
        sample = tmp_path / "trips.json"
        sample.write_text(json.dumps({"trips": [tp.clean_trip(_trip())]}))
        monkeypatch.setenv(tp.SAMPLE_ENV, str(sample))
        assert client.get("/api/travel/sample").get_json()["trips"][0]["name"] == "Fool's Ride"
        sample.write_text("not json")
        assert client.get("/api/travel/sample").status_code == 500

    def test_rates_are_null_when_the_ecb_is_unreachable(self, client, monkeypatch):
        import requests

        def down():
            raise requests.ConnectionError("no route")

        monkeypatch.setattr(tp, "ecb_rates", down)
        res = client.get("/api/travel/rates")
        assert res.status_code == 200 and res.get_json() == {"date": None, "rates": None}

    def test_calendar_needs_no_login(self, client):
        res = client.post("/api/travel/calendar.ics", json={"trips": [tp.clean_trip(_trip())]})
        assert res.status_code == 200 and res.mimetype == "text/calendar"
        assert b"BEGIN:VCALENDAR" in res.data
        assert client.post("/api/travel/calendar.ics", json={"trips": [{"id": "x"}]}).status_code == 400


def test_undoing_a_row_removal_puts_it_back_in_place():
    rows = [_item(time=t) for t in ("08:00", "09:00", "10:00")]
    old = tp.clean_trip(_trip(items=rows))
    new = {**old, "items": [old["items"][0], old["items"][2]]}
    [(_, _, changes)] = tp.diff_trips([old], [new])
    entry = {"action": "update", "trip_id": old["id"], "changes": changes}
    [restored] = tp.revert_entry([new], entry)
    assert [i["time"] for i in restored["items"]] == ["08:00", "09:00", "10:00"]


def test_ics_text_turns_carriage_returns_into_escaped_newlines():
    trip = tp.clean_trip(_trip(name="Trip\rBEGIN:VEVENT\r\nSUMMARY:injected"))
    ics = tp.build_ics([trip])
    assert "\rBEGIN" not in ics and "\nSUMMARY:injected" not in ics
    assert "Trip\\nBEGIN:VEVENT\\nSUMMARY:injected" in ics


def test_an_oversized_rates_file_is_refused(monkeypatch):
    monkeypatch.delenv("FLASK_ENV", raising=False)
    monkeypatch.delenv(tp.RATES_ENV, raising=False)
    monkeypatch.setattr(tp, "_rates_cache", {})

    class Resp:
        class raw:
            @staticmethod
            def read(limit, decode_content):
                return b"x" * limit

        def raise_for_status(self):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    with pytest.raises(ValueError):
        tp.ecb_rates(lambda url, timeout, stream: Resp())


def test_undo_refuses_to_drop_later_edits():
    old = tp.clean_trip(_trip())
    row = tp.clean_item(_item())
    added = {**old, "items": [row]}
    [(_, _, changes)] = tp.diff_trips([old], [added])
    edited = {**added, "items": [{**row, "city": "Paris"}]}
    with pytest.raises(ValueError):
        tp.revert_entry([edited], {"action": "update", "trip_id": old["id"], "changes": changes})
    renamed = {**old, "name": "Renamed"}
    with pytest.raises(ValueError):
        tp.revert_entry([renamed], {"action": "create", "trip_id": old["id"], "snapshot": old})
    assert tp.revert_entry([old], {"action": "create", "trip_id": old["id"], "snapshot": old}) == []


def test_family_calendar_flag_must_be_a_boolean():
    assert tp.clean_trip(_trip())["on_family_calendar"] is True
    assert tp.clean_trip(_trip(on_family_calendar=False))["on_family_calendar"] is False
    for bad in ("false", 0, 1):
        with pytest.raises(ValueError):
            tp.clean_trip(_trip(on_family_calendar=bad))


class TestRebase:
    """A browser's stale full list never undoes a change it has not seen (#295)."""

    @pytest.fixture(autouse=True)
    def locks(self, monkeypatch, tmp_path):
        monkeypatch.setattr(tp, "_LOCK_DIR", tmp_path / "locks")

    def _browser_view(self):
        """The stored trips and the newest history id, as a browser pulls them."""
        doc = tp.read_travel(None, "f")
        return copy.deepcopy(doc["trips"]), doc["history"][-1]["id"]

    def test_an_mcp_row_survives_a_stale_browser_sync(self, store):
        trip = tp.add_trip(None, "f", {"name": "London"})
        trips, base = self._browser_view()
        tp.add_item(None, "f", trip["id"], {"date": "2026-12-08", "type": "Activity", "description": "LSE"})
        trips[0]["room"] = "707"  # the browser's edit, made on its stale copy
        synced = tp.sync_from_web(None, "f", trips, base, "tab-1")
        [merged] = synced["trips"]
        assert merged["room"] == "707"
        assert [i["description"] for i in merged["items"]] == ["LSE"]
        assert tp.read_travel(None, "f")["trips"][0] == merged

    def test_an_unseen_field_change_wins_over_the_stale_value(self, store):
        trip = tp.add_trip(None, "f", {"name": "London"})
        trips, base = self._browser_view()
        tp.modify_trip(None, "f", trip["id"], {"name": "London client visit"})
        trips[0]["parking"] = "3B"
        [merged] = tp.sync_from_web(None, "f", trips, base, "tab-1")["trips"]
        assert (merged["name"], merged["parking"]) == ("London client visit", "3B")

    def test_a_tab_does_not_trip_over_its_own_writes(self, store):
        tp.add_trip(None, "f", {"name": "London"})
        trips, base = self._browser_view()
        trips[0]["room"] = "707"
        tp.sync_from_web(None, "f", trips, base, "tab-1")
        trips[0]["room"] = "708"  # edited again before this tab pulled its own write back
        [merged] = tp.sync_from_web(None, "f", trips, base, "tab-1")["trips"]
        assert merged["room"] == "708"

    def test_trips_created_or_deleted_since_stay_that_way(self, store):
        gone = tp.add_trip(None, "f", {"name": "Old"})
        trips, base = self._browser_view()
        tp.remove_trip(None, "f", gone["id"])
        added = tp.add_trip(None, "f", {"name": "New"})
        synced = tp.sync_from_web(None, "f", trips, base, "tab-1")
        assert [t["id"] for t in synced["trips"]] == [added["id"]]

    def test_the_browser_still_deletes_and_reorders_what_it_saw(self, store):
        trip = tp.add_trip(None, "f", {"name": "London"})
        for n in range(3):
            tp.add_item(None, "f", trip["id"], {"date": "2026-12-08", "description": f"r{n}"})
        trips, base = self._browser_view()
        tp.modify_trip(None, "f", trip["id"], {"parking": "3B"})
        items = trips[0]["items"]
        trips[0]["items"] = [items[2], items[0]]  # r1 deleted, r2 dragged first
        [merged] = tp.sync_from_web(None, "f", trips, base, "tab-1")["trips"]
        assert [i["description"] for i in merged["items"]] == ["r2", "r0"]
        assert merged["parking"] == "3B"

    def test_a_browser_row_lands_after_its_neighbour(self, store):
        trip = tp.add_trip(None, "f", {"name": "London"})
        for n in range(2):
            tp.add_item(None, "f", trip["id"], {"date": "2026-12-08", "description": f"r{n}"})
        trips, base = self._browser_view()
        tp.modify_trip(None, "f", trip["id"], {"parking": "3B"})
        items = trips[0]["items"]
        fresh = tp.clean_item({"id": str(uuid.uuid4()), "date": "2026-12-01", "description": "new"})
        trips[0]["items"] = [items[0], fresh, items[1]]
        [merged] = tp.sync_from_web(None, "f", trips, base, "tab-1")["trips"]
        assert [i["description"] for i in merged["items"]] == ["r0", "new", "r1"]

    def test_a_browser_row_goes_first_when_no_earlier_row_survives(self, store):
        trip = tp.add_trip(None, "f", {"name": "London"})
        tp.add_item(None, "f", trip["id"], {"date": "2026-12-08", "description": "r0"})
        trips, base = self._browser_view()
        tp.remove_item(None, "f", trip["id"], trips[0]["items"][0]["id"])  # gone since the browser looked
        fresh = tp.clean_item({"id": str(uuid.uuid4()), "date": "2026-12-09", "description": "new"})
        trips[0]["items"] = [trips[0]["items"][0], fresh]
        [merged] = tp.sync_from_web(None, "f", trips, base, "tab-1")["trips"]
        assert [i["description"] for i in merged["items"]] == ["new"]

    def test_a_busy_file_is_a_503(self, authenticated_session, monkeypatch):
        import app as app_module

        def busy(*args, **kwargs):
            raise TimeoutError("the travel file is busy; try again")

        monkeypatch.setattr(app_module, "_plugin_drive_context", lambda: ("svc", "f"))
        monkeypatch.setattr(tp, "sync_from_web", busy)
        res = authenticated_session.post("/api/travel/sync", json={"trips": [], "base": None, "writer": "t"})
        assert res.status_code == 503 and "try again" in res.get_json()["error"]

    def test_no_base_sees_nothing(self, store):
        trip = tp.add_trip(None, "f", {"name": "London"})
        stale = [{**copy.deepcopy(trip), "name": "Renamed offline"}]
        tp.add_item(None, "f", trip["id"], {"date": "2026-12-08", "description": "LSE"})
        [merged] = tp.sync_from_web(None, "f", stale, None, "tab-2")["trips"]
        assert merged["name"] == "London"  # every stored change counts as unseen
        assert [i["description"] for i in merged["items"]] == ["LSE"]

    def test_concurrent_mcp_writers_do_not_lose_a_change(self, monkeypatch, tmp_path):
        state = {"files": {}}

        class Slow(FakeTransport):
            def download_file(self, filename):
                content = super().download_file(filename)
                time.sleep(0.05)  # both writers read before either writes, unless serialized
                return content

        monkeypatch.setattr(tp.plugin_common, "config_transport", lambda *a: Slow(state))
        trip = tp.add_trip(None, "f", {"name": "London"})
        writers = [
            threading.Thread(target=tp.modify_trip, args=(None, "f", trip["id"], {"room": "707"})),
            threading.Thread(target=tp.modify_trip, args=(None, "f", trip["id"], {"parking": "3B"})),
        ]
        for w in writers:
            w.start()
        for w in writers:
            w.join()
        [stored] = tp.read_travel(None, "f")["trips"]
        assert (stored["room"], stored["parking"]) == ("707", "3B")

    def test_a_busy_file_times_out(self, monkeypatch):
        monkeypatch.setattr(tp, "_LOCK_TIMEOUT_S", 0.1)
        with tp._writer_lock("f"), pytest.raises(TimeoutError), tp._writer_lock("f"):
            pass  # a second writer (another process holds the same lock file) waits, then gives up

    def test_sync_endpoint_rebases_when_given_a_base(self, authenticated_session, store, monkeypatch):
        import app as app_module

        monkeypatch.setattr(app_module, "_plugin_drive_context", lambda: ("svc", "f"))
        trip = tp.add_trip(None, "f", {"name": "London"})
        trips, base = self._browser_view()
        tp.add_item(None, "f", trip["id"], {"date": "2026-12-08", "description": "LSE"})
        res = authenticated_session.post("/api/travel/sync", json={"trips": trips, "base": base, "writer": "t"})
        assert res.status_code == 200
        assert [i["description"] for i in res.get_json()["trips"][0]["items"]] == ["LSE"]
