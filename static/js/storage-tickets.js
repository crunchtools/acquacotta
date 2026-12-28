/**
 * The read-through cache for data a remote system owns, and RT tickets.
 *
 * Part of the Storage layer; storage.js explains how the files fit together.
 */

(function(global) {
    'use strict';

    const parts = global.StorageParts;
    const {
        STORES, state, getAllFromStore, getFromStore, putInStore, bulkPut, deleteFromStore,
        bulkDelete, authenticatedFetch, apiErrorMessage, sameAccount,
    } = parts;

    // Ticket sync proxies RT live; gunicorn's own worker timeout is 90s.
    const RT_SYNC_TIMEOUT_MS = 45000;

    // Replace one scope of the RT ticket cache with RT's copy: 'active' is the
    // saved search, 'closed' its recently resolved and rejected tickets. Each
    // drops only its own cached tickets RT no longer returns, so a resolved
    // ticket leaves the active scope and arrives in the closed one.
    async function syncTickets(scope) {
        const generation = state.cacheGeneration;
        try {
            // A stalled request must not leave the tab on "Loading…" forever;
            // on timeout we fall back to the cached tickets like any other error.
            const res = await authenticatedFetch(`/api/rt/sync?scope=${scope}`, { signal: AbortSignal.timeout(RT_SYNC_TIMEOUT_MS) });
            if (!res.ok) {
                return { ok: false, configured: true, error: await apiErrorMessage(res) };
            }
            const payload = await res.json();
            if (!payload.configured) return { ok: true, configured: false };
            const remote = payload.tickets || [];
            const closed = scope === 'closed';
            const local = await getAllFromStore(STORES.TICKETS);
            const remoteIds = new Set(remote.map(t => t.id));
            const toDelete = local
                .filter(t => global.AcquacottaUtils.rtStatusIsClosed(t.status) === closed && !remoteIds.has(t.id))
                .map(t => t.id);
            sameAccount(generation);
            await bulkDelete(STORES.TICKETS, toDelete);
            sameAccount(generation);
            await bulkPut({ [STORES.TICKETS]: remote });
            return { ok: true, configured: true };
        } catch (loadErr) {
            console.error(`RT ${scope} ticket load failed:`, loadErr);
            const error = loadErr.name === 'TimeoutError' ? 'RT took too long to respond' : loadErr.message;
            return { ok: false, configured: true, error };
        }
    }

    Object.assign(parts.api, {
        /**
         * Cache-first read of one record a remote system owns: the shared way a
         * plugin keeps its data local. Returns the cached value straight away and
         * refreshes in the background, passing the fresh value to onFresh when it
         * changed. With nothing cached it waits for the fetch; offline it returns
         * the cache, or null when there is none.
         * @param {string} storeName - a STORE_SCHEMA store with keyPath 'id'
         * @param {string} key - record id
         * @param {function(): Promise<*>} fetcher - loads the live value
         * @param {function(*)} [onFresh] - called with a newer value
         * @returns {Promise<*>}
         */
        readThrough: async function(storeName, key, fetcher, onFresh) {
            // Taken first: a sign-out during the cache read must still stop the write
            const generation = state.cacheGeneration;
            const cached = await getFromStore(storeName, key);
            if (generation !== state.cacheGeneration) return null;  // signed out during the read
            if (!state.isOnline) return cached ? cached.value : null;
            const refresh = fetcher().then(async value => {
                // Signed out mid-fetch: this belongs to the account that left
                if (generation !== state.cacheGeneration) throw new Error('signed out during refresh');
                await putInStore(storeName, { id: key, value, cached_at: Date.now() });
                return value;
            });
            if (!cached) return refresh;
            refresh.then(value => {
                if (!onFresh || JSON.stringify(value) === JSON.stringify(cached.value)) return;
                try {
                    onFresh(value);
                } catch (e) {
                    console.error(`${storeName}/${key}: onFresh failed on the refreshed copy:`, e);
                }
            }, e => console.warn(`${storeName}/${key}: refresh failed, showing the cached copy:`, e));
            return cached.value;
        },

        /**
         * The cached value of one read-through record, without refreshing it.
         * @param {string} storeName - a cache store (see STORE_SCHEMA)
         * @param {string} key - record id
         * @returns {Promise<*>} the value, or null when nothing is cached
         */
        getCached: async function(storeName, key) {
            const record = await getFromStore(storeName, key);
            return record ? record.value : null;
        },

        /**
         * Store one read-through record as { id, value, cached_at }.
         * @param {string} storeName - a cache store (see STORE_SCHEMA)
         * @param {string} key - record id
         * @param {*} value - what to cache; null or undefined deletes the record
         * @returns {Promise}
         */
        putCached: async function(storeName, key, value) {
            if (value === null || value === undefined) return deleteFromStore(storeName, key);
            return putInStore(storeName, { id: key, value, cached_at: Date.now() });
        },

        // RT Tickets — read-through cache. RT is the source of truth: we pull tickets
        // live from RT (through the server proxy) and cache them for offline reads;
        // we never push ticket data back to the cloud. Writes (reply/comment/status)
        // go straight to RT and are followed by a reload.

        getTickets: async function() {
            return await getAllFromStore(STORES.TICKETS);
        },

        getTicket: async function(id) {
            return await getFromStore(STORES.TICKETS, id);
        },

        // A cached ticket, else one fetched live by id (a deep link can name a
        // ticket outside the user's query). Not cached: the next sync would drop it.
        findTicket: async function(id) {
            const cached = await getFromStore(STORES.TICKETS, String(id));
            if (cached || !state.authStatus || !state.authStatus.logged_in || !state.isOnline) return cached || null;
            try {
                const res = await authenticatedFetch(`/api/rt/ticket/${encodeURIComponent(id)}`);
                return res.ok ? (await res.json()).ticket || null : null;
            } catch (e) {
                console.warn('Ticket lookup failed:', e);  // the dialog shows "Ticket #id" instead
                return null;
            }
        },

        // The saved search and its recently closed tickets sync side by side, so
        // the Tickets tab can filter by any RT status offline and at once.
        loadTicketsFromCloud: async function() {
            if (!state.authStatus || !state.authStatus.logged_in || !state.isOnline) return { ok: false, configured: true };
            const [active, closed] = await Promise.all([syncTickets('active'), syncTickets('closed')]);
            return !active.configured || !active.ok ? active : closed;
        },

        // History is cached per ticket so the thread serves offline. A cached
        // thread paints at once and onFresh gets RT's copy when it arrives.
        getTicketHistory: async function(id, onFresh) {
            const key = String(id);
            const history = await this.readThrough(STORES.TICKET_HISTORY, key, async () => {
                const res = await authenticatedFetch(`/api/rt/ticket/${encodeURIComponent(key)}/history`);
                if (!res.ok) throw new Error(await apiErrorMessage(res));
                return (await res.json()).history || [];
            }, onFresh);
            return history || [];
        },

        getRTConfig: async function() {
            const res = await authenticatedFetch('/api/rt/config');
            if (!res.ok) throw new Error(await apiErrorMessage(res));
            return await res.json();
        },

        saveRTConfig: async function(config) {
            const res = await authenticatedFetch('/api/rt/config', {
                method: 'POST',
                body: JSON.stringify(config)
            });
            if (!res.ok) throw new Error(await apiErrorMessage(res));
            return await res.json();
        },

        testRTConnection: async function() {
            const res = await authenticatedFetch('/api/rt/test', { method: 'POST', body: JSON.stringify({}) });
            if (!res.ok) throw new Error(await apiErrorMessage(res));
            return await res.json();
        },

        importRTHistory: async function() {
            const res = await authenticatedFetch('/api/rt/import', { method: 'POST', body: JSON.stringify({}) });
            if (!res.ok) throw new Error(await apiErrorMessage(res));
            return await res.json();
        },

        rtTicketAction: async function(id, action, payload) {
            const res = await authenticatedFetch(`/api/rt/ticket/${encodeURIComponent(id)}/${action}`, {
                method: 'POST',
                body: JSON.stringify(payload || {})
            });
            if (!res.ok) throw new Error(await apiErrorMessage(res));
            return await res.json();
        },
    });
})(this);
