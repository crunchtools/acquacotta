// Startup. Loaded last, so everything it calls is defined; the tabs and links
// answer only from here on.

document.querySelectorAll('nav button').forEach(btn => {
    btn.addEventListener('click', () => showView(btn.dataset.view));
});

// A link opened into an already-loaded page (pasted into the address bar).
window.addEventListener('hashchange', () => applyRoute(AcquacottaUtils.parseRoute(location.hash)));

// Handle view URL parameter (e.g., after OAuth redirect)
function switchToViewFromURL() {
    const params = new URLSearchParams(window.location.search);
    const view = params.get('view');
    // A link from the Android share sheet (/share -> ?view=social&share=...).
    // Kept in sessionStorage too, so it survives a Google sign-in detour.
    if (view === 'social') {
        socialOpenedFromURL = true;
        const shared = params.get('share') || '';
        if (/^https?:\/\//i.test(shared)) socialRememberShare(shared);
    }
    if (view && document.querySelector(`nav button[data-view="${view}"]`)) {
        showView(view, { load: false, route: false });
        // Clear the URL parameter
        window.history.replaceState({}, '', '/');
    }
}
const initialHash = location.hash;  // switchToViewFromURL rewrites the URL
switchToViewFromURL();
// A deep link shows its tab at once; the sub-view or item opens once data
// and plugin state are loaded (see the startup sequence at the end). A
// share-sheet arrival wins over a route left from an earlier sign-in.
const initialRoute = socialOpenedFromURL ? null : takeInitialRoute(initialHash);
if (initialRoute) showView(initialRoute.view, { load: false, route: false });

// Request notification permission
if ('Notification' in window && Notification.permission === 'default') {
    Notification.requestPermission();
}

// Init
populateTimezoneDropdown();
startClock();

// Document Picture-in-Picture feature detection
if ('documentPictureInPicture' in window) {
    document.getElementById('pip-setting-row').style.display = '';
    updatePipButtonVisibility();
}

// Close PiP window on page unload to prevent orphans
window.addEventListener('beforeunload', () => {
    if (pipWindow && !pipWindow.closed) pipWindow.close();
});

// A tab left open overnight still highlights yesterday until it is looked at
document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
        // The clock is what notices the date has changed
        updateClock();
        // An agent may have changed to-dos over MCP meanwhile
        refreshTodosIfChanged();
    }
});

// The last /api/plugins answer, on this device only (never synced), so the
// tabs that exist don't wait on the network at startup.
const PLUGIN_LIST_KEY = 'plugin_list';

async function restoreSortOrders() {
    // Per-list/per-person sort preferences (persisted in settings, synced to backend)
    try {
        const _settings = await Storage.getSettings();
        todoSortOrders = _settings.todo_sort_orders || {};
        todoSortOrder = todoSortOrders[todoSelectedListId] || 'manual';
        discussionSortOrders = _settings.discussion_sort_orders || {};
        discussionSortOrder = discussionSortOrders[discussionSelectedPerson] || 'manual';
        rtSortOrders = _settings.rt_sort_orders || {};
        rtSortOrder = rtSortOrders[rtSelectedQueue] || 'updated';
    } catch (e) { /* fall back to defaults */ }
}

async function loadPluginTabs() {
    try {
        const pluginData = await Storage.pluginFetch('/api/plugins').then(r => r.json());
        updateExtensionTabs(pluginData.plugins);
        if (pluginData.plugins) Storage.putCached(SUBTAB_STORE, PLUGIN_LIST_KEY, pluginData.plugins)
            .catch(e => console.warn('Could not remember the plugin list:', e));
    } catch (e) { /* offline — keep the last session's tabs */ }
}

function eachPluginTab(step) {
    return Promise.all(Object.entries(PLUGIN_TABS).filter(([, tab]) => tab[step]).map(([view, tab]) =>
        Promise.resolve().then(() => tab[step]()).catch(e => console.warn(`The ${view} tab could not ${step}:`, e))));
}

(async () => {
    // IndexedDB only, no network. Every tab paints from the cache
    // here, so a reload never shows an empty list while the cloud loads.
    await Storage.openDatabase();
    await loadSettings();
    // Each tab's last sub-tab, then its sort, before anything renders one
    await Promise.all([restoreSubTabs(), restoreTicketStatusFilter()]);
    // A deep link's sub-tab (#rt/queue/Web) wins, so the first paint is
    // already that one; applyRoute below opens items once auth is known.
    const linkedTab = initialRoute && AcquacottaUtils.subTabOf(ROUTES[initialRoute.view]?.tabs, initialRoute.kind, initialRoute.id);
    if (linkedTab) ROUTES[initialRoute.view].restore?.(...linkedTab);
    await restoreSortOrders();
    // Plugin enablement is per-user and the client is authoritative: storage
    // is resolved per-user server-side (spec 007) and extensions come from the
    // user's own plugin_state_<id> setting (spec 008). Until /api/plugins
    // answers, the last session's list decides which tabs show.
    try { updateExtensionTabs(await Storage.getCached(SUBTAB_STORE, PLUGIN_LIST_KEY)); } catch (e) { /* first load */ }
    Storage.holdEditsUntilFirstLoad(Object.values(PLUGIN_TABS).map(tab => tab.edits).filter(Boolean));
    await Promise.all([loadWeeklyOverview(), eachPluginTab('paint')]);

    // From here on, the network. Each plugin's cloud copy loads in the background as
    // soon as auth is known and re-renders its own tab when it lands; the
    // header shows "Syncing…" meanwhile. /api/plugins waits for auth too:
    // the credentials it sends are loaded there, and it answers per user.
    await checkAuthStatus();
    eachPluginTab('sync');
    await loadPluginTabs();

    // Opened from the share sheet (or ?view=social): now that auth is known,
    // load channels; the shared link is already in the text.
    if (socialOpenedFromURL && document.getElementById('social-view').classList.contains('active')) {
        socialOnShow();
    }

    // Open the deep link's sub-view or item; reads the IndexedDB cache, so
    // it doesn't wait for the cloud sync.
    if (initialRoute) await applyRoute(initialRoute);
})();
