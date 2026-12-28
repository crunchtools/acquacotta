"""The app's JavaScript lives in static/js, one file per area, loaded by index.html."""

import re
from pathlib import Path

import pytest

ROOT = Path(__file__).parent.parent
JS_DIR = ROOT / "static" / "js"
TEMPLATE = (ROOT / "templates" / "index.html").read_text()
LOADED = re.findall(r"""<script defer src="\{\{ asset_url\('js/([^']+)'\) \}\}"></script>""", TEMPLATE)
MAX_LINES = 1000


def test_template_has_no_inline_script():
    assert re.findall(r"<script(?![^>]*\bsrc=)[^>]*>", TEMPLATE, re.I) == []


def test_every_script_is_loaded_once():
    """sw.js is the service worker, registered rather than loaded."""
    assert sorted(LOADED) == sorted(p.name for p in JS_DIR.glob("*.js") if p.name != "sw.js")


def test_load_order():
    """Shared code first, startup last, and the focus wrappers after what they wrap."""
    assert LOADED.index("utils.js") < LOADED.index("storage.js") < LOADED.index("core.js") < LOADED.index("router.js")
    storage = [n for n in LOADED if n.startswith("storage")]
    assert (storage[0], storage[-1]) == ("storage-db.js", "storage.js")
    assert LOADED[LOADED.index("storage-db.js") : LOADED.index("storage.js") + 1] == storage
    for name in ("timer.js", "history.js"):
        assert LOADED.index("router.js") < LOADED.index(name) < LOADED.index("a11y.js")
    assert LOADED[-1] == "boot.js"


@pytest.mark.parametrize("name", LOADED)
def test_script_stays_small(name):
    assert len((JS_DIR / name).read_text().splitlines()) <= MAX_LINES


@pytest.mark.parametrize("name", LOADED)
def test_script_is_served(client, name):
    page = client.get("/").get_data(as_text=True)
    src = re.search(rf'src="(/static/js/{re.escape(name)}\?v=[^"]+)"', page).group(1)
    resp = client.get(src)
    assert resp.status_code == 200
    assert resp.mimetype == "text/javascript"
