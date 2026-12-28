/**
 * Pomodoro and settings sync: the durable queue of local changes and the pull from the cloud backend.
 *
 * Part of the Storage layer; storage.js explains how the files fit together.
 */

(function(global) {
    'use strict';

    const parts = global.StorageParts;
    const {
        STORES, MAX_SYNC_RETRIES, state, getAllFromStore, getFromStore, putInStore, bulkPut,
        deleteFromStore, authenticatedFetch,
    } = parts;

    // Call right before each write a cloud load makes. A write already queued runs
    // before sign-out's clear; one after it would refill the cleared stores with
    // the account that left, so it throws instead.
    function sameAccount(generation) {
        if (generation !== state.cacheGeneration) throw new Error('signed out during the load');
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
        state.pendingSyncCount = queue.length;
        dispatchSyncStatusEvent();
    }

    /**
     * Dispatch sync status event for UI updates
     */
    function dispatchSyncStatusEvent() {
        window.dispatchEvent(new CustomEvent('acquacotta-sync-status', {
            detail: {
                syncing: state.syncInProgress,
                pending: state.pendingSyncCount,
                online: state.isOnline,
                error: state.lastSyncError,
                loggedIn: state.authStatus && state.authStatus.logged_in
            }
        }));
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
        if (!state.authStatus || !state.authStatus.logged_in || !state.isOnline) {
            return;
        }

        // Promise-based lock to prevent concurrent sync operations
        if (state.syncLockPromise) {
            // Another sync is in progress, wait for it to complete then return
            // (don't start another sync, let the current one handle all items)
            await state.syncLockPromise;
            return;
        }

        let resolveLock;
        state.syncLockPromise = new Promise(resolve => { resolveLock = resolve; });

        state.syncInProgress = true;
        state.lastSyncError = null;
        dispatchSyncStatusEvent();

        const generation = state.cacheGeneration;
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
                    if (generation !== state.cacheGeneration) return;
                    // Update retry count
                    item.retries = (item.retries || 0) + 1;
                    if (item.retries >= MAX_SYNC_RETRIES) {
                        console.error('Max retries reached for sync item:', item);
                        state.lastSyncError = `Failed to sync after ${MAX_SYNC_RETRIES} retries`;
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
            state.lastSyncError = e.message;
        } finally {
            state.syncInProgress = false;
            state.syncLockPromise = null;
            resolveLock();  // Release the lock
            await updatePendingCount();
        }
    }

    /**
     * Pull data from Google Sheets to IndexedDB
     */
    async function syncFromSheets() {
        if (!state.authStatus || !state.authStatus.logged_in || !state.isOnline) {
            return { success: false, error: 'Not logged in or offline' };
        }

        state.syncInProgress = true;
        state.lastSyncError = null;
        dispatchSyncStatusEvent();

        const generation = state.cacheGeneration;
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
            for (const [field, value] of Object.entries(state.cachedLocationFields)) {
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
            state.lastSyncError = e.message;
            return { success: false, error: e.message };
        } finally {
            state.syncInProgress = false;
            dispatchSyncStatusEvent();
        }
    }

    Object.assign(parts, {
        sameAccount, addToSyncQueue, updatePendingCount, dispatchSyncStatusEvent, processSyncQueue,
    });

    Object.assign(parts.api, {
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
            if (!state.authStatus || !state.authStatus.logged_in) {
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
            if (!state.authStatus || !state.authStatus.logged_in) {
                return { uploaded: 0, downloaded: 0 };
            }
            let uploaded = 0, downloaded = 0;
            const generation = state.cacheGeneration;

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
    });
})(this);
