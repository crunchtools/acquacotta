/**
 * Acquacotta Storage Layer - IndexedDB Implementation
 *
 * Provides a unified interface for data storage using IndexedDB:
 * - Demo mode: Browser IndexedDB only
 * - Logged in: Browser IndexedDB + sync to/from Google Sheets
 *
 * The server is stateless - it only proxies API calls to Google Sheets.
 * All user data lives in the browser's IndexedDB and optionally in their Google Sheets.
 *
 * Credit: kirkjerk (original idea for browser-side storage)
 */

(function(global) {
    'use strict';

    // IndexedDB configuration
    const DB_NAME = 'acquacotta';
    const DB_VERSION = 8;  // Bumped for the trips and travel_history stores

    // Debounce window before a local change is pushed to the cloud backend.
    const DISCUSSION_SYNC_DEBOUNCE_MS = 2000;
    const TRAVEL_SYNC_DEBOUNCE_MS = 2000;
    const TRAVEL_WRITER_KEY = 'acquacotta-travel-writer';
    const TRAVEL_HISTORY_KEEP = 500;  // server entries held locally; older ones load on demand

    // sessionStorage handoff key the OAuth callback writes a pending login to
    const PENDING_AUTH_KEY = 'acquacotta_pending_auth';

    // Object store names
    const STORES = {
        POMODOROS: 'pomodoros',
        SETTINGS: 'settings',
        SYNC_QUEUE: 'sync_queue',
        SYNC_STATUS: 'sync_status',
        AUTH: 'auth',
        TODOS: 'todos',
        TODO_LISTS: 'todo_lists',
        DISCUSSIONS: 'discussions',
        TICKETS: 'tickets',
        TICKET_HISTORY: 'ticket_history',
        SOCIAL_CACHE: 'social_cache',
        TRIPS: 'trips',
        TRAVEL_HISTORY: 'travel_history',
        UI_STATE: 'ui_state'
    };

    // Every object store, created by onupgradeneeded from this table. A plugin
    // with a tab names its stores in PLUGIN_METADATA["local_stores"] and
    // tests/test_plugin_local_stores.py checks each one is listed here.
    // `cache: true` marks a copy of data some other system owns (RT, Postiz):
    // safe to drop, so sign-out clears it rather than leave it for the next account.
    const STORE_SCHEMA = [
        { name: STORES.POMODOROS, keyPath: 'id', indexes: ['start_time', 'type', 'synced'] },
        { name: STORES.SETTINGS, keyPath: 'key' },
        { name: STORES.SYNC_QUEUE, keyPath: 'id', autoIncrement: true, indexes: ['created_at'] },
        { name: STORES.SYNC_STATUS, keyPath: 'key' },
        // OAuth credentials live here, which keeps the server stateless
        { name: STORES.AUTH, keyPath: 'key' },
        { name: STORES.TODOS, keyPath: 'id', indexes: ['list_id', 'status'] },
        { name: STORES.TODO_LISTS, keyPath: 'id' },
        { name: STORES.DISCUSSIONS, keyPath: 'id', indexes: ['person', 'status'] },
        // A trip holds its itinerary rows. The history is the server's log plus,
        // until the next sync replaces them, this device's own pending entries.
        { name: STORES.TRIPS, keyPath: 'id', indexes: ['start_date', 'status'] },
        { name: STORES.TRAVEL_HISTORY, keyPath: 'id', indexes: ['trip_id'] },
        { name: STORES.TICKETS, keyPath: 'id', indexes: ['queue', 'status'], cache: true },
        // Read-through records: { id, value, cached_at } (see readThrough)
        { name: STORES.TICKET_HISTORY, keyPath: 'id', cache: true },
        { name: STORES.SOCIAL_CACHE, keyPath: 'id', cache: true },
        // Where this device left each tab (the sub-tab memory in index.html).
        // Never synced; sign-out drops it with the cached ids it points at.
        { name: STORES.UI_STATE, keyPath: 'id', cache: true },
    ];

    // Social's Postiz copies lived in localStorage before v6; moved on upgrade.
    const LEGACY_SOCIAL_KEYS = {
        acquacotta_social_channels: 'channels',
        acquacotta_social_posts: 'posts',
        acquacotta_social_selection: 'selection',
    };

    // Default settings (mirrors backend defaults)
    const DEFAULT_SETTINGS = {
        timer_preset_1: 5,
        timer_preset_2: 10,
        timer_preset_3: 15,
        timer_preset_4: 25,
        short_break_minutes: 5,
        long_break_minutes: 15,
        pomodoros_until_long_break: 4,
        always_use_short_break: false,
        sound_enabled: true,
        notifications_enabled: true,
        pomodoro_types: [
            'Content',
            'Customer/Partner/Community',
            'Learn/Train',
            'Product',
            'PTO',
            'Queued',
            'Social Media',
            'Team',
            'Travel',
            'Unqueued'
        ],
        auto_start_after_break: false,
        tick_sound_during_breaks: false,
        bell_at_pomodoro_end: true,
        bell_at_break_end: true,
        show_notes_field: false,
        working_hours_start: '08:00',
        working_hours_end: '17:00',
        clock_format: 'auto',
        period_labels: 'auto',
        daily_minutes_goal: 300
    };

    // Sync configuration
    const SYNC_RETRY_DELAYS = [1000, 2000, 5000, 10000, 30000]; // Exponential backoff
    const MAX_SYNC_RETRIES = 5;

    // Storage location field names — each plugin declares its own in PLUGIN_METADATA.frontend_fields
    const LOCATION_FIELDS = ['spreadsheet_id', 'folder_id', 'pcloud_folder_path'];

    // Backend credentials that are not the Google identity — kept in the AUTH store
    // (ephemeral) next to it and sent with every request, never stored server-side.
    const BACKEND_CREDENTIAL_FIELDS = ['pcloud_token', 'pcloud_api_host'];

    // Once the page holds a synced plugin's edits (holdEditsUntilFirstLoad), they
    // wait for its first cloud load (#300). The tabs paint from the cache before
    // auth answers, and an edit made then would be overwritten by that load, or
    // (Todos and Discussions push a full replace) pushed over a newer cloud copy.
    // A load that never answers holds them this long at most; the pending flag
    // then keeps it off the edit.
    const FIRST_LOAD_WAIT_MS = 15000;
    const firstLoads = {};
    const heldEdits = {};  // Edits waiting on each first load; sign-out counts them

    // The plugins whose local edits push to the cloud. Each keeps its unpushed
    // edits flagged in SYNC_STATUS ('pending_<kind>') as well as in memory, so a
    // phone that kills the app offline can't let the next load overwrite them.
    const SYNCED_KINDS = ['todo', 'discussion', 'travel'];

    // Todos and Discussions push a whole document; these are its collections.
    const DOCUMENTS = {
        todo: { route: '/api/todos/sync', stores: { todos: STORES.TODOS, lists: STORES.TODO_LISTS }, merged: 'acquacotta-todos-merged' },
        discussion: { route: '/api/discussions/sync', stores: { discussions: STORES.DISCUSSIONS }, merged: 'acquacotta-discussions-merged' },
    };
    // A document push is conditional on the version it fetched; when another
    // device wrote in between it fetches, merges and pushes again, this many
    // times in all before it fails into the usual retry.
    const PUSH_ATTEMPTS = 3;

    // Storage state
    let db = null;
    let authStatus = null;
    let storedCredentials = null;  // OAuth credentials from IndexedDB (ephemeral)
    let cachedSpreadsheetId = null;  // Legacy alias — kept for backwards compat
    let cachedLocationFields = {};   // All plugin location fields from SETTINGS
    let isOnline = navigator.onLine;
    let syncInProgress = false;
    let cachedActivePlugin = null; // Active storage plugin metadata from /api/plugins
    let syncLockPromise = null;  // Promise-based lock to prevent race conditions
    let pendingSyncCount = 0;
    let lastSyncError = null;
    let initialSyncPromise = null;  // Background bidirectional sync started at login
    let cacheGeneration = 0;  // Bumped at sign-out so in-flight refreshes can't refill a cleared cache

    /**
     * Generate a UUID v4
     */
    function generateUUID() {
        return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
            const r = Math.random() * 16 | 0;
            const v = c === 'x' ? r : (r & 0x3 | 0x8);
            return v.toString(16);
        });
    }

    /**
     * Open IndexedDB database
     */
    function openDatabase() {
        if (db) return Promise.resolve(db);
        return new Promise((resolve, reject) => {
            const request = indexedDB.open(DB_NAME, DB_VERSION);

            request.onerror = () => {
                console.error('IndexedDB error:', request.error);
                reject(request.error);
            };

            request.onsuccess = () => {
                db = request.result;
                resolve(db);
            };

            request.onupgradeneeded = (event) => {
                const database = event.target.result;
                const tx = event.target.transaction;

                for (const def of STORE_SCHEMA) {
                    if (database.objectStoreNames.contains(def.name)) continue;
                    const store = database.createObjectStore(def.name, { keyPath: def.keyPath, autoIncrement: !!def.autoIncrement });
                    for (const index of def.indexes || []) store.createIndex(index, index, { unique: false });
                }

                // v5 cached a thread as { id, history }; readThrough reads { id, value }
                if (event.oldVersion === 5) {
                    tx.objectStore(STORES.TICKET_HISTORY).openCursor().onsuccess = e => {
                        const cursor = e.target.result;
                        if (!cursor) return;
                        const { id, history, cached_at } = cursor.value;
                        if (!('value' in cursor.value)) cursor.update({ id, value: history || [], cached_at: cached_at || Date.now() });
                        cursor.continue();
                    };
                }
                if (event.oldVersion < 6) {
                    const social = tx.objectStore(STORES.SOCIAL_CACHE);
                    const moved = [];
                    for (const [legacy, id] of Object.entries(LEGACY_SOCIAL_KEYS)) {
                        try {
                            const raw = localStorage.getItem(legacy);
                            if (raw) social.put({ id, value: JSON.parse(raw), cached_at: Date.now() });
                            moved.push(legacy);
                        } catch (e) {
                            console.warn(`Could not move ${legacy} out of localStorage:`, e);
                        }
                    }
                    // Only once IndexedDB has them: an aborted upgrade keeps the originals.
                    tx.addEventListener('complete', () => {
                        try {
                            moved.forEach(legacy => localStorage.removeItem(legacy));
                        } catch (e) {
                            console.warn('Could not remove the old Social cache from localStorage:', e);
                        }
                    });
                }
            };
        });
    }

    /**
     * Generic IndexedDB transaction helper
     */
    function dbTransaction(storeName, mode, callback) {
        return new Promise((resolve, reject) => {
            if (!db) {
                reject(new Error('Database not initialized'));
                return;
            }
            const transaction = db.transaction(storeName, mode);
            const store = transaction.objectStore(storeName);

            try {
                const request = callback(store);
                if (request && request.onsuccess !== undefined) {
                    request.onsuccess = () => resolve(request.result);
                    request.onerror = () => reject(request.error);
                } else {
                    transaction.oncomplete = () => resolve(request);
                    transaction.onerror = () => reject(transaction.error);
                }
            } catch (e) {
                reject(e);
            }
        });
    }

    /**
     * Get all records from a store
     */
    function getAllFromStore(storeName) {
        return dbTransaction(storeName, 'readonly', (store) => store.getAll());
    }

    function countInStore(storeName) {
        return dbTransaction(storeName, 'readonly', (store) => store.count());
    }

    /**
     * Get records from a store index within a key range
     */
    function getRangeFromIndex(storeName, indexName, lower, upper) {
        return dbTransaction(storeName, 'readonly', (store) => {
            const index = store.index(indexName);
            let range = null;
            if (lower && upper) range = IDBKeyRange.bound(lower, upper);
            else if (lower) range = IDBKeyRange.lowerBound(lower);
            else if (upper) range = IDBKeyRange.upperBound(upper);
            return index.getAll(range);
        });
    }

    /**
     * Get a single record by key
     */
    function getFromStore(storeName, key) {
        return dbTransaction(storeName, 'readonly', (store) => store.get(key));
    }

    /**
     * Put a record into a store
     */
    function putInStore(storeName, record) {
        return dbTransaction(storeName, 'readwrite', (store) => store.put(record));
    }

    /**
     * Write many records across one or more stores in a SINGLE IndexedDB
     * transaction. Pass { [storeName]: [records], ... }; every record is put()
     * and the promise resolves once the whole transaction commits (or rejects
     * atomically). This replaces per-record putInStore loops on the sync path —
     * turning thousands of one-write transactions into a single commit — and makes
     * multi-store writes (e.g. todos + their lists) atomic. Stores whose array is
     * empty or missing are skipped; an all-empty call resolves without a transaction.
     */
    function bulkPut(recordsByStore) {
        const entries = Object.entries(recordsByStore).filter(([, records]) => records && records.length);
        if (entries.length === 0) return Promise.resolve();
        return new Promise((resolve, reject) => {
            if (!db) {
                reject(new Error('Database not initialized'));
                return;
            }
            const transaction = db.transaction(entries.map(([name]) => name), 'readwrite');
            transaction.oncomplete = () => resolve();
            transaction.onerror = () => reject(transaction.error);
            transaction.onabort = () => reject(transaction.error || new Error('bulkPut aborted'));
            for (const [name, records] of entries) {
                const store = transaction.objectStore(name);
                for (const record of records) store.put(record);
            }
        });
    }

    /**
     * Delete a record from a store
     */
    function deleteFromStore(storeName, key) {
        return dbTransaction(storeName, 'readwrite', (store) => store.delete(key));
    }

    /**
     * Delete many keys from one store in a single transaction.
     */
    // Deletes and puts across stores in one transaction: all land or none do.
    function bulkWrite(deletesByStore, putsByStore) {
        const names = [...new Set([...Object.keys(deletesByStore), ...Object.keys(putsByStore)])];
        if (names.length === 0) return Promise.resolve();
        return new Promise((resolve, reject) => {
            if (!db) {
                reject(new Error('Database not initialized'));
                return;
            }
            const transaction = db.transaction(names, 'readwrite');
            transaction.oncomplete = () => resolve();
            transaction.onerror = () => reject(transaction.error);
            transaction.onabort = () => reject(transaction.error || new Error('bulkWrite aborted'));
            try {
                for (const [name, keys] of Object.entries(deletesByStore)) keys.forEach(key => transaction.objectStore(name).delete(key));
                for (const [name, records] of Object.entries(putsByStore)) records.forEach(record => transaction.objectStore(name).put(record));
            } catch (e) {
                // Left alone, the requests already made would still commit
                transaction.abort();
                reject(e);
            }
        });
    }

    function bulkDelete(storeName, keys) {
        if (!keys || keys.length === 0) return Promise.resolve();
        return new Promise((resolve, reject) => {
            if (!db) {
                reject(new Error('Database not initialized'));
                return;
            }
            const transaction = db.transaction([storeName], 'readwrite');
            transaction.oncomplete = () => resolve();
            transaction.onerror = () => reject(transaction.error);
            transaction.onabort = () => reject(transaction.error || new Error('bulkDelete aborted'));
            const store = transaction.objectStore(storeName);
            for (const key of keys) store.delete(key);
        });
    }

    /**
     * Clear all records from a store
     */
    function clearStore(storeName) {
        return dbTransaction(storeName, 'readwrite', (store) => store.clear());
    }

    // Every store but AUTH holds the signed-in account's data (or a copy of it).
    const USER_STORES = STORE_SCHEMA.map(d => d.name).filter(name => name !== STORES.AUTH);

    // The account whose data the stores hold. Kept through sign-out, so the next
    // sign-in can tell whether it is the same person (see consumePendingAuth).
    const OWNER_KEY = 'owner';
    // Set when sign-out left a store uncleared; init retries until it clears.
    const UNCLEARED_KEY = 'uncleared';
    const UNCLEARED_LOCAL_KEY = 'acquacotta_uncleared';

    // Call right before each write a cloud load makes. A write already queued runs
    // before sign-out's clear; one after it would refill the cleared stores with
    // the account that left, so it throws instead.
    function sameAccount(generation) {
        if (generation !== cacheGeneration) throw new Error('signed out during the load');
    }

    // The plugins' storage location fields as SETTINGS holds them.
    async function loadLocationFields() {
        const fields = {};
        for (const field of LOCATION_FIELDS) {
            const setting = await getFromStore(STORES.SETTINGS, field);
            if (setting && setting.value) fields[field] = setting.value;
        }
        return fields;
    }

    // What the durable sync queue still holds: 'pomodoros', 'settings'.
    async function queuedKinds() {
        const queue = await getAllFromStore(STORES.SYNC_QUEUE);
        return [...new Set(queue.map(item => item.store))];
    }

    // The plugins whose edits a page left unpushed, as unsyncedChanges names them.
    const PENDING_NAMES = { todo: 'todos', discussion: 'discussions', travel: 'trips' };
    async function pendingKinds() {
        const kinds = [];
        for (const [kind, name] of Object.entries(PENDING_NAMES)) {
            if (await getFromStore(STORES.SYNC_STATUS, `pending_${kind}`)) kinds.push(name);
        }
        return kinds;
    }

    // Push the sync queue with an account's stored credentials, before another
    // account's sign-in clears it. Its credentials may have lapsed: whatever
    // doesn't go stays queued, for the caller to report. Only consumePendingAuth
    // calls this, first thing in init, so nothing else runs to see the borrowed
    // credentials.
    async function flushQueueAs(creds) {
        if (!creds || !creds.token || !isOnline) return;
        const saved = { storedCredentials, cachedLocationFields, authStatus };
        storedCredentials = creds;
        cachedLocationFields = await loadLocationFields();
        authStatus = { logged_in: true };
        try {
            await processSyncQueue();
            // Its unpushed to-dos, discussions and trips, from the page that left them
            await Storage._restorePending();
            await Storage._flushPending();
        } catch (e) {
            console.warn('Could not push the last account\'s queued changes:', e);
        } finally {
            // A failed push must not retry later as the next account
            for (const kind of SYNCED_KINDS) {
                clearTimeout(Storage[`_${kind}SyncTimer`]);
                Storage[`_${kind}SyncTimer`] = null;
                Storage[`_${kind}SyncPending`] = false;
            }
            ({ storedCredentials, cachedLocationFields, authStatus } = saved);
        }
    }

    // A sign-in that would clear another account's unsynced changes, held
    // until the page asks (see Storage.getAccountSwitch).
    let accountSwitch = null;

    // Empty every user store. Returns the stores that could not be cleared.
    async function clearUserStores() {
        const failed = [];
        for (const name of USER_STORES) {
            try {
                await clearStore(name);
            } catch (e) {
                console.warn(`Could not clear ${name}:`, e);
                failed.push(name);
            }
        }
        return failed;
    }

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

    /**
     * Load OAuth credentials from IndexedDB
     */
    async function loadCredentials() {
        try {
            const creds = await getFromStore(STORES.AUTH, 'credentials');
            if (creds) {
                storedCredentials = creds;
                return creds;
            }
        } catch (e) {
            console.error('Error loading credentials:', e);
        }
        return null;
    }

    /**
     * Consume a pending login handed off by the OAuth callback via sessionStorage.
     *
     * The callback used to write IndexedDB itself, duplicating the schema (store
     * list + DB version). When storage.js bumped the DB version, the callback's
     * lower hard-coded version threw VersionError and credentials were silently
     * dropped — login "succeeded" but the browser stayed logged out. To make
     * that impossible, the callback now only stashes {credentials, settings} in
     * sessionStorage; storage.js — the single owner of the IndexedDB schema —
     * writes them here using its own openDatabase(). One source of truth.
     */
    async function consumePendingAuth({ confirmed = false } = {}) {
        let pending;
        try {
            const raw = sessionStorage.getItem(PENDING_AUTH_KEY);
            if (!raw) return;
            pending = JSON.parse(raw);
        } catch (e) {
            console.error('Error reading pending auth:', e);
            return;
        }
        try {
            if (pending.credentials) {
                // Merge, don't replace: the Google flow hands back an identity and
                // the pCloud flow hands back a storage token, and each must survive
                // the other. Logout is what clears the record.
                let existing = await getFromStore(STORES.AUTH, 'credentials') || {};
                const email = pending.credentials.user_email;
                const owner = await getFromStore(STORES.AUTH, OWNER_KEY);
                const previous = (owner && owner.email) || existing.user_email;
                const sameEmail = (a, b) => a.toLowerCase() === b.toLowerCase();
                if (email && previous && !sameEmail(previous, email)) {
                    // Another account's data is on this device: none of it, its
                    // pCloud link included, may be shown to or pushed as this one.
                    // Its queued changes go first if they can; any that can't wait
                    // for the page to ask (confirmAccountSwitch) before the clear.
                    if (!confirmed) {
                        const theirs = existing.user_email && sameEmail(existing.user_email, previous) ? existing : null;
                        await flushQueueAs(theirs);
                        const unsynced = [...await queuedKinds(), ...await pendingKinds()];
                        if (unsynced.length) {
                            accountSwitch = { from: previous, to: email, unsynced };
                            return;
                        }
                    }
                    // Stop if it won't clear, rather than load over it. Any load
                    // started for the last account must not write after the clear.
                    cacheGeneration++;
                    const failed = await clearUserStores();
                    if (failed.length) throw new Error(`could not clear ${failed.join(', ')}`);
                    existing = {};
                }
                if (email) await putInStore(STORES.AUTH, { key: OWNER_KEY, email });
                await putInStore(STORES.AUTH, { ...existing, key: 'credentials', ...pending.credentials });
            }
            if (pending.settings) {
                for (const [key, value] of Object.entries(pending.settings)) {
                    await putInStore(STORES.SETTINGS, { key, value, synced: true });
                }
            }
        } catch (e) {
            console.error('Error persisting pending auth:', e);
            return;
        }
        // Only clear once safely written, so a mid-write failure can retry next load.
        try { sessionStorage.removeItem(PENDING_AUTH_KEY); } catch (e) { console.warn('Could not clear pending-auth sessionStorage key (non-fatal, will retry next load):', e); }
    }

    /**
     * Clear OAuth credentials (logout)
     */
    async function clearCredentials() {
        storedCredentials = null;
        // Rethrow so logout() knows the IndexedDB delete didn't happen — otherwise a
        // failed delete here leaves stale credentials that loadCredentials() would
        // read back as "still logged in" on the next page load.
        await deleteFromStore(STORES.AUTH, 'credentials');
    }

    /**
     * Make authenticated API call with stored credentials
     * Spreadsheet ID comes from SETTINGS (persistent), credentials from AUTH (ephemeral)
     */
    function _buildCredentialsPayload() {
        const payload = {
            token: storedCredentials.token,
            refresh_token: storedCredentials.refresh_token,
            token_uri: storedCredentials.token_uri,
            client_id: storedCredentials.client_id,
            client_secret: storedCredentials.client_secret,
            scopes: storedCredentials.scopes,
            user_email: storedCredentials.user_email,
        };
        // Non-Google backend credentials (e.g. the linked pCloud token), if any
        for (const field of BACKEND_CREDENTIAL_FIELDS) {
            if (storedCredentials[field]) payload[field] = storedCredentials[field];
        }
        // Include all cached location fields (spreadsheet_id, folder_id, etc.)
        Object.assign(payload, cachedLocationFields);
        return payload;
    }

    // Ticket sync proxies RT live; gunicorn's own worker timeout is 90s.
    const RT_SYNC_TIMEOUT_MS = 45000;
    // Drafting fetches a page and waits on Gemini; gunicorn allows 90s.
    const SOCIAL_TIMEOUT_MS = 85000;

    async function authenticatedFetch(url, options = {}) {
        if (!storedCredentials) {
            throw new Error('Not logged in');
        }
        const hasLocation = Object.values(cachedLocationFields).some(v => v);
        if (!hasLocation) {
            throw new Error('No storage location configured');
        }

        const method = (options.method || 'GET').toUpperCase();

        if (method === 'GET' || method === 'DELETE') {
            options.headers = options.headers || {};
            options.headers['X-Credentials'] = btoa(JSON.stringify(_buildCredentialsPayload()));
        } else {
            options.headers = options.headers || {};
            options.headers['Content-Type'] = 'application/json';
            const body = options.body ? JSON.parse(options.body) : {};
            body._credentials = _buildCredentialsPayload();
            options.body = JSON.stringify(body);
        }

        return fetch(url, options);
    }

    function authenticatedFetchRaw(url, options = {}) {
        return fetch(url, options);
    }

    // Pull the server's JSON {error} message off a failed response, falling back to
    // the HTTP status. Only parses JSON when the server says it's JSON (our API
    // always does), so there's no error to swallow on a non-JSON body.
    async function apiErrorMessage(res) {
        if ((res.headers.get('content-type') || '').includes('application/json')) {
            const body = await res.json();
            if (body && body.error) return body.error;
        }
        return `HTTP ${res.status}`;
    }

    // Replace one scope of the RT ticket cache with RT's copy: 'active' is the
    // saved search, 'closed' its recently resolved and rejected tickets. Each
    // drops only its own cached tickets RT no longer returns, so a resolved
    // ticket leaves the active scope and arrives in the closed one.
    async function syncTickets(scope) {
        const generation = cacheGeneration;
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

    /**
     * Fetch a /api/plugins endpoint with the user's credentials attached.
     *
     * These endpoints resolve the per-user storage backend from the request
     * credentials (spec 007). A bare fetch() leaves the server unable to tell who
     * is asking, so it answers with the default backend and rejects the storage
     * toggle as unauthenticated. Unlike authenticatedFetch this does not require a
     * storage location: switching backends is exactly the moment the new backend
     * has no location yet. Logged-out callers still get a valid generic answer,
     * which is what the pre-login settings view renders.
     */
    function pluginFetch(url, options = {}) {
        if (!storedCredentials) return fetch(url, options);

        const payload = _buildCredentialsPayload();
        const method = (options.method || 'GET').toUpperCase();
        options.headers = options.headers || {};

        if (method === 'GET' || method === 'DELETE') {
            options.headers['X-Credentials'] = btoa(JSON.stringify(payload));
        } else {
            options.headers['Content-Type'] = 'application/json';
            const body = options.body ? JSON.parse(options.body) : {};
            body._credentials = payload;
            options.body = JSON.stringify(body);
        }
        return fetch(url, options);
    }

    /**
     * Add to sync queue (with duplicate prevention)
     */
    async function addToSyncQueue(operation, store, recordId, data = null) {
        // First, remove any existing queue items for this record to prevent duplicates
        const existingQueue = await getAllFromStore(STORES.SYNC_QUEUE);
        for (const item of existingQueue) {
            if (item.store === store && item.record_id === recordId) {
                await deleteFromStore(STORES.SYNC_QUEUE, item.id);
            }
        }

        const queueItem = {
            operation: operation,  // 'create', 'update', 'delete'
            store: store,
            record_id: recordId,
            data: data,
            created_at: new Date().toISOString(),
            retries: 0
        };
        await putInStore(STORES.SYNC_QUEUE, queueItem);
        await updatePendingCount();
    }

    /**
     * Update pending sync count
     */
    async function updatePendingCount() {
        const queue = await getAllFromStore(STORES.SYNC_QUEUE);
        pendingSyncCount = queue.length;
        dispatchSyncStatusEvent();
    }

    /**
     * Dispatch sync status event for UI updates
     */
    function dispatchSyncStatusEvent() {
        window.dispatchEvent(new CustomEvent('acquacotta-sync-status', {
            detail: {
                syncing: syncInProgress,
                pending: pendingSyncCount,
                online: isOnline,
                error: lastSyncError,
                loggedIn: authStatus && authStatus.logged_in
            }
        }));
    }

    /**
     * Calculate report statistics
     */
    function calculateReportStats(pomodoros, dates, timezone) {
        const totalMinutes = pomodoros.reduce((sum, p) => sum + p.duration_minutes, 0);
        const totalCount = pomodoros.length;

        // Group by type
        const byType = {};
        pomodoros.forEach(p => {
            byType[p.type] = (byType[p.type] || 0) + p.duration_minutes;
        });

        // Daily totals — group by date in the app timezone, not UTC date prefix
        const dailyTotals = dates.map(dayStr => {
            const dayPomodoros = pomodoros.filter(p => {
                const localDate = new Date(p.start_time).toLocaleDateString('en-CA', { timeZone: timezone });
                return localDate === dayStr;
            });
            return {
                date: dayStr,
                minutes: dayPomodoros.reduce((sum, p) => sum + p.duration_minutes, 0),
                count: dayPomodoros.length
            };
        });

        return {
            total_minutes: totalMinutes,
            total_pomodoros: totalCount,
            by_type: byType,
            daily_totals: dailyTotals
        };
    }

    /**
     * Sync a single operation to Google Sheets
     */
    async function syncOperationToSheets(queueItem) {
        const { operation, store, record_id, data } = queueItem;

        if (store !== 'pomodoros' && store !== 'settings') {
            return true; // Unknown store, skip
        }

        try {
            if (store === 'pomodoros') {
                if (operation === 'create') {
                    const res = await authenticatedFetch('/api/sheets/pomodoros', {
                        method: 'POST',
                        body: JSON.stringify(data)
                    });
                    if (!res.ok) throw new Error(`HTTP ${res.status}`);
                } else if (operation === 'update') {
                    const res = await authenticatedFetch(`/api/sheets/pomodoros/${record_id}`, {
                        method: 'PUT',
                        body: JSON.stringify(data)
                    });
                    if (!res.ok) throw new Error(`HTTP ${res.status}`);
                } else if (operation === 'delete') {
                    const res = await authenticatedFetch(`/api/sheets/pomodoros/${record_id}`, {
                        method: 'DELETE'
                    });
                    // 404 on delete is OK - record already doesn't exist
                    if (!res.ok && res.status !== 404) throw new Error(`HTTP ${res.status}`);
                }
            } else if (store === 'settings') {
                const res = await authenticatedFetch('/api/sheets/settings', {
                    method: 'POST',
                    body: JSON.stringify(data)
                });
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
            }
            return true;
        } catch (e) {
            console.error('Sync operation failed:', e);
            throw e;
        }
    }

    /**
     * Process the sync queue - push local changes to Sheets
     * Uses promise-based locking to prevent race conditions
     */
    async function processSyncQueue() {
        if (!authStatus || !authStatus.logged_in || !isOnline) {
            return;
        }

        // Promise-based lock to prevent concurrent sync operations
        if (syncLockPromise) {
            // Another sync is in progress, wait for it to complete then return
            // (don't start another sync, let the current one handle all items)
            await syncLockPromise;
            return;
        }

        let resolveLock;
        syncLockPromise = new Promise(resolve => { resolveLock = resolve; });

        syncInProgress = true;
        lastSyncError = null;
        dispatchSyncStatusEvent();

        const generation = cacheGeneration;
        try {
            const queue = await getAllFromStore(STORES.SYNC_QUEUE);

            // Sort by created_at to process in order
            queue.sort((a, b) => new Date(a.created_at) - new Date(b.created_at));

            for (const item of queue) {
                try {
                    await syncOperationToSheets(item);

                    // Mark the pomodoro as synced
                    if (item.store === 'pomodoros' && item.operation !== 'delete') {
                        const pomo = await getFromStore(STORES.POMODOROS, item.record_id);
                        if (pomo) {
                            pomo.synced = true;
                            sameAccount(generation);
                            await putInStore(STORES.POMODOROS, pomo);
                        }
                    }

                    // Remove from queue
                    sameAccount(generation);
                    await deleteFromStore(STORES.SYNC_QUEUE, item.id);
                } catch (e) {
                    // Signed out mid-push: the queue went with the account
                    if (generation !== cacheGeneration) return;
                    // Update retry count
                    item.retries = (item.retries || 0) + 1;
                    if (item.retries >= MAX_SYNC_RETRIES) {
                        console.error('Max retries reached for sync item:', item);
                        lastSyncError = `Failed to sync after ${MAX_SYNC_RETRIES} retries`;
                        // Remove failed item after max retries
                        await deleteFromStore(STORES.SYNC_QUEUE, item.id);
                    } else {
                        await putInStore(STORES.SYNC_QUEUE, item);
                    }
                }
            }

            // Update last sync time
            sameAccount(generation);
            await putInStore(STORES.SYNC_STATUS, {
                key: 'last_push_sync',
                value: new Date().toISOString()
            });

        } catch (e) {
            console.error('Sync queue processing error:', e);
            lastSyncError = e.message;
        } finally {
            syncInProgress = false;
            syncLockPromise = null;
            resolveLock();  // Release the lock
            await updatePendingCount();
        }
    }

    /**
     * Pull data from Google Sheets to IndexedDB
     */
    async function syncFromSheets() {
        if (!authStatus || !authStatus.logged_in || !isOnline) {
            return { success: false, error: 'Not logged in or offline' };
        }

        syncInProgress = true;
        lastSyncError = null;
        dispatchSyncStatusEvent();

        const generation = cacheGeneration;
        try {
            // Fetch pomodoros from Sheets
            const pomosRes = await authenticatedFetch('/api/sheets/pomodoros');
            if (!pomosRes.ok) throw new Error(`HTTP ${pomosRes.status}`);
            const sheetsPomodoros = await pomosRes.json();

            // Fetch settings from Sheets
            const settingsRes = await authenticatedFetch('/api/sheets/settings');
            if (!settingsRes.ok) throw new Error(`HTTP ${settingsRes.status}`);
            const sheetsSettings = await settingsRes.json();

            // Get local pomodoros to merge
            const localPomodoros = await getAllFromStore(STORES.POMODOROS);
            const localIds = new Set(localPomodoros.map(p => p.id));

            // Add/update pomodoros from Sheets
            let imported = 0;
            const toStore = [];
            for (const pomo of sheetsPomodoros) {
                if (!localIds.has(pomo.id)) {
                    pomo.synced = true;
                    toStore.push(pomo);
                    imported++;
                }
            }

            // Settings from Sheets, plus preserved storage location fields (not in
            // the backend data). Pomodoros and settings commit in one transaction.
            const settingRecords = Object.entries(sheetsSettings).map(([key, value]) => ({ key, value, synced: true }));
            for (const [field, value] of Object.entries(cachedLocationFields)) {
                if (value) settingRecords.push({ key: field, value, synced: true });
            }

            sameAccount(generation);
            await bulkPut({ [STORES.POMODOROS]: toStore, [STORES.SETTINGS]: settingRecords });

            // Update last sync time
            sameAccount(generation);
            await putInStore(STORES.SYNC_STATUS, {
                key: 'last_pull_sync',
                value: new Date().toISOString()
            });

            return { success: true, imported };
        } catch (e) {
            console.error('Sync from Sheets error:', e);
            lastSyncError = e.message;
            return { success: false, error: e.message };
        } finally {
            syncInProgress = false;
            dispatchSyncStatusEvent();
        }
    }

    /**
     * Storage API
     */
    const Storage = {
        /**
         * Open IndexedDB without running auth/network initialization.
         * Call this early so IndexedDB reads (settings, pomodoros) work
         * before the full init() completes.
         */
        openDatabase: openDatabase,

        /**
         * Initialize storage based on auth status
         * @param {object} status - Auth status from /api/auth/status
         */
        init: async function(status) {
            // Open IndexedDB first (idempotent if already opened)
            await openDatabase();

            // Finish a sign-out that couldn't clear everything, before any read
            let markedLocally = false;
            try { markedLocally = !!localStorage.getItem(UNCLEARED_LOCAL_KEY); } catch (e) { console.warn('No localStorage to check for an unfinished sign-out:', e); }
            if (markedLocally || await getFromStore(STORES.AUTH, UNCLEARED_KEY)) {
                const still = await clearUserStores();
                if (still.length) {
                    console.error(`Signed-out data still on this device in ${still.join(', ')}`);
                } else {
                    await deleteFromStore(STORES.AUTH, UNCLEARED_KEY);
                    try { localStorage.removeItem(UNCLEARED_LOCAL_KEY); } catch (e) { console.warn('Could not drop the unfinished sign-out mark:', e); }
                }
            }

            // Persist any login the OAuth callback just handed off (single schema owner)
            await consumePendingAuth();
            if (accountSwitch) {
                // Nobody is signed in until the page asks and the user answers
                authStatus = { logged_in: false, google_configured: status ? status.google_configured : true };
                return;
            }

            // Before any cloud load can run: edits left unpushed by the last page
            await this._restorePending();

            // Load credentials from AUTH store (ephemeral - OAuth tokens only)
            const creds = await loadCredentials();

            // Load all storage location fields from SETTINGS store (persistent)
            cachedLocationFields = await loadLocationFields();
            // Legacy alias for backwards compat
            cachedSpreadsheetId = cachedLocationFields.spreadsheet_id || null;

            // Load storage_existed from SETTINGS store
            const storageExistedSetting = await getFromStore(STORES.SETTINGS, 'storage_existed');
            const storageExisted = storageExistedSetting ? storageExistedSetting.value : false;

            // Fetch active plugin info to know which location fields are required
            try {
                const pluginRes = await pluginFetch('/api/plugins');
                if (pluginRes.ok) {
                    const pluginData = await pluginRes.json();
                    cachedActivePlugin = pluginData.plugins.find(p => p.active && p.plugin_type === 'storage') || null;
                }
            } catch (e) { console.warn('Plugin lookup failed (offline) — falling back to checking any location field:', e); }
            const activePlugin = cachedActivePlugin;

            const requiredFields = activePlugin ? (activePlugin.frontend_fields || []) : [];
            const hasRequiredLocation = requiredFields.length === 0 ||
                requiredFields.some(f => cachedLocationFields[f]);
            const hasAnyCreds = creds && creds.token;

            if (hasAnyCreds && hasRequiredLocation) {
                authStatus = {
                    logged_in: true,
                    email: creds.user_email,
                    name: creds.user_name,
                    picture: creds.user_picture,
                    spreadsheet_id: cachedSpreadsheetId,
                    folder_id: cachedLocationFields.folder_id || null,
                    pcloud_folder_path: cachedLocationFields.pcloud_folder_path || null,
                    pcloud_linked: !!(creds && creds.pcloud_token),
                    needs_initial_sync: !storageExisted,
                    needs_relogin: false
                };
            } else if (hasAnyCreds && !hasRequiredLocation) {
                // Plugin changed — auto-provision the new backend with existing credentials.
                // Clear stale sync queue (it was for the old plugin).
                await clearStore(STORES.SYNC_QUEUE);

                let provisioned = false;
                try {
                    const provRes = await authenticatedFetchRaw('/api/storage/provision', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            _credentials: {
                                token: creds.token,
                                refresh_token: creds.refresh_token,
                                token_uri: creds.token_uri,
                                client_id: creds.client_id,
                                client_secret: creds.client_secret,
                                scopes: creds.scopes,
                                user_email: creds.user_email,
                            }
                        })
                    });
                    if (provRes.ok) {
                        const provData = await provRes.json();
                        for (const field of requiredFields) {
                            if (provData[field]) {
                                cachedLocationFields[field] = provData[field];
                                await putInStore(STORES.SETTINGS, { key: field, value: provData[field], synced: true });
                            }
                        }
                        cachedSpreadsheetId = cachedLocationFields.spreadsheet_id || null;
                        await putInStore(STORES.SETTINGS, { key: 'storage_existed', value: provData.existed, synced: true });
                        provisioned = true;
                    }
                } catch (e) {
                    console.error('Auto-provision failed:', e);
                }

                if (provisioned) {
                    authStatus = {
                        logged_in: true,
                        email: creds.user_email,
                        name: creds.user_name,
                        picture: creds.user_picture,
                        spreadsheet_id: cachedSpreadsheetId,
                        folder_id: cachedLocationFields.folder_id || null,
                    pcloud_folder_path: cachedLocationFields.pcloud_folder_path || null,
                    pcloud_linked: !!(creds && creds.pcloud_token),
                        needs_initial_sync: true,
                        needs_relogin: false
                    };
                } else {
                    authStatus = {
                        logged_in: false,
                        needs_relogin: true,
                        google_configured: true,
                        relogin_reason: activePlugin
                            ? `Could not set up ${activePlugin.name}. Please sign in again.`
                            : 'Please sign in again'
                    };
                }
            } else {
                authStatus = {
                    logged_in: false,
                    google_configured: status ? status.google_configured : true
                };
            }

            // Set up online/offline listeners
            window.addEventListener('online', () => {
                isOnline = true;
                dispatchSyncStatusEvent();
                // Trigger sync when coming back online
                if (authStatus && authStatus.logged_in) {
                    this.syncToSheets();
                    this._flushPending();
                }
            });

            window.addEventListener('offline', () => {
                isOnline = false;
                dispatchSyncStatusEvent();
            });

            // Update pending count
            await updatePendingCount();

            // Edits the last page left unpushed go up before any load pulls
            if (authStatus.logged_in && isOnline) this._flushPending();

            // Bidirectional sync on every page load when logged in.
            // Runs in the BACKGROUND (not awaited) so init() returns immediately and
            // the logged-in UI renders instantly. It flips syncInProgress and emits
            // sync-status events, so the header shows "Syncing…" then "Synced" and the
            // data counts fill in when it completes. Callers can await
            // Storage.whenInitialSyncDone() if they need the merged data.
            if (authStatus.logged_in && storedCredentials) {
                const generation = cacheGeneration;
                initialSyncPromise = (async () => {
                    syncInProgress = true;
                    dispatchSyncStatusEvent();
                    try {
                    // Clear any stale sync queue — the batch push below handles everything
                    await clearStore(STORES.SYNC_QUEUE);

                    // 1. Fetch pomodoros from backend
                    const pomosRes = await authenticatedFetch('/api/sheets/pomodoros');
                    if (pomosRes.ok) {
                        const sheetsPomodoros = await pomosRes.json();
                        const sheetsIds = new Set(sheetsPomodoros.map(p => p.id));

                        // 2. Get local pomodoros
                        const localPomodoros = await getAllFromStore(STORES.POMODOROS);
                        const localIds = new Set(localPomodoros.map(p => p.id));

                        // 3. Pull pomodoros from Sheets that don't exist locally, and
                        //    mark already-synced locals — collect both and commit once.
                        const toStore = [];
                        for (const pomo of sheetsPomodoros) {
                            if (!localIds.has(pomo.id)) {
                                pomo.synced = true;
                                toStore.push(pomo);
                            }
                        }

                        // 4. Push local pomodoros that don't exist on the backend
                        const toPush = [];
                        for (const pomo of localPomodoros) {
                            if (!sheetsIds.has(pomo.id)) {
                                toPush.push(pomo);
                            } else {
                                pomo.synced = true;
                                toStore.push(pomo);
                            }
                        }
                        sameAccount(generation);
                        await bulkPut({ [STORES.POMODOROS]: toStore });
                        if (toPush.length > 0) {
                            const batchRes = await authenticatedFetch('/api/sheets/pomodoros/batch', {
                                method: 'POST',
                                body: JSON.stringify({ pomodoros: toPush })
                            });
                            if (batchRes.ok) {
                                for (const pomo of toPush) pomo.synced = true;
                                sameAccount(generation);
                                await bulkPut({ [STORES.POMODOROS]: toPush });
                            }
                        }

                        // Store the authoritative count after merge (avoids stale Drive reads)
                        const allLocal = await getAllFromStore(STORES.POMODOROS);
                        authStatus.synced_count = allLocal.length;
                    }

                    // Pull settings from Sheets on first load only (Sheet is authoritative)
                    const settingsSyncDone = await getFromStore(STORES.SYNC_STATUS, 'initial_sync_done');
                    if (!settingsSyncDone) {
                        const settingsRes = await authenticatedFetch('/api/sheets/settings');
                        if (settingsRes.ok) {
                            const sheetsSettings = await settingsRes.json();
                            if (Object.keys(sheetsSettings).length > 0) {
                                sameAccount(generation);
                                await clearStore(STORES.SETTINGS);
                                const settingRecords = Object.entries(sheetsSettings).map(([key, value]) => ({ key, value, synced: true }));
                                // Re-save location fields after clearing
                                for (const [field, value] of Object.entries(cachedLocationFields)) {
                                    if (value) settingRecords.push({ key: field, value, synced: true });
                                }
                                sameAccount(generation);
                                await bulkPut({ [STORES.SETTINGS]: settingRecords });
                            }
                        }
                        sameAccount(generation);
                        await putInStore(STORES.SYNC_STATUS, { key: 'initial_sync_done', value: true });
                    }

                    // Mark storage as existing
                    sameAccount(generation);
                    await putInStore(STORES.SETTINGS, { key: 'storage_existed', value: true, synced: true });
                    } catch (e) {
                        console.error('Bidirectional sync during init failed:', e);
                    } finally {
                        syncInProgress = false;
                        await updatePendingCount();  // dispatches sync-status → UI flips to "Synced"
                    }
                })();
            }
        },

        /**
         * Resolve when the background bidirectional sync started at login has
         * finished (or immediately if none is running). Lets callers refresh
         * counts/render once the merged data is available.
         * @returns {Promise}
         */
        whenInitialSyncDone: function() {
            return initialSyncPromise || Promise.resolve();
        },

        /**
         * Check if using local-only mode (not logged in)
         * @returns {boolean}
         */
        isLocalMode: function() {
            return !authStatus || !authStatus.logged_in;
        },

        /**
         * Get auth status
         * @returns {object|null}
         */
        getAuthStatus: function() {
            return authStatus;
        },

        getActivePlugin: function() {
            return cachedActivePlugin;
        },

        /**
         * Fetch a /api/plugins endpoint with the user's credentials attached.
         *
         * These endpoints resolve the per-user storage backend from the request
         * credentials (spec 007). A bare fetch() leaves the server unable to tell
         * who is asking, so it answers with the default backend and rejects the
         * storage toggle as unauthenticated. Unlike authenticatedFetch this does
         * not require a storage location: switching backends is exactly the moment
         * the new backend has no location yet. Logged-out callers still get a valid
         * generic answer, which is what the pre-login settings view renders.
         */
        pluginFetch: function(url, options = {}) {
            return pluginFetch(url, options);
        },

        /**
         * Check if online
         * @returns {boolean}
         */
        isOnline: function() {
            return isOnline;
        },

        /**
         * Get sync status
         * @returns {object}
         */
        getSyncStatus: function() {
            return {
                syncing: syncInProgress,
                pending: pendingSyncCount,
                online: isOnline,
                error: lastSyncError,
                loggedIn: authStatus && authStatus.logged_in
            };
        },

        /**
         * Get stored spreadsheet ID from settings (for auto-fill on login)
         * @returns {Promise<string|null>}
         */
        getStoredSpreadsheetId: async function() {
            return this.getStoredLocationId('spreadsheet_id');
        },

        /**
         * Get a stored location id (spreadsheet_id or folder_id) from settings,
         * for auto-fill on login. Folder ids and spreadsheet ids are kept
         * distinct and are never conflated.
         * @param {string} field - 'spreadsheet_id' or 'folder_id'
         * @returns {Promise<string|null>}
         */
        getStoredLocationId: async function(field) {
            try {
                // Ensure database is open
                if (!db) {
                    await openDatabase();
                }
                const setting = await getFromStore(STORES.SETTINGS, field);
                return setting ? setting.value : null;
            } catch (e) {
                console.error('getStoredLocationId error:', e);
                return null;
            }
        },

        /**
         * The local changes not yet in the cloud: 'pomodoros', 'todos',
         * 'discussions', 'trips'.
         * @returns {Promise<string[]>}
         */
        unsyncedChanges: async function() {
            await updatePendingCount();
            const kinds = await queuedKinds();
            // An edit held for its tab's first load hasn't even been written yet
            for (const [kind, name] of Object.entries(PENDING_NAMES)) {
                if (this[`_${kind}SyncPending`] || heldEdits[kind] > 0) kinds.push(name);
            }
            return kinds;
        },

        /**
         * A sign-in waiting to clear another account's unsynced changes, as
         * { from, to, unsynced }, or null. The page asks, then calls
         * confirmAccountSwitch or cancelAccountSwitch and reloads.
         * @returns {object|null}
         */
        getAccountSwitch: function() {
            return accountSwitch;
        },

        /**
         * The user agreed to lose the last account's unsynced changes: clear its
         * data and store the waiting sign-in. Reload afterwards to start as it.
         * @returns {Promise}
         */
        confirmAccountSwitch: async function() {
            accountSwitch = null;
            await consumePendingAuth({ confirmed: true });
        },

        /**
         * The user kept the last account: drop the waiting sign-in, leaving that
         * account's credentials and data as they were, so its changes sync once
         * the page reloads signed in as it.
         */
        cancelAccountSwitch: function() {
            accountSwitch = null;
            try { sessionStorage.removeItem(PENDING_AUTH_KEY); } catch (e) { console.warn('Could not drop the pending sign-in:', e); }
        },

        /**
         * Sign out and remove this account's data from the device, so the next
         * person to use it never sees, edits or pushes it.
         *
         * Unsynced changes get one push first. Any still unsynced (offline, or the
         * push failed) stop the sign-out unless `force` is set: the caller warns,
         * then calls again with force to drop them, without another push.
         * @param {{force?: boolean}} [options]
         * `uncleared` names any store that wouldn't clear (retried on next load).
         * @returns {Promise<{signedOut: boolean, unsynced: string[], uncleared?: string[]}>}
         */
        logout: async function({ force = false } = {}) {
            // Forced, the unsynced changes are being dropped: don't wait on a push
            if (!force && authStatus && authStatus.logged_in && isOnline) {
                const flushes = [this._flushPending()];
                if (pendingSyncCount > 0) flushes.push(processSyncQueue());
                await Promise.all(flushes);
            }
            const unsynced = await this.unsyncedChanges();
            if (unsynced.length && !force) return { signedOut: false, unsynced };

            // First, so a load still in flight can't write after the clear
            cacheGeneration++;
            // Release the held edits: they find the account gone and don't write
            Object.values(firstLoads).forEach(first => first.settle());
            try {
                await clearCredentials();
            } catch (e) {
                // Local logout still proceeds below — the user's intent is honored
                // immediately — but loudly flag that IndexedDB may still hold stale
                // credentials that could resurface as "logged in" on next page load.
                console.error('Logout: failed to clear stored credentials from IndexedDB; stale credentials may persist:', e);
            }
            for (const kind of SYNCED_KINDS) {
                clearTimeout(this[`_${kind}SyncTimer`]);
                this[`_${kind}SyncTimer`] = null;
                this[`_${kind}SyncPending`] = false;
                this[`_${kind}SyncFailures`] = 0;
                this[`_last${kind[0].toUpperCase()}${kind.slice(1)}Signature`] = undefined;
            }
            // The owner record stays: if a store won't clear, the next sign-in
            // by someone else clears it before loading (consumePendingAuth), and
            // every page load retries it before anything reads the stores (init).
            const uncleared = await clearUserStores();
            if (uncleared.length) {
                // Recorded twice, so one broken store can't lose the retry
                try { localStorage.setItem(UNCLEARED_LOCAL_KEY, '1'); } catch (e) { console.error('Logout: could not record the stores left to clear in localStorage:', e); }
                try {
                    await putInStore(STORES.AUTH, { key: UNCLEARED_KEY, stores: uncleared });
                } catch (e) {
                    console.error('Logout: could not record the stores left to clear:', e);
                }
            }
            storedCredentials = null;
            cachedSpreadsheetId = null;
            cachedLocationFields = {};
            initialSyncPromise = null;
            authStatus = { logged_in: false, google_configured: true };
            await updatePendingCount();  // dispatches sync-status
            return uncleared.length ? { signedOut: true, unsynced, uncleared } : { signedOut: true, unsynced };
        },

        /**
         * Update a storage location field in IndexedDB (SETTINGS store only)
         * @param {string} field - Field name (e.g., 'spreadsheet_id', 'folder_id')
         * @param {string} newId - New location ID
         * @returns {Promise}
         */
        updateLocationField: async function(field, newId) {
            await putInStore(STORES.SETTINGS, { key: field, value: newId, synced: false });
            cachedLocationFields[field] = newId;
            if (field === 'spreadsheet_id') cachedSpreadsheetId = newId;
        },

        /**
         * Update spreadsheet ID in IndexedDB (legacy compat wrapper)
         * @param {string} newId - New spreadsheet ID
         * @returns {Promise}
         */
        updateSpreadsheetId: async function(newId) {
            await this.updateLocationField('spreadsheet_id', newId);
        },

        /**
         * Make authenticated fetch request (includes credentials)
         * @param {string} url - URL to fetch
         * @param {object} options - Fetch options
         * @returns {Promise<Response>}
         */
        authenticatedFetch: authenticatedFetch,

        /**
         * Get count of local pomodoros
         * @returns {Promise<number>}
         */
        getLocalPomodoroCount: async function() {
            const pomodoros = await getAllFromStore(STORES.POMODOROS);
            return pomodoros.length;
        },

        /**
         * Check if there's local data
         * @returns {Promise<boolean>}
         */
        hasLocalData: async function() {
            const pomodoros = await getAllFromStore(STORES.POMODOROS);
            return pomodoros.length > 0;
        },

        /**
         * Fetch pomodoros with optional date filtering
         * @param {string} startDate - Optional start date (ISO string)
         * @param {string} endDate - Optional end date (ISO string)
         * @returns {Promise<Array>}
         */
        getPomodoros: async function(startDate, endDate) {
            let pomodoros;
            if (startDate || endDate) {
                pomodoros = await getRangeFromIndex(STORES.POMODOROS, 'start_time', startDate || null, endDate || null);
            } else {
                pomodoros = await getAllFromStore(STORES.POMODOROS);
            }

            // Sort by start_time descending (most recent first)
            pomodoros.sort((a, b) => new Date(b.start_time) - new Date(a.start_time));
            return pomodoros;
        },

        /**
         * Fetch a page of pomodoros using cursor-based pagination on the start_time index.
         * Returns newest first. Use beforeTimestamp to fetch the next page.
         * @param {number} limit - Number of records to fetch
         * @param {string} [beforeTimestamp] - ISO timestamp to start before (exclusive)
         * @returns {Promise<{pomodoros: Array, hasMore: boolean}>}
         */
        getPomodorosPage: function(limit, beforeTimestamp) {
            return new Promise((resolve, reject) => {
                if (!db) { reject(new Error('Database not initialized')); return; }
                const tx = db.transaction(STORES.POMODOROS, 'readonly');
                const store = tx.objectStore(STORES.POMODOROS);
                const index = store.index('start_time');

                const range = beforeTimestamp
                    ? IDBKeyRange.upperBound(beforeTimestamp, true)
                    : null;
                const request = index.openCursor(range, 'prev');
                const results = [];

                request.onsuccess = (event) => {
                    const cursor = event.target.result;
                    if (cursor && results.length < limit) {
                        results.push(cursor.value);
                        cursor.continue();
                    } else {
                        resolve({ pomodoros: results, hasMore: !!cursor });
                    }
                };
                request.onerror = () => reject(request.error);
            });
        },

        /**
         * Create a new pomodoro (timer completion)
         * @param {object} data - Pomodoro data (name, type, duration_minutes, notes)
         * @returns {Promise<object>}
         */
        createPomodoro: async function(data) {
            const endTime = new Date();
            const startTime = new Date(endTime.getTime() - (data.duration_minutes || 25) * 60 * 1000);

            const pomodoro = {
                id: generateUUID(),
                name: data.name || '',
                type: data.type,
                start_time: startTime.toISOString(),
                end_time: endTime.toISOString(),
                duration_minutes: data.duration_minutes || 25,
                notes: data.notes || null,
                linked_todo_id: data.linked_todo_id || null,
                synced: false
            };

            await putInStore(STORES.POMODOROS, pomodoro);

            // Queue for sync if logged in
            if (authStatus && authStatus.logged_in) {
                await addToSyncQueue('create', 'pomodoros', pomodoro.id, pomodoro);
                this.syncToSheets(); // Trigger immediate sync attempt
            }

            return pomodoro;
        },

        /**
         * Create a manual pomodoro with custom times
         * @param {object} data - Pomodoro data with start_time, end_time, duration_minutes
         * @returns {Promise<object>}
         */
        createManualPomodoro: async function(data) {
            const pomodoro = {
                id: data.id || generateUUID(),  // Use provided ID or generate new
                name: data.name || '',
                type: data.type,
                start_time: data.start_time,
                end_time: data.end_time,
                duration_minutes: data.duration_minutes,
                notes: data.notes || null,
                linked_todo_id: data.linked_todo_id || null,
                synced: false
            };

            await putInStore(STORES.POMODOROS, pomodoro);

            // Queue for sync if logged in
            if (authStatus && authStatus.logged_in) {
                await addToSyncQueue('create', 'pomodoros', pomodoro.id, pomodoro);
                this.syncToSheets();
            }

            return pomodoro;
        },

        /**
         * Update an existing pomodoro
         * @param {string} id - Pomodoro ID
         * @param {object} data - Updated pomodoro data
         * @returns {Promise<object>}
         */
        updatePomodoro: async function(id, data) {
            const existing = await getFromStore(STORES.POMODOROS, id);
            if (!existing) {
                return { status: 'error', message: 'Pomodoro not found' };
            }

            const updated = {
                ...existing,
                name: data.name,
                type: data.type,
                start_time: data.start_time,
                end_time: data.end_time,
                duration_minutes: data.duration_minutes,
                notes: data.notes || null,
                synced: false
            };

            await putInStore(STORES.POMODOROS, updated);

            // Queue for sync if logged in
            if (authStatus && authStatus.logged_in) {
                await addToSyncQueue('update', 'pomodoros', id, updated);
                this.syncToSheets();
            }

            return { status: 'ok' };
        },

        /**
         * Delete a pomodoro
         * @param {string} id - Pomodoro ID
         * @returns {Promise<object>}
         */
        deletePomodoro: async function(id) {
            await deleteFromStore(STORES.POMODOROS, id);

            // Queue for sync if logged in
            if (authStatus && authStatus.logged_in) {
                await addToSyncQueue('delete', 'pomodoros', id);
                this.syncToSheets();
            }

            return { status: 'ok' };
        },

        /**
         * Get settings
         * @returns {Promise<object>}
         */
        getSettings: async function() {
            const settingsRecords = await getAllFromStore(STORES.SETTINGS);
            const settings = { ...DEFAULT_SETTINGS };

            for (const record of settingsRecords) {
                settings[record.key] = record.value;
            }

            return settings;
        },

        /**
         * Save settings
         * @param {object} settings - Settings to save
         * @returns {Promise<object>}
         */
        saveSettings: async function(settings) {
            const allSettings = { ...settings };
            const records = Object.entries(settings).map(([key, value]) => ({ key, value, synced: false }));
            await bulkPut({ [STORES.SETTINGS]: records });

            // Queue for sync if logged in
            if (authStatus && authStatus.logged_in) {
                await addToSyncQueue('update', 'settings', 'all', allSettings);
                this.syncToSheets();
            }

            return { status: 'ok' };
        },

        saveSetting: async function(key, value) {
            await putInStore(STORES.SETTINGS, { key, value, synced: false });
            if (authStatus && authStatus.logged_in) {
                await addToSyncQueue('update', 'settings', 'all', { [key]: value });
                this.syncToSheets();
            }
        },

        /**
         * Get report for a period
         * @param {string} period - 'day', 'week', or 'month'
         * @param {string} dateStr - Reference date string (YYYY-MM-DD)
         * @param {string} timezone - IANA timezone days are counted in
         * @returns {Promise<object>}
         */
        getReport: async function(period, dateStr, timezone) {
            if (!['day', 'week', 'month'].includes(period)) {
                return { error: 'Invalid period' };
            }
            const range = global.AcquacottaUtils.getDateRange(period, dateStr, timezone);
            // The index range includes its upper bound, which is the first moment of the next period
            const pomodoros = (await getRangeFromIndex(STORES.POMODOROS, 'start_time', range.start, range.end))
                .filter(p => new Date(p.start_time) < new Date(range.end));
            const stats = calculateReportStats(pomodoros, range.dates, timezone);

            return {
                period: period,
                ...stats
            };
        },

        /**
         * Sync local changes to Google Sheets
         * @returns {Promise}
         */
        syncToSheets: async function() {
            return processSyncQueue();
        },

        /**
         * Sync from Google Sheets to local IndexedDB
         * @returns {Promise<object>}
         */
        syncFromSheets: async function() {
            return syncFromSheets();
        },

        /**
         * Full bidirectional sync
         * @returns {Promise<object>}
         */
        fullSync: async function() {
            // First push local changes
            await processSyncQueue();

            // Then pull from Sheets
            return syncFromSheets();
        },

        /**
         * Remove duplicate pomodoros from Google Sheets
         * @returns {Promise<object>}
         */
        deduplicateSheets: async function() {
            if (!authStatus || !authStatus.logged_in) {
                return { error: 'Not logged in' };
            }
            try {
                const res = await authenticatedFetch('/api/sheets/deduplicate', {
                    method: 'POST',
                    body: JSON.stringify({})
                });
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                return await res.json();
            } catch (e) {
                console.error('Deduplication error:', e);
                return { error: e.message };
            }
        },

        /**
         * Full bidirectional sync — pull from Sheets, push to Sheets
         * @returns {Promise<object>} - { uploaded: number, downloaded: number }
         */
        fullSync: async function() {
            if (!authStatus || !authStatus.logged_in) {
                return { uploaded: 0, downloaded: 0 };
            }
            let uploaded = 0, downloaded = 0;
            const generation = cacheGeneration;

            // 1. Fetch pomodoros from Sheets
            const pomosRes = await authenticatedFetch('/api/sheets/pomodoros');
            if (pomosRes.ok) {
                const sheetsPomodoros = await pomosRes.json();
                const sheetsIds = new Set(sheetsPomodoros.map(p => p.id));

                const localPomodoros = await getAllFromStore(STORES.POMODOROS);
                const localIds = new Set(localPomodoros.map(p => p.id));

                // Pull from Sheets (and mark already-synced locals) — one commit.
                const toStore = [];
                for (const pomo of sheetsPomodoros) {
                    if (!localIds.has(pomo.id)) {
                        pomo.synced = true;
                        toStore.push(pomo);
                        downloaded++;
                    }
                }

                // Push to Sheets
                for (const pomo of localPomodoros) {
                    if (!sheetsIds.has(pomo.id)) {
                        sameAccount(generation);
                        await addToSyncQueue('create', 'pomodoros', pomo.id, pomo);
                        uploaded++;
                    } else if (!pomo.synced) {
                        pomo.synced = true;
                        toStore.push(pomo);
                    }
                }
                sameAccount(generation);
                await bulkPut({ [STORES.POMODOROS]: toStore });
            }

            // 2. Process sync queue
            await processSyncQueue();

            return { uploaded, downloaded };
        },

        /**
         * Export data as CSV
         * @returns {Promise<string>} - CSV content
         */
        exportCSV: async function() {
            const pomodoros = await getAllFromStore(STORES.POMODOROS);
            // Sort by start_time descending
            pomodoros.sort((a, b) => new Date(b.start_time) - new Date(a.start_time));

            const lines = ['id,name,type,start_time,end_time,duration_minutes,notes'];
            pomodoros.forEach(p => {
                const name = (p.name || '').replace(/"/g, '""');
                const notes = (p.notes || '').replace(/"/g, '""');
                lines.push(
                    `"${p.id}","${name}","${p.type}","${p.start_time}","${p.end_time}",${p.duration_minutes},"${notes}"`
                );
            });
            return lines.join('\n');
        },

        /**
         * Download data as CSV file
         */
        downloadCSV: async function() {
            const csv = await this.exportCSV();
            const blob = new Blob([csv], { type: 'text/csv' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = 'acquacotta_pomodoros.csv';
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
        },

        /**
         * Clear all local data
         * @returns {Promise<boolean>}
         */
        clearAllData: async function() {
            try {
                await clearStore(STORES.POMODOROS);
                await clearStore(STORES.SETTINGS);
                await clearStore(STORES.SYNC_QUEUE);
                await clearStore(STORES.SYNC_STATUS);
                await updatePendingCount();
                return true;
            } catch (e) {
                console.error('Error clearing data:', e);
                return false;
            }
        },

        /**
         * Get local pomodoros for migration (backwards compatibility)
         * @returns {Promise<Array>}
         */
        getLocalPomodorosForMigration: async function() {
            return getAllFromStore(STORES.POMODOROS);
        },

        // Legacy method aliases for backwards compatibility
        exportLocalCSV: function() {
            return this.exportCSV();
        },

        downloadLocalCSV: function() {
            return this.downloadCSV();
        },

        clearLocalData: function() {
            return this.clearAllData();
        },

        /**
         * Migrate data from old localStorage format to IndexedDB
         * This handles backwards compatibility with pre-IndexedDB versions
         * @returns {Promise<object>}
         */
        migrateFromLocalStorage: async function() {
            const generation = cacheGeneration;
            try {
                // Check for old localStorage data
                const oldPomodoros = localStorage.getItem('acquacotta_pomodoros');
                const oldSettings = localStorage.getItem('acquacotta_settings');

                if (!oldPomodoros && !oldSettings) {
                    return { migrated: 0 };
                }

                let migrated = 0;

                // Migrate pomodoros
                if (oldPomodoros) {
                    const pomodoros = JSON.parse(oldPomodoros);
                    for (const pomo of pomodoros) {
                        // Check if already exists in IndexedDB
                        const existing = await getFromStore(STORES.POMODOROS, pomo.id);
                        if (!existing) {
                            pomo.synced = false;
                            sameAccount(generation);
                            await putInStore(STORES.POMODOROS, pomo);
                            migrated++;
                        }
                    }
                    // Clear old localStorage after successful migration
                    localStorage.removeItem('acquacotta_pomodoros');
                }

                // Migrate settings
                if (oldSettings) {
                    const settings = JSON.parse(oldSettings);
                    for (const [key, value] of Object.entries(settings)) {
                        sameAccount(generation);
                        await putInStore(STORES.SETTINGS, { key, value, synced: false });
                    }
                    localStorage.removeItem('acquacotta_settings');
                }

                return { migrated };
            } catch (e) {
                console.error('Error migrating from localStorage:', e);
                return { migrated: 0, error: e.message };
            }
        },

        /**
         * Migrate local IndexedDB data to Google Sheets (on login)
         * Uses batch upload for efficiency
         * @returns {Promise<object>}
         */
        migrateLocalToBackend: async function() {
            if (!authStatus || !authStatus.logged_in) {
                return { migrated: 0, skipped: 0, error: 'Not logged in' };
            }

            const generation = cacheGeneration;
            const pomodoros = await getAllFromStore(STORES.POMODOROS);
            if (pomodoros.length === 0) {
                return { migrated: 0, skipped: 0 };
            }

            try {
                // Use batch endpoint - server handles duplicate checking
                const res = await authenticatedFetch('/api/sheets/pomodoros/batch', {
                    method: 'POST',
                    body: JSON.stringify({ pomodoros: pomodoros })
                });

                if (res.ok) {
                    const batchResponse = await res.json();
                    // Mark all as synced — one commit.
                    for (const pomo of pomodoros) pomo.synced = true;
                    sameAccount(generation);
                    await bulkPut({ [STORES.POMODOROS]: pomodoros });
                    return { migrated: batchResponse.count || 0, skipped: pomodoros.length - (batchResponse.count || 0) };
                } else {
                    return { migrated: 0, skipped: 0, error: `HTTP ${res.status}` };
                }
            } catch (e) {
                console.error('Error migrating pomodoros:', e);
                return { migrated: 0, skipped: 0, error: e.message };
            }
        },

        /**
         * Migrate local settings to backend
         * @param {boolean} replaceAll - If true, replace all settings in Sheet (used by Overwrite Google)
         * @returns {Promise<object>}
         */
        migrateLocalSettingsToBackend: async function(replaceAll = false) {
            if (!authStatus || !authStatus.logged_in) {
                return { migrated: false, error: 'Not logged in' };
            }

            const generation = cacheGeneration;
            const settingsRecords = await getAllFromStore(STORES.SETTINGS);
            if (settingsRecords.length === 0) {
                return { migrated: false };
            }

            const settings = {};
            for (const record of settingsRecords) {
                settings[record.key] = record.value;
            }

            // Add replace_all flag if requested
            if (replaceAll) {
                settings._replace_all = true;
            }

            try {
                const res = await authenticatedFetch('/api/sheets/settings', {
                    method: 'POST',
                    body: JSON.stringify(settings)
                });

                if (res.ok) {
                    // Mark all settings as synced — one commit.
                    for (const record of settingsRecords) record.synced = true;
                    sameAccount(generation);
                    await bulkPut({ [STORES.SETTINGS]: settingsRecords });
                    return { migrated: true };
                } else {
                    return { migrated: false, error: `HTTP ${res.status}` };
                }
            } catch (e) {
                console.error('Error migrating settings:', e);
                return { migrated: false, error: e.message };
            }
        },

        // Todos CRUD (per-list create/read/update/delete against IndexedDB)

        getTodos: async function() {
            const todos = await getAllFromStore(STORES.TODOS);
            return todos.sort((a, b) => {
                if (a.status !== b.status) return a.status === 'pending' ? -1 : 1;
                return (a.sort_order ?? 999999) - (b.sort_order ?? 999999);
            });
        },

        createTodo: async function(data) {
            await this._beforeWrite('todo');
            const existing = await getAllFromStore(STORES.TODOS);
            const maxOrder = existing.reduce((m, t) => Math.max(m, t.sort_order ?? 0), 0);
            const todo = {
                id: generateUUID(),
                title: data.title || '',
                notes: data.notes || '',
                status: 'pending',
                priority: data.priority || 'none',
                due_date: data.due_date || null,
                list_id: data.list_id || null,
                sort_order: maxOrder + 1,
                created_at: new Date().toISOString(),
                completed_at: null
            };
            await putInStore(STORES.TODOS, todo);
            this._debounceTodoSync();
            return todo;
        },

        updateTodo: async function(id, data) {
            await this._beforeWrite('todo');
            const existing = await getFromStore(STORES.TODOS, id);
            if (!existing) return null;
            const updated = { ...existing, ...data };
            await putInStore(STORES.TODOS, updated);
            this._debounceTodoSync();
            return updated;
        },

        completeTodo: async function(id) {
            await this._beforeWrite('todo');
            const existing = await getFromStore(STORES.TODOS, id);
            if (!existing) return null;
            existing.status = 'completed';
            existing.completed_at = new Date().toISOString();
            await putInStore(STORES.TODOS, existing);
            this._debounceTodoSync();
            return existing;
        },

        uncompleteTodo: async function(id) {
            await this._beforeWrite('todo');
            const existing = await getFromStore(STORES.TODOS, id);
            if (!existing) return null;
            existing.status = 'pending';
            existing.completed_at = null;
            await putInStore(STORES.TODOS, existing);
            this._debounceTodoSync();
            return existing;
        },

        deleteTodo: async function(id) {
            await this._beforeWrite('todo');
            await deleteFromStore(STORES.TODOS, id);
            this._debounceTodoSync();
            return { status: 'ok' };
        },

        // Todo Lists CRUD (list metadata: create/rename/delete/reorder)

        getTodoLists: async function() {
            const lists = await getAllFromStore(STORES.TODO_LISTS);
            return lists.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
        },

        createTodoList: async function(data) {
            await this._beforeWrite('todo');
            const lists = await getAllFromStore(STORES.TODO_LISTS);
            const list = {
                id: generateUUID(),
                name: data.name || 'New List',
                order: lists.length
            };
            await putInStore(STORES.TODO_LISTS, list);
            this._debounceTodoSync();
            return list;
        },

        updateTodoList: async function(id, data) {
            await this._beforeWrite('todo');
            const existing = await getFromStore(STORES.TODO_LISTS, id);
            if (!existing) return null;
            const updated = { ...existing, ...data };
            await putInStore(STORES.TODO_LISTS, updated);
            this._debounceTodoSync();
            return updated;
        },

        deleteTodoList: async function(id) {
            await this._beforeWrite('todo');
            await deleteFromStore(STORES.TODO_LISTS, id);
            // Orphan todos in this list → set list_id to null
            const todos = await getAllFromStore(STORES.TODOS);
            for (const todo of todos) {
                if (todo.list_id === id) {
                    todo.list_id = null;
                    await putInStore(STORES.TODOS, todo);
                }
            }
            this._debounceTodoSync();
            return { status: 'ok' };
        },

        // Every local edit to a synced plugin's records starts here: wait for its
        // first cloud load, then mark the edit pending BEFORE it is written, so no
        // load or poll lands between the write and the flag.
        _beforeWrite: async function(kind) {
            const first = firstLoads[kind];
            if (first) {
                const generation = cacheGeneration;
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
            if (!authStatus || !authStatus.logged_in) return;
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
            const generation = cacheGeneration;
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
                if (first && (result || (authStatus && !authStatus.logged_in))) first.ok = true;
                return result;
            } finally {
                // Before auth answers a load can't run: that one opens nothing.
                if (first && authStatus) first.settle();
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

        // A "General" list may be created only once the cloud copy is known to
        // have none; seeded sooner, it is pushed over the user's real lists.
        canSeedTodos: function() {
            return !firstLoads.todo || firstLoads.todo.ok;
        },

        // Todos Sync (debounced push of local todo/list changes to the cloud backend)

        _todoSyncTimer: null,
        _todoSyncFailures: 0,

        _debounceTodoSync: function() {
            if (this._todoSyncTimer) clearTimeout(this._todoSyncTimer);
            if (!authStatus || !authStatus.logged_in) return;
            // Mark a local change as pending, offline too, so the auto-refresh poll
            // doesn't pull remote state and clobber an edit that hasn't synced yet;
            // the 'online' handler flushes it on reconnect.
            this._todoSyncPending = true;
            if (!isOnline) return;
            this._todoSyncTimer = setTimeout(() => this.syncTodosToCloud(), 2000);
        },

        syncTodosToCloud: async function() {
            this._todoSyncTimer = null;
            if (!authStatus || !authStatus.logged_in || !isOnline) return;
            try {
                const pushed = await this._pushDocument('todo');
                if (!pushed) return;
                const { doc, settled } = pushed;
                // Remote now matches what we just wrote — record the signature so the
                // next auto-refresh poll recognizes our own change and skips a redraw.
                this._lastTodoSignature = this._todoSignature(doc.todos, doc.lists);
                // An edit made while this push was in flight has its own timer and
                // stays pending; only a push with nothing queued behind it clears.
                if (!this._todoSyncTimer && settled) await this._setPending('todo', false);
                this._todoSyncFailures = 0;
            } catch (e) {
                // Stay pending and retry: clearing the flag here would let the next
                // poll reconcile to the remote copy and delete the unsynced edits.
                this._todoSyncFailures = (this._todoSyncFailures || 0) + 1;
                const delay = global.AcquacottaUtils.syncRetryDelay(this._todoSyncFailures);
                console.error(`Todo sync to cloud failed, retrying in ${Math.round(delay / 1000)}s:`, e);
                if (!this._todoSyncTimer) {
                    this._todoSyncTimer = setTimeout(() => this.syncTodosToCloud(), delay);
                }
            }
        },

        // Stable fingerprint of the todo document, used to detect out-of-band
        // (e.g. MCP-made) changes without re-rendering on every poll.
        _todoSignature: function(todos, lists) {
            const todoRows = todos
                .map(todo => [todo.id, todo.status, todo.title, todo.notes, todo.priority, todo.due_date, todo.list_id, todo.sort_order])
                .sort((a, b) => (a[0] < b[0] ? -1 : 1));
            const listRows = lists
                .map(listing => [listing.id, listing.name, listing.order])
                .sort((a, b) => (a[0] < b[0] ? -1 : 1));
            return JSON.stringify([todoRows, listRows]);
        },

        // Seed the signature from local state (call once after the initial load) so
        // the first poll only fires when something actually changed remotely.
        seedTodoSignature: async function() {
            const todos = await getAllFromStore(STORES.TODOS);
            const lists = await getAllFromStore(STORES.TODO_LISTS);
            this._lastTodoSignature = this._todoSignature(todos, lists);
        },

        // Pull the todo document from the cloud and reconcile IndexedDB to match it
        // exactly (adds, updates, AND deletes) when it differs from what we last saw.
        // Returns true if local state changed, so the caller can re-render.
        refreshTodosFromCloudIfChanged: async function() {
            if (!authStatus || !authStatus.logged_in || !isOnline) return false;
            if (this._todoSyncPending) return false;  // don't stomp an unsynced local edit
            const generation = cacheGeneration;
            try {
                const res = await authenticatedFetch('/api/todos/sync');
                if (!res.ok) return false;
                // An edit may have started while the request was in flight
                if (this._todoSyncPending) return false;
                const payload = await res.json();
                const remoteTodos = payload.todos || [];
                const remoteLists = payload.lists || [];
                const sig = this._todoSignature(remoteTodos, remoteLists);
                if (sig === this._lastTodoSignature) return false;
                if (await this._emptyOverLocal('todo', payload)) return false;

                const localTodos = await getAllFromStore(STORES.TODOS);
                const localLists = await getAllFromStore(STORES.TODO_LISTS);
                // Final guard: a local edit may have landed during the reads above
                if (this._todoSyncPending) return false;
                const remoteTodoIds = new Set(remoteTodos.map(t => t.id));
                const remoteListIds = new Set(remoteLists.map(l => l.id));
                sameAccount(generation);
                // Same tick as the guard, so an edit's own write lands after these
                await Promise.all([
                    bulkDelete(STORES.TODOS, localTodos.filter(t => !remoteTodoIds.has(t.id)).map(t => t.id)),
                    bulkDelete(STORES.TODO_LISTS, localLists.filter(l => !remoteListIds.has(l.id)).map(l => l.id)),
                    bulkPut({ [STORES.TODOS]: remoteTodos, [STORES.TODO_LISTS]: remoteLists }),
                    this._saveBase('todo', payload),
                ]);
                this._lastTodoSignature = sig;
                return true;
            } catch (e) {
                console.error('Todo refresh check failed:', e);
                return false;
            }
        },

        loadTodosFromCloud: async function() {
            return this._settleLoad('todo', () => this._loadTodosFromCloud());
        },

        _loadTodosFromCloud: async function() {
            if (!authStatus || !authStatus.logged_in || !isOnline) return false;
            // The cached list is editable before this lands: don't clobber an unsynced edit
            if (this._todoSyncPending) return false;
            const generation = cacheGeneration;
            try {
                const res = await authenticatedFetch('/api/todos/sync');
                if (!res.ok) return false;
                const syncPayload = await res.json();
                if (await this._emptyOverLocal('todo', syncPayload)) return false;
                if (this._todoSyncPending) return false;  // re-check after the awaits
                sameAccount(generation);
                // The todos plugin's data (todos + their lists) commits atomically.
                await bulkPut({
                    [STORES.TODOS]: syncPayload.todos || [],
                    [STORES.TODO_LISTS]: syncPayload.lists || [],
                });
                sameAccount(generation);
                await this._saveBase('todo', syncPayload);
                return true;
            } catch (e) {
                console.error('Todo load from cloud failed:', e);
                return false;
            }
        },

        // Discussions CRUD (conversations to have — a single-document store, no lists)

        getDiscussions: async function() {
            const discussions = await getAllFromStore(STORES.DISCUSSIONS);
            return discussions.sort((a, b) => {
                if (a.status !== b.status) return a.status === 'open' ? -1 : 1;
                return (a.sort_order ?? 999999) - (b.sort_order ?? 999999);
            });
        },

        createDiscussion: async function(data) {
            await this._beforeWrite('discussion');
            const existing = await getAllFromStore(STORES.DISCUSSIONS);
            const maxOrder = existing.reduce((m, d) => Math.max(m, d.sort_order ?? 0), 0);
            const discussion = {
                id: generateUUID(),
                person: data.person || '',
                topic: data.topic || '',
                context: data.context || '',
                talking_points: Array.isArray(data.talking_points) ? data.talking_points : [],
                status: 'open',
                priority: data.priority || 'none',
                outcome: data.outcome || '',
                source: data.source || '',
                due_date: data.due_date || null,
                sort_order: maxOrder + 1,
                created_at: new Date().toISOString(),
                discussed_at: null
            };
            await putInStore(STORES.DISCUSSIONS, discussion);
            this._debounceDiscussionSync();
            return discussion;
        },

        updateDiscussion: async function(id, data) {
            await this._beforeWrite('discussion');
            const existing = await getFromStore(STORES.DISCUSSIONS, id);
            if (!existing) return null;
            const updated = { ...existing, ...data };
            await putInStore(STORES.DISCUSSIONS, updated);
            this._debounceDiscussionSync();
            return updated;
        },

        markDiscussed: async function(id, outcome) {
            await this._beforeWrite('discussion');
            const existing = await getFromStore(STORES.DISCUSSIONS, id);
            if (!existing) return null;
            existing.status = 'discussed';
            existing.discussed_at = new Date().toISOString();
            if (outcome !== undefined && outcome !== null) existing.outcome = outcome;
            await putInStore(STORES.DISCUSSIONS, existing);
            this._debounceDiscussionSync();
            return existing;
        },

        reopenDiscussion: async function(id) {
            await this._beforeWrite('discussion');
            const existing = await getFromStore(STORES.DISCUSSIONS, id);
            if (!existing) return null;
            existing.status = 'open';
            existing.discussed_at = null;
            await putInStore(STORES.DISCUSSIONS, existing);
            this._debounceDiscussionSync();
            return existing;
        },

        deleteDiscussion: async function(id) {
            await this._beforeWrite('discussion');
            await deleteFromStore(STORES.DISCUSSIONS, id);
            this._debounceDiscussionSync();
            return { status: 'ok' };
        },

        // Reorder many discussions in one bulk write (one transaction, one sync),
        // so dragging in a long list doesn't fan out into N serial transactions.
        reorderDiscussions: async function(orderedIds) {
            await this._beforeWrite('discussion');
            const all = await getAllFromStore(STORES.DISCUSSIONS);
            const byId = {};
            all.forEach(d => { byId[d.id] = d; });
            const updated = [];
            orderedIds.forEach((id, i) => {
                if (byId[id]) { byId[id].sort_order = i; updated.push(byId[id]); }
            });
            if (updated.length) {
                await bulkPut({ [STORES.DISCUSSIONS]: updated });
                this._debounceDiscussionSync();
            }
            return { status: 'ok' };
        },

        // Discussions Sync (debounced push of local changes to the cloud backend)

        _discussionSyncTimer: null,
        _discussionSyncFailures: 0,

        _debounceDiscussionSync: function() {
            if (this._discussionSyncTimer) clearTimeout(this._discussionSyncTimer);
            if (!authStatus || !authStatus.logged_in) return;
            // Mark pending even while offline so a later cloud refresh/load won't
            // clobber the unsynced edit; the 'online' handler flushes it on reconnect.
            this._discussionSyncPending = true;
            if (!isOnline) return;
            this._discussionSyncTimer = setTimeout(() => this.syncDiscussionsToCloud(), DISCUSSION_SYNC_DEBOUNCE_MS);
        },

        syncDiscussionsToCloud: async function() {
            this._discussionSyncTimer = null;
            if (!authStatus || !authStatus.logged_in || !isOnline) return;
            try {
                const pushed = await this._pushDocument('discussion');
                if (!pushed) return;
                const { doc, settled } = pushed;
                this._lastDiscussionSignature = this._discussionSignature(doc.discussions);
                if (!this._discussionSyncTimer && settled) await this._setPending('discussion', false);
                this._discussionSyncFailures = 0;
            } catch (e) {
                this._discussionSyncFailures = (this._discussionSyncFailures || 0) + 1;
                const delay = global.AcquacottaUtils.syncRetryDelay(this._discussionSyncFailures);
                console.error(`Discussion sync to cloud failed, retrying in ${Math.round(delay / 1000)}s:`, e);
                if (!this._discussionSyncTimer) {
                    this._discussionSyncTimer = setTimeout(() => this.syncDiscussionsToCloud(), delay);
                }
            }
        },

        // Stable fingerprint of the discussion document, used to detect out-of-band
        // (e.g. MCP-made) changes without re-rendering on every poll.
        _discussionSignature: function(discussions) {
            const rows = discussions
                .map(d => [d.id, d.status, d.person, d.topic, d.context, (d.talking_points || []).join('|'), d.priority, d.outcome, d.source, d.due_date, d.sort_order])
                .sort((a, b) => (a[0] < b[0] ? -1 : 1));
            return JSON.stringify(rows);
        },

        seedDiscussionSignature: async function() {
            const discussions = await getAllFromStore(STORES.DISCUSSIONS);
            this._lastDiscussionSignature = this._discussionSignature(discussions);
        },

        refreshDiscussionsFromCloudIfChanged: async function() {
            if (!authStatus || !authStatus.logged_in || !isOnline) return false;
            if (this._discussionSyncPending) return false;  // don't stomp an unsynced local edit
            const generation = cacheGeneration;
            try {
                const res = await authenticatedFetch('/api/discussions/sync');
                if (!res.ok) return false;
                // A local edit may have started while the request was in flight; if so,
                // its debounced push owns the truth — don't overwrite it with this
                // (now stale) snapshot. Re-check after awaiting the response.
                if (this._discussionSyncPending) return false;
                const payload = await res.json();
                const remote = payload.discussions || [];
                const sig = this._discussionSignature(remote);
                if (sig === this._lastDiscussionSignature) return false;
                if (await this._emptyOverLocal('discussion', payload)) return false;

                const local = await getAllFromStore(STORES.DISCUSSIONS);
                // Final guard: a local edit may have landed during the reads above.
                if (this._discussionSyncPending) return false;
                const remoteIds = new Set(remote.map(d => d.id));
                const toDelete = local.filter(d => !remoteIds.has(d.id)).map(d => d.id);
                sameAccount(generation);
                await bulkDelete(STORES.DISCUSSIONS, toDelete);  // one transaction, not N
                sameAccount(generation);
                await bulkPut({ [STORES.DISCUSSIONS]: remote });
                sameAccount(generation);
                await this._saveBase('discussion', payload);
                this._lastDiscussionSignature = sig;
                return true;
            } catch (e) {
                console.error('Discussion refresh check failed:', e);
                return false;
            }
        },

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
            if (!authStatus || !authStatus.logged_in) return;
            this._travelSyncPending = true;
            if (!isOnline) return;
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
            if (!authStatus || !authStatus.logged_in || !isOnline) return;
            const generation = cacheGeneration;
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
            if (!authStatus || !authStatus.logged_in || !isOnline) return false;
            if (this._travelSyncPending) return false;  // don't clobber an unsynced local edit
            const generation = cacheGeneration;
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

        loadDiscussionsFromCloud: async function() {
            return this._settleLoad('discussion', () => this._loadDiscussionsFromCloud());
        },

        _loadDiscussionsFromCloud: async function() {
            if (!authStatus || !authStatus.logged_in || !isOnline) return false;
            if (this._discussionSyncPending) return false;  // don't clobber an unsynced local edit
            const generation = cacheGeneration;
            try {
                const res = await authenticatedFetch('/api/discussions/sync');
                if (!res.ok) return false;
                if (this._discussionSyncPending) return false;  // re-check after the await
                const payload = await res.json();
                if (await this._emptyOverLocal('discussion', payload)) return false;
                const remote = payload.discussions || [];
                // Full replace: drop local records the cloud no longer has (deleted on
                // another device / via MCP) so a stale copy can't be resurrected on the
                // next push, then write the remote set — one bulk delete + one bulk put.
                const local = await getAllFromStore(STORES.DISCUSSIONS);
                // Final guard: a local edit may have landed during the reads above.
                if (this._discussionSyncPending) return false;
                const remoteIds = new Set(remote.map(d => d.id));
                const toDelete = local.filter(d => !remoteIds.has(d.id)).map(d => d.id);
                sameAccount(generation);
                await bulkDelete(STORES.DISCUSSIONS, toDelete);
                sameAccount(generation);
                await bulkPut({ [STORES.DISCUSSIONS]: remote });
                sameAccount(generation);
                await this._saveBase('discussion', payload);
                return true;
            } catch (e) {
                console.error('Discussion load from cloud failed:', e);
                return false;
            }
        },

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
            const generation = cacheGeneration;
            const cached = await getFromStore(storeName, key);
            if (generation !== cacheGeneration) return null;  // signed out during the read
            if (!isOnline) return cached ? cached.value : null;
            const refresh = fetcher().then(async value => {
                // Signed out mid-fetch: this belongs to the account that left
                if (generation !== cacheGeneration) throw new Error('signed out during refresh');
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
            if (cached || !authStatus || !authStatus.logged_in || !isOnline) return cached || null;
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
            if (!authStatus || !authStatus.logged_in || !isOnline) return { ok: false, configured: true };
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

        // Social Share: live calls through the server to Postiz and Gemini; nothing
        // is cached, the drafts live in the page until scheduled.
        getSocialConfig: async function() {
            const res = await authenticatedFetch('/api/social/config');
            if (!res.ok) throw new Error(await apiErrorMessage(res));
            return await res.json();
        },

        saveSocialConfig: async function(config) {
            const res = await authenticatedFetch('/api/social/config', { method: 'POST', body: JSON.stringify(config) });
            if (!res.ok) throw new Error(await apiErrorMessage(res));
            return await res.json();
        },

        testSocialConnection: async function() {
            const res = await authenticatedFetch('/api/social/test', { method: 'POST', body: JSON.stringify({}) });
            if (!res.ok) throw new Error(await apiErrorMessage(res));
            return await res.json();
        },

        getSocialIntegrations: async function() {
            const res = await authenticatedFetch('/api/social/integrations', { signal: AbortSignal.timeout(SOCIAL_TIMEOUT_MS) });
            if (!res.ok) throw new Error(await apiErrorMessage(res));
            return await res.json();
        },

        socialPreview: async function(url) {
            const res = await authenticatedFetch('/api/social/preview', {
                method: 'POST',
                body: JSON.stringify({ url }),
                signal: AbortSignal.timeout(SOCIAL_TIMEOUT_MS)
            });
            if (!res.ok) throw new Error(await apiErrorMessage(res));
            return await res.json();
        },

        // Every open Postiz slot in [startIso, endIso) (the caller's local
        // midnights): { slots: [ISO-8601 UTC, ...] } ascending.
        socialSlots: async function(channelId, startIso, endIso) {
            const q = new URLSearchParams({ channel: channelId, start: startIso, end: endIso });
            const res = await authenticatedFetch(`/api/social/slots?${q}`, {
                signal: AbortSignal.timeout(SOCIAL_TIMEOUT_MS)
            });
            if (!res.ok) throw new Error(await apiErrorMessage(res));
            return await res.json();
        },

        // Postiz posts in [startIso, endIso): { configured, posts, postiz_url }.
        socialPosts: async function(startIso, endIso) {
            const q = new URLSearchParams({ start: startIso, end: endIso });
            const res = await authenticatedFetch(`/api/social/posts?${q}`, {
                signal: AbortSignal.timeout(SOCIAL_TIMEOUT_MS)
            });
            if (!res.ok) throw new Error(await apiErrorMessage(res));
            return await res.json();
        },

        socialDraft: async function(url, channels) {
            const res = await authenticatedFetch('/api/social/draft', {
                method: 'POST',
                body: JSON.stringify({ url, channels }),
                signal: AbortSignal.timeout(SOCIAL_TIMEOUT_MS)
            });
            if (!res.ok) throw new Error(await apiErrorMessage(res));
            return await res.json();
        },

        // request.mode is 'now', 'schedule' (with date, or Postiz's next free
        // slot) or 'draft'; see social_plugin.schedule().
        socialSchedule: async function(request) {
            const res = await authenticatedFetch('/api/social/schedule', {
                method: 'POST',
                body: JSON.stringify(request),
                signal: AbortSignal.timeout(SOCIAL_TIMEOUT_MS)
            });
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

        getLinkedTodoTime: async function(todoId) {
            const pomodoros = await getAllFromStore(STORES.POMODOROS);
            return pomodoros
                .filter(p => p.linked_todo_id === todoId)
                .reduce((sum, p) => sum + (p.duration_minutes || 0), 0);
        },

        buildTodoTimeMap: async function() {
            const pomodoros = await getAllFromStore(STORES.POMODOROS);
            const map = {};
            for (const p of pomodoros) {
                if (p.linked_todo_id) {
                    map[p.linked_todo_id] = (map[p.linked_todo_id] || 0) + (p.duration_minutes || 0);
                }
            }
            return map;
        }
    };

    // Export
    if (typeof window !== 'undefined') {
        window.Storage = Storage;
    }

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = Storage;
    }

})(this);
