/**
 * Pomodoros, settings and reports.
 *
 * Part of the Storage layer; storage.js explains how the files fit together.
 */

(function(global) {
    'use strict';

    const parts = global.StorageParts;
    const {
        STORES, DEFAULT_SETTINGS, state, generateUUID, getAllFromStore, getRangeFromIndex,
        getFromStore, putInStore, bulkPut, deleteFromStore, addToSyncQueue,
    } = parts;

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

    Object.assign(parts.api, {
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
                if (!state.db) { reject(new Error('Database not initialized')); return; }
                const tx = state.db.transaction(STORES.POMODOROS, 'readonly');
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
            if (state.authStatus && state.authStatus.logged_in) {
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
            if (state.authStatus && state.authStatus.logged_in) {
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
            if (state.authStatus && state.authStatus.logged_in) {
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
            if (state.authStatus && state.authStatus.logged_in) {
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
            if (state.authStatus && state.authStatus.logged_in) {
                await addToSyncQueue('update', 'settings', 'all', allSettings);
                this.syncToSheets();
            }

            return { status: 'ok' };
        },

        saveSetting: async function(key, value) {
            await putInStore(STORES.SETTINGS, { key, value, synced: false });
            if (state.authStatus && state.authStatus.logged_in) {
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
    });
})(this);
