// Sign-in state, sync status, and the data kept on this device.

// Google Auth functions
let authStatus = { logged_in: false };

async function checkAuthStatus() {
    // Only the server knows whether Google sign-in is configured
    let googleConfigured = true;
    try {
        const res = await fetch('/api/auth/status');
        const serverStatus = await res.json();
        googleConfigured = serverStatus.google_configured;
    } catch (e) {
        console.error('Failed to check auth config:', e);
    }

    // Initialize Storage - this loads credentials from IndexedDB and plugin info
    try {
        await Storage.init({ google_configured: googleConfigured });
        // Signing in as another account clears the last one's data; ask
        // first when some of it never reached the cloud.
        const change = Storage.getAccountSwitch();
        if (change) {
            if (confirm(`${change.from}'s changes to ${change.unsynced.join(', ')} haven't been saved to the cloud.\n\nSigning in as ${change.to} deletes them from this device. Continue?\n\nCancel stays signed in as ${change.from}, so they can sync.`)) {
                await Storage.confirmAccountSwitch();
            } else {
                Storage.cancelAccountSwitch();
            }
            window.location.reload();
            return;
        }
    } catch (e) {
        console.error('Storage init failed:', e);
    }

    // Get auth status and plugin info from Storage
    authStatus = Storage.getAuthStatus();
    activePluginInfo = Storage.getActivePlugin();

    // Migrate any data from old localStorage to IndexedDB
    try { await Storage.migrateFromLocalStorage(); } catch (e) { console.error('Migration error:', e); }

    updateAuthUI();
    await updateStorageIndicator();

    if (authStatus.logged_in) {
        try {
            if (authStatus.needs_initial_sync) {
                await showInitialSyncModal();
            }
        } catch (e) {
            console.error('Sync error:', e);
        }
        // The bidirectional sync now runs in the BACKGROUND, so this screen
        // rendered instantly. Show current counts now, then refresh once the
        // sync settles to pick up merged/batch-uploaded records. The header
        // indicator shows "Syncing…" → "Synced" while this runs.
        updateGooglePomodoroCount();
        Storage.whenInitialSyncDone().then(() => {
            updateGooglePomodoroCount();
            updateStorageIndicator();
        });
    }

}

async function updateStorageIndicator() {
    const indicator = document.getElementById('storage-indicator');
    const indicatorDot = document.getElementById('storage-indicator-dot');
    const modeText = document.getElementById('storage-mode-text');
    const localDataCard = document.getElementById('local-data-card');

    if (Storage.isLocalMode()) {
        indicator.style.display = 'block';
        indicatorDot.style.background = '#f59e0b'; // Orange for local only
        modeText.textContent = 'Local Storage';
        indicator.title = 'Your data is stored locally on this device only';

        // Show local data card in settings
        localDataCard.style.display = 'block';
        await updateLocalPomodoroCount();
    } else {
        // When logged in, show sync status
        const syncStatus = Storage.getSyncStatus();
        indicator.style.display = 'block';

        if (!syncStatus.online) {
            indicatorDot.style.background = '#ef4444'; // Red for offline
            modeText.textContent = 'Offline';
            indicator.title = 'You are offline. Changes will sync when connected.';
        } else if (syncStatus.pending > 0 || syncStatus.syncing) {
            indicatorDot.style.background = '#3b82f6'; // Blue for syncing
            modeText.textContent = syncStatus.pending > 0
                ? `Syncing (${syncStatus.pending})`
                : 'Syncing...';
            indicator.title = 'Syncing with ' + (activePluginInfo ? activePluginInfo.name : 'cloud');
        } else if (syncStatus.error) {
            indicatorDot.style.background = '#ef4444'; // Red for error
            modeText.textContent = 'Sync Error';
            indicator.title = syncStatus.error;
        } else {
            indicatorDot.style.background = '#4ecca3'; // Green for synced
            modeText.textContent = 'Synced';
            indicator.title = 'Data is synced to ' + (activePluginInfo ? activePluginInfo.name : 'cloud');
        }

        localDataCard.style.display = 'block';
        await updateLocalPomodoroCount();
        updateGooglePomodoroCount();
    }
}

// Manual sync triggered by Sync Now button in settings
async function manualSync() {
    const syncButton = document.getElementById('sync-button');
    const statusEl = document.getElementById('migrate-status');
    syncButton.disabled = true;
    syncButton.textContent = 'Syncing...';
    statusEl.style.display = 'block';
    statusEl.style.color = 'var(--text-secondary)';
    statusEl.textContent = 'Syncing...';
    try {
        const result = await Storage.fullSync();
        await loadWeeklyOverview();
        await loadHistory();
        await updateStorageIndicator();
        statusEl.style.color = 'var(--success)';
        const parts = [];
        if (result.uploaded > 0) parts.push(`${result.uploaded} uploaded`);
        if (result.downloaded > 0) parts.push(`${result.downloaded} downloaded`);
        statusEl.textContent = parts.length > 0 ? `✓ ${parts.join(', ')}` : '✓ Already in sync';
    } catch (e) {
        console.error('Manual sync failed:', e);
        statusEl.style.color = 'var(--accent)';
        statusEl.textContent = 'Sync failed: ' + e.message;
    } finally {
        syncButton.disabled = false;
        syncButton.textContent = 'Sync Now';
    }
}

async function updateLocalPomodoroCount() {
    const container = document.getElementById('local-data-rows');
    if (!container) return;

    const pomoCount = await Storage.getLocalPomodoroCount();
    const todos = await Storage.getTodos();

    let html = `<div style="display: flex; align-items: center; justify-content: space-between; padding: 0.5rem 0; border-bottom: 1px solid var(--bg-tertiary);">
        <div><span style="font-size: 0.875rem; color: var(--text-secondary);">Pomodoros: </span><span style="font-weight: 500; color: var(--accent);">${pomoCount}</span></div>
        <div style="display: flex; gap: 0.5rem;">
            <button class="secondary" onclick="downloadLocalData()" style="padding: 0.25rem 0.75rem; font-size: 0.75rem;">Export CSV</button>
            <button class="secondary" onclick="document.getElementById('csv-upload-input').click()" style="padding: 0.25rem 0.75rem; font-size: 0.75rem;">Import CSV</button>
            <input type="file" id="csv-upload-input" accept=".csv" style="display: none;" onchange="uploadCSV(this)">
        </div>
    </div>`;

    // Todos row (if plugin active)
    try {
        const pluginRes = await Storage.pluginFetch('/api/plugins');
        const pluginData = pluginRes.ok ? await pluginRes.json() : { plugins: [] };
        const todosActive = pluginData.plugins.find(p => p.id === 'todos' && p.active);
        if (todosActive) {
            html += `<div style="display: flex; align-items: center; justify-content: space-between; padding: 0.5rem 0;">
                <div><span style="font-size: 0.875rem; color: var(--text-secondary);">Todos: </span><span style="font-weight: 500; color: var(--accent);">${todos.length}</span></div>
                <div style="display: flex; gap: 0.5rem;">
                    <button class="secondary" onclick="exportTodoCSV()" style="padding: 0.25rem 0.75rem; font-size: 0.75rem;">Export CSV</button>
                    <button class="secondary" onclick="document.getElementById('todo-csv-upload').click()" style="padding: 0.25rem 0.75rem; font-size: 0.75rem;">Import CSV</button>
                    <input type="file" id="todo-csv-upload" accept=".csv" style="display: none;" onchange="importTodoCSV(this)">
                </div>
            </div>`;
        }
    } catch (e) { /* offline */ }

    container.innerHTML = html;
}

async function updateGooglePomodoroCount() {
    const container = document.getElementById('cloud-data-counts');
    if (!container || !authStatus.logged_in) return;

    let pomoCount = 0;
    if (authStatus.synced_count != null) {
        pomoCount = authStatus.synced_count;
    } else {
        try {
            const res = await Storage.authenticatedFetch('/api/sheets/pomodoros/count');
            if (res.ok) {
                const data = await res.json();
                pomoCount = data.count || 0;
            }
        } catch (e) { /* offline */ }
    }

    let html = `<div style="display: flex; align-items: center; justify-content: space-between; padding: 0.5rem 0; border-bottom: 1px solid var(--bg-tertiary);">
        <div><span style="font-size: 0.875rem; color: var(--text-secondary);">Pomodoros: </span><span style="font-weight: 500; color: var(--accent);">${pomoCount}</span></div>
        <div style="display: flex; gap: 0.5rem;">
            <button class="secondary" onclick="downloadLocalData()" style="padding: 0.25rem 0.75rem; font-size: 0.75rem;">Export CSV</button>
            <button class="secondary" onclick="document.getElementById('cloud-csv-upload-pomo').click()" style="padding: 0.25rem 0.75rem; font-size: 0.75rem;">Import CSV</button>
            <input type="file" id="cloud-csv-upload-pomo" accept=".csv" style="display: none;" onchange="uploadCSV(this)">
        </div>
    </div>`;

    try {
        const pluginRes = await Storage.pluginFetch('/api/plugins');
        const pluginData = pluginRes.ok ? await pluginRes.json() : { plugins: [] };
        const todosActive = pluginData.plugins.find(p => p.id === 'todos' && p.active);
        if (todosActive) {
            const todos = await Storage.getTodos();
            html += `<div style="display: flex; align-items: center; justify-content: space-between; padding: 0.5rem 0;">
                <div><span style="font-size: 0.875rem; color: var(--text-secondary);">Todos: </span><span style="font-weight: 500; color: var(--accent);">${todos.length}</span></div>
                <div style="display: flex; gap: 0.5rem;">
                    <button class="secondary" onclick="exportTodoCSV()" style="padding: 0.25rem 0.75rem; font-size: 0.75rem;">Export CSV</button>
                    <button class="secondary" onclick="document.getElementById('cloud-csv-upload-todo').click()" style="padding: 0.25rem 0.75rem; font-size: 0.75rem;">Import CSV</button>
                    <input type="file" id="cloud-csv-upload-todo" accept=".csv" style="display: none;" onchange="importTodoCSV(this)">
                </div>
            </div>`;
        }
    } catch (e) { /* offline */ }

    container.innerHTML = html;
}

// Show local data migration modal
async function showLocalMigrationModal() {
    const count = await Storage.getLocalPomodoroCount();
    if (count === 0) return;

    document.getElementById('local-migration-count').textContent =
        `Found ${count} pomodoro${count > 1 ? 's' : ''} in IndexedDB.`;
    document.getElementById('local-migration-modal').classList.add('active');

    // Wait for user to make a choice
    return new Promise((resolve) => {
        window._localMigrationResolve = resolve;
    });
}

// Perform local data migration
async function performLocalMigration() {
    const statusEl = document.getElementById('local-migration-status');
    statusEl.style.display = 'block';
    statusEl.style.color = 'var(--text-secondary)';
    statusEl.textContent = 'Uploading...';

    try {
        const result = await Storage.migrateLocalToBackend();
        statusEl.style.color = 'var(--success)';
        statusEl.textContent = `Uploaded ${result.migrated} pomodoros` +
            (result.skipped > 0 ? ` (${result.skipped} already existed)` : '');

        // Also migrate settings if they exist
        await Storage.migrateLocalSettingsToBackend();

        setTimeout(() => {
            document.getElementById('local-migration-modal').classList.remove('active');
            updateStorageIndicator();
            if (window._localMigrationResolve) {
                window._localMigrationResolve();
                delete window._localMigrationResolve;
            }
        }, 1500);
    } catch (e) {
        statusEl.style.color = 'var(--accent)';
        statusEl.textContent = 'Upload failed: ' + e.message;
    }
}

// Discard local data migration
async function discardLocalMigration() {
    await Storage.clearLocalData();
    document.getElementById('local-migration-modal').classList.remove('active');
    await updateStorageIndicator();
    if (window._localMigrationResolve) {
        window._localMigrationResolve();
        delete window._localMigrationResolve;
    }
}

// Export all data as CSV
async function exportData() {
    await Storage.downloadCSV();
}

// Local data management functions
async function downloadLocalData() {
    await Storage.downloadLocalCSV();
    const statusEl = document.getElementById('local-data-status');
    statusEl.style.display = 'block';
    statusEl.style.color = 'var(--success)';
    statusEl.textContent = 'Downloaded!';
    setTimeout(() => { statusEl.style.display = 'none'; }, 2000);
}

async function uploadCSV(input) {
    const file = input.files[0];
    if (!file) return;

    const statusEl = document.getElementById('local-data-status');
    statusEl.style.display = 'block';
    statusEl.style.color = 'var(--text-secondary)';
    statusEl.textContent = 'Importing...';

    try {
        const text = await file.text();
        const lines = text.trim().split('\n');

        // Skip header row
        if (lines.length < 2) {
            throw new Error('CSV file is empty');
        }

        // Parse CSV (handle quoted fields)
        function parseCSVLine(line) {
            const result = [];
            let current = '';
            let inQuotes = false;
            for (let i = 0; i < line.length; i++) {
                const char = line[i];
                if (char === '"') {
                    if (inQuotes && line[i + 1] === '"') {
                        current += '"';
                        i++;
                    } else {
                        inQuotes = !inQuotes;
                    }
                } else if (char === ',' && !inQuotes) {
                    result.push(current);
                    current = '';
                } else {
                    current += char;
                }
            }
            result.push(current);
            return result;
        }

        let imported = 0;
        let skipped = 0;

        // Get existing IDs to avoid duplicates
        const existingPomodoros = await Storage.getPomodoros();
        const existingIds = new Set(existingPomodoros.map(p => p.id));

        for (let i = 1; i < lines.length; i++) {
            const fields = parseCSVLine(lines[i]);
            if (fields.length < 6) continue;

            const [id, name, type, start_time, end_time, duration_minutes, notes] = fields;

            if (existingIds.has(id)) {
                skipped++;
                continue;
            }

            await Storage.createManualPomodoro({
                id: id,  // Preserve original ID
                name: name || '',
                type: type || 'Product',
                start_time: start_time,
                end_time: end_time,
                duration_minutes: parseInt(duration_minutes) || 25,
                notes: notes || null
            });
            imported++;
        }

        statusEl.style.color = 'var(--success)';
        statusEl.textContent = `✓ Imported ${imported} pomodoros` + (skipped > 0 ? ` (${skipped} duplicates skipped)` : '');

        // Reload views
        await loadWeeklyOverview();
        await loadHistory();
        await updateStorageIndicator();
        await updateLocalPomodoroCount();
        if (authStatus.logged_in) updateGooglePomodoroCount();

    } catch (e) {
        statusEl.style.color = 'var(--accent)';
        statusEl.textContent = 'Import failed: ' + e.message;
    }

    // Reset file input for future uploads
    input.value = '';
}

function confirmClearLocalData() {
    document.getElementById('clear-data-modal').classList.add('active');
}

function hideClearDataModal() {
    document.getElementById('clear-data-modal').classList.remove('active');
}

async function clearLocalDataConfirmed() {
    await Storage.clearLocalData();
    hideClearDataModal();
    await updateLocalPomodoroCount();
    await loadWeeklyOverview();
    await loadHistory();
    await loadSettings();

    const statusEl = document.getElementById('local-data-status');
    statusEl.style.display = 'block';
    statusEl.style.color = 'var(--success)';
    statusEl.textContent = 'All local data cleared';
    setTimeout(() => { statusEl.style.display = 'none'; }, 2000);
}

// Listen for storage changes from other tabs
window.addEventListener('acquacotta-storage-change', async () => {
    await loadWeeklyOverview();
    await loadHistory();
    await updateLocalPomodoroCount();
});

// Listen for sync status changes
// Set the cloud card's status line to reflect the live sync state. While the
// background bidirectional sync runs, say so plainly; when it settles, confirm.
function updateCloudSyncStatusText(pluginName) {
    const el = document.getElementById('cloud-sync-status-text');
    if (!el) return;
    const name = pluginName || (activePluginInfo ? activePluginInfo.name : 'the cloud');
    const s = Storage.getSyncStatus ? Storage.getSyncStatus() : {};
    if (s.syncing) {
        el.textContent = '⟳ Syncing your data with ' + name + '…';
        el.style.color = 'var(--text-secondary)';
    } else if (s.pending > 0) {
        el.textContent = '⟳ ' + s.pending + ' change' + (s.pending === 1 ? '' : 's') + ' pending sync…';
        el.style.color = 'var(--text-secondary)';
    } else {
        el.textContent = '✓ Data synced to ' + name;
        el.style.color = 'var(--success)';
    }
}

window.addEventListener('acquacotta-sync-status', async (event) => {
    await updateStorageIndicator();
    if (authStatus && authStatus.logged_in) {
        updateCloudSyncStatusText();
    }
});
