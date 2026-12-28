/**
 * Start-up, sign-in, account switches and sign-out.
 *
 * Part of the Storage layer; storage.js explains how the files fit together.
 */

(function(global) {
    'use strict';

    const parts = global.StorageParts;
    const Storage = parts.api;
    const {
        PENDING_AUTH_KEY, STORES, STORE_SCHEMA, LOCATION_FIELDS, firstLoads, heldEdits,
        SYNCED_KINDS, state, openDatabase, getAllFromStore, getFromStore, putInStore, bulkPut,
        deleteFromStore, clearStore, loadCredentials, clearCredentials, authenticatedFetch,
        authenticatedFetchRaw, pluginFetch, sameAccount, updatePendingCount,
        dispatchSyncStatusEvent, processSyncQueue,
    } = parts;

    // Every store but AUTH holds the signed-in account's data (or a copy of it).
    const USER_STORES = STORE_SCHEMA.map(d => d.name).filter(name => name !== STORES.AUTH);

    // The account whose data the stores hold. Kept through sign-out, so the next
    // sign-in can tell whether it is the same person (see consumePendingAuth).
    const OWNER_KEY = 'owner';
    // Set when sign-out left a store uncleared; init retries until it clears.
    const UNCLEARED_KEY = 'uncleared';
    const UNCLEARED_LOCAL_KEY = 'acquacotta_uncleared';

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
        if (!creds || !creds.token || !state.isOnline) return;
        const saved = {
            storedCredentials: state.storedCredentials,
            cachedLocationFields: state.cachedLocationFields,
            authStatus: state.authStatus,
        };
        state.storedCredentials = creds;
        state.cachedLocationFields = await loadLocationFields();
        state.authStatus = { logged_in: true };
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
            Object.assign(state, saved);
        }
    }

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
                            state.accountSwitch = { from: previous, to: email, unsynced };
                            return;
                        }
                    }
                    // Stop if it won't clear, rather than load over it. Any load
                    // started for the last account must not write after the clear.
                    state.cacheGeneration++;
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

    Object.assign(parts.api, {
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
            if (state.accountSwitch) {
                // Nobody is signed in until the page asks and the user answers
                state.authStatus = { logged_in: false, google_configured: status ? status.google_configured : true };
                return;
            }

            // Before any cloud load can run: edits left unpushed by the last page
            await this._restorePending();

            // Load credentials from AUTH store (ephemeral - OAuth tokens only)
            const creds = await loadCredentials();

            // Load all storage location fields from SETTINGS store (persistent)
            state.cachedLocationFields = await loadLocationFields();
            // Legacy alias for backwards compat
            state.cachedSpreadsheetId = state.cachedLocationFields.spreadsheet_id || null;

            // Load storage_existed from SETTINGS store
            const storageExistedSetting = await getFromStore(STORES.SETTINGS, 'storage_existed');
            const storageExisted = storageExistedSetting ? storageExistedSetting.value : false;

            // Fetch active plugin info to know which location fields are required
            try {
                const pluginRes = await pluginFetch('/api/plugins');
                if (pluginRes.ok) {
                    const pluginData = await pluginRes.json();
                    state.cachedActivePlugin = pluginData.plugins.find(p => p.active && p.plugin_type === 'storage') || null;
                }
            } catch (e) { console.warn('Plugin lookup failed (offline) — falling back to checking any location field:', e); }
            const activePlugin = state.cachedActivePlugin;

            const requiredFields = activePlugin ? (activePlugin.frontend_fields || []) : [];
            const hasRequiredLocation = requiredFields.length === 0 ||
                requiredFields.some(f => state.cachedLocationFields[f]);
            const hasAnyCreds = creds && creds.token;

            if (hasAnyCreds && hasRequiredLocation) {
                state.authStatus = {
                    logged_in: true,
                    email: creds.user_email,
                    name: creds.user_name,
                    picture: creds.user_picture,
                    spreadsheet_id: state.cachedSpreadsheetId,
                    folder_id: state.cachedLocationFields.folder_id || null,
                    pcloud_folder_path: state.cachedLocationFields.pcloud_folder_path || null,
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
                                state.cachedLocationFields[field] = provData[field];
                                await putInStore(STORES.SETTINGS, { key: field, value: provData[field], synced: true });
                            }
                        }
                        state.cachedSpreadsheetId = state.cachedLocationFields.spreadsheet_id || null;
                        await putInStore(STORES.SETTINGS, { key: 'storage_existed', value: provData.existed, synced: true });
                        provisioned = true;
                    }
                } catch (e) {
                    console.error('Auto-provision failed:', e);
                }

                if (provisioned) {
                    state.authStatus = {
                        logged_in: true,
                        email: creds.user_email,
                        name: creds.user_name,
                        picture: creds.user_picture,
                        spreadsheet_id: state.cachedSpreadsheetId,
                        folder_id: state.cachedLocationFields.folder_id || null,
                    pcloud_folder_path: state.cachedLocationFields.pcloud_folder_path || null,
                    pcloud_linked: !!(creds && creds.pcloud_token),
                        needs_initial_sync: true,
                        needs_relogin: false
                    };
                } else {
                    state.authStatus = {
                        logged_in: false,
                        needs_relogin: true,
                        google_configured: true,
                        relogin_reason: activePlugin
                            ? `Could not set up ${activePlugin.name}. Please sign in again.`
                            : 'Please sign in again'
                    };
                }
            } else {
                state.authStatus = {
                    logged_in: false,
                    google_configured: status ? status.google_configured : true
                };
            }

            // Set up online/offline listeners
            window.addEventListener('online', () => {
                state.isOnline = true;
                dispatchSyncStatusEvent();
                // Trigger sync when coming back online
                if (state.authStatus && state.authStatus.logged_in) {
                    this.syncToSheets();
                    this._flushPending();
                }
            });

            window.addEventListener('offline', () => {
                state.isOnline = false;
                dispatchSyncStatusEvent();
            });

            // Update pending count
            await updatePendingCount();

            // Edits the last page left unpushed go up before any load pulls
            if (state.authStatus.logged_in && state.isOnline) this._flushPending();

            // Bidirectional sync on every page load when logged in.
            // Runs in the BACKGROUND (not awaited) so init() returns immediately and
            // the logged-in UI renders instantly. It flips syncInProgress and emits
            // sync-status events, so the header shows "Syncing…" then "Synced" and the
            // data counts fill in when it completes. Callers can await
            // Storage.whenInitialSyncDone() if they need the merged data.
            if (state.authStatus.logged_in && state.storedCredentials) {
                const generation = state.cacheGeneration;
                state.initialSyncPromise = (async () => {
                    state.syncInProgress = true;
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
                        state.authStatus.synced_count = allLocal.length;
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
                                for (const [field, value] of Object.entries(state.cachedLocationFields)) {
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
                        state.syncInProgress = false;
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
            return state.initialSyncPromise || Promise.resolve();
        },

        /**
         * Check if using local-only mode (not logged in)
         * @returns {boolean}
         */
        isLocalMode: function() {
            return !state.authStatus || !state.authStatus.logged_in;
        },

        /**
         * Get auth status
         * @returns {object|null}
         */
        getAuthStatus: function() {
            return state.authStatus;
        },

        getActivePlugin: function() {
            return state.cachedActivePlugin;
        },

        /**
         * Check if online
         * @returns {boolean}
         */
        isOnline: function() {
            return state.isOnline;
        },

        /**
         * Get sync status
         * @returns {object}
         */
        getSyncStatus: function() {
            return {
                syncing: state.syncInProgress,
                pending: state.pendingSyncCount,
                online: state.isOnline,
                error: state.lastSyncError,
                loggedIn: state.authStatus && state.authStatus.logged_in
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
                if (!state.db) {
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
            return state.accountSwitch;
        },

        /**
         * The user agreed to lose the last account's unsynced changes: clear its
         * data and store the waiting sign-in. Reload afterwards to start as it.
         * @returns {Promise}
         */
        confirmAccountSwitch: async function() {
            state.accountSwitch = null;
            await consumePendingAuth({ confirmed: true });
        },

        /**
         * The user kept the last account: drop the waiting sign-in, leaving that
         * account's credentials and data as they were, so its changes sync once
         * the page reloads signed in as it.
         */
        cancelAccountSwitch: function() {
            state.accountSwitch = null;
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
            if (!force && state.authStatus && state.authStatus.logged_in && state.isOnline) {
                const flushes = [this._flushPending()];
                if (state.pendingSyncCount > 0) flushes.push(processSyncQueue());
                await Promise.all(flushes);
            }
            const unsynced = await this.unsyncedChanges();
            if (unsynced.length && !force) return { signedOut: false, unsynced };

            // First, so a load still in flight can't write after the clear
            state.cacheGeneration++;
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
            state.storedCredentials = null;
            state.cachedSpreadsheetId = null;
            state.cachedLocationFields = {};
            state.initialSyncPromise = null;
            state.authStatus = { logged_in: false, google_configured: true };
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
            state.cachedLocationFields[field] = newId;
            if (field === 'spreadsheet_id') state.cachedSpreadsheetId = newId;
        },

        /**
         * Update spreadsheet ID in IndexedDB (legacy compat wrapper)
         * @param {string} newId - New spreadsheet ID
         * @returns {Promise}
         */
        updateSpreadsheetId: async function(newId) {
            await this.updateLocationField('spreadsheet_id', newId);
        },
    });
})(this);
