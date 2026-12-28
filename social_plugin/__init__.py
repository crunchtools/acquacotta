"""Acquacotta Social Share Plugin: share a link from the phone, post it everywhere.

Flow: Android's share sheet hands a URL to the installed PWA (``/share``), the
Social tab fetches the page, asks Gemini for one draft per channel, the user edits
and picks a time, and the server schedules the posts through Postiz's public API.

Like the RT plugin, nothing is stored on the server. The connection config
(Postiz URL + API key, Gemini key + model, default channels) lives in the user's
own Drive at ``plugins/social/config.json``, secrets Fernet-encrypted with the
server seal key, read per request and used in memory.

Postiz (verified against gitroomhq/postiz-app v2.25.3,
``apps/backend/src/public-api``): the public API is mounted at ``/public/v1`` on
the backend, and the stock image serves the backend under ``/api``, so a
self-hosted base is ``https://<host>/api/public/v1``. Auth is the organization
API key sent bare in ``Authorization`` (no ``Bearer``); Postiz shows it under
Settings, "Agents / Dev". Post content is HTML: one ``<p>`` per line.

The package keeps one file per area and publishes the plugin from here:

- ``common.py``: What the Social Share files share: the error type, ids and times.
- ``config.py``: Per-user connection config, stored in the user's own Google Drive.
- ``page.py``: The shared link: finding its URL, fetching the page behind the SSRF guard, its metadata and image.
- ``postiz.py``: Postiz public API client: the request itself, the connection test and the channels.
- ``schedule_view.py``: What is on the Postiz calendar: open slots and the posts already there.
- ``posting.py``: Sending posts to Postiz: checking them, attaching the image, scheduling.
- ``drafts.py``: Drafting with Gemini.

A name the tests replace on the package (``fetch_page``, ``_postiz_request``, ...) is read as
``social_plugin.<name>`` inside it too, so replacing it reaches every caller.
"""

import requests

from social_plugin.common import SocialError
from social_plugin.config import (
    CONFIG_FILE,
    DEFAULT_GEMINI_MODEL,
    PLUGIN_METADATA,
    POSTIZ_API_SUFFIX,
    _empty_config,
    normalize_postiz_base,
    postiz_app_url,
    postiz_configured,
    public_config,
    read_config,
    update_config,
    validate_config,
    write_config,
)
from social_plugin.drafts import (
    GEMINI_API_BASE,
    VOICE_INSTRUCTIONS,
    _clean_channels_for_draft,
    build_draft_prompt,
    draft_posts,
    gemini_generate,
    parse_draft_response,
)
from social_plugin.page import (
    _IMAGE_MAX_BYTES,
    _PAGE_MAX_BYTES,
    _PREVIEW_IMAGE_MAX_BYTES,
    _fetch_image,
    extract_shared_url,
    fetch_page,
    link_preview,
    parse_page,
)
from social_plugin.posting import build_post_payload, schedule, text_to_postiz_html
from social_plugin.postiz import _postiz_request, list_integrations, test_connection
from social_plugin.schedule_view import find_slot, list_posts, list_slots, postiz_html_to_text, posts_range
