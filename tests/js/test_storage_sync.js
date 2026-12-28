/**
 * Browser-level tests for the task-list sync state machine in static/js/storage.js:
 * the pending flag, the retry timer, and the refreshTodosFromCloudIfChanged poll.
 * The real storage.js runs logged in against a real IndexedDB; fetch and timers are
 * stubbed by storage_harness/stubs.js. Each test gets a fresh browser context.
 *
 * Run: node tests/js/test_storage_sync.js
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const assert = require('assert/strict');
const puppeteer = require('puppeteer');

const ROOT = path.resolve(__dirname, '..', '..');
// The storage scripts, in the order index.html loads them
const STORAGE_SCRIPTS = fs.readFileSync(path.join(ROOT, 'templates', 'index.html'), 'utf8')
    .match(/js\/storage[\w-]*\.js/g).map(name => `/static/${name}`);
const SCRIPTS = ['/static/js/utils.js', ...STORAGE_SCRIPTS];
const PAGE = `<!DOCTYPE html><html><body>
<script src="/stubs.js"></script>
${SCRIPTS.map(src => `<script src="${src}"></script>`).join('\n')}
</body></html>`;

const SYNC = 'POST /api/todos/sync';
const POLL = 'GET /api/todos/sync';

const tests = [];
// opts.preAuth: the test starts before Storage.init, as the page's cache paint does.
const test = (name, fn, opts = {}) => tests.push({ name, fn, opts });

const state = page => page.evaluate(() => ({
    pending: !!Storage._todoSyncPending,
    failures: Storage._todoSyncFailures,
    timers: __timers.list(),
}));

// Fire the only queued timer and wait for the sync it runs.
async function fireOnly(page) {
    const { timers } = await state(page);
    assert.equal(timers.length, 1, `expected one queued timer, got ${JSON.stringify(timers)}`);
    await page.evaluate(id => __timers.fire(id), timers[0].id);
}

// Fire the only queued timer with the push held in flight, so a test can edit
// during the push before letting it answer.
async function startHeldPush(page) {
    await page.evaluate(route => __net.hold(route), SYNC);
    const { timers } = await state(page);
    assert.equal(timers.length, 1);
    await page.evaluate(id => { window.__push = __timers.fire(id); }, timers[0].id);
    await page.waitForFunction(route => __net.heldCount(route) === 1, {}, SYNC);
}

async function finishHeldPush(page, status) {
    await page.evaluate((route, s) => {
        if (s >= 300) __net.respond(route, s, { error: 'boom' });
        __net.release(route);
        return window.__push;
    }, SYNC, status);
}

const signIn = page => page.evaluate(async () => {
    await Storage.init({ google_configured: true });
    await Storage.whenInitialSyncDone();
});

const createTodo = (page, title) => page.evaluate(t => Storage.createTodo({ title: t }), title);
const todoTitles = page => page.evaluate(async () => (await Storage.getTodos()).map(t => t.title));

test('a local edit marks the sync pending and debounces a push', async ({ page }) => {
    await createTodo(page, 'write tests');
    const s = await state(page);
    assert.equal(s.pending, true);
    assert.deepEqual(s.timers.map(t => t.delay), [2000]);
    assert.equal(await page.evaluate(r => __net.count(r), SYNC), 0, 'nothing pushed before the debounce fires');
});

test('a successful push sends local todos and clears pending', async ({ page }) => {
    await createTodo(page, 'write tests');
    await fireOnly(page);
    const s = await state(page);
    assert.equal(s.pending, false);
    assert.equal(s.failures, 0);
    assert.deepEqual(s.timers, []);
    const body = await page.evaluate(r => __net.calls.find(c => c.route === r).body, SYNC);
    assert.deepEqual(body.todos.map(t => t.title), ['write tests']);
});

test('a non-2xx push keeps the sync pending and schedules a backoff retry', async ({ page }) => {
    await createTodo(page, 'write tests');
    await page.evaluate(r => __net.respond(r, 500, { error: 'boom' }), SYNC);
    await fireOnly(page);
    let s = await state(page);
    assert.equal(s.pending, true);
    assert.equal(s.failures, 1);
    assert.equal(s.timers.length, 1);
    // syncRetryDelay(1): 30s with ±20% jitter.
    assert.ok(s.timers[0].delay >= 24000 && s.timers[0].delay <= 36000, `retry delay ${s.timers[0].delay}`);

    // The retry succeeds: pending clears and the failure count resets.
    await page.evaluate(r => __net.respond(r, 200, { status: 'ok' }), SYNC);
    await fireOnly(page);
    s = await state(page);
    assert.equal(s.pending, false);
    assert.equal(s.failures, 0);
    assert.deepEqual(s.timers, []);
});

test('a successful push does not clear pending when a newer edit is queued', async ({ page }) => {
    await createTodo(page, 'first');
    await startHeldPush(page);
    await createTodo(page, 'second');
    await finishHeldPush(page, 200);

    let s = await state(page);
    assert.equal(s.pending, true, 'the edit made during the push is still unsynced');
    assert.deepEqual(s.timers.map(t => t.delay), [2000], 'only the newer edit\'s debounce is queued');

    await fireOnly(page);
    s = await state(page);
    assert.equal(s.pending, false);
    const last = await page.evaluate(r => __net.calls.filter(c => c.route === r).pop().body, SYNC);
    assert.deepEqual(last.todos.map(t => t.title).sort(), ['first', 'second']);
});

test('a failure with a timer already queued does not add a second timer', async ({ page }) => {
    await createTodo(page, 'first');
    await startHeldPush(page);
    await createTodo(page, 'second');
    await finishHeldPush(page, 503);

    const s = await state(page);
    assert.equal(s.pending, true);
    assert.equal(s.failures, 1);
    assert.deepEqual(s.timers.map(t => t.delay), [2000], 'the queued debounce stands in for the retry');
});

test('a poll during pending does not touch the cloud or delete local todos', async ({ page }) => {
    await createTodo(page, 'unsynced');
    // The remote copy predates the edit and has no todos at all.
    const changed = await page.evaluate(() => Storage.refreshTodosFromCloudIfChanged());
    assert.equal(changed, false);
    assert.equal(await page.evaluate(r => __net.count(r), POLL), 0);
    assert.deepEqual(await todoTitles(page), ['unsynced']);
});

test('a poll after a failed push does not delete the unsynced todos', async ({ page }) => {
    // The #164 data-loss path: a failed push used to clear pending, so the next
    // poll reconciled local state to the stale remote copy.
    await createTodo(page, 'unsynced');
    await page.evaluate(r => __net.respond(r, 500, { error: 'boom' }), SYNC);
    await fireOnly(page);
    assert.equal(await page.evaluate(() => Storage.refreshTodosFromCloudIfChanged()), false);
    assert.deepEqual(await todoTitles(page), ['unsynced']);
});

test('a poll with nothing pending reconciles local todos to the cloud copy', async ({ page }) => {
    // Control for the two tests above: once synced, a remote without the to-do deletes it.
    await createTodo(page, 'deleted elsewhere');
    await fireOnly(page);
    await page.evaluate(r => __net.respond(r, 200, { todos: [{ id: 'c1', title: 'cloud', status: 'pending' }], lists: [] }), POLL);
    assert.equal(await page.evaluate(() => Storage.refreshTodosFromCloudIfChanged()), true);
    assert.equal(await page.evaluate(r => __net.count(r), POLL), 2, 'the push read the cloud copy, then the poll');
    assert.deepEqual(await todoTitles(page), ['cloud']);
});

// The server answers a missing or unreadable file as an empty document: a poll
// or load takes it as unreadable over records this device holds, as a push does.
const discussionTopics = page => page.evaluate(async () => (await Storage.getDiscussions()).map(d => d.topic));
const EMPTY = { todos: { todos: [], lists: [] }, discussions: { discussions: [] } };

for (const [what, call] of [['poll', 'refreshTodosFromCloudIfChanged'], ['load', 'loadTodosFromCloud']]) {
    test(`a to-do ${what} answered with an empty document keeps the synced to-dos`, async ({ page }) => {
        await createTodo(page, 'kept');
        await fireOnly(page);
        await page.evaluate(empty => { __net.cloud.todos = empty; }, EMPTY.todos);
        assert.equal(await page.evaluate(c => Storage[c](), call), false);
        assert.deepEqual(await todoTitles(page), ['kept']);
        // The base still holds them, so the next push restores the cloud copy.
        await createTodo(page, 'new');
        await fireOnly(page);
        assert.deepEqual(await cloudTitles(page), ['kept', 'new']);
    });
}

for (const [what, call] of [['poll', 'refreshDiscussionsFromCloudIfChanged'], ['load', 'loadDiscussionsFromCloud']]) {
    test(`a discussion ${what} answered with an empty document keeps the synced discussions`, async ({ page }) => {
        await page.evaluate(() => Storage.createDiscussion({ topic: 'kept' }));
        await fireOnly(page);
        await page.evaluate(empty => { __net.cloud.discussions = empty; }, EMPTY.discussions);
        assert.equal(await page.evaluate(c => Storage[c](), call), false);
        assert.deepEqual(await discussionTopics(page), ['kept']);
    });
}

test('a load answered with an empty document keeps local to-dos that have no base', async ({ page }) => {
    // As left by a version that kept no base: only the local copy holds records.
    await page.evaluate(() => new Promise((resolve, reject) => {
        const open = indexedDB.open('acquacotta');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
            const tx = open.result.transaction(['todos', 'sync_status'], 'readwrite');
            tx.objectStore('todos').put({ id: 't1', title: 'kept', status: 'pending' });
            tx.objectStore('sync_status').delete('base_todo');
            tx.oncomplete = () => { open.result.close(); resolve(); };
        };
    }));
    assert.equal(await page.evaluate(() => Storage.loadTodosFromCloud()), false);
    assert.equal(await page.evaluate(() => Storage.refreshTodosFromCloudIfChanged()), false);
    assert.deepEqual(await todoTitles(page), ['kept']);
});

test('a poll skips an edit made while its fetch was in flight', async ({ page }) => {
    await createTodo(page, 'synced');
    await fireOnly(page);
    await page.evaluate(r => {
        __net.respond(r, 200, { todos: [{ id: 'c1', title: 'cloud', status: 'pending' }], lists: [] });
        __net.hold(r);
        window.__poll = Storage.refreshTodosFromCloudIfChanged();
    }, POLL);
    await page.waitForFunction(r => __net.heldCount(r) === 1, {}, POLL);
    await createTodo(page, 'edited during the poll');
    await page.evaluate(r => __net.release(r), POLL);
    assert.equal(await page.evaluate(() => window.__poll), false);
    assert.deepEqual((await todoTitles(page)).sort(), ['edited during the poll', 'synced']);
});

test('the startup cloud load skips an edit made on the cached list while it was in flight', async ({ page }) => {
    // The cached list paints before this lands (#300), so the user can edit first.
    await page.evaluate(r => {
        __net.respond(r, 200, { todos: [{ id: 'c1', title: 'cloud', status: 'pending' }], lists: [] });
        __net.hold(r);
        window.__load = Storage.loadTodosFromCloud();
    }, POLL);
    await page.waitForFunction(r => __net.heldCount(r) === 1, {}, POLL);
    await createTodo(page, 'edited on the cache');
    await page.evaluate(r => __net.release(r), POLL);
    assert.equal(await page.evaluate(() => window.__load), false);
    assert.deepEqual(await todoTitles(page), ['edited on the cache']);
    // And with the edit still unpushed, the next load doesn't ask the cloud at all.
    assert.equal(await page.evaluate(() => Storage.loadTodosFromCloud()), false);
    assert.equal(await page.evaluate(r => __net.count(r), POLL), 1);
});

// #300: the tabs paint from the cache, and are editable, before auth answers.
test('an edit made before auth waits for the first cloud load, then lands on top of it', async ({ page }) => {
    // Before, the edit wasn't pending (no auth yet) and the load's full replace deleted it.
    await page.evaluate(async () => {
        await Storage.openDatabase();
        Storage.holdEditsUntilFirstLoad(['discussion']);
        __net.respond('GET /api/discussions/sync', 200, { discussions: [{ id: 'c1', topic: 'from the cloud', status: 'open' }] });
        window.__edit = Storage.createDiscussion({ topic: 'made before auth' });
    });
    await signIn(page);
    await page.evaluate(() => Storage.loadDiscussionsFromCloud());
    await page.evaluate(() => window.__edit);
    const topics = await page.evaluate(async () => (await Storage.getDiscussions()).map(d => d.topic).sort());
    assert.deepEqual(topics, ['from the cloud', 'made before auth']);
    assert.equal(await page.evaluate(() => Storage._discussionSyncPending), true, 'the edit still pushes');
}, { preAuth: true });

test('a fresh device seeds no default list until the first load, and an add during it keeps the cloud lists', async ({ page }) => {
    await page.evaluate(r => {
        Storage.holdEditsUntilFirstLoad(['todo']);
        __net.respond(r, 200, { todos: [], lists: [{ id: 'L1', name: 'Work', order: 0 }] });
        __net.hold(r);
        window.__load = Storage.loadTodosFromCloud();
    }, POLL);
    assert.equal(await page.evaluate(() => Storage.canSeedTodos()), false);
    await page.waitForFunction(r => __net.heldCount(r) === 1, {}, POLL);
    await page.evaluate(() => { window.__add = Storage.createTodo({ title: 'added during the load' }); });
    await page.evaluate(r => __net.release(r), POLL);
    assert.equal(await page.evaluate(() => window.__load), true);
    await page.evaluate(() => window.__add);
    assert.equal(await page.evaluate(() => Storage.canSeedTodos()), true, 'the cloud copy is known now');
    assert.deepEqual(await todoTitles(page), ['added during the load']);
    await fireOnly(page);
    const pushed = await page.evaluate(r => __net.calls.filter(c => c.route === r).pop().body, SYNC);
    assert.deepEqual(pushed.lists.map(l => l.name), ['Work'], 'the push carries the cloud lists, no seeded General');
});

test('each synced plugin marks an edit pending before writing it', async ({ page }) => {
    const pendingAtWrite = await page.evaluate(async () => {
        const seen = {};
        const put = IDBObjectStore.prototype.put;
        const flags = { todos: '_todoSyncPending', discussions: '_discussionSyncPending', trips: '_travelSyncPending' };
        IDBObjectStore.prototype.put = function(...args) {
            if (flags[this.name] && !(this.name in seen)) seen[this.name] = !!Storage[flags[this.name]];
            return put.apply(this, args);
        };
        try {
            Object.values(flags).forEach(f => { Storage[f] = false; });
            await Storage.createTodo({ title: 't' });
            await Storage.createDiscussion({ topic: 'd' });
            await Storage.saveTrip({ name: 'trip' });
        } finally {
            IDBObjectStore.prototype.put = put;
        }
        return seen;
    });
    assert.deepEqual(pendingAtWrite, { todos: true, discussions: true, trips: true });
});

// Travel: the push carries the history cursor and takes in the server's merge.
const TRAVEL_SYNC = 'POST /api/travel/sync';

async function fireTravelPush(page) {
    const timers = await page.evaluate(() => __timers.list());
    assert.equal(timers.length, 1, `expected one queued timer, got ${JSON.stringify(timers)}`);
    await page.evaluate(id => __timers.fire(id), timers[0].id);
}

const saveTrip = (page, trip) => page.evaluate(t => Storage.saveTrip(t), trip);
const travelPushes = page => page.evaluate(r => __net.calls.filter(c => c.route === r).map(c => c.body), TRAVEL_SYNC);
const watchMerged = page => page.evaluate(() => {
    window.__merged = 0;
    window.addEventListener('acquacotta-travel-merged', () => { window.__merged++; });
});

test('a travel push sends its cursor and stores the merged trips the server returns', async ({ page }) => {
    await watchMerged(page);
    const trip = await saveTrip(page, { name: 'London' });
    const fromAgent = { id: '11111111-1111-4111-8111-111111111111', name: 'Added by an agent', status: 'planned', items: [] };
    await page.evaluate((r, merged) => __net.respond(r, 200, {
        status: 'ok',
        trips: merged,
        history: [{ id: 'h1', hash: 'a', prev: '', trip_id: merged[0].id, action: 'create', changes: [] }],
    }), TRAVEL_SYNC, [{ ...trip, room: '707' }, fromAgent]);
    await fireTravelPush(page);

    const [body] = await travelPushes(page);
    assert.equal(body.base, null, 'nothing pulled yet');
    assert.equal(typeof body.writer, 'string');
    assert.equal(body.incremental, true, 'asks for only the entries it has not seen');
    const stored = await page.evaluate(async () => (await Storage.getTrips()).map(t => [t.name, t.room || '']).sort());
    assert.deepEqual(stored, [['Added by an agent', ''], ['London', '707']]);
    assert.equal(await page.evaluate(() => Storage._travelSyncPending), false);
    assert.equal(await page.evaluate(() => window.__merged), 1, 'the page is told to redraw');
});

test('the next travel push names the newest history entry it holds', async ({ page }) => {
    const trip = await saveTrip(page, { name: 'London' });
    await page.evaluate((r, t) => __net.respond(r, 200, {
        status: 'ok', trips: [t],
        history: [
            { id: 'h1', hash: 'a', prev: '', trip_id: t.id, action: 'create', changes: [] },
            { id: 'h2', hash: 'b', prev: 'a', trip_id: t.id, action: 'update', changes: [] },
        ],
    }), TRAVEL_SYNC, trip);
    await fireTravelPush(page);
    await saveTrip(page, { ...trip, room: '708' });
    await fireTravelPush(page);
    const pushes = await travelPushes(page);
    assert.equal(pushes[1].base, 'h2');
    assert.equal(pushes[1].writer, pushes[0].writer, 'one tab, one writer id');
});

test('an unchanged merge does not ask the page to redraw', async ({ page }) => {
    await watchMerged(page);
    const trip = await saveTrip(page, { name: 'London' });
    await page.evaluate((r, t) => __net.respond(r, 200, { status: 'ok', trips: [t], history: [] }), TRAVEL_SYNC, trip);
    await fireTravelPush(page);
    assert.equal(await page.evaluate(() => window.__merged), 0);
});

test('an edit during a travel push keeps the local copy for the next push', async ({ page }) => {
    await watchMerged(page);
    const trip = await saveTrip(page, { name: 'London' });
    await page.evaluate(r => __net.hold(r), TRAVEL_SYNC);
    const timers = await page.evaluate(() => __timers.list());
    await page.evaluate(id => { window.__push = __timers.fire(id); }, timers[0].id);
    await page.waitForFunction(r => __net.heldCount(r) === 1, {}, TRAVEL_SYNC);
    await saveTrip(page, { ...trip, room: '709' });
    await page.evaluate((r, t) => {
        __net.respond(r, 200, { status: 'ok', trips: [{ ...t, room: 'from server' }], history: [] });
        __net.release(r);
        return window.__push;
    }, TRAVEL_SYNC, trip);

    const room = await page.evaluate(async id => (await Storage.getTrip(id)).room, trip.id);
    assert.equal(room, '709', 'the newer local edit is not overwritten');
    assert.equal(await page.evaluate(() => Storage._travelSyncPending), true);
    const pending = await page.evaluate(async () => (await Storage.getTravelHistory()).filter(e => e.pending).length);
    assert.ok(pending >= 2, 'the local entries wait for the next push');
    assert.equal(await page.evaluate(() => window.__merged), 0);
});

const heldHistory = page => page.evaluate(async () =>
    (await Storage.getTravelHistory()).map(e => [e.id, !!e.pending]).sort());
const chain = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => {
    const n = from + i;
    return { id: `h${n}`, hash: `x${n}`, prev: n === 1 ? '' : `x${n - 1}`, trip_id: 't', action: 'update', changes: [] };
});

test('a push that is not a reset adds to the held history and drops pending entries', async ({ page }) => {
    const trip = await saveTrip(page, { name: 'London' });
    await page.evaluate((r, t, h) => __net.respond(r, 200, { status: 'ok', trips: [t], history: h, reset: true }), TRAVEL_SYNC, trip, chain(1, 2));
    await fireTravelPush(page);
    await saveTrip(page, { ...trip, room: '708' });
    await page.evaluate((r, t, h) => __net.respond(r, 200, { status: 'ok', trips: [t], history: h, reset: false }), TRAVEL_SYNC, trip, chain(3, 3));
    await fireTravelPush(page);
    assert.deepEqual(await heldHistory(page), [['h1', false], ['h2', false], ['h3', false]]);
});

test('a reset replaces the held server entries', async ({ page }) => {
    const trip = await saveTrip(page, { name: 'London' });
    await page.evaluate((r, t, h) => __net.respond(r, 200, { status: 'ok', trips: [t], history: h, reset: true }), TRAVEL_SYNC, trip, chain(1, 2));
    await fireTravelPush(page);
    await saveTrip(page, { ...trip, room: '708' });
    await page.evaluate((r, t, h) => __net.respond(r, 200, { status: 'ok', trips: [t], history: h, reset: true }), TRAVEL_SYNC, trip, chain(8, 9));
    await fireTravelPush(page);
    assert.deepEqual(await heldHistory(page), [['h8', false], ['h9', false]]);
});

test('loading travel from the cloud sends the base and merges the increment', async ({ page }) => {
    const trip = await saveTrip(page, { name: 'London' });
    await page.evaluate((r, t, h) => __net.respond(r, 200, { status: 'ok', trips: [t], history: h, reset: true }), TRAVEL_SYNC, trip, chain(1, 2));
    await fireTravelPush(page);
    const route = 'GET /api/travel/sync?incremental=1&base=h2';
    await page.evaluate((r, t, h) => __net.respond(r, 200, { trips: [t], history: h, reset: false }), route, trip, chain(3, 4));
    assert.equal(await page.evaluate(() => Storage.loadTravelFromCloud()), true);
    assert.equal(await page.evaluate(r => __net.count(r), route), 1);
    assert.deepEqual((await heldHistory(page)).map(e => e[0]), ['h1', 'h2', 'h3', 'h4']);
});

test('the held history trims to the newest contiguous tail', async ({ page }) => {
    const trip = await saveTrip(page, { name: 'London' });
    await page.evaluate((r, t, h) => __net.respond(r, 200, { status: 'ok', trips: [t], history: h, reset: true }), TRAVEL_SYNC, trip, chain(1, 520));
    await fireTravelPush(page);
    const ids = (await heldHistory(page)).map(e => e[0]);
    assert.equal(ids.length, 500);
    assert.ok(ids.includes('h520') && ids.includes('h21') && !ids.includes('h20'));
    assert.equal(await page.evaluate(() => Storage._travelBase()), 'h520');
});

test('a report counts days in the timezone it is given', async ({ page }) => {
    await page.emulateTimezone('Asia/Tokyo');
    const report = await page.evaluate(async () => {
        // 11pm on the 3rd in New York is already 1pm on the 4th in Tokyo.
        const add = start_time => Storage.createManualPomodoro({ name: 'x', type: 'Content', duration_minutes: 25, start_time, end_time: start_time });
        await add('2026-11-04T04:00:00.000Z');
        // Midnight on the 4th in New York belongs to the next day's report.
        await add('2026-11-04T05:00:00.000Z');
        return Storage.getReport('day', '2026-11-03', 'America/New_York');
    });
    assert.equal(report.total_pomodoros, 1);
    assert.deepEqual(report.daily_totals, [{ date: '2026-11-03', minutes: 25, count: 1 }]);
});

test('a report for an unknown period is an error', async ({ page }) => {
    assert.deepEqual(await page.evaluate(() => Storage.getReport('year', '2026-11-03', 'UTC')), { error: 'Invalid period' });
});

// The OS kills the app: the page comes back over the same IndexedDB with fresh
// module state, offline or online. `before` runs ahead of sign-in, as the
// network a start-up push meets.
async function reload(page, { offline = false, before = null } = {}) {
    await page.evaluate(o => (o ? sessionStorage.setItem('__offline', '1') : sessionStorage.removeItem('__offline')), offline);
    await page.reload({ waitUntil: 'load' });
    if (before) await page.evaluate(before);
    await signIn(page);
}
const goOnline = page => page.evaluate(() => window.dispatchEvent(new Event('online')));
const pushed = (page, kind) => page.waitForFunction(k => !Storage[`_${k}SyncPending`], {}, kind);
const cloudTitles = page => page.evaluate(() => __net.cloud.todos.todos.map(t => t.title).sort());

test('todos edited offline survive an offline reload and push on reconnect', async ({ page }) => {
    await createTodo(page, 'from before');
    await fireOnly(page);
    await goOffline(page);
    const [before] = await page.evaluate(() => Storage.getTodos());
    await page.evaluate(id => Storage.updateTodo(id, { title: 'renamed offline' }), before.id);
    await createTodo(page, 'made offline');

    await reload(page, { offline: true });
    assert.equal(await page.evaluate(() => Storage._todoSyncPending), true, 'the reload remembers the edits');
    await goOnline(page);
    await pushed(page, 'todo');
    assert.deepEqual(await cloudTitles(page), ['made offline', 'renamed offline']);
    // Nothing pending now: the load takes the cloud copy, which holds the edits.
    assert.equal(await page.evaluate(() => Storage.loadTodosFromCloud()), true);
    assert.deepEqual((await todoTitles(page)).sort(), ['made offline', 'renamed offline']);
});

test('discussions edited offline push before the first online load after a reload', async ({ page }) => {
    await goOffline(page);
    await page.evaluate(() => Storage.createDiscussion({ topic: 'made offline' }));
    await reload(page, { before: () => __net.hold('POST /api/discussions/sync') });
    // The start-up push is in flight; the page's first load must not replace the edit.
    assert.equal(await page.evaluate(() => Storage.loadDiscussionsFromCloud()), false);
    await page.evaluate(() => __net.release('POST /api/discussions/sync'));
    await pushed(page, 'discussion');
    assert.deepEqual(await page.evaluate(() => __net.cloud.discussions.discussions.map(d => d.topic)), ['made offline']);
    assert.deepEqual(await page.evaluate(async () => (await Storage.getDiscussions()).map(d => d.topic)), ['made offline']);
});

test('a trip edited offline is not deleted by the first online load after a reload', async ({ page }) => {
    await goOffline(page);
    const trip = await saveTrip(page, { name: 'Lisbon' });
    await reload(page, { before: () => {
        // The cloud has never heard of the trip, and the push waits.
        __net.respond('GET /api/travel/sync', 200, { trips: [], history: [], reset: true });
        __net.hold('POST /api/travel/sync');
    } });
    assert.equal(await page.evaluate(() => Storage.loadTravelFromCloud()), false);
    assert.equal(await page.evaluate(id => Storage.getTrip(id).then(t => t && t.name), trip.id), 'Lisbon');
    await page.evaluate(t => {
        __net.respond('POST /api/travel/sync', 200, { status: 'ok', trips: [t], history: [], reset: true });
        __net.release('POST /api/travel/sync');
    }, trip);
    await pushed(page, 'travel');
    const [body] = await travelPushes(page);
    assert.deepEqual(body.trips.map(t => t.name), ['Lisbon']);
    assert.equal(await page.evaluate(id => Storage.getTrip(id).then(t => t && t.name), trip.id), 'Lisbon');
});

test('a push after a reload merges with a newer cloud copy instead of replacing it', async ({ page }) => {
    await createTodo(page, 'kept here, deleted there');
    await createTodo(page, 'deleted here');
    await fireOnly(page);
    await goOffline(page);
    const doomed = (await page.evaluate(() => Storage.getTodos())).find(t => t.title === 'deleted here');
    await page.evaluate(id => Storage.deleteTodo(id), doomed.id);
    await createTodo(page, 'made offline');

    // Meanwhile an agent drops one to-do and adds another over MCP.
    await reload(page, { before: () => {
        const doc = __net.cloud.todos;
        doc.todos = doc.todos.filter(t => t.title !== 'kept here, deleted there');
        doc.todos.push({ id: 'agent-1', title: 'added by an agent', status: 'pending' });
    } });
    await pushed(page, 'todo');
    assert.deepEqual(await cloudTitles(page), ['added by an agent', 'made offline']);
    assert.deepEqual((await todoTitles(page)).sort(), ['added by an agent', 'made offline']);
});

test('a merge keeps an edit over the other side\'s delete, and this device\'s edit over the cloud\'s', async ({ page }) => {
    for (const title of ['both edit', 'edited here, deleted there', 'deleted here, edited there']) await createTodo(page, title);
    await fireOnly(page);
    const byTitle = Object.fromEntries((await page.evaluate(() => Storage.getTodos())).map(t => [t.title, t.id]));
    await goOffline(page);
    await page.evaluate(id => Storage.updateTodo(id, { notes: 'mine' }), byTitle['both edit']);
    await page.evaluate(id => Storage.updateTodo(id, { notes: 'mine' }), byTitle['edited here, deleted there']);
    await page.evaluate(id => Storage.deleteTodo(id), byTitle['deleted here, edited there']);

    await reload(page, { before: () => {
        const doc = __net.cloud.todos;
        doc.todos = doc.todos.filter(t => t.title !== 'edited here, deleted there');
        for (const t of doc.todos) t.notes = 'theirs';
    } });
    await pushed(page, 'todo');
    const notes = page => page.evaluate(async () => Object.fromEntries((await Storage.getTodos()).map(t => [t.title, t.notes])));
    const expected = { 'both edit': 'mine', 'edited here, deleted there': 'mine', 'deleted here, edited there': 'theirs' };
    assert.deepEqual(await notes(page), expected);
    assert.deepEqual(await page.evaluate(() => Object.fromEntries(__net.cloud.todos.todos.map(t => [t.title, t.notes]))), expected);
});

test('an edit made while a push reads the cloud copy is kept and goes in the next push', async ({ page }) => {
    await createTodo(page, 'first');
    await page.evaluate(r => __net.hold(r), POLL);
    const { timers } = await state(page);
    await page.evaluate(id => { window.__push = __timers.fire(id); }, timers[0].id);
    await page.waitForFunction(r => __net.heldCount(r) === 1, {}, POLL);
    // The cloud gains a to-do the read will bring back; the edit lands before it does.
    await page.evaluate(() => __net.cloud.todos.todos.push({ id: 'agent-1', title: 'added by an agent', status: 'pending' }));
    await createTodo(page, 'second');
    await page.evaluate(r => { __net.release(r); return window.__push; }, POLL);
    assert.equal(await page.evaluate(r => __net.count(r), SYNC), 0, 'the stale merge is dropped, not pushed');
    assert.deepEqual((await todoTitles(page)).sort(), ['first', 'second']);
    await fireOnly(page);
    assert.deepEqual(await cloudTitles(page), ['added by an agent', 'first', 'second']);
    assert.deepEqual((await todoTitles(page)).sort(), ['added by an agent', 'first', 'second']);
});

test("a failed push doesn't later pass the cloud's change off as this device's", async ({ page }) => {
    await createTodo(page, 'shared');
    await fireOnly(page);
    // Another device edits it (R1) while this one edits something else.
    await page.evaluate(() => { __net.cloud.todos.todos[0].notes = 'R1'; });
    await createTodo(page, 'mine');
    await page.evaluate(r => __net.respond(r, 500, { error: 'boom' }), SYNC);
    await fireOnly(page);
    const notesHere = async () => (await page.evaluate(() => Storage.getTodos())).find(t => t.title === 'shared').notes;
    assert.equal(await notesHere(), 'R1', 'the cloud side is taken in before the push');
    // The other device edits again (R2); the retry goes through.
    await page.evaluate(r => {
        __net.cloud.todos.todos[0].notes = 'R2';
        __net.respond(r, 200, { status: 'ok' });
    }, SYNC);
    await fireOnly(page);
    const body = await page.evaluate(r => __net.calls.filter(c => c.route === r).pop().body, SYNC);
    assert.equal(body.todos.find(t => t.title === 'shared').notes, 'R2');
    assert.equal(await notesHere(), 'R2');
});

test('another device writing between this push\'s read and write gets a 412, and the merge keeps both', async ({ page }) => {
    await createTodo(page, 'shared');
    await fireOnly(page);
    const shared = (await page.evaluate(() => Storage.getTodos()))[0].id;
    await page.evaluate(id => Storage.updateTodo(id, { notes: 'mine' }), shared);
    await createTodo(page, 'made here');
    await startHeldPush(page);
    // The other device read the same version and writes first.
    const theirs = await page.evaluate(() => {
        __net.writeElsewhere('todos', doc => {
            doc.todos.push({ id: 'other-1', title: 'made there', status: 'pending' });
        });
        return `v${__net.cloud.versions.todos}`;
    });
    await finishHeldPush(page, 200);
    const posts = await page.evaluate(r => __net.calls.filter(c => c.route === r).slice(-2), SYNC);
    assert.notEqual(posts[0].headers['X-Acquacotta-Version'], theirs, 'the first push named the version it read');
    assert.equal(posts[1].headers['X-Acquacotta-Version'], theirs, 'the stale push is refused and the merge pushed again');
    assert.deepEqual(await cloudTitles(page), ['made here', 'made there', 'shared']);
    assert.equal(await page.evaluate(() => __net.cloud.todos.todos.find(t => t.title === 'shared').notes), 'mine');
    assert.deepEqual((await todoTitles(page)).sort(), ['made here', 'made there', 'shared']);
    assert.equal((await state(page)).pending, false);
    assert.ok(posts.every(p => !('If-Match' in p.headers)), 'the proxies rewrite ETags; If-Match is never sent');
});

test('a push refused every time gives up after a few tries and stays pending for the retry', async ({ page }) => {
    await createTodo(page, 'write tests');
    await page.evaluate(r => __net.respond(r, 412, { error: 'changed elsewhere' }), SYNC);
    const before = await page.evaluate(r => __net.count(r), SYNC);
    await fireOnly(page);
    assert.equal(await page.evaluate(r => __net.count(r), SYNC) - before, 3);
    const s = await state(page);
    assert.equal(s.pending, true);
    assert.equal(s.failures, 1);
    assert.equal(s.timers.length, 1);
});

test('an empty cloud copy against a synced base deletes nothing, and the push restores it', async ({ page }) => {
    await createTodo(page, 'kept');
    await fireOnly(page);
    // The server lost or couldn't read the file: it answers an empty document.
    await page.evaluate(() => { __net.cloud.todos = { todos: [], lists: [] }; });
    await createTodo(page, 'new');
    await fireOnly(page);
    assert.deepEqual(await cloudTitles(page), ['kept', 'new']);
    assert.deepEqual((await todoTitles(page)).sort(), ['kept', 'new']);
});

// An edit between _beforeWrite and its debounce has no timer yet: a push that
// answers then must not clear the flag the edit just persisted.
const persistedPending = (page, kind) => page.evaluate(k => new Promise((resolve, reject) => {
    const open = indexedDB.open('acquacotta');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
        const get = open.result.transaction('sync_status').objectStore('sync_status').get(`pending_${k}`);
        get.onsuccess = () => { open.result.close(); resolve(!!get.result); };
    };
}), kind);

test('a to-do push answering mid-edit keeps the edit pending, in memory and on the device', async ({ page }) => {
    await createTodo(page, 'first');
    await startHeldPush(page);
    await page.evaluate(() => Storage._beforeWrite('todo'));
    await finishHeldPush(page, 200);
    assert.equal(await page.evaluate(() => Storage._todoSyncPending), true);
    assert.equal(await persistedPending(page, 'todo'), true);
});

test('a travel push answering mid-edit neither clears the flag nor writes over the edit', async ({ page }) => {
    const trip = await saveTrip(page, { name: 'London' });
    await page.evaluate(r => __net.hold(r), TRAVEL_SYNC);
    const timers = await page.evaluate(() => __timers.list());
    await page.evaluate(id => { window.__push = __timers.fire(id); }, timers[0].id);
    await page.waitForFunction(r => __net.heldCount(r) === 1, {}, TRAVEL_SYNC);
    await page.evaluate(() => Storage._beforeWrite('travel'));
    await page.evaluate((r, t) => {
        __net.respond(r, 200, { status: 'ok', trips: [{ ...t, room: 'from server' }], history: [] });
        __net.release(r);
        return window.__push;
    }, TRAVEL_SYNC, trip);
    assert.equal(await page.evaluate(() => Storage._travelSyncPending), true);
    assert.equal(await persistedPending(page, 'travel'), true);
    assert.equal(await page.evaluate(id => Storage.getTrip(id).then(t => t.room), trip.id), undefined, 'the local copy stands');
});

test('with no base yet, a to-do deleted offline stays deleted', async ({ page }) => {
    // As left by a version that kept no base: the to-dos and the cloud agree.
    const todos = [{ id: 't1', title: 'keep', status: 'pending' }, { id: 't2', title: 'delete offline', status: 'pending' }];
    await page.evaluate(rows => new Promise((resolve, reject) => {
        __net.cloud.todos = { todos: rows, lists: [] };
        sessionStorage.setItem('__cloud', JSON.stringify(__net.cloud));
        const open = indexedDB.open('acquacotta');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
            const tx = open.result.transaction('todos', 'readwrite');
            rows.forEach(r => tx.objectStore('todos').put(r));
            tx.oncomplete = () => { open.result.close(); resolve(); };
        };
    }), todos);
    await goOffline(page);
    await page.evaluate(() => Storage.deleteTodo('t2'));
    await reload(page);
    await pushed(page, 'todo');
    assert.deepEqual(await cloudTitles(page), ['keep']);
    assert.deepEqual(await todoTitles(page), ['keep']);
});

test("a merge's local writes and its base land together or not at all", async ({ page }) => {
    await createTodo(page, 'shared');
    await fireOnly(page);
    await page.evaluate(() => { __net.cloud.todos.todos[0].notes = 'R1'; });
    await createTodo(page, 'mine');
    // The local write of the cloud's R1 fails (quota, a closing page)
    const notes = await page.evaluate(async () => {
        const put = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function(record, ...rest) {
            if (this.name === 'todos' && record.notes === 'R1') throw new DOMException('full', 'QuotaExceededError');
            return put.call(this, record, ...rest);
        };
        try { await Storage.syncTodosToCloud(); } finally { IDBObjectStore.prototype.put = put; }
        return (await Storage.getTodos()).find(t => t.title === 'shared').notes;
    });
    assert.equal(notes, '', 'R1 never reached the local copy');
    // The other device moves on to R2; the retry must not push the stale copy over it.
    await page.evaluate(() => { __net.cloud.todos.todos[0].notes = 'R2'; });
    await page.evaluate(() => Storage.syncTodosToCloud());
    assert.equal(await page.evaluate(() => __net.cloud.todos.todos.find(t => t.title === 'shared').notes), 'R2');
});

const HISTORY = 'GET /api/rt/ticket/7/history';
const contents = history => (history || []).map(t => t.content);

test('an uncached ticket thread waits for RT, then is cached', async ({ page }) => {
    assert.deepEqual(contents(await page.evaluate(() => Storage.getTicketHistory('7'))), ['first']);
    const cached = await page.evaluate(() => Storage.getCached('ticket_history', '7'));
    assert.deepEqual(contents(cached), ['first']);
});

test('a cached ticket thread returns at once and onFresh gets the newer copy', async ({ page }) => {
    await page.evaluate(() => Storage.getTicketHistory('7'));
    await page.evaluate(r => {
        __net.respond(r, 200, { history: [{ id: 't1', content: 'first' }, { id: 't2', content: 'reply' }] });
        __net.hold(r);
        window.__fresh = [];
    }, HISTORY);
    // RT is held: the cached thread comes back without waiting for it.
    const shown = await page.evaluate(() => Storage.getTicketHistory('7', h => window.__fresh.push(h)));
    assert.deepEqual(contents(shown), ['first']);
    await page.evaluate(r => __net.release(r), HISTORY);
    await page.waitForFunction(() => window.__fresh.length === 1);
    assert.deepEqual(contents(await page.evaluate(() => window.__fresh[0])), ['first', 'reply']);
    assert.deepEqual(contents(await page.evaluate(() => Storage.getCached('ticket_history', '7'))), ['first', 'reply']);
});

test('an unchanged refresh does not call onFresh', async ({ page }) => {
    await page.evaluate(() => Storage.getTicketHistory('7'));
    await page.evaluate(() => { window.__fresh = 0; return Storage.getTicketHistory('7', () => window.__fresh++); });
    await page.waitForFunction(r => __net.count(r) === 2, {}, HISTORY);
    await page.evaluate(() => new Promise(r => requestAnimationFrame(r)));
    assert.equal(await page.evaluate(() => window.__fresh), 0);
});

test('a failed refresh keeps the cached thread', async ({ page }) => {
    await page.evaluate(() => Storage.getTicketHistory('7'));
    await page.evaluate(r => __net.respond(r, 502, { error: 'RT down' }), HISTORY);
    assert.deepEqual(contents(await page.evaluate(() => Storage.getTicketHistory('7'))), ['first']);
    await page.waitForFunction(r => __net.count(r) === 2, {}, HISTORY);
    assert.deepEqual(contents(await page.evaluate(() => Storage.getCached('ticket_history', '7'))), ['first']);
});

// The saved search and its recently closed tickets sync as two scopes.
const ACTIVE = 'GET /api/rt/sync?scope=active';
const CLOSED = 'GET /api/rt/sync?scope=closed';
const ticketStatuses = page => page.evaluate(async () =>
    Object.fromEntries((await Storage.getTickets()).map(t => [t.id, t.status])));

test('both ticket scopes land in the cache; each prunes only its own', async ({ page }) => {
    await page.evaluate((a, c) => {
        __net.respond(a, 200, { configured: true, tickets: [{ id: '1', status: 'open' }, { id: '2', status: 'stalled' }] });
        __net.respond(c, 200, { configured: true, tickets: [{ id: '3', status: 'resolved' }] });
    }, ACTIVE, CLOSED);
    assert.deepEqual(await page.evaluate(() => Storage.loadTicketsFromCloud()), { ok: true, configured: true });
    assert.deepEqual(await ticketStatuses(page), { 1: 'open', 2: 'stalled', 3: 'resolved' });

    // Ticket 2 is resolved in RT: it leaves the search and arrives in the closed scope.
    await page.evaluate((a, c) => {
        __net.respond(a, 200, { configured: true, tickets: [{ id: '1', status: 'open' }] });
        __net.respond(c, 200, { configured: true, tickets: [{ id: '2', status: 'resolved' }, { id: '3', status: 'resolved' }] });
    }, ACTIVE, CLOSED);
    await page.evaluate(() => Storage.loadTicketsFromCloud());
    assert.deepEqual(await ticketStatuses(page), { 1: 'open', 2: 'resolved', 3: 'resolved' });
});

test('a failed closed sync keeps the cached closed tickets and reports the error', async ({ page }) => {
    await page.evaluate((a, c) => {
        __net.respond(a, 200, { configured: true, tickets: [{ id: '1', status: 'open' }] });
        __net.respond(c, 200, { configured: true, tickets: [{ id: '3', status: 'resolved' }] });
    }, ACTIVE, CLOSED);
    await page.evaluate(() => Storage.loadTicketsFromCloud());
    await page.evaluate(c => __net.respond(c, 502, { error: 'RT said no' }), CLOSED);
    assert.deepEqual(await page.evaluate(() => Storage.loadTicketsFromCloud()), { ok: false, configured: true, error: 'RT said no' });
    assert.deepEqual(await ticketStatuses(page), { 1: 'open', 3: 'resolved' });
});

// Sign-out leaves nothing of the account behind for the next person on the device.
const goOffline = page => page.evaluate(() => window.dispatchEvent(new Event('offline')));
// Sign in as someone else in the same page, as the OAuth callback hands it over.
const signInAs = (page, email, extra = {}) => page.evaluate(async (e, x) => {
    sessionStorage.setItem('acquacotta_pending_auth', JSON.stringify({
        credentials: { token: `token-${e}`, user_email: e, ...x },
        settings: { spreadsheet_id: `sheet-${e}` },
    }));
    await Storage.init({ google_configured: true });
    await Storage.whenInitialSyncDone();
}, email, extra);
const everything = page => page.evaluate(async () => ({
    todos: (await Storage.getTodos()).map(t => t.title),
    lists: (await Storage.getTodoLists()).map(l => l.name),
    discussions: (await Storage.getDiscussions()).map(d => d.topic),
    trips: (await Storage.getTrips()).map(t => t.name),
    history: (await Storage.getTravelHistory()).length,
    tickets: (await Storage.getTickets()).map(t => t.id),
    thread: await Storage.getCached('ticket_history', '7'),
    social: await Storage.getCached('social_cache', 'channels'),
    pomodoros: (await Storage.getLocalPomodorosForMigration()).map(p => p.name),
}));
const NOTHING = { todos: [], lists: [], discussions: [], trips: [], history: 0, tickets: [], thread: null, social: null, pomodoros: [] };

// A's data on the device, all of it pushed, so sign-out has nothing to ask about.
async function fillAsA(page) {
    await page.evaluate(r => __net.respond(r, 200, { configured: true, tickets: [{ id: '1', status: 'open' }] }), ACTIVE);
    await page.evaluate(r => __net.respond(r, 200, { configured: true, tickets: [] }), CLOSED);
    // No trips in the answer: the server's merge is what was pushed
    await page.evaluate(r => __net.respond(r, 200, { status: 'ok', history: [] }), TRAVEL_SYNC);
    await page.evaluate(() => __net.respond('POST /api/discussions/sync', 200, { status: 'ok' }));
    await page.evaluate(() => __net.respond('POST /api/sheets/pomodoros', 200, { status: 'ok' }));
    await page.evaluate(async () => {
        await Storage.createTodoList({ name: 'A list' });
        await Storage.createTodo({ title: 'A todo' });
        await Storage.createDiscussion({ topic: 'A topic' });
        await Storage.saveTrip({ name: 'A trip' });
        await Storage.loadTicketsFromCloud();
        await Storage.getTicketHistory('7');
        await Storage.putCached('social_cache', 'channels', { integrations: ['a'] });
        await Storage.createManualPomodoro({ name: 'A pomodoro', type: 'Content', duration_minutes: 25,
            start_time: '2026-12-01T10:00:00.000Z', end_time: '2026-12-01T10:25:00.000Z' });
    });
    for (const { id } of await page.evaluate(() => __timers.list())) await page.evaluate(i => __timers.fire(i), id);
    await page.evaluate(() => Storage.syncToSheets());
    assert.deepEqual(await page.evaluate(() => Storage.unsyncedChanges()), []);
    const a = await everything(page);
    assert.deepEqual([a.todos, a.discussions, a.trips, a.tickets, a.pomodoros],
        [['A todo'], ['A topic'], ['A trip'], ['1'], ['A pomodoro']], 'A has data to lose');
}

test("sign-out A then sign-in B: none of A's data is shown or pushed", async ({ page }) => {
    await fillAsA(page);
    assert.deepEqual(await page.evaluate(() => Storage.logout()), { signedOut: true, unsynced: [] });
    assert.deepEqual(await everything(page), NOTHING, 'signed out, the device holds nothing of A');
    assert.equal(await page.evaluate(() => Storage.getAuthStatus().logged_in), false);
    assert.equal(await page.evaluate(() => Storage.getStoredSpreadsheetId()), null, 'no sheet id to pre-fill');

    const before = await page.evaluate(() => __net.calls.length);
    // B's cloud is B's own: the stub keeps one, which holds A's pushes
    await page.evaluate(() => { __net.cloud.todos = { todos: [], lists: [] }; __net.cloud.discussions = { discussions: [] }; });
    await signInAs(page, 'b@example.com');
    await page.evaluate(() => Storage.loadTodosFromCloud());
    assert.deepEqual(await everything(page), NOTHING, 'B sees nothing of A');
    await createTodo(page, 'B todo');
    await fireOnly(page);
    const pushes = await page.evaluate(n => __net.calls.slice(n).filter(c => c.body), before);
    assert.deepEqual(pushes.map(c => c.route), [SYNC], 'only B\'s own to-do push');
    assert.deepEqual(pushes[0].body.todos.map(t => t.title), ['B todo']);
    assert.deepEqual(pushes[0].body.lists, []);
});

test("signing in as another account clears the last one's data before loading", async ({ page }) => {
    // A never signed out (or sign-out couldn't clear): B's sign-in must not inherit it.
    await page.evaluate(() => Storage.logout({ force: true }));
    await signInAs(page, 'a@example.com', { pcloud_token: 'a-pcloud' });
    await fillAsA(page);
    await signInAs(page, 'b@example.com');
    assert.deepEqual(await everything(page), NOTHING);
    const creds = await page.evaluate(() => new Promise((resolve, reject) => {
        const open = indexedDB.open('acquacotta');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
            const get = open.result.transaction('auth').objectStore('auth').get('credentials');
            get.onsuccess = () => { open.result.close(); resolve(get.result); };
        };
    }));
    assert.equal(creds.user_email, 'b@example.com');
    assert.equal(creds.pcloud_token, undefined, "A's pCloud link does not carry over");
    assert.equal(await page.evaluate(() => Storage.getStoredSpreadsheetId()), 'sheet-b@example.com');
});

test('signing in again as the same account keeps its data', async ({ page }) => {
    await createTodo(page, 'mine');
    await fireOnly(page);
    await signInAs(page, 'test@example.com');
    assert.deepEqual(await todoTitles(page), ['mine']);
});

test('sign-out pushes an unsynced edit before clearing', async ({ page }) => {
    await createTodo(page, 'last edit');
    assert.deepEqual(await page.evaluate(() => Storage.logout()), { signedOut: true, unsynced: [] });
    const pushed = await page.evaluate(r => __net.calls.filter(c => c.route === r).pop().body, SYNC);
    assert.deepEqual(pushed.todos.map(t => t.title), ['last edit']);
    assert.deepEqual(await todoTitles(page), []);
    assert.deepEqual(await page.evaluate(() => __timers.list()), [], 'no debounce left to fire');
});

test('offline, sign-out keeps unsynced edits until told to drop them', async ({ page }) => {
    await goOffline(page);
    await createTodo(page, 'offline edit');
    await page.evaluate(() => Storage.createDiscussion({ topic: 'offline topic' }));
    const refused = await page.evaluate(() => Storage.logout());
    assert.deepEqual(refused, { signedOut: false, unsynced: ['todos', 'discussions'] });
    assert.deepEqual(await todoTitles(page), ['offline edit'], 'nothing cleared yet');
    assert.equal(await page.evaluate(() => Storage.getAuthStatus().logged_in), true);
    assert.equal(await page.evaluate(r => __net.count(r), SYNC), 0, 'offline: no push attempted');

    assert.deepEqual(await page.evaluate(() => Storage.logout({ force: true })),
        { signedOut: true, unsynced: ['todos', 'discussions'] });
    assert.deepEqual(await todoTitles(page), []);
    assert.equal(await page.evaluate(() => Storage._todoSyncPending), false);
});

test('after an offline reload, sign-out still sees the unpushed edits and asks first', async ({ page }) => {
    await goOffline(page);
    await createTodo(page, 'offline edit');
    await page.evaluate(() => Storage.createDiscussion({ topic: 'offline topic' }));
    await saveTrip(page, { name: 'Lisbon' });
    await reload(page, { offline: true });
    const refused = await page.evaluate(() => Storage.logout());
    assert.deepEqual(refused, { signedOut: false, unsynced: ['todos', 'discussions', 'trips'] });
    assert.deepEqual(await todoTitles(page), ['offline edit'], 'nothing cleared yet');

    // Dropped on purpose: the next page starts with nothing pending
    await page.evaluate(() => Storage.logout({ force: true }));
    await reload(page, { offline: true });
    assert.deepEqual(await page.evaluate(() => Storage.unsyncedChanges()), []);
});

test('a failed push at sign-out is reported, not dropped', async ({ page }) => {
    await createTodo(page, 'unsaved');
    await page.evaluate(r => __net.respond(r, 500, { error: 'boom' }), SYNC);
    assert.deepEqual(await page.evaluate(() => Storage.logout()), { signedOut: false, unsynced: ['todos'] });
    assert.deepEqual(await todoTitles(page), ['unsaved']);
});

test('a to-do load still in flight at sign-out does not refill the store', async ({ page }) => {
    await page.evaluate(r => {
        __net.respond(r, 200, { todos: [{ id: 'a1', title: "A's", status: 'pending' }], lists: [] });
        __net.hold(r);
        window.__load = Storage.loadTodosFromCloud();
    }, POLL);
    await page.waitForFunction(r => __net.heldCount(r) === 1, {}, POLL);
    await page.evaluate(() => Storage.logout());
    await page.evaluate(r => __net.release(r), POLL);
    assert.equal(await page.evaluate(() => window.__load), false);
    assert.deepEqual(await todoTitles(page), []);
});

// Signing in as another account clears the last one's queue only once it is pushed, or the user agrees.
const POMO_PUSH = 'POST /api/sheets/pomodoros';
const SETTINGS_PUSH = 'POST /api/sheets/settings';
const queueAsA = page => page.evaluate(async (p, st) => {
    __net.respond(p, 500, { error: 'down' });
    __net.respond(st, 500, { error: 'down' });
    await Storage.createManualPomodoro({ name: 'A pomodoro', type: 'Content', duration_minutes: 25,
        start_time: '2026-12-01T10:00:00.000Z', end_time: '2026-12-01T10:25:00.000Z' });
    await Storage.saveSetting('daily_minutes_goal', 120);
    await Storage.syncToSheets();
}, POMO_PUSH, SETTINGS_PUSH);
const pomodoroNames = page => page.evaluate(async () => (await Storage.getLocalPomodorosForMigration()).map(p => p.name));

test("another account's sign-in pushes the last one's queue with its credentials, then clears", async ({ page }) => {
    await queueAsA(page);
    assert.deepEqual(await page.evaluate(() => Storage.unsyncedChanges()), ['pomodoros', 'settings'], 'settings are named as settings');
    await page.evaluate((p, st) => { __net.respond(p, 200, { status: 'ok' }); __net.respond(st, 200, { status: 'ok' }); }, POMO_PUSH, SETTINGS_PUSH);
    const before = await page.evaluate(() => __net.calls.length);
    await signInAs(page, 'b@example.com');
    const pushed = await page.evaluate((n, p) => __net.calls.slice(n).filter(c => c.route === p), before, POMO_PUSH);
    assert.equal(pushed.length, 1);
    assert.equal(pushed[0].body._credentials.user_email, 'test@example.com', "pushed as A, to A's sheet");
    assert.equal(pushed[0].body._credentials.spreadsheet_id, 'test-sheet');
    assert.equal(await page.evaluate(() => Storage.getAccountSwitch()), null);
    assert.equal(await page.evaluate(() => Storage.getAuthStatus().email), 'b@example.com');
    assert.deepEqual(await pomodoroNames(page), []);
});

test("after an offline reload, another account's sign-in waits on the last one's unpushed edits", async ({ page }) => {
    await goOffline(page);
    await saveTrip(page, { name: 'Lisbon' });
    await createTodo(page, 'A todo');
    await reload(page, { offline: true });
    await signInAs(page, 'b@example.com');
    assert.deepEqual(await page.evaluate(() => Storage.getAccountSwitch()),
        { from: 'test@example.com', to: 'b@example.com', unsynced: ['todos', 'trips'] });
    assert.deepEqual(await todoTitles(page), ['A todo'], 'nothing cleared before the answer');
});

test("another account's sign-in pushes the last one's unpushed edits as it, then clears", async ({ page }) => {
    await createTodo(page, 'A todo');
    const before = await page.evaluate(() => __net.calls.length);
    await signInAs(page, 'b@example.com');
    const pushes = await page.evaluate((n, r) => __net.calls.slice(n).filter(c => c.route === r), before, SYNC);
    assert.equal(pushes.length, 1);
    assert.equal(pushes[0].body._credentials.user_email, 'test@example.com', 'pushed as A');
    assert.deepEqual(pushes[0].body.todos.map(t => t.title), ['A todo']);
    assert.equal(await page.evaluate(() => Storage.getAccountSwitch()), null);
    assert.deepEqual(await todoTitles(page), []);
    assert.deepEqual(await page.evaluate(() => Storage.unsyncedChanges()), [], "A's flags don't follow B");
    assert.deepEqual(await page.evaluate(() => __timers.list()), [], 'no retry left to run as B');
});

test("another account's sign-in waits for an answer when the last one's queue won't push", async ({ page }) => {
    await queueAsA(page);
    await signInAs(page, 'b@example.com');
    assert.deepEqual(await page.evaluate(() => Storage.getAccountSwitch()),
        { from: 'test@example.com', to: 'b@example.com', unsynced: ['pomodoros', 'settings'] });
    assert.equal(await page.evaluate(() => Storage.getAuthStatus().logged_in), false, 'nobody signed in while it asks');
    assert.deepEqual(await pomodoroNames(page), ['A pomodoro'], 'nothing cleared before the answer');

    await page.evaluate(() => Storage.confirmAccountSwitch());
    await page.evaluate(async () => { await Storage.init({ google_configured: true }); await Storage.whenInitialSyncDone(); });
    assert.equal(await page.evaluate(() => Storage.getAuthStatus().email), 'b@example.com');
    assert.deepEqual(await pomodoroNames(page), []);
    assert.deepEqual(await page.evaluate(() => Storage.unsyncedChanges()), []);
});

test("cancelling another account's sign-in keeps the last one signed in with its queue", async ({ page }) => {
    await queueAsA(page);
    await signInAs(page, 'b@example.com');
    await page.evaluate(() => Storage.cancelAccountSwitch());
    await page.evaluate(async () => { await Storage.init({ google_configured: true }); await Storage.whenInitialSyncDone(); });
    assert.equal(await page.evaluate(() => Storage.getAuthStatus().email), 'test@example.com');
    assert.deepEqual(await pomodoroNames(page), ['A pomodoro']);
});

test('the same account in another case is not a switch', async ({ page }) => {
    await createTodo(page, 'mine');
    await fireOnly(page);
    await signInAs(page, 'Test@Example.com');
    assert.deepEqual(await todoTitles(page), ['mine']);
});

test('an edit held for the first load stops sign-out, and is dropped with it when forced', async ({ page }) => {
    await page.evaluate(() => {
        Storage.holdEditsUntilFirstLoad(['todo']);
        window.__edit = Storage.createTodo({ title: 'held' }).then(() => 'written', e => e.message);
    });
    assert.deepEqual(await page.evaluate(() => Storage.logout()), { signedOut: false, unsynced: ['todos'] });
    assert.deepEqual(await page.evaluate(() => Storage.logout({ force: true })), { signedOut: true, unsynced: ['todos'] });
    assert.equal(await page.evaluate(() => window.__edit), 'signed out during the load');
    assert.deepEqual(await todoTitles(page), [], 'the held edit did not land after the clear');
});

test('a full sync in flight at sign-out does not refill the pomodoros', async ({ page }) => {
    const PULL = 'GET /api/sheets/pomodoros';
    await page.evaluate(r => {
        __net.respond(r, 200, [{ id: 'p1', name: "A's", start_time: '2026-12-01T10:00:00.000Z' }]);
        __net.hold(r);
        window.__sync = Storage.fullSync().then(() => 'done', e => e.message);
    }, PULL);
    await page.waitForFunction(r => __net.heldCount(r) === 1, {}, PULL);
    await page.evaluate(() => Storage.logout());
    await page.evaluate(r => __net.release(r), PULL);
    assert.equal(await page.evaluate(() => window.__sync), 'signed out during the load');
    assert.deepEqual(await pomodoroNames(page), []);
});

test("a store that won't clear at sign-out is cleared by the next account's sign-in", async ({ page }) => {
    await createTodo(page, "A's");
    await fireOnly(page);
    await page.evaluate(async () => {
        const clear = IDBObjectStore.prototype.clear;
        IDBObjectStore.prototype.clear = function() {
            if (this.name === 'todos') throw new Error('stuck');
            return clear.call(this);
        };
        try { window.__out = await Storage.logout(); } finally { IDBObjectStore.prototype.clear = clear; }
    });
    assert.deepEqual(await page.evaluate(() => window.__out), { signedOut: true, unsynced: [], uncleared: ['todos'] });
    assert.deepEqual(await todoTitles(page), ["A's"], 'the stuck store kept its data');
    await signInAs(page, 'b@example.com');
    assert.deepEqual(await todoTitles(page), [], 'B\'s sign-in cleared it first');
});

test("a store that won't clear at sign-out is cleared on the next load, signed out", async ({ page }) => {
    await createTodo(page, "A's");
    await fireOnly(page);
    await page.evaluate(async () => {
        const clear = IDBObjectStore.prototype.clear;
        IDBObjectStore.prototype.clear = function() {
            if (this.name === 'todos') throw new Error('stuck');
            return clear.call(this);
        };
        try { await Storage.logout(); } finally { IDBObjectStore.prototype.clear = clear; }
    });
    await page.evaluate(() => Storage.init({ google_configured: true }));
    assert.equal(await page.evaluate(() => Storage.getAuthStatus().logged_in), false);
    assert.deepEqual(await todoTitles(page), []);
});

test('a store left uncleared is retried on the next load even if the AUTH mark was lost', async ({ page }) => {
    await createTodo(page, "A's");
    await fireOnly(page);
    await page.evaluate(async () => {
        const clear = IDBObjectStore.prototype.clear;
        const put = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.clear = function() {
            if (this.name === 'todos') throw new Error('stuck');
            return clear.call(this);
        };
        IDBObjectStore.prototype.put = function(record, ...rest) {
            if (this.name === 'auth' && record && record.key === 'uncleared') throw new Error('auth broken');
            return put.call(this, record, ...rest);
        };
        try { await Storage.logout(); } finally {
            IDBObjectStore.prototype.clear = clear;
            IDBObjectStore.prototype.put = put;
        }
    });
    await page.evaluate(() => Storage.init({ google_configured: true }));
    assert.deepEqual(await todoTitles(page), []);
    assert.equal(await page.evaluate(() => localStorage.getItem('acquacotta_uncleared')), null);
});

// Each cloud path, held in flight across a sign-out, must not write the account back.
test('a travel, discussion or ticket load in flight at sign-out does not refill its store', async ({ page }) => {
    const held = ['GET /api/travel/sync?incremental=1', 'GET /api/discussions/sync', ACTIVE];
    await page.evaluate((h, c) => {
        __net.respond(h[0], 200, { trips: [{ id: 't1', name: "A's trip", items: [] }], history: [] });
        __net.respond(h[1], 200, { discussions: [{ id: 'd1', topic: "A's topic", status: 'open' }] });
        __net.respond(h[2], 200, { configured: true, tickets: [{ id: '1', status: 'open' }] });
        __net.respond(c, 200, { configured: true, tickets: [] });
        h.forEach(route => __net.hold(route));
        window.__loads = Promise.all([Storage.loadTravelFromCloud(), Storage.loadDiscussionsFromCloud(), Storage.loadTicketsFromCloud()]);
    }, held, CLOSED);
    await page.waitForFunction(h => h.every(r => __net.heldCount(r) === 1), {}, held);
    await page.evaluate(() => Storage.logout());
    await page.evaluate(h => { h.forEach(r => __net.release(r)); return window.__loads; }, held);
    const left = await everything(page);
    assert.deepEqual([left.trips, left.history, left.discussions, left.tickets], [[], 0, [], []]);
});

test('a pomodoro push in flight at sign-out does not recreate the queue or the pomodoro', async ({ page }) => {
    await page.evaluate(r => __net.hold(r), POMO_PUSH);
    await page.evaluate(() => { window.__made = Storage.createManualPomodoro({ name: 'A pomodoro', type: 'Content', duration_minutes: 25,
        start_time: '2026-12-01T10:00:00.000Z', end_time: '2026-12-01T10:25:00.000Z' }); });
    await page.waitForFunction(r => __net.heldCount(r) === 1, {}, POMO_PUSH);
    await page.evaluate(() => window.__made);
    await page.evaluate(() => Storage.logout({ force: true }));
    await page.evaluate(r => { __net.respond(r, 200, { status: 'ok' }); __net.release(r); }, POMO_PUSH);
    await page.evaluate(() => new Promise(r => requestAnimationFrame(r)));
    assert.deepEqual(await pomodoroNames(page), []);
    assert.deepEqual(await page.evaluate(() => Storage.unsyncedChanges()), [], 'no queue entry came back');
});

test('a to-do edited offline is marked pending and pushed on reconnect', async ({ page }) => {
    await goOffline(page);
    await createTodo(page, 'on the train');
    let s = await state(page);
    assert.equal(s.pending, true);
    assert.deepEqual(s.timers, [], 'no push scheduled while offline');
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await page.waitForFunction(r => __net.count(r) === 1, {}, SYNC);
    const pushed = await page.evaluate(r => __net.calls.find(c => c.route === r).body, SYNC);
    assert.deepEqual(pushed.todos.map(t => t.title), ['on the train']);
});

test('offline, a cached thread comes from IndexedDB and RT is not asked', async ({ page }) => {
    await page.evaluate(() => Storage.getTicketHistory('7'));
    await page.evaluate(() => window.dispatchEvent(new Event('offline')));
    assert.deepEqual(contents(await page.evaluate(() => Storage.getTicketHistory('7'))), ['first']);
    assert.equal(await page.evaluate(r => __net.count(r), HISTORY), 1);
});

test('offline with nothing cached, a thread is empty and RT is not asked', async ({ page }) => {
    await page.evaluate(() => window.dispatchEvent(new Event('offline')));
    assert.deepEqual(await page.evaluate(() => Storage.getTicketHistory('7')), []);
    assert.equal(await page.evaluate(r => __net.count(r), HISTORY), 0);
});

test('a v5 cached thread survives the upgrade and still serves offline', async ({ page }) => {
    // Leave the app's page so its connection closes, then build a v5 database.
    await page.goto(new URL('/blank', page.url()).href);
    await page.evaluate(() => new Promise((resolve, reject) => {
        const del = indexedDB.deleteDatabase('acquacotta');
        del.onerror = () => reject(del.error);
        del.onsuccess = () => {
            const open = indexedDB.open('acquacotta', 5);
            open.onupgradeneeded = () => {
                open.result.createObjectStore('ticket_history', { keyPath: 'id' })
                    .put({ id: '7', history: [{ id: 't1', content: 'from v5' }], cached_at: 1 });
            };
            open.onsuccess = () => { open.result.close(); resolve(); };
            open.onerror = () => reject(open.error);
        };
    }));
    await page.goto(new URL('/', page.url()).href, { waitUntil: 'load' });
    await page.evaluate(() => Storage.init({ google_configured: true }));
    await page.evaluate(() => window.dispatchEvent(new Event('offline')));
    assert.deepEqual(contents(await page.evaluate(() => Storage.getTicketHistory('7'))), ['from v5']);
});

test('a refresh still in flight at sign-out does not refill the cache', async ({ page }) => {
    await page.evaluate(() => Storage.getTicketHistory('7'));
    await page.evaluate(r => __net.hold(r), HISTORY);
    await page.evaluate(() => Storage.getTicketHistory('7'));
    await page.waitForFunction(r => __net.heldCount(r) === 1, {}, HISTORY);
    await page.evaluate(() => Storage.logout());
    await page.evaluate(r => __net.release(r), HISTORY);
    await page.evaluate(() => new Promise(r => requestAnimationFrame(r)));
    assert.equal(await page.evaluate(() => Storage.getCached('ticket_history', '7')), null);
});

test("Social's localStorage copy moves into IndexedDB on upgrade", async ({ page }) => {
    assert.deepEqual(await page.evaluate(() => Storage.getCached('social_cache', 'selection')), ['m1']);
    assert.equal(await page.evaluate(() => localStorage.getItem('acquacotta_social_selection')), null);
});

// Smoke tests for the storage files the sync tests above never reach
const POMO = {
    id: 'p1', name: 'say "hi"', type: 'Work', duration_minutes: 25,
    start_time: '2026-01-05T10:00:00.000Z', end_time: '2026-01-05T10:25:00.000Z',
};

test('smoke: pomodoros, settings and reports read back what was saved', async ({ page }) => {
    const seen = await page.evaluate(async pomo => {
        __net.respond('POST /api/sheets/pomodoros', 200, {});
        __net.respond('POST /api/sheets/settings', 200, {});
        await Storage.createManualPomodoro(pomo);
        await Storage.syncToSheets();  // let its push finish before the edit
        await Storage.updatePomodoro(pomo.id, { ...pomo, notes: 'edited' });
        await Storage.saveSettings({ smoke_setting: 7 });
        const page1 = await Storage.getPomodorosPage(10);
        const report = await Storage.getReport('day', '2026-01-05', 'UTC');
        const settings = await Storage.getSettings();
        await Storage.deletePomodoro(pomo.id);
        return { page1, report, settings, left: await Storage.getLocalPomodoroCount() };
    }, POMO);
    assert.deepEqual(seen.page1.pomodoros.map(p => [p.id, p.notes]), [['p1', 'edited']]);
    assert.equal(seen.report.total_minutes, 25);
    assert.equal(seen.settings.smoke_setting, 7);
    assert.ok(Object.keys(seen.settings).length > 2, 'the defaults fill in what was never saved');
    assert.equal(seen.left, 0);
});

test('smoke: old localStorage data moves in, exports as CSV, uploads and clears', async ({ page }) => {
    const seen = await page.evaluate(async pomo => {
        __net.respond('POST /api/sheets/pomodoros/batch', 200, { count: 1 });
        localStorage.setItem('acquacotta_pomodoros', JSON.stringify([pomo]));
        const moved = await Storage.migrateFromLocalStorage();
        const csv = await Storage.exportCSV();
        const uploaded = await Storage.migrateLocalToBackend();
        const cleared = await Storage.clearAllData();
        return { moved, csv, uploaded, cleared, left: await Storage.getLocalPomodoroCount() };
    }, POMO);
    assert.deepEqual(seen.moved, { migrated: 1 });
    assert.match(seen.csv.split('\n')[1], /^"p1","say ""hi""","Work",/);
    assert.deepEqual(seen.uploaded, { migrated: 1, skipped: 0 });
    assert.equal(seen.cleared, true);
    assert.equal(seen.left, 0);
});

test('smoke: Social calls return the answer, and the server\'s message on an error', async ({ page }) => {
    const seen = await page.evaluate(async () => {
        __net.respond('GET /api/social/config', 200, { configured: true });
        __net.respond('GET /api/social/integrations', 502, { error: 'Postiz is down' });
        const config = await Storage.getSocialConfig();
        const error = await Storage.getSocialIntegrations().then(() => null, e => e.message);
        return { config, error };
    });
    assert.deepEqual(seen, { config: { configured: true }, error: 'Postiz is down' });
});

(async () => {
    const send = (res, type, body) => { res.writeHead(200, { 'Content-Type': type }); res.end(body); };
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://localhost');
        if (url.pathname === '/') return send(res, 'text/html', PAGE);
        // Same origin, no storage.js: lets a test rebuild the database while nothing holds it open
        if (url.pathname === '/blank') return send(res, 'text/html', '<!DOCTYPE html><html><body></body></html>');
        if (url.pathname === '/stubs.js') {
            return send(res, 'text/javascript', fs.readFileSync(path.join(__dirname, 'storage_harness', 'stubs.js')));
        }
        if (SCRIPTS.includes(url.pathname)) {
            return send(res, 'text/javascript', fs.readFileSync(path.join(ROOT, url.pathname)));
        }
        res.writeHead(404);
        res.end();
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] });
    let failed = 0;
    for (const t of tests) {
        const context = await browser.createBrowserContext();
        try {
            const page = await context.newPage();
            // No network in the sandbox makes Chrome report offline; the pages only use 127.0.0.1.
            // A test reloads offline by setting __offline (see reload).
            await page.evaluateOnNewDocument(() => Object.defineProperty(navigator, 'onLine', { get: () => !sessionStorage.getItem('__offline'), configurable: true }));
            page.setDefaultTimeout(10000);
            const errors = [];
            page.on('pageerror', err => errors.push(err.message));
            await page.goto(baseUrl + '/', { waitUntil: 'load' });
            if (!t.opts.preAuth) {
                await signIn(page);
                assert.equal(await page.evaluate(() => Storage.getAuthStatus().logged_in), true, 'harness login did not take');
            }
            await t.fn({ page });
            assert.deepEqual(errors, [], 'page threw');
            console.log(`  ✓ ${t.name}`);
        } catch (e) {
            failed++;
            console.log(`  ✗ ${t.name}\n      ${e.message.split('\n').join('\n      ')}`);
        } finally {
            await context.close();
        }
    }
    await browser.close();
    server.close();
    console.log(`\nstorage.js sync tests: ${tests.length - failed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
})();
