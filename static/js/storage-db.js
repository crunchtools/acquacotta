/**
 * IndexedDB: the store schema, the state every storage file shares, and the transaction helpers.
 *
 * Part of the Storage layer; storage.js explains how the files fit together.
 */

(function(global) {
    'use strict';

    const parts = global.StorageParts = { api: {} };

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

    // Storage state: reassigned by several files, so always read as state.<name>
    const state = {
        db: null,
        authStatus: null,
        storedCredentials: null,  // OAuth credentials from IndexedDB (ephemeral)
        cachedSpreadsheetId: null,  // Legacy alias — kept for backwards compat
        cachedLocationFields: {},   // All plugin location fields from SETTINGS
        isOnline: navigator.onLine,
        syncInProgress: false,
        cachedActivePlugin: null, // Active storage plugin metadata from /api/plugins
        syncLockPromise: null,  // Promise-based lock to prevent race conditions
        pendingSyncCount: 0,
        lastSyncError: null,
        initialSyncPromise: null,  // Background bidirectional sync started at login
        cacheGeneration: 0,  // Bumped at sign-out so in-flight refreshes can't refill a cleared cache
        // A sign-in that would clear another account's unsynced changes, held
        // until the page asks (see Storage.getAccountSwitch).
        accountSwitch: null,
    };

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
        if (state.db) return Promise.resolve(state.db);
        return new Promise((resolve, reject) => {
            const request = indexedDB.open(DB_NAME, DB_VERSION);

            request.onerror = () => {
                console.error('IndexedDB error:', request.error);
                reject(request.error);
            };

            request.onsuccess = () => {
                state.db = request.result;
                resolve(state.db);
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
            if (!state.db) {
                reject(new Error('Database not initialized'));
                return;
            }
            const transaction = state.db.transaction(storeName, mode);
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
            if (!state.db) {
                reject(new Error('Database not initialized'));
                return;
            }
            const transaction = state.db.transaction(entries.map(([name]) => name), 'readwrite');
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
            if (!state.db) {
                reject(new Error('Database not initialized'));
                return;
            }
            const transaction = state.db.transaction(names, 'readwrite');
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
            if (!state.db) {
                reject(new Error('Database not initialized'));
                return;
            }
            const transaction = state.db.transaction([storeName], 'readwrite');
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

    Object.assign(parts, {
        DISCUSSION_SYNC_DEBOUNCE_MS, TRAVEL_SYNC_DEBOUNCE_MS, TRAVEL_WRITER_KEY,
        TRAVEL_HISTORY_KEEP, PENDING_AUTH_KEY, STORES, STORE_SCHEMA, DEFAULT_SETTINGS,
        MAX_SYNC_RETRIES, LOCATION_FIELDS, BACKEND_CREDENTIAL_FIELDS, FIRST_LOAD_WAIT_MS,
        firstLoads, heldEdits, SYNCED_KINDS, DOCUMENTS, PUSH_ATTEMPTS, state, generateUUID,
        openDatabase, getAllFromStore, countInStore, getRangeFromIndex, getFromStore, putInStore,
        bulkPut, deleteFromStore, bulkWrite, bulkDelete, clearStore,
    });

    Object.assign(parts.api, {
        /**
         * Open IndexedDB without running auth/network initialization.
         * Call this early so IndexedDB reads (settings, pomodoros) work
         * before the full init() completes.
         */
        openDatabase: openDatabase,
    });
})(this);
