"""The shared link: finding its URL, fetching the page behind the SSRF guard, its metadata and image."""

import base64
import re
import time
from html.parser import HTMLParser
from http import HTTPStatus
from urllib.parse import urljoin, urlparse

import requests

import plugin_common
import social_plugin
from social_plugin.common import _PAGE_FIELD_CHARS, SocialError

# Image types Postiz accepts as post media, and the extension each is stored with.
_IMAGE_TYPES = {"image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp"}
_IMAGE_MAX_BYTES = 5_000_000
# A preview thumbnail travels inline as a data: URI (the page CSP blocks other
# image hosts), so a bigger og:image is dropped from the preview, not shrunk.
_PREVIEW_IMAGE_MAX_BYTES = 750_000
_URL_IN_TEXT_RE = re.compile(r"https?://[^\s<>\"']+", re.IGNORECASE)
_CHARSET_RE = re.compile(r"charset=[\"']?([A-Za-z0-9_.:-]+)")
# Punctuation a sentence wraps around a URL ("see https://x.y/z.") that is not
# part of it.
_URL_TRAILING_PUNCT = ".,;:!?)]}'\""

_PAGE_MAX_BYTES = 1_000_000
_PAGE_CHUNK_BYTES = 16384
_READ_STALL_SECONDS = 5
_HTML_ACCEPT = "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5"
_PAGE_DEADLINE_SECONDS = 10
_PAGE_MAX_REDIRECTS = 4
_PAGE_EXCERPT_CHARS = 2000
_USER_AGENT = "Mozilla/5.0 (compatible; Acquacotta/1.0; +https://github.com/crunchtools/acquacotta)"


def extract_shared_url(url_param, text_param):
    """First http(s) URL from the share target's ``url``, else from its ``text``.

    Android apps usually put the link in ``text`` ("Look at this https://...")
    and leave ``url`` empty, so both are searched, ``url`` first.
    """
    for candidate in (url_param, text_param):
        match = _URL_IN_TEXT_RE.search(candidate or "")
        if match:
            return match.group(0).rstrip(_URL_TRAILING_PUNCT)
    return ""


class _MetaParser(HTMLParser):
    """Collects <title>, meta tags, rel=canonical and paragraph text."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.meta = {}
        self.title = ""
        self.paragraphs = []
        self._excerpt_len = 0
        self._in_title = False
        self._in_p = False
        self._p_buf = []

    def handle_starttag(self, tag, attrs):
        attr = {k.lower(): (v or "") for k, v in attrs}
        if tag == "meta":
            key, value = (attr.get("property") or attr.get("name") or "").lower(), attr.get("content", "")
        elif tag == "link" and "canonical" in attr.get("rel", "").lower().split():
            key, value = "canonical", attr.get("href", "")
        else:
            self._in_title = self._in_title or tag == "title"
            if tag == "p":
                self._in_p, self._p_buf = True, []
            return
        if key and key not in self.meta and value:
            self.meta[key] = value.strip()

    def handle_endtag(self, tag):
        if tag == "title":
            self._in_title = False
        elif tag == "p" and self._in_p:
            self._in_p = False
            text = " ".join("".join(self._p_buf).split())
            if text and self._excerpt_len < _PAGE_EXCERPT_CHARS:
                self.paragraphs.append(text)
                self._excerpt_len += len(text) + 1

    def handle_data(self, text):
        if self._in_title:
            self.title += text
        elif self._in_p:
            self._p_buf.append(text)


def _http_url_or_empty(base, candidate):
    if not candidate:
        return ""
    absolute = urljoin(base, candidate.strip())
    return absolute if urlparse(absolute).scheme in ("http", "https") else ""


def _public_or_empty(url):
    """``url`` if its host is public, else ''.

    The browser shows the page image as a preview, so a page must not be able to
    point it at the user's LAN or loopback.
    """
    try:
        plugin_common.check_destination(url, None)
    except ValueError:
        return ""
    return url


def _same_site_canonical(final_url, candidate):
    """The page's canonical URL when it stays on the fetched host, else the fetched URL.

    A page names its own canonical URL, so a hostile page could point the post
    at a different site; only a same-host canonical (www. ignored) is trusted.
    """
    canonical = _http_url_or_empty(final_url, candidate)
    fetched_host = (urlparse(final_url).hostname or "").removeprefix("www.")
    if canonical and (urlparse(canonical).hostname or "").removeprefix("www.") == fetched_host:
        return canonical
    return final_url


def parse_page(final_url, html_text):
    """Extract title, description, image, canonical URL and a text excerpt."""
    parser = _MetaParser()
    parser.feed(html_text)
    meta = parser.meta
    return {
        "url": _same_site_canonical(final_url, meta.get("og:url") or meta.get("canonical")),
        "title": (meta.get("og:title") or meta.get("twitter:title") or " ".join(parser.title.split()))[
            :_PAGE_FIELD_CHARS
        ],
        "description": (meta.get("og:description") or meta.get("description") or meta.get("twitter:description") or "")[
            :_PAGE_FIELD_CHARS
        ],
        "site_name": meta.get("og:site_name", "")[:_PAGE_FIELD_CHARS],
        "image": _public_or_empty(_http_url_or_empty(final_url, meta.get("og:image") or meta.get("twitter:image"))),
        "excerpt": "\n".join(parser.paragraphs)[:_PAGE_EXCERPT_CHARS],
    }


def _read_capped(resp, deadline, limit):
    """Up to ``limit`` + 1 bytes of the body, stopping at ``deadline``.

    One more byte than the limit is kept so a caller can tell "exactly the
    limit" from "too big". Each read waits at most the request's stall timeout,
    so the deadline is overrun by at most one stall.
    """
    chunks, size = [], 0
    try:
        for chunk in resp.iter_content(chunk_size=_PAGE_CHUNK_BYTES):
            chunks.append(chunk)
            size += len(chunk)
            if size > limit or time.monotonic() > deadline:
                break
    except requests.RequestException as exc:
        raise SocialError("The download failed") from exc
    return b"".join(chunks)[: limit + 1]


def _get_following_redirects(url, deadline, accept):
    """GET ``url``, re-checking the SSRF guard on every redirect hop."""
    headers = {"User-Agent": _USER_AGENT, "Accept": accept}
    for _hop in range(_PAGE_MAX_REDIRECTS + 1):
        plugin_common.check_destination(url, None)
        stall = min(_READ_STALL_SECONDS, max(1.0, deadline - time.monotonic()))
        try:
            resp = plugin_common.session_for(url, None).get(
                url, headers=headers, timeout=stall, allow_redirects=False, stream=True
            )
        except requests.RequestException as exc:
            raise SocialError("Could not fetch the page") from exc
        if not resp.is_redirect:
            return url, resp
        location = resp.headers.get("Location", "")
        resp.close()
        url = urljoin(url, location)
    raise SocialError("The page redirected too many times")


def fetch_page(url):
    """Fetch a shared page and return its metadata (see ``parse_page``).

    Bounded in size and time. A non-HTML response (a PDF, an image) is not an
    error: the result carries just the URL so the drafts can still be written.

    Raises:
        ValueError: no URL, not http(s), or a host that is not public.
        SocialError: the page is unreachable, returns an HTTP error, redirects
            too often, or the download fails part-way.
    """
    if not isinstance(url, str) or not url.strip():
        raise ValueError("url is required")
    deadline = time.monotonic() + _PAGE_DEADLINE_SECONDS
    final_url, resp = _get_following_redirects(url.strip(), deadline, _HTML_ACCEPT)
    with resp:
        if resp.status_code >= HTTPStatus.BAD_REQUEST:
            raise SocialError(f"The page returned HTTP {resp.status_code}")
        content_type = resp.headers.get("Content-Type", "").lower()
        if "html" not in content_type:
            return {"url": final_url, "title": "", "description": "", "site_name": "", "image": "", "excerpt": ""}
        body = _read_capped(resp, deadline, social_plugin._PAGE_MAX_BYTES)[: social_plugin._PAGE_MAX_BYTES]
    # requests assumes Latin-1 for text/* without a charset; the web is UTF-8.
    charset = _CHARSET_RE.search(content_type)
    encoding = charset.group(1) if charset else "utf-8"
    try:
        text = body.decode(encoding, errors="replace")
    except LookupError:
        text = body.decode("utf-8", errors="replace")
    return parse_page(final_url, text)


def _fetch_image(image_url):
    """Download the page image through the SSRF guard: (bytes, content type, extension)."""
    deadline = time.monotonic() + _PAGE_DEADLINE_SECONDS
    _final_url, resp = _get_following_redirects(image_url, deadline, "image/*")
    with resp:
        if resp.status_code >= HTTPStatus.BAD_REQUEST:
            raise SocialError(f"the image returned HTTP {resp.status_code}")
        content_type = resp.headers.get("Content-Type", "").split(";")[0].strip().lower()
        if content_type not in _IMAGE_TYPES:
            raise SocialError(f"unsupported image type '{content_type or 'unknown'}'")
        body = _read_capped(resp, deadline, social_plugin._IMAGE_MAX_BYTES)
    if len(body) > social_plugin._IMAGE_MAX_BYTES:
        raise SocialError("the image is larger than 5 MB")
    return body, content_type, _IMAGE_TYPES[content_type]


def link_preview(url):
    """A link card for the composer: url, title, site (name or domain), image, image_url.

    ``image`` is a data: URI of the page's og:image for display, or "" when there
    is none, it fails, or it is over the preview cap. ``image_url`` is the page's
    raw og:image URL (or ""), which the composer sends back on post so the server
    attaches it to every channel as a photo. ``image_url`` is set whenever the page
    has an og:image, even when ``image`` is dropped for being too big to inline.

    Raises:
        ValueError / SocialError: as ``fetch_page`` (the page itself failed).
    """
    page = social_plugin.fetch_page(url)
    image = ""
    if page.get("image"):
        try:
            body, content_type, _ext = social_plugin._fetch_image(page["image"])
            if len(body) <= _PREVIEW_IMAGE_MAX_BYTES:
                image = f"data:{content_type};base64,{base64.b64encode(body).decode('ascii')}"
        except (ValueError, SocialError):
            image = ""
    return {
        "url": page["url"],
        "title": page["title"],
        "site": page["site_name"] or (urlparse(page["url"]).hostname or "").removeprefix("www."),
        "image": image,
        "image_url": page.get("image") or "",
    }
