"""The plugin list, and turning a plugin on or off."""

from http import HTTPStatus

from flask import jsonify, request

import app as core
import plugin_registry
from routes import AreaBlueprint

bp = AreaBlueprint("plugins", __name__)


@bp.route("/api/plugins")
def api_list_plugins():
    """List all registered plugins with their status.

    Storage `active` is resolved per-request from the requesting user's own recorded
    backend choice, never a shared global.
    """
    active_storage = core._active_storage_id()
    plugins = plugin_registry.list_plugins()
    for plugin in plugins:
        if plugin.get("plugin_type") == "storage":
            plugin["active"] = plugin.get("id") == active_storage
    return jsonify(
        {
            "plugins": plugins,
            "types": plugin_registry.list_plugin_types(),
            "active_storage": active_storage,
        }
    )


@bp.route("/api/plugins/toggle", methods=["POST"])
def api_toggle_plugin():
    """Enable or disable a plugin."""
    toggle_request = request.get_json(silent=True)
    if not toggle_request or "plugin_id" not in toggle_request or "plugin_type" not in toggle_request:
        return jsonify({"error": "plugin_id and plugin_type required"}), HTTPStatus.BAD_REQUEST

    plugin_type = toggle_request["plugin_type"]
    plugin_id = toggle_request["plugin_id"]
    enable = toggle_request.get("enable", True)

    if plugin_type == "storage":
        # A storage backend is a per-user authoritative choice, not a global toggle:
        # enabling one records it as this user's backend (they switch by enabling another).
        email = core._request_user_email()
        if not email:
            return jsonify({"error": "Not authenticated"}), HTTPStatus.UNAUTHORIZED
        if enable:
            if plugin_registry.get_plugin("storage", plugin_id) is None:
                return jsonify({"error": f"Storage plugin not registered: {plugin_id}"}), HTTPStatus.BAD_REQUEST
            core.set_user_backend(email, plugin_id)
    elif plugin_type == "extension":
        # Extension enablement is a per-user preference, not a process-global. The
        # client persists it as plugin_state_<id> in the user's own settings (synced
        # to their storage); the web UI resolves it per-user and the MCP server gates
        # each caller's tools on their own copy. So we intentionally do NOT flip the
        # shared registry flag here (that would reconfigure the app for every user).
        if plugin_registry.get_plugin("extension", plugin_id) is None:
            return jsonify({"error": f"Extension plugin not registered: {plugin_id}"}), HTTPStatus.BAD_REQUEST
        # Mandatory plugins (Pomodoro, Settings) can never be disabled (spec 009).
        if plugin_registry.is_mandatory("extension", plugin_id):
            return jsonify(
                {"error": f"'{plugin_id}' is a required plugin and cannot be disabled"}
            ), HTTPStatus.FORBIDDEN
    else:
        return jsonify({"error": f"Toggle not yet supported for type: {plugin_type}"}), HTTPStatus.BAD_REQUEST

    return jsonify(
        {
            "status": "ok",
            "active_storage": core._active_storage_id(),
        }
    )
