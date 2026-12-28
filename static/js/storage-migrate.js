/**
 * CSV export, clearing local data, and moving it between backends.
 *
 * Part of the Storage layer; storage.js explains how the files fit together.
 */

(function(global) {
    'use strict';

    const parts = global.StorageParts;
    const {
        STORES, state, getAllFromStore, getFromStore, putInStore, bulkPut, clearStore,
        authenticatedFetch, sameAccount, updatePendingCount,
    } = parts;

    Object.assign(parts.api, {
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
            const generation = state.cacheGeneration;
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
            if (!state.authStatus || !state.authStatus.logged_in) {
                return { migrated: 0, skipped: 0, error: 'Not logged in' };
            }

            const generation = state.cacheGeneration;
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
            if (!state.authStatus || !state.authStatus.logged_in) {
                return { migrated: false, error: 'Not logged in' };
            }

            const generation = state.cacheGeneration;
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
    });
})(this);
