/**
 * Browser-side stubs for tests/js/test_storage_sync.js, loaded before utils.js and
 * storage.js. storage.js keeps its auth state in closure variables, so the harness
 * logs in the way production does: it leaves a pending login in sessionStorage for
 * consumePendingAuth() to write into IndexedDB during Storage.init().
 *
 * window.__net    fetch stub: records every call, answers from per-route handlers,
 *                 and can hold a route until the test releases it. A route
 *                 with a query ('GET /api/rt/sync?scope=closed') wins over
 *                 the bare path for a request carrying exactly that query.
 *                 The Todos and Discussions routes keep the last pushed document
 *                 in __net.cloud (sessionStorage, so it survives a reload).
 * window.__timers setTimeout/clearTimeout stub: timers never fire on their own; the
 *                 test fires them, so retry and debounce delays are inspectable.
 *
 * A pre-v6 Social selection is left in localStorage so every fresh database
 * runs the move into IndexedDB.
 */
(function() {
    'use strict';

    sessionStorage.setItem('acquacotta_pending_auth', JSON.stringify({
        credentials: { token: 'test-token', user_email: 'test@example.com' },
        settings: { spreadsheet_id: 'test-sheet' },
    }));

    localStorage.setItem('acquacotta_social_selection', JSON.stringify(['m1']));

    const json = (status, body) => new Response(JSON.stringify(body), {
        status, headers: { 'Content-Type': 'application/json' },
    });

    // The server's copy of each document; outlives a reload, like the real one
    const cloud = JSON.parse(sessionStorage.getItem('__cloud') || 'null')
        || { todos: { todos: [], lists: [] }, discussions: { discussions: [] } };
    const keep = () => sessionStorage.setItem('__cloud', JSON.stringify(cloud));
    const routes = {
        'GET /api/plugins': () => json(200, {
            plugins: [{ id: 'sheets', active: true, plugin_type: 'storage', frontend_fields: ['spreadsheet_id'] }],
        }),
        'GET /api/sheets/pomodoros': () => json(200, []),
        'GET /api/sheets/settings': () => json(200, {}),
        // The document routes keep what was last pushed, as the server does
        'GET /api/todos/sync': () => json(200, cloud.todos),
        'POST /api/todos/sync': body => { cloud.todos = body; keep(); return json(200, { status: 'ok' }); },
        'GET /api/discussions/sync': () => json(200, cloud.discussions),
        'POST /api/discussions/sync': body => { cloud.discussions = body; keep(); return json(200, { status: 'ok' }); },
        'GET /api/rt/ticket/7/history': () => json(200, { history: [{ id: 't1', content: 'first' }] }),
    };
    const held = {};

    window.__net = {
        calls: [],
        respond(route, status, body) { routes[route] = () => json(status, body); },
        hold(route) { held[route] = []; },
        // Answer every held request on a route, then stop holding it.
        release(route) {
            const waiting = held[route] || [];
            delete held[route];
            waiting.forEach(answer => answer());
        },
        heldCount(route) { return (held[route] || []).length; },
        count(route) { return this.calls.filter(c => c.route === route).length; },
        cloud,
    };

    window.fetch = function(url, options = {}) {
        const u = new URL(url, location.href);
        const bare = `${(options.method || 'GET').toUpperCase()} ${u.pathname}`;
        const route = u.search && (routes[bare + u.search] || held[bare + u.search]) ? bare + u.search : bare;
        const body = options.body ? JSON.parse(options.body) : null;
        window.__net.calls.push({ route, body });
        if (held[route]) return new Promise(resolve => held[route].push(() => resolve(routes[route](body))));
        return Promise.resolve(routes[route] ? routes[route](body) : json(404, { error: 'not stubbed' }));
    };

    let nextId = 1;
    const pending = new Map();
    window.__timers = {
        list() { return [...pending.entries()].map(([id, t]) => ({ id, delay: t.delay })); },
        // Run one queued timer and return whatever its callback returns.
        fire(id) {
            const t = pending.get(id);
            pending.delete(id);
            return t.fn();
        },
    };
    window.setTimeout = (fn, delay) => { const id = nextId++; pending.set(id, { fn, delay }); return id; };
    window.clearTimeout = id => { pending.delete(id); };
})();
