// The first sync, signing in and out, and moving data to and from the cloud.

async function showInitialSyncModal() {
    // Automatic bidirectional merge with duplicate detection
    try {
        const localPomodoros = await Storage.getLocalPomodorosForMigration();
        const localCount = localPomodoros.length;
        const localIds = new Set(localPomodoros.map(p => p.id));

        // Fetch Sheets data
        let sheetsData = [];
        let sheetsCount = 0;
        try {
            const res = await Storage.authenticatedFetch('/api/sheets/pomodoros');
            if (res.ok) {
                sheetsData = await res.json();
                sheetsCount = sheetsData.length;
            }
        } catch (e) {
            console.error('Failed to fetch sheets data:', e);
        }

        // Check for duplicate IDs in Sheets
        const sheetsIds = sheetsData.map(p => p.id);
        const sheetsIdCounts = {};
        sheetsIds.forEach(id => {
            sheetsIdCounts[id] = (sheetsIdCounts[id] || 0) + 1;
        });
        const duplicateIds = Object.entries(sheetsIdCounts).filter(([id, count]) => count > 1);

        const modal = document.getElementById('initial-sync-modal');
        const titleEl = document.getElementById('sync-modal-title');
        const descEl = document.getElementById('sync-modal-desc');
        const countsEl = document.getElementById('sync-counts');
        const actionsEl = document.getElementById('sync-modal-actions');

        // Clear previous content
        actionsEl.innerHTML = '';

        if (duplicateIds.length > 0) {
            // Duplicates found in Sheets - warn user
            titleEl.textContent = 'Duplicate Entries Found';
            descEl.innerHTML = `Your Google Sheet has <strong>${duplicateIds.length} duplicate IDs</strong>. Please open your spreadsheet and remove duplicate rows before syncing.`;
            countsEl.innerHTML = `
                <span style="color: #ef4444;">Found ${duplicateIds.length} duplicate ID${duplicateIds.length > 1 ? 's' : ''} in Google Sheets.</span><br>
                <span style="color: var(--text-secondary); font-size: 0.8rem;">Sort column A (id) to find and delete duplicates.</span>
            `;
            actionsEl.innerHTML = `
                <button class="secondary" onclick="performInitialSync('skip')">Skip Sync</button>
                <a href="https://docs.google.com/spreadsheets/d/${escapeHtml(authStatus.spreadsheet_id)}" target="_blank" class="primary" style="display: inline-block; padding: 0.75rem 1.5rem; text-decoration: none; border-radius: 0.25rem; background: var(--primary); color: white;">Open Spreadsheet</a>
            `;
            modal.classList.add('active');
            return;
        }

        if (localCount === 0 && sheetsCount === 0) {
            // Neither has data - complete silently
            await performInitialSync('skip');
            return;
        }

        // Calculate what needs to sync
        const sheetsIdSet = new Set(sheetsIds);
        const toUpload = localPomodoros.filter(p => !sheetsIdSet.has(p.id));
        const toDownload = sheetsData.filter(p => !localIds.has(p.id));

        if (toUpload.length === 0 && toDownload.length === 0) {
            // Already in sync - complete silently
            await performInitialSync('skip');
            return;
        }

        // Show merge summary and auto-merge
        titleEl.textContent = 'Syncing Data...';
        descEl.textContent = 'Merging your local data with Google Sheets.';
        countsEl.innerHTML = `
            <span style="color: var(--accent);">${toUpload.length} to upload to Sheets</span><br>
            <span style="color: var(--success);">${toDownload.length} to download from Sheets</span>
        `;
        actionsEl.innerHTML = '';
        modal.classList.add('active');

        // Perform automatic merge
        await performInitialSync('merge');

    } catch (e) {
        console.error('Failed to check sync sources:', e);
    }
}

async function performInitialSync(action) {
    const modal = document.getElementById('initial-sync-modal');
    const descEl = document.getElementById('sync-modal-desc');
    const actionsEl = document.getElementById('sync-modal-actions');

    descEl.textContent = 'Syncing...';
    actionsEl.innerHTML = '';

    try {
        let result = { success: true, uploaded: 0, downloaded: 0 };

        if (action === 'upload') {
            // Upload local data to Sheets
            result = await Storage.migrateLocalToBackend();
            await Storage.migrateLocalSettingsToBackend();
        } else if (action === 'download') {
            // Download from Sheets to IndexedDB
            result = await Storage.syncFromSheets();
        } else if (action === 'merge') {
            // Bidirectional merge: upload missing to Sheets, download missing to local
            const uploadResult = await Storage.migrateLocalToBackend();
            const downloadResult = await Storage.syncFromSheets();
            await Storage.migrateLocalSettingsToBackend();
            result = {
                success: true,
                uploaded: uploadResult.migrated || 0,
                downloaded: downloadResult.imported || 0
            };
        }
        // 'skip' just clears the flag and continues

        // Clear the initial sync flag
        await fetch('/api/auth/clear-initial-sync', { method: 'POST' });

        modal.classList.remove('active');
        // Reload all data views
        await loadWeeklyOverview();
        await loadHistory();
        await loadSettings();
        await updateStorageIndicator();

        // Show status message
        const statusEl = document.getElementById('migrate-status');
        if (statusEl) {
            statusEl.style.display = 'block';
            statusEl.style.color = 'var(--success)';
            if (result.uploaded > 0 || result.downloaded > 0) {
                // Merge result
                const parts = [];
                if (result.uploaded > 0) parts.push(`${result.uploaded} uploaded`);
                if (result.downloaded > 0) parts.push(`${result.downloaded} downloaded`);
                statusEl.textContent = `✓ ${parts.join(', ')}`;
            } else if (result.migrated > 0 || result.imported > 0) {
                statusEl.textContent = `✓ Synced ${result.migrated || result.imported} pomodoros`;
            } else {
                statusEl.textContent = '✓ Sync complete';
            }
        }
    } catch (e) {
        descEl.textContent = 'Sync failed: ' + e.message;
        descEl.style.color = 'var(--accent)';
        actionsEl.innerHTML = `<button class="primary" onclick="document.getElementById('initial-sync-modal').classList.remove('active')">Close</button>`;
    }
}

async function loginWithGoogle() {
    // Which backend is the login form offering? Send the id under the
    // matching param name so a folder id is never treated as a
    // spreadsheet id (or vice versa). The server resolves the user's
    // authoritative backend in the callback regardless; this only
    // controls which explicit location the user may have typed.
    const isJsonDrive = activePluginInfo && activePluginInfo.id === 'json-google-drive';
    const field = isJsonDrive ? 'folder_id' : 'spreadsheet_id';

    let locationId = document.getElementById('login-spreadsheet-id').value.trim();

    // If input is empty, try to get the stored id for this backend from IndexedDB
    if (!locationId) {
        const storedId = await Storage.getStoredLocationId(field);
        if (storedId) {
            locationId = storedId;
        }
    }

    const params = new URLSearchParams();
    if (locationId) params.set(field, locationId);
    // A link shared while signed out travels through Google in the signed
    // OAuth state; the callback lands back on the Social tab with it.
    const pendingShare = socialStoredShare();
    if (pendingShare) params.set('share', pendingShare);
    rememberRouteForSignIn();
    const query = params.toString();
    window.location.href = '/auth/google' + (query ? '?' + query : '');
}

function loginPCloud() {
    // pCloud never learns who you are in Acquacotta terms, so the server
    // needs the signed-in email to know whose folder it is linking. It gets
    // signed into the OAuth state on the way out.
    if (!authStatus.logged_in || !authStatus.email) {
        alert('Sign in with Google first, then link your pCloud account.');
        return;
    }
    window.location.href = '/auth/pcloud?user_email=' + encodeURIComponent(authStatus.email);
}

// Sign-out removes this account's data from the device; changes that
// couldn't reach the cloud are lost, so ask first.
async function logoutFromGoogle() {
    let result = await Storage.logout();
    if (!result.signedOut) {
        const where = activePluginInfo ? activePluginInfo.name : 'the cloud';
        const why = Storage.isOnline() ? 'could not be saved' : 'are waiting for a connection';
        if (!confirm(`Your changes to ${result.unsynced.join(', ')} ${why} to ${where}.\n\nSigning out deletes them from this device. Sign out anyway?`)) return;
        result = await Storage.logout({ force: true });
    }
    if (result.uncleared) {
        alert('Signed out, but some of your data could not be removed from this device yet. It will be removed when the app next loads.');
    }
    // Start clean: nothing the last account's tabs drew survives
    window.location.reload();
}

let activePluginInfo = null;

function updateAuthUI() {
    const loggedOut = document.getElementById('google-logged-out');
    const loggedIn = document.getElementById('google-logged-in');
    const loginBtn = document.getElementById('google-login-btn');
    const notConfigured = document.getElementById('google-not-configured');

    const isJsonDrive = activePluginInfo && activePluginInfo.id === 'json-google-drive';
    const isPCloud = activePluginInfo && activePluginInfo.id === 'json-pcloud';
    const isSheets = !activePluginInfo || activePluginInfo.id === 'sheets';
    const pluginName = activePluginInfo ? activePluginInfo.name : 'Google Sheets';

    // The status shows the live sync state, so it never says synced while syncing
    const remoteLabel = isSheets ? 'Remote Data: Sheets' : isJsonDrive ? 'Remote Data: JSON-Google Drive' : 'Remote Data: ' + pluginName;
    document.getElementById('cloud-sync-title').textContent = remoteLabel;
    updateCloudSyncStatusText(pluginName);

    // Show the location-id input on login, labelled for the active backend.
    // JSON-on-Drive uses a Drive Folder ID; Sheets uses a Spreadsheet ID.
    // The two are distinct ids and are never conflated. pCloud's location is
    // a folder path chosen when the account is linked, so there is nothing
    // to type at the Google sign-in step.
    const loginSpreadsheetSection = document.getElementById('login-spreadsheet-section');
    const loginLocationLabel = document.getElementById('login-location-label');
    const loginLocationHint = document.getElementById('login-location-hint');
    if (loginSpreadsheetSection && isPCloud) {
        loginSpreadsheetSection.style.display = 'none';
    } else if (loginSpreadsheetSection) {
        loginSpreadsheetSection.style.display = 'block';
        loginSpreadsheetSection.dataset.backend = isJsonDrive ? 'json-google-drive' : 'sheets';
        if (isJsonDrive) {
            if (loginLocationLabel) loginLocationLabel.textContent = 'Existing Drive Folder ID (optional):';
            if (loginLocationHint) loginLocationHint.innerHTML = 'Find this in your Google Drive folder URL: drive.google.com/drive/folders/<strong>[ID]</strong>';
        } else {
            if (loginLocationLabel) loginLocationLabel.textContent = 'Existing Spreadsheet ID (optional):';
            if (loginLocationHint) loginLocationHint.innerHTML = 'Find this in your Google Sheets URL: docs.google.com/spreadsheets/d/<strong>[ID]</strong>/edit';
        }
    }

    if (authStatus.logged_in) {
        loggedOut.style.display = 'none';
        loggedIn.style.display = 'block';
        document.getElementById('google-name').textContent = authStatus.name || '';
        document.getElementById('google-email').textContent = authStatus.email || '';

        // Show the appropriate location field and "Open" link
        const locationInput = document.getElementById('storage-location-id');
        const locationLabel = document.getElementById('location-field-label');
        const openLink = document.getElementById('storage-open-link');
        if (isPCloud) {
            locationLabel.textContent = 'pCloud Folder:';
            locationInput.value = authStatus.pcloud_folder_path || '';
            // pCloud has no per-folder deep link, so "Open" goes to the drive root.
            openLink.dataset.href = 'https://my.pcloud.com/#page=filemanager';
            openLink.style.display = authStatus.pcloud_folder_path ? 'inline' : 'none';
        } else if (isJsonDrive) {
            locationLabel.textContent = 'Drive Folder ID:';
            locationInput.value = authStatus.folder_id || '';
            if (authStatus.folder_id) {
                openLink.dataset.href = 'https://drive.google.com/drive/folders/' + authStatus.folder_id;
                openLink.style.display = 'inline';
            } else {
                openLink.style.display = 'none';
            }
        } else {
            locationLabel.textContent = 'Spreadsheet ID:';
            locationInput.value = authStatus.spreadsheet_id || '';
            if (authStatus.spreadsheet_id) {
                openLink.dataset.href = 'https://docs.google.com/spreadsheets/d/' + authStatus.spreadsheet_id;
                openLink.style.display = 'inline';
            } else {
                openLink.style.display = 'none';
            }
        }

        const avatarEl = document.getElementById('google-avatar');
        if (authStatus.picture) {
            avatarEl.src = authStatus.picture;
            avatarEl.style.display = 'block';
        } else {
            avatarEl.style.display = 'none';
        }
        updateGooglePomodoroCount();
    } else {
        loggedOut.style.display = 'block';
        loggedIn.style.display = 'none';
        if (authStatus.needs_relogin) {
            const reloginMsg = document.getElementById('google-not-configured');
            reloginMsg.textContent = authStatus.relogin_reason;
            reloginMsg.style.display = 'block';
            reloginMsg.style.color = 'var(--accent)';
        } else if (!authStatus.google_configured) {
            loginBtn.disabled = true;
            loginBtn.style.opacity = '0.5';
            notConfigured.style.display = 'block';
        }
    }
}

async function updateSpreadsheetId() {
    const newId = document.getElementById('spreadsheet-id').value.trim();
    const statusEl = document.getElementById('spreadsheet-id-status');

    if (!newId) {
        statusEl.style.display = 'block';
        statusEl.style.color = 'var(--accent)';
        statusEl.textContent = 'Please enter a spreadsheet ID';
        return;
    }

    statusEl.style.display = 'block';
    statusEl.style.color = 'var(--text-secondary)';
    statusEl.textContent = 'Updating...';

    try {
        await Storage.updateSpreadsheetId(newId);

        statusEl.style.color = 'var(--success)';
        statusEl.textContent = '✓ Spreadsheet ID updated';
        authStatus.spreadsheet_id = newId;

        setTimeout(() => {
            statusEl.style.display = 'none';
        }, 3000);
    } catch (e) {
        statusEl.style.color = 'var(--accent)';
        statusEl.textContent = 'Error: ' + e.message;
    }
}

async function refreshFromSheets() {
    const statusEl = document.getElementById('migrate-status');
    statusEl.style.display = 'block';
    statusEl.style.color = 'var(--text-secondary)';
    statusEl.textContent = 'Refreshing data from Google Sheets...';

    try {
        const result = await Storage.syncFromSheets();

        if (result.error) {
            statusEl.style.color = 'var(--accent)';
            statusEl.textContent = 'Refresh failed: ' + result.error;
        } else {
            statusEl.style.color = 'var(--success)';
            statusEl.textContent = `✓ Refreshed ${result.imported || 0} pomodoros from Google Sheets`;

            // Reload all data views
            await loadWeeklyOverview();
            await loadHistory();
            await loadSettings();
            await updateStorageIndicator();
        }
    } catch (e) {
        statusEl.style.color = 'var(--accent)';
        statusEl.textContent = 'Refresh failed: ' + e.message;
    }
}

async function confirmOverwriteGoogle() {
    const localCount = await Storage.getLocalPomodoroCount();
    const backendName = activePluginInfo ? activePluginInfo.name : 'cloud storage';
    if (!confirm(`This will REPLACE all data in ${backendName} with your ${localCount} local pomodoros.\n\nThis cannot be undone. Continue?`)) {
        return;
    }
    await overwriteGoogle();
}

async function overwriteGoogle() {
    const statusEl = document.getElementById('migrate-status');
    const backendName = activePluginInfo ? activePluginInfo.name : 'cloud';
    statusEl.style.display = 'block';
    statusEl.style.color = 'var(--text-secondary)';
    statusEl.textContent = 'Clearing ' + backendName + '...';

    try {
        const clearRes = await Storage.authenticatedFetch('/api/sheets/clear', { method: 'POST' });
        if (!clearRes.ok) {
            const errData = await clearRes.json().catch(() => ({}));
            throw new Error(errData.error || 'Failed to clear cloud storage');
        }

        statusEl.textContent = 'Uploading local data...';

        const result = await Storage.migrateLocalToBackend();
        await Storage.migrateLocalSettingsToBackend(true);

        statusEl.style.color = 'var(--success)';
        statusEl.textContent = `✓ Replaced ${backendName} with ${result.migrated || 0} pomodoros`;

        await updateStorageIndicator();
    } catch (e) {
        statusEl.style.color = 'var(--accent)';
        statusEl.textContent = 'Overwrite failed: ' + e.message;
    }
}

async function confirmOverwriteLocal() {
    const res = await Storage.authenticatedFetch('/api/sheets/pomodoros');
    const sheetsData = await res.json();
    if (!confirm(`This will REPLACE all local data with ${sheetsData.length} pomodoros from Google Sheets.\n\nThis cannot be undone. Continue?`)) {
        return;
    }
    await overwriteLocal();
}

async function overwriteLocal() {
    const statusEl = document.getElementById('migrate-status');
    statusEl.style.display = 'block';
    statusEl.style.color = 'var(--text-secondary)';
    statusEl.textContent = 'Clearing local data...';

    try {
        // Clear local IndexedDB
        await Storage.clearAllData();

        statusEl.textContent = 'Downloading from Google Sheets...';

        // Download all from Sheets
        const result = await Storage.syncFromSheets();

        if (result.error) {
            throw new Error(result.error);
        }

        statusEl.style.color = 'var(--success)';
        statusEl.textContent = `✓ Replaced local data with ${result.imported || 0} pomodoros`;

        // Reload all data views
        await loadWeeklyOverview();
        await loadHistory();
        await loadSettings();
        await updateStorageIndicator();
    } catch (e) {
        statusEl.style.color = 'var(--accent)';
        statusEl.textContent = 'Overwrite failed: ' + e.message;
    }
}

function migrateData() {
    document.getElementById('migrate-modal').classList.add('active');
}

function showMigrateToJsonModal() {
    document.getElementById('migrate-json-progress').style.display = 'none';
    document.getElementById('migrate-json-actions').style.display = 'flex';
    document.getElementById('migrate-json-confirm-btn').disabled = false;
    document.getElementById('migrate-json-modal').classList.add('active');
}

function hideMigrateToJsonModal() {
    document.getElementById('migrate-json-modal').classList.remove('active');
}

async function runMigrateToJson() {
    const confirmBtn = document.getElementById('migrate-json-confirm-btn');
    const progressDiv = document.getElementById('migrate-json-progress');
    const stepEl = document.getElementById('migrate-json-step');
    const actionsDiv = document.getElementById('migrate-json-actions');

    confirmBtn.disabled = true;
    progressDiv.style.display = 'block';
    stepEl.style.color = 'var(--text-secondary)';
    stepEl.textContent = 'Reading data from Google Sheets...';

    try {
        const res = await Storage.authenticatedFetch('/api/migrate-to-json', {
            method: 'POST',
            body: JSON.stringify({})
        });
        const data = await res.json();

        if (!res.ok) {
            stepEl.style.color = '#ef4444';
            stepEl.textContent = 'Migration failed: ' + (data.error || 'Unknown error');
            confirmBtn.disabled = false;
            return;
        }

        stepEl.textContent = 'Switching backend...';

        await Storage.updateLocationField('folder_id', data.folder_id);

        // Clear sync status so next load does a fresh sync from JSON backend
        const db = await Storage.openDatabase();
        const tx = db.transaction('sync_status', 'readwrite');
        tx.objectStore('sync_status').clear();
        await new Promise((resolve, reject) => {
            tx.oncomplete = resolve;
            tx.onerror = () => reject(tx.error);
        });

        stepEl.style.color = 'var(--success)';
        stepEl.textContent = `Migration complete! ${data.pomodoro_count} pomodoros migrated. Reloading...`;
        actionsDiv.style.display = 'none';

        setTimeout(() => { window.location.reload(); }, 1500);
    } catch (e) {
        stepEl.style.color = '#ef4444';
        stepEl.textContent = 'Migration failed: ' + e.message;
        confirmBtn.disabled = false;
    }
}

function hideMigrateModal() {
    document.getElementById('migrate-modal').classList.remove('active');
}

async function runMigration() {
    const settingsDirection = document.querySelector('input[name="settings-direction"]:checked').value;
    hideMigrateModal();

    const statusEl = document.getElementById('migrate-status');
    statusEl.style.display = 'block';
    statusEl.style.color = 'var(--text-secondary)';
    statusEl.textContent = 'Migrating...';

    try {
        // Upload local data to Sheets
        const pomoResult = await Storage.migrateLocalToBackend();

        // Handle settings based on direction
        if (settingsDirection === 'local_to_sheets') {
            await Storage.migrateLocalSettingsToBackend();
        } else if (settingsDirection === 'sheets_to_local') {
            await Storage.syncFromSheets();
        }

        statusEl.style.color = 'var(--success)';
        let msg = `✓ Migrated ${pomoResult.migrated} pomodoros`;
        if (pomoResult.skipped > 0) {
            msg += ` (${pomoResult.skipped} already existed)`;
        }
        statusEl.textContent = msg;

        // Reload settings if we pulled from sheets
        if (settingsDirection === 'sheets_to_local') {
            await loadSettings();
        }
        await updateStorageIndicator();
    } catch (e) {
        statusEl.style.color = 'var(--accent)';
        statusEl.textContent = 'Migration failed: ' + e.message;
    }
}
