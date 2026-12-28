// ===== RT Tickets =====
// Read-through view of the user's Request Tracker tickets. RT is the source of
// truth; loadTickets renders the IndexedDB cache, refreshTickets pulls live.
// All RT-sourced text is rendered through escapeHtml (untrusted content).
let rtTickets = [];
let rtTicketsLoaded = false;  // until then no queue is known, so none is missing
let rtQueues = [];
let rtSelectedQueue = 'all';
// 'active' (not closed), 'all', or one RT status. Kept per device, like a sub-tab.
let rtStatusFilter = 'active';
const RT_STATUS_KEY = 'rt:status';
// RT's default lifecycle, in order: the status filter, then any custom
// status seen on a ticket, and the ticket editor's choices.
const RT_STATUSES = ['new', 'open', 'stalled', 'resolved', 'rejected'];
let rtCurrentTicketId = null;
// Per-queue sort preferences ({ queue|'all': sortMode }), persisted like
// todo_sort_orders. There is no manual mode: RT owns the ticket order.
let rtSortOrder = 'updated';
let rtSortOrders = {};

function rtStatusIsOpen(status) {
    return !AcquacottaUtils.rtStatusIsClosed(status);
}

function rtStatusMatches(t) {
    if (rtStatusFilter === 'all') return true;
    if (rtStatusFilter === 'active') return rtStatusIsOpen(t.status);
    return (t.status || '').toLowerCase() === rtStatusFilter;
}

function renderTicketStatusOptions() {
    const seen = rtTickets.map(t => (t.status || '').toLowerCase()).filter(s => s && !RT_STATUSES.includes(s));
    const statuses = [...RT_STATUSES, ...[...new Set(seen)].sort()];
    if (!['active', 'all', ...statuses].includes(rtStatusFilter)) statuses.push(rtStatusFilter);
    const label = s => s.charAt(0).toUpperCase() + s.slice(1);
    const sel = document.getElementById('rt-status-filter');
    sel.innerHTML = ['active', ...statuses, 'all']
        .map(s => `<option value="${escapeHtml(s)}">Status: ${escapeHtml(label(s))}</option>`).join('');
    sel.value = rtStatusFilter;
}

// RT reports an unset date as the epoch (or "Not set"); treat both as empty.
function rtDate(value) {
    const v = value || '';
    return v.startsWith('1970-01-01') || v === 'Not set' ? '' : v;
}

function sortTickets(tickets) {
    if (rtSortOrder === 'priority') {
        // RT priority is numeric, higher is more urgent; unset sorts last
        const rank = t => (t.priority === null || t.priority === undefined || t.priority === '' ? -Infinity : Number(t.priority) || 0);
        return tickets.sort((a, b) => rank(b) - rank(a));
    }
    if (rtSortOrder === 'due_date') {
        return tickets.sort((a, b) => {
            const ad = rtDate(a.due), bd = rtDate(b.due);
            if (!ad && !bd) return 0;
            if (!ad) return 1;
            if (!bd) return -1;
            return ad.localeCompare(bd);
        });
    }
    if (rtSortOrder === 'created') {
        return tickets.sort((a, b) => (b.created || '').localeCompare(a.created || ''));
    }
    return tickets.sort((a, b) => (b.last_updated || '').localeCompare(a.last_updated || ''));
}

// RT refreshes when its tab is shown (showView), not at startup.
PLUGIN_TABS.rt = { paint: () => loadTickets() };

async function loadTickets() {
    rtTickets = await Storage.getTickets();
    rtTicketsLoaded = true;
    renderTickets();
}

function renderTickets() {
    // Queues with tickets in this status, plus the chosen one while it has
    // any ticket at all, so switching status doesn't drop the queue.
    const queueOf = t => (t.queue || '').trim();
    const inBar = new Set(rtTickets.filter(rtStatusMatches).map(queueOf).filter(Boolean));
    if (rtSelectedQueue !== 'all' && rtTickets.some(t => queueOf(t) === rtSelectedQueue)) inBar.add(rtSelectedQueue);
    rtQueues = [...inBar].sort((a, b) => a.localeCompare(b));
    // A deep link (#rt/queue/X, kept across a reload) renders before the
    // cache is read; resetting then would drop the queue it names.
    if (rtTicketsLoaded && rtSelectedQueue !== 'all' && !rtQueues.includes(rtSelectedQueue)) rtSelectedQueue = 'all';

    const bar = document.getElementById('rt-queue-bar');
    let barHtml = `<button class="${rtSelectedQueue === 'all' ? 'active' : ''}" onclick="selectTicketQueue('all')">All</button>`;
    barHtml += rtQueues.map((q, i) => `<button class="${rtSelectedQueue === q ? 'active' : ''}" onclick="selectTicketQueueByIndex(${i})">${escapeHtml(q)}</button>`).join('');
    bar.innerHTML = barHtml;

    renderTicketStatusOptions();
    const sortSel = document.getElementById('rt-sort');
    if (sortSel) sortSel.value = rtSortOrder;

    let filtered = rtTickets;
    filtered = filtered.filter(rtStatusMatches);
    if (rtSelectedQueue !== 'all') filtered = filtered.filter(t => (t.queue || '').trim() === rtSelectedQueue);
    filtered = sortTickets(filtered.slice());

    const container = document.getElementById('rt-list-container');
    if (!filtered.length) {
        container.innerHTML = '<div class="empty">No tickets to show. Connect RT in Settings, or adjust the filters.</div>';
        return;
    }
    container.innerHTML = filtered.map(renderTicketItem).join('');
}

function renderTicketItem(t) {
    const meta = [];
    if (t.queue) meta.push(`<span>${escapeHtml(t.queue)}</span>`);
    if (t.status) meta.push(`<span class="todo-priority ${rtStatusIsOpen(t.status) ? '' : 'low'}">${escapeHtml(t.status)}</span>`);
    if (t.owner) meta.push(`<span>${escapeHtml(t.owner)}</span>`);
    if (t.last_updated) meta.push(`<span>${escapeHtml((t.last_updated || '').slice(0, 10))}</span>`);
    const due = rtDate(t.due);
    if (due) meta.push(`<span class="todo-due">Due: ${escapeHtml(due.slice(0, 10))}</span>`);
    const link = discussionSafeUrl(t.url);
    return `<div class="todo-item" onclick="openTicketDetail('${escapeHtml(t.id)}')">
        <div class="todo-content">
            <div class="todo-title"><span class="discussion-person">#${escapeHtml(t.id)}</span>${escapeHtml(t.subject || '(no subject)')}</div>
            <div class="todo-meta">${meta.join('')}${link ? ` <a href="${escapeHtml(link)}" target="_blank" rel="noopener" onclick="event.stopPropagation()">open in RT</a>` : ''}</div>
        </div>
    </div>`;
}

function selectTicketQueue(q) {
    rtSelectedQueue = q;
    rtSortOrder = rtSortOrders[q] || 'updated';
    syncRoute('rt');
    renderTickets();
}
function selectTicketQueueByIndex(i) { selectTicketQueue(rtQueues[i] || 'all'); }

// #rt/queue/<queue>, #rt/ticket/<id>. A ticket outside the cached list is
// fetched from RT, so a link to any ticket works, not only the ones listed.
ROUTES.rt = {
    current: () => rtSelectedQueue === 'all' ? [] : ['queue', rtSelectedQueue],
    tabs: ['', 'queue'],
    restore: (kind, q) => { rtSelectedQueue = q || 'all'; },
    queue: (q) => selectTicketQueue(q),
    ticket: async (id) => {
        if (!/^\d+$/.test(id)) return false;
        await openTicketDetail(id);
    },
};
function setTicketStatusFilter(v) {
    rtStatusFilter = v;
    renderTickets();
    Storage.putCached(SUBTAB_STORE, RT_STATUS_KEY, v).catch(e => console.warn('Could not remember the ticket status:', e));
}

async function restoreTicketStatusFilter() {
    try {
        const v = await Storage.getCached(SUBTAB_STORE, RT_STATUS_KEY);
        if (typeof v === 'string' && /^[a-z_]+$/.test(v)) rtStatusFilter = v;
    } catch (e) {
        console.warn('Could not restore the ticket status:', e);
    }
}

function setTicketSort(value) {
    rtSortOrder = value;
    rtSortOrders[rtSelectedQueue] = value;
    Storage.saveSetting('rt_sort_orders', rtSortOrders);
    renderTickets();
}

async function refreshTickets() {
    const msg = document.getElementById('rt-status-msg');
    if (msg) msg.textContent = 'Loading tickets from RT…';
    const result = await Storage.loadTicketsFromCloud();
    if (!result.configured) {
        if (msg) {
            msg.textContent = 'RT isn’t connected yet. ';
            const connect = document.createElement('button');
            connect.className = 'primary';
            connect.textContent = 'Connect RT';
            connect.style.cssText = 'padding: 0.375rem 0.75rem; font-size: 0.875rem; margin-left: 0.25rem;';
            connect.addEventListener('click', () => openPluginSettings('rt'));
            msg.appendChild(connect);
        }
        rtTickets = [];
        renderTickets();
        return;
    }
    if (!result.ok) {
        if (msg) msg.textContent = 'Could not reach RT: ' + (result.error || 'unknown error') + ' (showing cached tickets).';
    } else if (msg) {
        msg.textContent = '';
    }
    await loadTickets();
}

async function openTicketDetail(id) {
    rtCurrentTicketId = id;
    const t = rtTickets.find(x => x.id === id) || await Storage.findTicket(id);
    document.getElementById('rt-detail-title').textContent = t ? `#${t.id}: ${t.subject || ''}` : `Ticket #${id}`;
    const meta = document.getElementById('rt-detail-meta');
    if (t) {
        const parts = [];
        if (t.status) parts.push(`<span class="todo-priority ${rtStatusIsOpen(t.status) ? '' : 'low'}">${escapeHtml(t.status)}</span>`);
        if (t.queue) parts.push(`<span>${escapeHtml(t.queue)}</span>`);
        if (t.owner) parts.push(`<span>Owner: ${escapeHtml(t.owner)}</span>`);
        if (t.requestors) parts.push(`<span>Requestors: ${escapeHtml(t.requestors)}</span>`);
        if (t.due) parts.push(`<span>Due: ${escapeHtml(t.due)}</span>`);
        const link = discussionSafeUrl(t.url);
        if (link) parts.push(`<a href="${escapeHtml(link)}" target="_blank" rel="noopener">open in RT</a>`);
        meta.innerHTML = parts.join('');
        fillTicketStatuses(t.status);
    } else {
        meta.innerHTML = '';
        fillTicketStatuses('');
    }
    document.getElementById('rt-action-content').value = '';
    document.getElementById('rt-detail-status').textContent = '';
    const histEl = document.getElementById('rt-detail-history');
    histEl.innerHTML = '<div class="empty">Loading history…</div>';
    document.getElementById('rt-detail-modal').classList.add('active');
    setRoute('rt', 'ticket', id);
    const paint = history => {
        if (rtCurrentTicketId !== id) return;  // another ticket opened meanwhile
        histEl.innerHTML = history && history.length ? history.map(renderTxn).join('') : '<div class="empty">No history.</div>';
    };
    try {
        paint(await Storage.getTicketHistory(id, paint));
    } catch (e) {
        histEl.innerHTML = `<div class="empty">Could not load history: ${escapeHtml(e.message || '')}</div>`;
    }
}

function renderTxn(tx) {
    const head = [tx.creator, (tx.created || '').replace('T', ' ').slice(0, 16), tx.type]
        .filter(Boolean).map(escapeHtml).join(' • ');
    const body = tx.content
        ? `<div style="white-space: pre-wrap; margin-top: 0.25rem;">${escapeHtml(tx.content)}</div>`
        : (tx.description ? `<div style="color: var(--text-secondary); margin-top: 0.25rem;">${escapeHtml(tx.description)}</div>` : '');
    return `<div style="padding: 0.5rem 0; border-bottom: 1px solid var(--border-color);"><div style="font-size: 0.8rem; color: var(--text-secondary);">${head}</div>${body}</div>`;
}

function closeTicketDetail() {
    document.getElementById('rt-detail-modal').classList.remove('active');
    rtCurrentTicketId = null;
    syncRoute('rt');
}

// A ticket in a custom status keeps it as an option (see RT_STATUSES).
let rtOriginalStatus = '';

function fillTicketStatuses(current) {
    rtOriginalStatus = current || '';
    const options = RT_STATUSES.includes(rtOriginalStatus) || !rtOriginalStatus
        ? RT_STATUSES : [rtOriginalStatus, ...RT_STATUSES];
    const select = document.getElementById('rt-status-input');
    select.innerHTML = options.map(o => `<option value="${escapeHtml(o)}">${escapeHtml(o)}</option>`).join('');
    select.value = rtOriginalStatus || 'new';
}

// Save applies what changed: the comment or reply, then the status.
async function saveTicketDetail() {
    if (!rtCurrentTicketId) return;
    const id = rtCurrentTicketId;
    const action = document.getElementById('rt-action-type').value;  // comment | reply
    const content = document.getElementById('rt-action-content').value.trim();
    const status = document.getElementById('rt-status-input').value;
    const statusChanged = status && status !== rtOriginalStatus;
    const statusEl = document.getElementById('rt-detail-status');
    if (!content && !statusChanged) { closeTicketDetail(); return; }
    statusEl.textContent = 'Saving…';
    try {
        if (content) {
            await Storage.rtTicketAction(id, action, { content });
            document.getElementById('rt-action-content').value = '';
        }
        if (statusChanged) {
            await Storage.rtTicketAction(id, 'status', { status });
            rtOriginalStatus = status;
        }
    } catch (e) {
        statusEl.textContent = 'Failed: ' + (e.message || 'error');
        return;
    }
    closeTicketDetail();
    await refreshTickets();  // a status change can drop it from the open view
}

// The last config read from the server (secrets masked to has_* flags).
let rtSavedConfig = null;
const RT_SECRET_SAVED = '••••••••';

function rtAuthMethod() {
    return document.querySelector('input[name="rt-auth-method"]:checked')?.value || 'basic';
}

function rtShowAuthFields() {
    const method = rtAuthMethod();
    document.getElementById('rt-auth-basic').hidden = method !== 'basic';
    document.getElementById('rt-auth-token').hidden = method !== 'token';
}

function rtDescribeAuth(cfg) {
    if (!cfg) return '';
    if (cfg.basic_user) {
        return `In use: username & password, signed in as ${cfg.basic_user}` +
            (cfg.has_basic_pass ? ' (password saved).' : ' — no password saved yet.');
    }
    if (cfg.has_rest_token) return 'In use: REST token (saved).';
    return 'No RT credentials saved yet.';
}

async function rtLoadConfigForm() {
    if (!authStatus || !authStatus.logged_in) return;
    try {
        const cfg = await Storage.getRTConfig();
        rtSavedConfig = cfg;
        document.getElementById('rt-cfg-base-url').value = cfg.base_url || '';
        document.getElementById('rt-cfg-public-url').value = cfg.public_url || '';
        document.getElementById('rt-cfg-query').value = cfg.query || '';
        document.getElementById('rt-cfg-basic-user').value = cfg.basic_user || '';
        // Secrets never come back from the server; show that one is saved.
        const pass = document.getElementById('rt-cfg-basic-pass');
        const token = document.getElementById('rt-cfg-token');
        pass.value = '';
        token.value = '';
        pass.placeholder = cfg.has_basic_pass ? `${RT_SECRET_SAVED}  (type to replace)` : '';
        token.placeholder = cfg.has_rest_token ? `${RT_SECRET_SAVED}  (type to replace)` : '';
        document.getElementById('rt-pass-state').textContent = cfg.has_basic_pass ? '— saved' : '— not set';
        document.getElementById('rt-token-state').textContent = cfg.has_rest_token ? '— saved' : '— not set';
        const method = cfg.basic_user || !cfg.has_rest_token ? 'basic' : 'token';
        document.querySelector(`input[name="rt-auth-method"][value="${method}"]`).checked = true;
        rtShowAuthFields();
        document.getElementById('rt-auth-summary').textContent = rtDescribeAuth(cfg);
        return cfg;
    } catch (e) {
        // Not logged in or no storage yet — leave the form as-is, but surface
        // a real failure so a Drive/API error isn't invisible.
        console.error('RT config load failed:', e);
    }
}

async function rtSaveConfig() {
    const statusEl = document.getElementById('rt-cfg-status');
    const { payload, error } = AcquacottaUtils.buildRTConfigPayload({
        method: rtAuthMethod(),
        baseUrl: document.getElementById('rt-cfg-base-url').value.trim(),
        publicUrl: document.getElementById('rt-cfg-public-url').value.trim(),
        query: document.getElementById('rt-cfg-query').value,
        user: document.getElementById('rt-cfg-basic-user').value.trim(),
        pass: document.getElementById('rt-cfg-basic-pass').value,
        token: document.getElementById('rt-cfg-token').value,
    }, rtSavedConfig);
    if (error) {
        statusEl.textContent = error;
        return;
    }
    statusEl.textContent = 'Saving…';
    try {
        await Storage.saveRTConfig(payload);
        statusEl.textContent = 'Saved.';
        await rtLoadConfigForm();
    } catch (e) {
        statusEl.textContent = 'Save failed: ' + (e.message || 'error');
    }
}

async function rtTestConnection() {
    const statusEl = document.getElementById('rt-cfg-status');
    statusEl.textContent = 'Testing the saved connection…';
    try {
        const r = await Storage.testRTConnection();
        statusEl.textContent = 'Connected to RT ' + (r.version || '') + '.';
    } catch (e) {
        statusEl.textContent = 'Failed: ' + (e.message || 'error');
    }
}

// Explicit, user-triggered backfill of RT time entries; reports what happened.
async function importRTHistory(btn) {
    if (!confirm('Import time logged in RT as pomodoros? Entries already imported are skipped.')) return;
    btn.disabled = true;
    try {
        const r = await Storage.importRTHistory();
        alert(`RT import: ${r.entries_read} entries read, ${r.records_created} records created, ${r.entries_skipped} skipped as already imported.`);
    } catch (e) {
        alert('RT import failed: ' + (e.message || 'error'));
    } finally {
        btn.disabled = false;
    }
}
