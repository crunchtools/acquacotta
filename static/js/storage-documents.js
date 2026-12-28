/**
 * What Todos, Discussions and Travel share: pending flags, first-load gates, and the merging whole-document push.
 *
 * Part of the Storage layer; storage.js explains how the files fit together.
 */

(function(global) {
    'use strict';

    const parts = global.StorageParts;
    const {
        STORES, FIRST_LOAD_WAIT_MS, firstLoads, heldEdits, SYNCED_KINDS, DOCUMENTS, PUSH_ATTEMPTS,
        state, getAllFromStore, countInStore, getFromStore, putInStore, deleteFromStore, bulkWrite,
        authenticatedFetch, sameAccount,
    } = parts;

    // True when a Todos or Discussions document holds no records in any collection.
    function isEmptyDoc(kind, doc) {
        return Object.keys(DOCUMENTS[kind].stores).every(field => !(doc[field] || []).length);
    }

    // A record as text with its keys sorted, so equal records compare equal.
    function canonical(value) {
        return JSON.stringify(value, (key, v) => (v && typeof v === 'object' && !Array.isArray(v)
            ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]]))
            : v));
    }

    // Three-way merge of one collection by id against `base`, the cloud copy this
    // device last synced with. A record this device added or changed wins, else
    // the cloud's; a delete on either side holds unless the other side changed
    // the record. With no base nothing can be told deleted: both sides are kept,
    // this device's copy winning a clash.
    // Also returns the base to hold once the cloud's side is written locally:
    // the cloud's copy of every record this device didn't change, so a push
    // that then fails can't later pass the cloud's change off as this device's.
    function mergeById(local, cloud, base) {
        const mine = new Map(local.map(r => [r.id, r]));
        const theirs = new Map(cloud.map(r => [r.id, r]));
        const was = base ? new Map(base.map(r => [r.id, r])) : null;
        const merged = [];
        const seen = [];
        for (const id of new Set([...mine.keys(), ...theirs.keys()])) {
            const l = mine.get(id), c = theirs.get(id);
            if (!was) {
                merged.push(l || c);
                if (c && (!l || canonical(l) === canonical(c))) seen.push(c);
                continue;
            }
            const b = was.get(id);
            const localChanged = canonical(l) !== canonical(b);
            if (l && localChanged) merged.push(l);
            else if (c && (!localChanged || canonical(c) !== canonical(b))) merged.push(c);
            const kept = localChanged ? b : c;
            if (kept) seen.push(kept);
        }
        return { merged, seen };
    }

    Object.assign(parts.api, {
        // Every local edit to a synced plugin's records starts here: wait for its
        // first cloud load, then mark the edit pending BEFORE it is written, so no
        // load or poll lands between the write and the flag.
        _beforeWrite: async function(kind) {
            const first = firstLoads[kind];
            if (first) {
                const generation = state.cacheGeneration;
                heldEdits[kind] = (heldEdits[kind] || 0) + 1;
                let timer;
                try {
                    await Promise.race([first.done, new Promise(resolve => { timer = setTimeout(resolve, FIRST_LOAD_WAIT_MS); })]);
                } finally {
                    clearTimeout(timer);
                    heldEdits[kind]--;
                }
                // Signed out while held: the edit went with the account
                sameAccount(generation);
            }
            this._writes[kind] = (this._writes[kind] || 0) + 1;
            if (!state.authStatus || !state.authStatus.logged_in) return;
            // No base yet (this version never synced here): the copy as it stands
            // before this edit is the best one, so an offline delete counts as one
            if (DOCUMENTS[kind] && !await getFromStore(STORES.SYNC_STATUS, `base_${kind}`)) {
                const snapshot = {};
                for (const [field, store] of Object.entries(DOCUMENTS[kind].stores)) snapshot[field] = await getAllFromStore(store);
                await this._saveBase(kind, snapshot);
            }
            await this._setPending(kind, true);
        },

        _writes: {},

        // Flag a plugin's edits pending or pushed, in memory for the sync paths
        // and in IndexedDB for the next page. Both change in the same tick, so a
        // flag set by a later edit always lands after this one.
        _setPending: function(kind, on) {
            this[`_${kind}SyncPending`] = on;
            const key = `pending_${kind}`;
            return on ? putInStore(STORES.SYNC_STATUS, { key, value: true }) : deleteFromStore(STORES.SYNC_STATUS, key);
        },

        _restorePending: async function() {
            for (const kind of SYNCED_KINDS) {
                if (await getFromStore(STORES.SYNC_STATUS, `pending_${kind}`)) this[`_${kind}SyncPending`] = true;
            }
        },

        // Push every plugin's unpushed edits: at start-up, on reconnect and before
        // sign-out. Its loads skip while it is pending, so the push lands before
        // any pull. Resolves when every push has answered.
        _flushPending: function() {
            const push = { todo: 'syncTodosToCloud', discussion: 'syncDiscussionsToCloud', travel: 'syncTravelToCloud' };
            const pushes = [];
            for (const kind of SYNCED_KINDS) {
                if (!this[`_${kind}SyncPending`]) continue;
                clearTimeout(this[`_${kind}SyncTimer`]);
                pushes.push(this[push[kind]]());
            }
            return Promise.all(pushes);
        },

        // The cloud copy a full-replace document was last synced with (mergeById's base).
        _saveBase: function(kind, doc) {
            return putInStore(STORES.SYNC_STATUS, this._baseRecord(kind, doc));
        },

        // A load or poll's version of _pushDocument's guard: an empty cloud document
        // over a base or local copy that holds records is taken as unreadable, and
        // this device's copy left alone. A list emptied on purpose elsewhere comes
        // back from this device's next push instead of deleting everything here.
        _emptyOverLocal: async function(kind, cloud) {
            if (!isEmptyDoc(kind, cloud)) return false;
            const base = await getFromStore(STORES.SYNC_STATUS, `base_${kind}`);
            let held = base && !isEmptyDoc(kind, base.value);
            for (const store of Object.values(DOCUMENTS[kind].stores)) {
                held = held || (await countInStore(store)) > 0;
            }
            if (held) console.warn(`The cloud ${kind} document came back empty; keeping this device's copy`);
            return held;
        },

        _baseRecord: function(kind, doc) {
            const value = {};
            for (const field of Object.keys(DOCUMENTS[kind].stores)) value[field] = doc[field] || [];
            return { key: `base_${kind}`, value };
        },

        // Push a whole document (Todos, Discussions) without clobbering a newer
        // cloud copy: fetch it, merge it with this device's (mergeById), take the
        // cloud's side into the local store, then push the merge. The push names
        // the version it fetched (X-Acquacotta-Version, not If-Match: the proxies
        // rewrite ETags); when the cloud copy changed since,
        // the server answers 412 and this goes round again. Returns
        // { doc, settled }, or null when an edit landed during the merge (its own
        // push carries it). Throws when the push failed.
        _pushDocument: async function(kind) {
            const { route, stores, merged } = DOCUMENTS[kind];
            const generation = state.cacheGeneration;
            const writes = this._writes[kind];
            let changed = false;
            for (let attempt = 1; ; attempt++) {
                const res = await authenticatedFetch(route);
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                // A server from before conditional writes sends no version; push blind
                const version = res.headers.get('X-Acquacotta-Version');
                let cloud = await res.json();
                const base = await getFromStore(STORES.SYNC_STATUS, `base_${kind}`);
                // The server answers a missing or unreadable file as an empty document.
                // Against a base that held records, take it as unreadable, not as
                // everything deleted elsewhere: push this device's copy over it.
                if (base && isEmptyDoc(kind, cloud) && !isEmptyDoc(kind, base.value)) {
                    console.warn(`The cloud ${kind} document came back empty; keeping this device's copy`);
                    cloud = base.value;
                }
                const doc = {};
                const seen = {};
                const deltas = [];
                for (const [field, store] of Object.entries(stores)) {
                    const local = await getAllFromStore(store);
                    ({ merged: doc[field], seen: seen[field] } = mergeById(local, cloud[field] || [], base && base.value[field]));
                    const byId = new Map(local.map(r => [r.id, canonical(r)]));
                    const ids = new Set(doc[field].map(r => r.id));
                    const puts = doc[field].filter(r => byId.get(r.id) !== canonical(r));
                    const drops = local.filter(r => !ids.has(r.id)).map(r => r.id);
                    if (puts.length || drops.length) deltas.push([store, puts, drops]);
                }
                if (writes !== this._writes[kind]) return null;
                sameAccount(generation);
                // Same tick as the check, so an edit's own write lands after these
                // With the base they imply, in one transaction: a base ahead of the
                // local copy would pass a stale record off as this device's edit
                const deletes = {}, puts = { [STORES.SYNC_STATUS]: [this._baseRecord(kind, seen)] };
                for (const [store, put, drop] of deltas) {
                    deletes[store] = drop;
                    puts[store] = put;
                }
                await bulkWrite(deletes, puts);
                changed = changed || deltas.length > 0;
                const headers = version ? { 'X-Acquacotta-Version': version } : {};
                const pushed = await authenticatedFetch(route, { method: 'POST', headers, body: JSON.stringify(doc) });
                // Written elsewhere since the fetch: the cloud's side is already
                // local, with the base to match, so the next merge keeps both
                if (pushed.status === 412 && attempt < PUSH_ATTEMPTS) continue;
                if (!pushed.ok) throw new Error(`HTTP ${pushed.status}`);
                sameAccount(generation);
                await this._saveBase(kind, doc);
                if (changed) window.dispatchEvent(new CustomEvent(merged));
                // Settled: no edit begun since the push started, written or not
                return { doc, settled: writes === this._writes[kind] };
            }
        },

        // Run a plugin's cloud load and settle its first-load gate, however it ends.
        // `ok` records whether this device has seen the cloud copy (or has none to
        // see, signed out), the condition for seeding defaults into an empty store.
        _settleLoad: async function(kind, load) {
            const first = firstLoads[kind];
            try {
                const result = await load();
                if (first && (result || (state.authStatus && !state.authStatus.logged_in))) first.ok = true;
                return result;
            } finally {
                // Before auth answers a load can't run: that one opens nothing.
                if (first && state.authStatus) first.settle();
            }
        },

        // Called at startup, before the cache paint makes the tabs editable.
        holdEditsUntilFirstLoad: function(kinds) {
            for (const kind of kinds) {
                if (firstLoads[kind]) continue;
                let settle;
                const done = new Promise(resolve => { settle = resolve; });
                firstLoads[kind] = { done, settle, ok: false };
            }
        },
    });
})(this);
