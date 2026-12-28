/**
 * Trips and their history.
 *
 * Part of the Storage layer; storage.js explains how the files fit together.
 */

(function(global) {
    'use strict';

    const parts = global.StorageParts;
    const {
        TRAVEL_SYNC_DEBOUNCE_MS, TRAVEL_WRITER_KEY, TRAVEL_HISTORY_KEEP, STORES, state,
        generateUUID, getAllFromStore, getFromStore, putInStore, bulkPut, deleteFromStore,
        bulkDelete, authenticatedFetch, sameAccount,
    } = parts;

    Object.assign(parts.api, {
        // Travel (trips with their itinerary; see travel_plugin.py)

        // crypto.randomUUID() needs a secure context; a LAN dev URL is plain http.
        newId: generateUUID,

        // Rows come out in the current shape (see utils normalizeTravelItem), so a
        // trip saved before the Type column reads the way the server now cleans it.
        _normalizeTrip: function(trip) {
            return trip && { ...trip, items: (trip.items || []).map(global.AcquacottaUtils.normalizeTravelItem) };
        },

        getTrips: async function() {
            const trips = (await getAllFromStore(STORES.TRIPS)).map(t => this._normalizeTrip(t));
            return trips.sort((a, b) => (a.start_date || '9999').localeCompare(b.start_date || '9999')
                || (a.name || '').localeCompare(b.name || ''));
        },

        getTrip: async function(id) {
            return this._normalizeTrip(await getFromStore(STORES.TRIPS, id));
        },

        // Create or replace a whole trip (its itinerary included) and log the change
        // locally. The server writes the real history entry when the sync lands.
        // `reverts` names the history entry this save undoes (see undoTravelEntry).
        saveTrip: async function(trip, { reverts = null } = {}) {
            await this._beforeWrite('travel');
            const before = trip.id ? this._normalizeTrip(await getFromStore(STORES.TRIPS, trip.id)) : null;
            const now = new Date().toISOString();
            const record = { status: 'planned', on_family_calendar: true, items: [], ...trip,
                id: trip.id || generateUUID(), created_at: trip.created_at || now, updated_at: now };
            await putInStore(STORES.TRIPS, record);
            await this._logTravelChange(before ? 'update' : 'create', before, record, reverts);
            this._debounceTravelSync();
            return record;
        },

        deleteTrip: async function(id, { reverts = null } = {}) {
            await this._beforeWrite('travel');
            const before = await getFromStore(STORES.TRIPS, id);
            if (!before) return { status: 'ok' };
            await deleteFromStore(STORES.TRIPS, id);
            await this._logTravelChange('delete', before, null, reverts);
            this._debounceTravelSync();
            return { status: 'ok' };
        },

        // Undo one history entry here, offline or not; the sync carries it to the
        // server, which records it in its own log. Returns { error } when the
        // entry can't be undone because something it touched changed again.
        // `fallback` is an older entry loaded on demand (getOlderTravelHistory),
        // used when the id isn't in the store.
        undoTravelEntry: async function(entryId, fallback = null) {
            const entry = (await getFromStore(STORES.TRAVEL_HISTORY, entryId)) || fallback;
            if (!entry) return { error: 'That change is no longer in the history.' };
            const current = await getFromStore(STORES.TRIPS, entry.trip_id);
            if (entry.action === 'create') {
                if (!current) return { error: 'That trip is already deleted.' };
                await this.deleteTrip(entry.trip_id, { reverts: entryId });
                return {};
            }
            if (entry.action === 'delete') {
                if (current) return { error: 'That trip exists again.' };
                await this.saveTrip(entry.snapshot, { reverts: entryId });
                return {};
            }
            if (!current) return { error: 'That trip was deleted since. Undo the delete first.' };
            const result = global.AcquacottaUtils.revertTrip(current, entry);
            if (result.error) return result;
            await this.saveTrip(result.trip, { reverts: entryId });
            return {};
        },

        getTravelHistory: async function(tripId) {
            const entries = await getAllFromStore(STORES.TRAVEL_HISTORY);
            return entries.filter(e => !tripId || e.trip_id === tripId)
                .sort((a, b) => (b.at || '').localeCompare(a.at || ''));
        },

        // The same shape as the server's entries (travel_plugin._append_history),
        // marked pending; works signed out, where it is the only history there is.
        _logTravelChange: async function(action, before, after, reverts = null) {
            const trip = after || before;
            const changes = action === 'update' ? global.AcquacottaUtils.diffTrip(before, after) : [];
            if (action === 'update' && !changes.length) return;
            await putInStore(STORES.TRAVEL_HISTORY, {
                id: generateUUID(), at: new Date().toISOString(), source: 'this device', pending: true,
                action, trip_id: trip.id, trip_name: trip.name || '', changes,
                snapshot: action === 'update' ? null : trip, reverts
            });
        },

        // Take in the server's history: pending entries go (the server now holds
        // them), a reset replaces the server entries, else the payload extends them.
        // Then trim to the newest TRAVEL_HISTORY_KEEP of the chain, so what is held
        // stays a contiguous tail (see _travelBase).
        _mergeTravelHistory: async function(history, reset, generation) {
            const local = await getAllFromStore(STORES.TRAVEL_HISTORY);
            const drop = local.filter(e => reset || e.pending).map(e => e.id);
            sameAccount(generation);
            await bulkDelete(STORES.TRAVEL_HISTORY, drop);
            sameAccount(generation);
            await bulkPut({ [STORES.TRAVEL_HISTORY]: history || [] });
            const server = (await getAllFromStore(STORES.TRAVEL_HISTORY)).filter(e => !e.pending && e.hash);
            if (server.length <= TRAVEL_HISTORY_KEEP) return;
            const byHash = new Map(server.map(e => [e.hash, e]));
            const prevs = new Set(server.map(e => e.prev));
            const keep = new Set();
            let entry = server.find(candidate => !prevs.has(candidate.hash));
            while (entry && keep.size < TRAVEL_HISTORY_KEEP) {
                keep.add(entry.id);
                entry = byHash.get(entry.prev);
            }
            sameAccount(generation);
            await bulkDelete(STORES.TRAVEL_HISTORY, server.filter(e => !keep.has(e.id)).map(e => e.id));
        },

        // A page of entries older than `beforeId` (newest first) for the history
        // view. Kept out of the store, which holds only a contiguous tail.
        getOlderTravelHistory: async function(tripId, beforeId, q = '') {
            const params = `before=${encodeURIComponent(beforeId)}&trip_id=${encodeURIComponent(tripId || '')}&q=${encodeURIComponent(q)}&limit=50`;
            const res = await authenticatedFetch(`/api/travel/history?${params}`);
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const payload = await res.json();
            return { entries: payload.entries || [], more: !!payload.more };
        },

        _travelSyncTimer: null,
        _travelSyncFailures: 0,

        _debounceTravelSync: function() {
            if (this._travelSyncTimer) clearTimeout(this._travelSyncTimer);
            if (!state.authStatus || !state.authStatus.logged_in) return;
            this._travelSyncPending = true;
            if (!state.isOnline) return;
            this._travelSyncTimer = setTimeout(() => this.syncTravelToCloud(), TRAVEL_SYNC_DEBOUNCE_MS);
        },

        // This tab's id on the server's history entries, so its own earlier writes
        // never count as changes it hasn't seen. Kept for the tab's life, reloads too.
        _travelWriter: function() {
            if (!this._writerId) {
                try { this._writerId = sessionStorage.getItem(TRAVEL_WRITER_KEY); } catch (e) { console.warn('No sessionStorage for the travel writer id (kept in memory):', e); }
                if (!this._writerId) {
                    this._writerId = generateUUID();
                    try { sessionStorage.setItem(TRAVEL_WRITER_KEY, this._writerId); } catch (e) { console.warn('Could not keep the travel writer id across reloads:', e); }
                }
            }
            return this._writerId;
        },

        // The newest entry of the server's history this device holds: the one no
        // other entry names as its `prev`. Null before the first pull.
        _travelBase: async function() {
            const server = (await getAllFromStore(STORES.TRAVEL_HISTORY)).filter(e => !e.pending && e.hash);
            const prevs = new Set(server.map(e => e.prev));
            const newest = server.find(e => !prevs.has(e.hash));
            return newest ? newest.id : null;
        },

        // Push the trips with the history this device has seen; the server lays
        // them over what it holds without undoing changes made since (an agent's
        // over MCP, another tab's) and sends the merged trips back.
        syncTravelToCloud: async function() {
            this._travelSyncTimer = null;
            if (!state.authStatus || !state.authStatus.logged_in || !state.isOnline) return;
            const generation = state.cacheGeneration;
            const writes = this._writes.travel;
            try {
                const trips = await getAllFromStore(STORES.TRIPS);
                const res = await authenticatedFetch('/api/travel/sync', {
                    method: 'POST',
                    body: JSON.stringify({ trips, base: await this._travelBase(), writer: this._travelWriter(), incremental: true })
                });
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                const payload = await res.json();
                // An edit made while this was in flight (begun, if not yet written or
                // queued) keeps the local copy and its pending entries until the next
                // sync, which carries it.
                if (!this._travelSyncTimer && writes === this._writes.travel) {
                    const merged = payload.trips || trips;
                    const mergedIds = new Set(merged.map(t => t.id));
                    sameAccount(generation);
                    // Same tick as the check, so an edit's own write lands after these
                    await Promise.all([
                        bulkDelete(STORES.TRIPS, trips.filter(t => !mergedIds.has(t.id)).map(t => t.id)),
                        bulkPut({ [STORES.TRIPS]: merged }),
                    ]);
                    await this._mergeTravelHistory(payload.history, payload.reset, generation);
                    this._lastTravelSignature = this._travelSignature(merged);
                    if (writes === this._writes.travel) await this._setPending('travel', false);
                    if (this._travelSignature(trips) !== this._lastTravelSignature) {
                        window.dispatchEvent(new CustomEvent('acquacotta-travel-merged'));
                    }
                }
                this._travelSyncFailures = 0;
            } catch (e) {
                this._travelSyncFailures = (this._travelSyncFailures || 0) + 1;
                const delay = global.AcquacottaUtils.syncRetryDelay(this._travelSyncFailures);
                console.error(`Travel sync to cloud failed, retrying in ${Math.round(delay / 1000)}s:`, e);
                if (!this._travelSyncTimer) {
                    this._travelSyncTimer = setTimeout(() => this.syncTravelToCloud(), delay);
                }
            }
        },

        _travelSignature: function(trips) {
            const rows = trips.map(t => { const { updated_at, created_at, ...rest } = t; return rest; })
                .sort((a, b) => (a.id < b.id ? -1 : 1));
            return JSON.stringify(rows);
        },

        seedTravelSignature: async function() {
            this._lastTravelSignature = this._travelSignature(await getAllFromStore(STORES.TRIPS));
        },

        // Pull the cloud copy (trips and history). With `onlyIfChanged`, skip the
        // write when the trips match the last known signature (the 30s poll).
        loadTravelFromCloud: async function(options) {
            return this._settleLoad('travel', () => this._loadTravelFromCloud(options));
        },

        _loadTravelFromCloud: async function({ onlyIfChanged = false } = {}) {
            if (!state.authStatus || !state.authStatus.logged_in || !state.isOnline) return false;
            if (this._travelSyncPending) return false;  // don't clobber an unsynced local edit
            const generation = state.cacheGeneration;
            try {
                const base = await this._travelBase();
                const res = await authenticatedFetch('/api/travel/sync?incremental=1' + (base ? '&base=' + encodeURIComponent(base) : ''));
                if (!res.ok) return false;
                if (this._travelSyncPending) return false;
                const payload = await res.json();
                const remote = payload.trips || [];
                const sig = this._travelSignature(remote);
                if (onlyIfChanged && sig === this._lastTravelSignature) return false;
                const local = await getAllFromStore(STORES.TRIPS);
                if (this._travelSyncPending) return false;
                const remoteIds = new Set(remote.map(t => t.id));
                sameAccount(generation);
                await bulkDelete(STORES.TRIPS, local.filter(t => !remoteIds.has(t.id)).map(t => t.id));
                sameAccount(generation);
                await bulkPut({ [STORES.TRIPS]: remote });
                await this._mergeTravelHistory(payload.history, payload.reset, generation);
                this._lastTravelSignature = sig;
                return true;
            } catch (e) {
                console.error('Travel load from cloud failed:', e);
                return false;
            }
        },
    });
})(this);
