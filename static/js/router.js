// Showing tabs, hash routes, sub-tab memory and the user's tab order.

// Navigation
// Show a tab. `load` runs its loader (skipped at startup, before the data
// is loaded); `route` mirrors it in the URL.
function showView(view, { load = true, route = true } = {}) {
    const btn = document.querySelector(`nav button[data-view="${view}"]`);
    if (!btn) return;
    document.querySelectorAll('nav button').forEach(b => {
        b.classList.remove('active');
        b.setAttribute('aria-selected', 'false');
        b.setAttribute('tabindex', '-1');
    });
    document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
    btn.classList.add('active');
    btn.setAttribute('aria-selected', 'true');
    btn.setAttribute('tabindex', '0');
    document.getElementById(view + '-view').classList.add('active');
    if (route) syncRoute(view);
    if (!load) return;
    if (view === 'timer') loadWeeklyOverview();
    if (view === 'history') loadHistory();
    if (view === 'reports') loadReport();
    if (view === 'todos') loadTodos();
    if (view === 'discussions') { loadDiscussions(); refreshDiscussionsIfChanged(); }
    if (view === 'travel') { loadTravel(); refreshTravelIfChanged(); }
    if (view === 'rt') { loadTickets(); refreshTickets(); }
    if (view === 'social') socialOnShow();
    if (view === 'settings') rtLoadConfigForm();
}

// Deep links: every tab, sub-view and item has a hash route
// (#todos/item/<id>, #rt/ticket/<id>, … see AcquacottaUtils.parseRoute).
// Each view registers its handlers beside its own code:
//   ROUTES[view] = { current(): [kind, id] for the URL, <kind>(id): open it }
// A handler returns false when the item doesn't exist. A view with
// sub-tabs also names them, so it gets sub-tab memory (below):
//   tabs: the current() kinds that are a sub-tab ('' is the default one)
//   restore(kind, id): set that sub-tab's state without rendering
const ROUTES = {};
const PENDING_ROUTE_KEY = 'acquacotta_pending_route';

// Plugin tabs paint from the on-device cache, then refresh in the background
// (#300). Each registers beside its own code and boot.js runs them all:
//   PLUGIN_TABS[view] = {
//     paint(): render from IndexedDB only, never the network
//     sync():  (optional) pull the cloud copy and re-render, once auth is known
//     edits:   (optional) the Storage kind whose edits wait for that cloud
//   }          load, so one made on the painted cache isn't lost
const PLUGIN_TABS = {};

function activeView() {
    return document.querySelector('nav button.active')?.dataset.view || '';
}

// Mirror state in the URL without adding history entries. Only the visible
// view writes, so background re-renders can't clobber the route.
function setRoute(view, kind, id) {
    if (activeView() !== view) return;
    const hash = AcquacottaUtils.formatRoute(view, kind, id);
    if (location.hash !== hash) history.replaceState(null, '', location.pathname + location.search + hash);
    rememberSubTab(view, kind, id);
}

// Sub-tab memory: each view reopens where it was left (the Professional
// list, Past posts), across tab switches and reloads. It is kept in this
// device's IndexedDB and never synced. setRoute records it as it mirrors
// the URL, and restoreSubTabs puts it back before the first render.
// Items (a to-do, a ticket) are never remembered, only sub-tabs.
const SUBTAB_STORE = 'ui_state';
const subTabs = {};
let subTabsRestored = false;  // until then a write could clobber the saved one

function rememberSubTab(view, kind, id) {
    const tab = AcquacottaUtils.subTabOf(ROUTES[view]?.tabs, kind, id);
    if (!tab || !subTabsRestored || subTabs[view]?.join('/') === tab.join('/')) return;
    subTabs[view] = tab;
    Storage.putCached(SUBTAB_STORE, `subtab:${view}`, tab)
        .catch(e => console.warn(`Could not remember the ${view} sub-tab:`, e));
}

async function restoreSubTabs() {
    for (const [view, route] of Object.entries(ROUTES)) {
        if (!route.restore) continue;
        try {
            const tab = AcquacottaUtils.subTabOf(route.tabs, ...(await Storage.getCached(SUBTAB_STORE, `subtab:${view}`) || [null]));
            if (!tab || (!tab[0] && !tab[1])) continue;
            subTabs[view] = tab;
            route.restore(...tab);
        } catch (e) {
            console.warn(`Could not restore the ${view} sub-tab:`, e);
        }
    }
    subTabsRestored = true;
}

function syncRoute(view) {
    const current = ROUTES[view]?.current?.() || [];
    setRoute(view, ...current);
}

async function applyRoute(route) {
    if (!route) return;
    const tab = document.getElementById(`tab-${route.view}`);
    if (!tab || tab.style.display === 'none') {
        // The tab may already be showing from the early paint; fall back.
        const first = Array.from(document.querySelectorAll('nav[role="tablist"] [role="tab"]'))
            .find(t => t.style.display !== 'none');
        if (first) showView(first.dataset.view);
        routeNotice('That link points to a tab that is turned off or doesn’t exist.');
        return;
    }
    showView(route.view);
    const handler = route.kind && ROUTES[route.view]?.[route.kind];
    if (!handler) return;
    if (await handler(route.id) === false) {
        routeNotice('That item wasn’t found. It may have been deleted.');
        syncRoute(route.view);
    }
}

function routeNotice(message) {
    const el = document.getElementById('route-notice');
    el.textContent = message;
    el.hidden = false;
    clearTimeout(routeNotice.timer);
    routeNotice.timer = setTimeout(() => { el.hidden = true; }, 4000);
    announceStatus(message);
}

// The route is lost on a Google sign-in round trip, so keep it for the return.
function rememberRouteForSignIn() {
    try { if (location.hash) sessionStorage.setItem(PENDING_ROUTE_KEY, location.hash); } catch (e) { /* private mode */ }
}

function takeInitialRoute(hash) {
    try {
        hash = hash || sessionStorage.getItem(PENDING_ROUTE_KEY) || '';
        sessionStorage.removeItem(PENDING_ROUTE_KEY);
    } catch (e) { /* private mode */ }
    return AcquacottaUtils.parseRoute(hash);
}

// "Copy link" in an item's dialog: opening it already put the item in the URL.
async function copyCurrentLink(btn) {
    const label = btn.textContent;
    try {
        await navigator.clipboard.writeText(location.href);
        btn.textContent = 'Copied';
    } catch (e) {
        btn.textContent = 'Copy failed';
    }
    setTimeout(() => { btn.textContent = label; }, 1500);
}

// Tab order — the user's choice (settings.tab_order), applied by moving the
// existing nav buttons so their listeners stay attached.
const DEFAULT_TAB_ORDER = Array.from(document.querySelectorAll('nav[role="tablist"] [role="tab"]')).map(b => b.dataset.view);

function currentTabOrder() {
    return AcquacottaUtils.resolveTabOrder(settings.tab_order, DEFAULT_TAB_ORDER);
}

function applyTabOrder() {
    const nav = document.querySelector('nav[role="tablist"]');
    currentTabOrder().forEach(view => {
        const btn = document.getElementById(`tab-${view}`);
        if (btn) nav.appendChild(btn);
    });
}

function renderTabOrderList() {
    const container = document.getElementById('tab-order-list');
    if (!container) return;
    const order = currentTabOrder();
    container.innerHTML = order.map((view, i) => {
        const tab = document.getElementById(`tab-${view}`);
        const label = escapeHtml(tab ? tab.textContent.trim() : view);
        const hidden = tab && tab.style.display === 'none'
            ? '<span style="color: var(--text-secondary); font-size: 0.75rem; margin-left: 0.5rem;">(hidden)</span>' : '';
        return `<div class="type-item tab-order-item" draggable="true" data-index="${i}">
            <div style="display: flex; align-items: center;">
                <span class="drag-handle">☰</span><span>${label}</span>${hidden}
            </div>
            <div>
                <button onclick="moveTab(${i}, -1)" ${i === 0 ? 'disabled' : ''} title="Move earlier" aria-label="Move ${label} earlier">&#9650;</button>
                <button onclick="moveTab(${i}, 1)" ${i === order.length - 1 ? 'disabled' : ''} title="Move later" aria-label="Move ${label} later">&#9660;</button>
            </div>
        </div>`;
    }).join('');
    container.querySelectorAll('.tab-order-item').forEach(item => {
        item.addEventListener('dragstart', e => {
            tabDragIndex = parseInt(item.dataset.index);
            item.classList.add('dragging');
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('text/plain', item.dataset.index);  // Firefox won't start a drag without data
        });
        item.addEventListener('dragend', () => {
            container.querySelectorAll('.tab-order-item').forEach(el => el.classList.remove('dragging', 'drag-over'));
        });
        item.addEventListener('dragover', e => {
            e.preventDefault();
            if (parseInt(item.dataset.index) !== tabDragIndex) item.classList.add('drag-over');
        });
        item.addEventListener('dragleave', () => item.classList.remove('drag-over'));
        item.addEventListener('drop', e => {
            e.preventDefault();
            const target = parseInt(item.dataset.index);
            if (tabDragIndex === null || target === tabDragIndex) return;
            // The dropped tab takes the target row's index in the final order.
            const next = currentTabOrder();
            const [moved] = next.splice(tabDragIndex, 1);
            next.splice(target, 0, moved);
            tabDragIndex = null;
            setTabOrder(next);
        });
    });
}

let tabDragIndex = null;

function setTabOrder(order) {
    settings.tab_order = order;
    applyTabOrder();
    renderTabOrderList();
    autoSaveSettings();
}

function moveTab(index, delta) {
    const order = currentTabOrder();
    const target = index + delta;
    if (target < 0 || target >= order.length) return;
    [order[index], order[target]] = [order[target], order[index]];
    setTabOrder(order);
}

function resetTabOrder() {
    setTabOrder(DEFAULT_TAB_ORDER.slice());
}
