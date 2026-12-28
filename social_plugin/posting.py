"""Sending posts to Postiz: checking them, attaching the image, scheduling."""

import html
import secrets
from urllib.parse import urlparse

import social_plugin
from social_plugin.common import _MAX_CHANNELS, SocialError, _require_id, _require_iso_date, _utc_now_iso
from social_plugin.config import postiz_app_url

# Settings a provider rejects a scheduled post without. Postiz validates these
# per provider for anything but a draft; X refuses a post with no reply policy.
_PROVIDER_DEFAULT_SETTINGS = {"x": {"who_can_reply_post": "everyone"}}

# Platforms that get a native link card, which a photo attachment would
# suppress, so these get the URL alone. Bluesky's card comes from our Postiz
# (fork patch 9), which builds one when a post has no media. Everything else
# gets the article's image as a photo: LinkedIn never unfurls via its API,
# Facebook unfurls unreliably, and Instagram, Pinterest and TikTok require an
# image. Unlisted platforms get the photo because a missing required image
# means a post that won't publish.
_LINK_UNFURL_PROVIDERS = frozenset({"x", "mastodon", "threads", "bluesky"})

_POST_MODES = ("schedule", "draft", "now")
_MAX_POST_CHARS = 70000


def text_to_postiz_html(text):
    """Plain text to the HTML Postiz stores: one escaped <p> per line."""
    return "".join(f"<p>{html.escape(line, quote=False)}</p>" for line in text.split("\n"))


def _prepare_media(image_url):
    """Validate the page image and return (media, warning) pointing at its source URL.

    acquacotta checks the image is a public, in-bounds image through the same SSRF
    guard as the page (every redirect and connected address checked) by fetching
    it, then hands Postiz the SOURCE URL as the media path instead of uploading the
    bytes. A Postiz-hosted upload URL is not fetchable from inside the Postiz
    container (its public hostname serves a self-signed cert there, and Postiz's own
    guard blocks the internal address), so LinkedIn and Bluesky, which download the
    image themselves, fail on it; the source URL is publicly reachable, so every
    provider can fetch it. Postiz refetches the URL at publish time, with its own
    guard as the backstop. Any failure drops the image with a warning; the posts
    still go out.
    """
    if not image_url:
        return None, ""
    if not isinstance(image_url, str):
        return None, "Image skipped: image_url must be a string."
    try:
        # The URL is handed to Postiz and the platforms, so never forward one
        # that carries credentials in its userinfo. urlparse is inside the try so
        # a malformed URL skips the image rather than aborting the whole post.
        parsed = urlparse(image_url)
        if parsed.username or parsed.password:
            return None, "Image skipped: image URL must not carry credentials."
        social_plugin._fetch_image(image_url)
    except (ValueError, SocialError) as exc:
        reason = exc.args[0] if exc.args and isinstance(exc.args[0], str) else "the image could not be used"
        return None, f"Image skipped: {reason}"
    return {"id": secrets.token_hex(8), "path": image_url}, ""


def _clean_posts(posts):
    if not isinstance(posts, list) or not posts:
        raise ValueError("posts must be a non-empty list")
    if len(posts) > _MAX_CHANNELS:
        raise ValueError("too many channels")
    clean = []
    for post in posts:
        if not isinstance(post, dict):
            raise ValueError("each post must be an object")
        _require_id(post.get("integration_id"))
        text = post.get("text")
        if not isinstance(text, str) or not text.strip() or len(text) > _MAX_POST_CHARS:
            raise ValueError("each post needs non-empty text")
        clean.append(
            {"integration_id": post["integration_id"], "identifier": str(post.get("identifier") or ""), "text": text}
        )
    return clean


def build_post_payload(mode, date, posts, media=None):
    """The JSON body for Postiz ``POST /posts`` (its CreatePostDto).

    Args:
        mode: "schedule", "draft" or "now" (the DTO's ``type``).
        date: ISO-8601 time for the whole group; Postiz keeps one date per request.
        posts: [{"integration_id", "identifier", "text"}], validated by ``_clean_posts``.
            ``identifier`` (the Postiz provider, e.g. "x") selects default settings.
        media: optional {"id", "path"} from a Postiz upload. Attached to every
            post except those on link-unfurling platforms (``_LINK_UNFURL_PROVIDERS``:
            x, mastodon, threads), which get the bare URL and no photo.

    Returns:
        {"type", "shortLink": False, "date", "tags": [], "posts": [{"integration":
        {"id"}, "value": [{"content": <html>, "image": [...]}], "settings": {...}}]}.
    """
    return {
        "type": mode,
        "shortLink": False,
        "date": date,
        "tags": [],
        "posts": [
            {
                "integration": {"id": post["integration_id"]},
                "value": [
                    {"content": text_to_postiz_html(post["text"]), "image": _post_image(media, post["identifier"])}
                ],
                "settings": dict(_PROVIDER_DEFAULT_SETTINGS.get(post["identifier"], {})),
            }
            for post in posts
        ],
    }


def _post_image(media, identifier):
    """The image list for one post: the media unless the platform unfurls the link itself."""
    return [media] if media and identifier not in _LINK_UNFURL_PROVIDERS else []


def _resolve_date(config, mode, date, first_channel):
    """When to post: now, the caller's date, or Postiz's next free slot (schedule only)."""
    match (mode, bool(date)):
        case ("now", _):
            return _utc_now_iso()
        case (_, True):
            _require_iso_date(date)
            return date
        case ("draft", False):
            return _utc_now_iso()
        case _:
            return social_plugin.find_slot(config, first_channel)


def schedule(config, mode, posts, date=None, image_url=None):
    """Create the posts in Postiz as one group.

    Args:
        config: the user's social config.
        mode: "schedule" (at ``date``, or the first channel's next free slot when
            no date is given), "draft" (saved in Postiz, not published) or "now".
        posts: [{"integration_id", "identifier", "text"}], one per channel.
        date: optional ISO-8601 time for schedule/draft.
        image_url: optional page image. Validated, then attached by its source URL as
            a native photo on every channel except the link-unfurling ones
            (``_LINK_UNFURL_PROVIDERS``), which post the bare URL. Skipped entirely
            if every selected channel unfurls its own link.

    Returns:
        {"date", "posts": [{"postId", "integration"}], "warnings": [...], "postiz_url"}.

    Raises:
        ValueError: unknown mode, bad posts (no channel id, empty text, too many),
            a malformed date, or Postiz not configured.
        SocialError: Postiz unreachable, rejecting the key, or returning an error.
            A failed image is a warning, not an error.
    """
    if mode not in _POST_MODES:
        raise ValueError(f"mode must be one of {', '.join(_POST_MODES)}")
    clean = _clean_posts(posts)
    when = _resolve_date(config, mode, date, clean[0]["integration_id"])
    # Link-only groups (x/mastodon/threads) carry no image, so there is nothing
    # to fetch for them and no warning to raise.
    needs_photo = any(post["identifier"] not in _LINK_UNFURL_PROVIDERS for post in clean)
    media, warning = _prepare_media(image_url) if needs_photo else (None, "")
    created = social_plugin._postiz_request(config, "POST", "/posts", json=build_post_payload(mode, when, clean, media))
    return {
        "date": when,
        "posts": created if isinstance(created, list) else [],
        "warnings": [warning] if warning else [],
        "postiz_url": postiz_app_url(config),
    }
