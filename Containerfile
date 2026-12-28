# Production image for Acquacotta
# Built on top of acquacotta-base (crunchtools/acquacotta-base): Python, httpd
# and systemd. Everything that is Acquacotta's -- its locked Python packages,
# code, Apache config and systemd units -- is installed here.
#
# Build: podman build -t quay.io/crunchtools/acquacotta .

# RT#1564: uv.lock is the single dependency source. This stage turns it into the
# exact pinned set pip installs below. The base has no uv of its own, so borrow
# one from a hummingbird Python builder image just for the export.
FROM quay.io/hummingbird/python:3.14-builder AS lock
USER 0
RUN pip install --no-cache-dir uv==0.13.7
WORKDIR /lock
COPY pyproject.toml uv.lock ./
RUN uv export --frozen --no-dev --no-emit-project --python 3.12 \
      --format requirements-txt -o /requirements.txt

FROM quay.io/crunchtools/acquacotta-base:latest

# The base still carries httpd 2.4.63-13.el10_2.8 and mod_http2 2.0.29-5.el10_3.1,
# both hit by CVE-2026-137827 (Critical), which fails the image scan. Pin the
# fixed builds exactly (S1); drop this once acquacotta-base ships them.
ARG HTTPD_EVR=2.4.63-13.el10_3.9
ARG MOD_HTTP2_EVR=2.0.29-5.el10_3.2
RUN dnf -y upgrade httpd-${HTTPD_EVR} httpd-core-${HTTPD_EVR} \
      httpd-tools-${HTTPD_EVR} httpd-filesystem-${HTTPD_EVR} \
      mod_lua-${HTTPD_EVR} mod_http2-${MOD_HTTP2_EVR} \
 && dnf clean all

WORKDIR /app

# Install Python production dependencies. Dependencies come from uv.lock
# (hash-pinned), not a fresh resolve -- --no-deps stops pip re-resolving what the
# lock already decided (RT#1564).
COPY --from=lock /requirements.txt /tmp/requirements.txt
RUN pip3.12 install --no-cache-dir --no-deps -r /tmp/requirements.txt

# Copy only application code (fast)
COPY app.py .
COPY plugin_registry.py .
COPY storage_api.py .
COPY sheets_storage.py .
COPY json_storage_core.py .
COPY json_google_drive_storage.py .
COPY json_pcloud_storage.py .
COPY todos_plugin.py .
COPY discussions_plugin.py .
COPY travel_plugin/ travel_plugin/
COPY plugin_common.py .
COPY deep_links.py .
COPY rt_plugin.py .
COPY social_plugin/ social_plugin/
COPY settings_plugin.py .
COPY timer_sync_plugin.py .
COPY assistant_plugin.py .
COPY checklists_plugin.py .
COPY pomodoro_tools.py .
COPY mcp_server.py .
COPY mcp_tokens.py .
COPY routes/ routes/
COPY transports/ transports/
COPY templates/ templates/
COPY static/ static/

# Fail the build if any app module is missing from the image (e.g. a new top-level
# module was added but not COPYed above — which ships a container that crashes on
# boot with ModuleNotFoundError). app.py needs runtime env to import, so import the
# plugin/storage modules it pulls in instead.
RUN python3 -c "import plugin_registry, storage_api, sheets_storage, json_storage_core, json_google_drive_storage, json_pcloud_storage, todos_plugin, discussions_plugin, travel_plugin, plugin_common, deep_links, rt_plugin, social_plugin, settings_plugin, timer_sync_plugin, assistant_plugin, checklists_plugin, pomodoro_tools, mcp_server, mcp_tokens"

# Apache reverse proxy (the app on /, the MCP server on /mcp; TLS ends at the
# external reverse proxy), and the systemd units for gunicorn and the FastMCP
# server. The base enables httpd; systemd starts all three on boot.
COPY static/acquacotta-http.conf /etc/httpd/conf.d/acquacotta.conf
# Plain HTTP only. The base removes these too; removing them here keeps this
# image right whatever base it lands on.
RUN rm -f /etc/httpd/conf.d/ssl.conf /etc/httpd/conf.d/welcome.conf
COPY static/gunicorn.service /etc/systemd/system/gunicorn.service
COPY static/mcp.service /etc/systemd/system/mcp.service
RUN systemctl enable gunicorn mcp

ENV FLASK_HOST=127.0.0.1
