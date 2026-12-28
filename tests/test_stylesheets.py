"""The app's CSS lives in static/css, one file per area, linked by index.html."""

import re
from pathlib import Path

import pytest

ROOT = Path(__file__).parent.parent
CSS_DIR = ROOT / "static" / "css"
TEMPLATE = (ROOT / "templates" / "index.html").read_text()
LINKED = re.findall(r"""<link rel="stylesheet" href="\{\{ asset_url\('css/([^']+)'\) \}\}">""", TEMPLATE)


def test_template_has_no_inline_style_block():
    assert "<style" not in TEMPLATE


def test_every_stylesheet_is_linked_once():
    assert sorted(LINKED) == sorted(p.name for p in CSS_DIR.glob("*.css"))


def test_cascade_order():
    """Base rules come first; the phone overrides come after the areas they override."""
    assert LINKED[0] == "base.css"
    for name in ("timer.css", "reports.css", "week.css"):
        assert LINKED.index(name) < LINKED.index("responsive.css")


@pytest.mark.parametrize("name", LINKED)
def test_stylesheet_is_served(client, name):
    page = client.get("/").get_data(as_text=True)
    href = re.search(rf'href="(/static/css/{re.escape(name)}\?v=[^"]+)"', page).group(1)
    resp = client.get(href)
    assert resp.status_code == 200
    assert resp.mimetype == "text/css"


@pytest.mark.parametrize("name", LINKED)
def test_no_modal_is_sized_by_id(name):
    for selector in re.findall(r"([^{}]+)\{", re.sub(r"/\*.*?\*/", "", (CSS_DIR / name).read_text(), flags=re.S)):
        assert not (".modal" in selector and "#" in selector), f"modal styled by id: {selector.strip()}"
