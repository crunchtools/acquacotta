"""Acquacotta's routes, one blueprint per area.

app.py owns the Flask app, its configuration and the helpers every area shares,
and imports these modules to register them. They reach back through ``import app
as core``, always as ``core.name`` inside a function: app.py is still loading
when it imports them, and the tests replace those names on ``app``. So import
``app``, never one of these modules on its own.
"""

from flask import Blueprint


class AreaBlueprint(Blueprint):
    """A blueprint whose endpoints keep their bare names.

    Flask would rename ``index`` to ``pages.index``. The names predate the split
    and are what ``url_for`` takes, so each rule goes onto the app as written.
    Flask finds a request's blueprint from that prefix, so per-blueprint hooks
    (``before_request``, ``errorhandler``) never run here: put them on the app.
    """

    def add_url_rule(self, rule, *args, **options):
        self.record(lambda state: state.app.add_url_rule(rule, *args, **options))
