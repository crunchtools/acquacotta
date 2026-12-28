// The plugin list, plugin settings panels and the MCP access card.

// MCP Access, rendered inline as a plugin card by loadPlugins.
// Transient per-render state: the freshly minted token (shown once) and
// the last status message. Both survive the list re-render on toggle.
let mcpMintedToken = null;
let mcpMessage = '';
let mcpMessageError = false;

function _mcpSetMessage(text, isError) {
    mcpMessage = text || '';
    mcpMessageError = !!isError;
}

async function renderMcpCard(plugin) {
    let enabled = false, endpoint = '';
    try {
        const res = await Storage.authenticatedFetch('/api/mcp/status');
        if (res.ok) { const d = await res.json(); enabled = d.enabled; endpoint = d.endpoint || ''; }
    } catch (e) { /* not logged in / no storage location — render as Off */ }

    const typeBadge = `<span style="display: inline-block; padding: 0.125rem 0.5rem; border-radius: 4px; font-size: 0.75rem; background: var(--bg-tertiary); color: var(--text-secondary);">${plugin.plugin_type}</span>`;

    let actions = '';
    if (enabled) {
        actions += `<div style="margin-top: 0.5rem;">
            <div style="font-size: 0.75rem; color: var(--text-secondary); margin-bottom: 0.25rem;">Endpoint</div>
            <input type="text" readonly onclick="this.select()" value="${escapeHtml(endpoint)}"
                   style="width: 100%; font-family: monospace; font-size: 0.75rem; margin-bottom: 0.5rem;">
            <button class="secondary" onclick="regenerateMcp()">Regenerate token</button>`;
        if (mcpMintedToken) {
            actions += `<div style="margin-top: 0.5rem; padding: 0.5rem; background: var(--bg-tertiary); border-radius: 6px;">
                <div style="font-size: 0.75rem; font-weight: 500; margin-bottom: 0.25rem;">Token — copy now, it won't be shown again</div>
                <textarea readonly rows="3" onclick="this.select()"
                          style="width: 100%; font-family: monospace; font-size: 0.75rem; word-break: break-all;">${escapeHtml(mcpMintedToken)}</textarea>
                <button class="secondary" onclick="copyMcpToken(this)" style="margin-top: 0.25rem;">Copy</button>
            </div>`;
        }
        actions += `</div>`;
    }
    if (mcpMessage) {
        actions += `<div style="font-size: 0.75rem; margin-top: 0.5rem; color: ${mcpMessageError ? 'var(--danger, #c0392b)' : 'var(--text-secondary)'};">${escapeHtml(mcpMessage)}</div>`;
        mcpMessage = '';  // show once, then clear so it doesn't linger on later re-renders
    }

    return `<div class="type-item plugin-row" style="display: flex; justify-content: space-between; margin-bottom: 0.5rem;">
        <div style="flex: 1; min-width: 0;">
            <div style="font-weight: 500;">${escapeHtml(plugin.name)}</div>
            <div style="font-size: 0.8rem; color: var(--text-secondary); margin-top: 0.25rem;">${escapeHtml(plugin.description)}</div>
            <div style="display: flex; gap: 0.5rem; align-items: center; margin-top: 0.375rem;">
                ${typeBadge}
                <span style="font-size: 0.75rem; color: var(--text-secondary);">v${plugin.version}</span>
            </div>
            ${actions}
        </div>
        <label style="display: flex; align-items: center; cursor: pointer; gap: 0.5rem; margin-left: 1rem;">
            <span style="font-size: 0.75rem; color: ${enabled ? 'var(--success)' : 'var(--text-secondary)'};">${enabled ? 'On' : 'Off'}</span>
            <input type="checkbox" ${enabled ? 'checked' : ''} onchange="toggleMcp(this)" style="width: auto; cursor: pointer;">
        </label>
    </div>`;
}

async function toggleMcp(checkbox) {
    if (checkbox.checked) {
        await _mcpMint('/api/mcp/enable');
    } else {
        try {
            const res = await Storage.authenticatedFetch('/api/mcp/disable', { method: 'POST' });
            if (!res.ok) throw new Error((await res.json()).error || 'Failed');
            mcpMintedToken = null;
            _mcpSetMessage('MCP access disabled. Existing tokens no longer work.');
        } catch (e) {
            _mcpSetMessage(e.message, true);
        }
        loadPlugins();
    }
}

async function regenerateMcp() {
    await _mcpMint('/api/mcp/regenerate');
}

async function _mcpMint(url) {
    try {
        const res = await Storage.authenticatedFetch(url, { method: 'POST' });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed');
        mcpMintedToken = data.token;
        _mcpSetMessage('Token minted. Copy it now — it will not be shown again.');
    } catch (e) {
        mcpMintedToken = null;
        _mcpSetMessage(e.message, true);
    }
    loadPlugins();
}

function copyMcpToken(btn) {
    if (!mcpMintedToken) return;
    navigator.clipboard.writeText(mcpMintedToken).then(
        () => { if (btn) btn.textContent = 'Copied'; },
        () => { _mcpSetMessage('Select the token text and copy manually.', true); loadPlugins(); }
    );
}

// Plugin settings panels live in #plugin-panels until loadPlugins mounts each into
// its plugin's row. They're parked before every re-render so the innerHTML swap
// never destroys them — ids, form values and handlers survive.
const openPluginPanels = new Set();

function parkPluginPanels() {
    const holder = document.getElementById('plugin-panels');
    document.querySelectorAll('.plugin-settings-panel').forEach(panel => holder.appendChild(panel));
}

function mountPluginPanels() {
    document.querySelectorAll('.plugin-settings-slot').forEach(slot => {
        const pluginId = slot.dataset.pluginId;
        const panel = document.getElementById(`${pluginId}-settings-panel`);
        if (!panel) return;
        slot.appendChild(panel);
        panel.hidden = !openPluginPanels.has(pluginId);
    });
}

function togglePluginSettings(pluginId, forceOpen) {
    const panel = document.getElementById(`${pluginId}-settings-panel`);
    if (!panel) return;
    const open = forceOpen === undefined ? panel.hidden : forceOpen;
    panel.hidden = !open;
    if (open) openPluginPanels.add(pluginId); else openPluginPanels.delete(pluginId);
    const btn = document.getElementById(`plugin-settings-btn-${pluginId}`);
    if (btn) btn.setAttribute('aria-expanded', String(open));
    if (open && pluginId === 'rt') rtLoadConfigForm();
    if (open && pluginId === 'social') socialLoadConfigForm();
}

// #settings/plugin/<pluginId> opens that plugin's settings
ROUTES.settings = {
    plugin: async (id) => {
        if (!/^[a-z0-9_-]+$/.test(id)) return false;
        await openPluginSettings(id);
        if (!document.getElementById(`${id}-settings-panel`)) return false;
        setRoute('settings', 'plugin', id);
    },
};

// Jump from a plugin's own tab to its settings, expanded and in view.
async function openPluginSettings(pluginId) {
    document.getElementById('tab-settings').click();
    openPluginPanels.add(pluginId);
    const panel = document.getElementById(`${pluginId}-settings-panel`);
    if (!panel || !panel.closest('.plugin-settings-slot')) await loadPlugins();
    togglePluginSettings(pluginId, true);
    const row = document.getElementById(`${pluginId}-settings-panel`)?.closest('.plugin-row');
    if (row) row.scrollIntoView({ block: 'start' });
    if (pluginId === 'rt') {
        await rtLoadConfigForm();
        document.getElementById('rt-cfg-base-url').focus({ preventScroll: true });
    }
    if (pluginId === 'social') {
        await socialLoadConfigForm();
        document.getElementById('social-cfg-postiz-url').focus({ preventScroll: true });
    }
}

async function loadPlugins() {
    const container = document.getElementById('plugins-list');
    const loading = document.getElementById('plugins-loading');
    try {
        const resp = await Storage.pluginFetch('/api/plugins');
        if (!resp.ok) throw new Error('Failed to load plugins');
        const data = await resp.json();
        loading.style.display = 'none';

        if (!data.plugins || data.plugins.length === 0) {
            container.innerHTML = '<p style="color: var(--text-secondary); font-size: 0.875rem;">No plugins installed</p>';
            return;
        }

        // Build cards with dynamic counts
        const cardPromises = data.plugins.map(async plugin => {
            // MCP access renders its own card (per-user state + token UI).
            if (plugin.has_mcp) return await renderMcpCard(plugin);

            const isActive = pluginEffectiveActive(plugin);
            const typeBadge = `<span style="display: inline-block; padding: 0.125rem 0.5rem; border-radius: 4px; font-size: 0.75rem; background: var(--bg-tertiary); color: var(--text-secondary);">${plugin.plugin_type}</span>`;
            const toggleId = `plugin-toggle-${plugin.id}`;
            const toggleChecked = isActive ? 'checked' : '';

            let countBadge = '';
            if (isActive && plugin.has_counts) {
                try {
                    const counters = { todos: Storage.getTodos, discussions: Storage.getDiscussions, travel: Storage.getTrips, rt: Storage.getTickets };
                    const count = counters[plugin.id] ? (await counters[plugin.id]()).length : 0;
                    countBadge = `<span style="display: inline-block; padding: 0.125rem 0.5rem; border-radius: 4px; font-size: 0.75rem; background: var(--accent); color: white;">${count} items</span>`;
                } catch (e) { /* offline */ }
            }

            const buttons = [];
            const notes = [];
            if (isActive && document.getElementById(`${plugin.id}-settings-panel`)) {
                const open = openPluginPanels.has(plugin.id);
                buttons.push(`<button class="secondary" id="plugin-settings-btn-${plugin.id}" onclick="togglePluginSettings('${plugin.id}')" aria-expanded="${open}" aria-controls="${plugin.id}-settings-panel">&#9881; Settings</button>`);
            }
            if (isActive && plugin.id === 'rt' && plugin.has_import_export) {
                buttons.push(`<button class="secondary" onclick="importRTHistory(this)">Import RT history</button>`);
            } else if (isActive && plugin.has_import_export) {
                const uploadId = `plugin-csv-upload-${plugin.id}`;
                buttons.push(`<button class="secondary" onclick="exportPluginCSV('${plugin.id}')">Export CSV</button>`);
                buttons.push(`<button class="secondary" onclick="document.getElementById('${uploadId}').click()">Import CSV</button>
                    <input type="file" id="${uploadId}" accept=".csv" style="display: none;" onchange="importPluginCSV('${plugin.id}', this)">`);
            }

            // pCloud is storage, not identity: the account is linked separately
            // from the Google sign-in, so the card carries its own connect button.
            if (plugin.id === 'json-pcloud') {
                const linked = authStatus.logged_in && authStatus.pcloud_linked;
                const label = linked ? 'Re-link pCloud' : 'Connect pCloud';
                const hint = !authStatus.logged_in
                    ? 'Sign in with Google first, then link your pCloud account.'
                    : linked
                        ? `Linked &middot; ${escapeHtml(authStatus.pcloud_folder_path || '/Acquacotta')}`
                        : 'Authorize pCloud to store your data in /Acquacotta';
                buttons.push(`<button class="secondary" onclick="loginPCloud()" ${authStatus.logged_in ? '' : 'disabled'}>${label}</button>`);
                notes.push(`<span style="font-size: 0.7rem; color: var(--text-secondary);">${hint}</span>`);
            }

            if (plugin.id === 'json-google-drive' && data.active_storage === 'sheets') {
                buttons.push(`<button class="secondary" onclick="showMigrateToJsonModal()">Migrate from Sheets</button>`);
                notes.push(`<span style="font-size: 0.7rem; color: var(--text-secondary);">Copy data &amp; switch backend</span>`);
            }

            const actions = buttons.length ? `<div class="plugin-actions">${buttons.join('')}${notes.join('')}</div>` : '';
            const panelSlot = isActive ? `<div class="plugin-settings-slot" data-plugin-id="${plugin.id}"></div>` : '';

            return `<div class="type-item plugin-row" style="display: flex; justify-content: space-between; margin-bottom: 0.5rem;">
                <div style="flex: 1; min-width: 0;">
                    <div style="font-weight: 500;">${escapeHtml(plugin.name)}</div>
                    <div style="font-size: 0.8rem; color: var(--text-secondary); margin-top: 0.25rem;">${escapeHtml(plugin.description)}</div>
                    <div style="display: flex; gap: 0.5rem; align-items: center; margin-top: 0.375rem;">
                        ${typeBadge}
                        <span style="font-size: 0.75rem; color: var(--text-secondary);">v${plugin.version}</span>
                        ${countBadge}
                    </div>
                    ${actions}
                    ${panelSlot}
                </div>
                <label style="display: flex; align-items: center; ${plugin.mandatory ? '' : 'cursor: pointer;'} gap: 0.5rem; margin-left: 1rem;" ${plugin.mandatory ? 'title="This plugin is required and cannot be disabled"' : ''}>
                    <span style="font-size: 0.75rem; color: ${plugin.mandatory ? 'var(--text-secondary)' : (isActive ? 'var(--success)' : 'var(--text-secondary)')};">${plugin.mandatory ? 'Required' : (isActive ? 'On' : 'Off')}</span>
                    <input type="checkbox" id="${toggleId}" ${toggleChecked} ${plugin.mandatory ? 'disabled' : ''}
                        data-plugin-id="${plugin.id}" data-plugin-type="${plugin.plugin_type}"
                        onchange="togglePlugin(this)" style="width: auto; ${plugin.mandatory ? 'cursor: not-allowed;' : 'cursor: pointer;'}">
                </label>
            </div>`;
        });
        const cards = await Promise.all(cardPromises);
        parkPluginPanels();
        container.innerHTML = cards.join('');
        mountPluginPanels();

        updateSyncCardVisibility(data.active_storage);
        updateExtensionTabs(data.plugins);
    } catch (e) {
        loading.textContent = 'Could not load plugins';
    }
}

async function togglePlugin(checkbox) {
    const pluginId = checkbox.dataset.pluginId;
    const pluginType = checkbox.dataset.pluginType;
    const enable = checkbox.checked;

    // Switching to pCloud isn't a preference the server can just record —
    // it needs an access token that only the OAuth link produces. Send the
    // user through it; its callback records the backend on the way back.
    if (pluginId === 'json-pcloud' && enable && !(authStatus.logged_in && authStatus.pcloud_linked)) {
        checkbox.checked = false;
        loginPCloud();
        return;
    }

    try {
        const resp = await Storage.pluginFetch('/api/plugins/toggle', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ plugin_id: pluginId, plugin_type: pluginType, enable }),
        });
        if (!resp.ok) {
            checkbox.checked = !enable;
            const reason = await resp.json().then(d => d.error).catch(() => null);
            alert(reason || `Could not change ${pluginId} (HTTP ${resp.status}).`);
            return;
        }
        const data = await resp.json();

        // Persist plugin state to IndexedDB (syncs to the user's storage) and
        // set the in-memory settings so pluginEffectiveActive() reflects the
        // change immediately for this user — no shared/global state is touched.
        await Storage.saveSetting(`plugin_state_${pluginId}`, enable);
        settings[`plugin_state_${pluginId}`] = enable;

        // Refresh plugin info and auth UI to reflect the new active plugin
        activePluginInfo = await Storage.pluginFetch('/api/plugins').then(r => r.json()).then(d =>
            d.plugins.find(p => p.active && p.plugin_type === 'storage') || null
        );
        updateSyncCardVisibility(data.active_storage);
        updateAuthUI();
        loadPlugins();
        Storage.pluginFetch('/api/plugins').then(r => r.json()).then(d => updateExtensionTabs(d.plugins));
        populateTypeDropdowns();
        loadHistory();
        loadWeeklyOverview();
    } catch (e) {
        checkbox.checked = !enable;
        alert(`Could not change ${pluginId}: ${e.message}`);
    }
}

// Extension enablement is per-user: the authoritative value is the user's own
// plugin_state_<id> setting (default enabled), NOT the server's shared active
// flag. Storage stays server-resolved (per-user, from /api/plugins). See spec 008.
function pluginEffectiveActive(plugin) {
    // Mandatory plugins (Pomodoro, Settings) are always on — no per-user override.
    if (plugin.mandatory) return true;
    if (plugin.plugin_type === 'extension') {
        const saved = settings[`plugin_state_${plugin.id}`];
        return saved !== undefined ? saved : plugin.active;
    }
    return plugin.active;
}

function updateExtensionTabs(plugins) {
    if (!plugins) return;
    const extensions = plugins.filter(p => p.plugin_type === 'extension' && p.has_tab);
    for (const plugin of extensions) {
        const active = pluginEffectiveActive(plugin);
        const tab = document.getElementById(`tab-${plugin.tab_id}`);
        if (tab) {
            tab.style.display = active ? '' : 'none';
            if (!active) {
                const view = document.getElementById(`${plugin.tab_id}-view`);
                if (view && view.classList.contains('active')) {
                    document.getElementById('tab-timer').click();
                }
            }
        }
    }
    renderTabOrderList();
}

function updateSyncCardVisibility(activeStorage) {
    const syncCard = document.getElementById('google-account-card');
    if (syncCard) {
        syncCard.style.display = activeStorage ? '' : 'none';
    }

    const indicator = document.getElementById('storage-indicator');
    const indicatorDot = document.getElementById('storage-indicator-dot');
    const modeText = document.getElementById('storage-mode-text');
    if (!activeStorage && indicator) {
        indicator.style.display = 'block';
        indicatorDot.style.background = '#f59e0b';
        modeText.textContent = 'Local Storage';
        indicator.title = 'No storage plugin active — data is stored locally only';
    } else if (activeStorage && indicator) {
        updateStorageIndicator();
    }
}

function exportPluginCSV(pluginId) {
    if (pluginId === 'todos') return exportTodoCSV();
    if (pluginId === 'discussions') return exportDiscussionCSV();
    if (pluginId === 'travel') return exportTravelCSV();
}
function importPluginCSV(pluginId, input) {
    if (pluginId === 'todos') return importTodoCSV(input);
}
