// ===== Travel =====
// Trips render from IndexedDB (offline-first) and push the whole list on
// change; the server diffs it into the history (travel_plugin.py). A trip
// opens in place of the list. Its itinerary is the trip spreadsheet: one row
// per event, kept in plan order within a day, the Event coloured as in the
// sheet. A table on a wide screen, cards on a phone.
let travelFilter = 'upcoming';
let travelCurrentTripId = null;
const TRAVEL_FIELD_LABELS = {
    name: 'Trip name', start_date: 'Departure', end_date: 'Return', trip_map: 'Trip map',
    destination: 'Destination', status: 'Status', hotel: 'Hotel', room: 'Room',
    hotel_address: 'Hotel address', hotel_confirmation: 'Hotel confirmation', airport: 'Airport',
    parking: 'Parking', flight: 'Flight', rental_car: 'Rental car', purpose: 'Purpose', notes: 'Notes',
    on_family_calendar: 'Family calendar', share_id: 'Share link', date: 'Date', time: 'Time', event: 'Event', city: 'City',
    country: 'Country', map: 'Location', reservation: 'Reservation', cost: 'Cost', description: 'Description',
    type: 'Type', step: 'Step', currency: 'Currency'
};

function travelToday() {
    return AcquacottaUtils.getTodayString(appTimezone);
}

function tripIsUpcoming(t, today) {
    if (t.status === 'cancelled' || t.status === 'done') return false;
    const last = t.end_date || t.start_date;
    return !last || last >= today;
}

function travelMoney(n, currency = 'USD') {
    if (n === null || n === undefined || n === '') return '';
    try {
        return Number(n).toLocaleString(undefined, { style: 'currency', currency });
    } catch (e) {
        return `${Number(n).toFixed(2)} ${currency}`;
    }
}

// "$1,470.00 · €580.00": a trip's costs, one sum per currency
function travelTotals(t) {
    return Object.entries(AcquacottaUtils.tripTotals(t)).map(([c, n]) => travelMoney(n, c)).join(' · ');
}

// Costs in other currencies are totalled in this one, at the trip's rates.
const TRAVEL_HOME_CURRENCY = 'USD';
const TRAVEL_RATES_MAX_AGE_MS = 12 * 3600 * 1000;
const TRAVEL_RATES_RETRY_MS = 10 * 60 * 1000;  // after a failed fetch, not on every redraw
let travelRatesFailedAt = 0;

// The trip's total for the foot of the Cost column: { sum, detail }. With a
// foreign cost and rates for it, sum is "≈ $2,108.00" and detail
// "$1,470.00 + €580.00 at ECB rates of Dec 3"; else sum is the
// per-currency sums and detail is empty.
function travelTotal(t) {
    const totals = AcquacottaUtils.tripTotals(t);
    const parts = travelTotals(t);
    const foreign = Object.keys(totals).some(c => c !== TRAVEL_HOME_CURRENCY);
    const sum = foreign ? AcquacottaUtils.convertTotals(totals, t.rates?.rates, TRAVEL_HOME_CURRENCY) : null;
    if (sum === null) return { sum: parts, detail: '' };
    const source = t.rates.source === 'sample' ? 'sample' : 'ECB';
    const asOf = t.rates.date ? ` at ${source} rates of ${AcquacottaUtils.formatTripDates(t.rates.date).replace(/, \d{4}$/, '')}` : '';
    return { sum: `≈ ${travelMoney(sum, TRAVEL_HOME_CURRENCY)}`, detail: parts.replace(/ · /g, ' + ') + asOf };
}

// A trip with foreign costs fetches rates when it has none, or while it is
// still ahead or under way and its rates are over 12 hours old. A trip
// that is over keeps the rates it has. Offline or failing, it keeps what it
// holds; the rates ride along with the trip (outside its history).
async function refreshTravelRates(t) {
    const foreign = Object.keys(AcquacottaUtils.tripTotals(t)).some(c => c !== TRAVEL_HOME_CURRENCY);
    const over = (t.end_date || t.start_date || '9999') < travelToday();
    const age = t.rates?.fetched_at ? Date.now() - new Date(t.rates.fetched_at) : Infinity;
    if (!foreign || !navigator.onLine || (t.rates && (over || age < TRAVEL_RATES_MAX_AGE_MS))) return;
    if (Date.now() - travelRatesFailedAt < TRAVEL_RATES_RETRY_MS) return;
    try {
        const res = await fetch('/api/travel/rates');
        const { date, rates, source } = res.ok ? await res.json() : {};
        if (!rates) { travelRatesFailedAt = Date.now(); return; }
        const fresh = await Storage.getTrip(t.id);
        if (!fresh) return;
        await Storage.saveTrip({ ...fresh, rates: { date, rates, source: source || 'ecb', fetched_at: new Date().toISOString() } });
        if (travelCurrentTripId === t.id) renderTripDetail();
    } catch (e) {
        travelRatesFailedAt = Date.now();
        console.warn('Exchange rates unavailable; using the trip\'s own:', e.message);
    }
}

// "Mon 01/25", the sheet's date with its weekday
function travelDay(date) {
    if (!date) return 'No date';
    const d = new Date(date + 'T00:00');
    return `${d.toLocaleDateString(undefined, { weekday: 'short' })} ${date.slice(5, 7)}/${date.slice(8, 10)}`;
}

const travelSlug = v => (v || '').toLowerCase().replace(/\s+/g, '-');
const travelTypeLabel = i => i.step ? `${i.type} · ${i.step}` : i.type;

// A table cell's text with its link as a small ↗ beside it, so a click on
// the text edits it and only the arrow leaves the page. A Map place with no
// link of its own gets a map search.
function travelCellLink(value, mapSearch) {
    const [text, url] = AcquacottaUtils.splitTravelLink(value);
    const href = url || (mapSearch && text ? 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(text) : '');
    const arrow = href ? ` <a class="travel-out" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer"
        onclick="event.stopPropagation()" title="${escapeHtml(href)}">&#8599;</a>` : '';
    let site = '';
    try { site = url ? new URL(url).hostname.replace(/^www\./, '') : ''; } catch (e) { site = 'link'; }
    return escapeHtml(text || site) + arrow;
}

// Text with its links clickable: a bare https:// URL, or [label](https://...).
function travelLinkify(text) {
    return AcquacottaUtils.linkifyText(text || '').replace(/\n/g, '<br>');
}

PLUGIN_TABS.travel = {
    edits: 'travel',
    paint: () => loadTravel(),
    sync: async () => {
        await Storage.loadTravelFromCloud();
        if (!authStatus.logged_in) return;
        await loadTravel();
        await Storage.seedTravelSignature();
        startTravelAutoRefresh();
    },
};

async function loadTravel() {
    document.querySelectorAll('#travel-filter-bar button').forEach(b =>
        b.classList.toggle('active', b.dataset.filter === travelFilter));
    if (travelCurrentTripId) return renderTripDetail();
    document.getElementById('travel-list-pane').hidden = false;
    document.getElementById('travel-trip-pane').hidden = true;

    const today = travelToday();
    const all = await Storage.getTrips();
    let trips = all;
    if (travelFilter === 'upcoming') trips = trips.filter(t => tripIsUpcoming(t, today));
    if (travelFilter === 'past') trips = trips.filter(t => !tripIsUpcoming(t, today)).reverse();

    checkTravelSample();
    const container = document.getElementById('travel-list-container');
    if (!trips.length) {
        container.innerHTML = travelFilter === 'upcoming'
            ? '<div class="empty">No upcoming trips. Tap + Trip to plan one.</div>'
            : '<div class="empty">Nothing here yet.</div>';
        return;
    }
    container.innerHTML = trips.map(t => renderTripCard(t, today)).join('');
}

// A trip in the list: its name, dates, countdown, and Room and Parking to
// edit in place. Nothing else: the trip page has the rest.
function renderTripCard(t, today) {
    const where = AcquacottaUtils.formatTripDates(t.start_date, t.end_date);
    const when = tripIsUpcoming(t, today) ? AcquacottaUtils.tripCountdown(t, today) : t.status === 'cancelled' ? 'cancelled' : '';
    return `<div class="todo-item travel-card ${t.status === 'cancelled' ? 'completed' : ''}" onclick="openTrip(${jsArg(t.id)})">
        <div class="todo-content">
            <div class="todo-title"><span>${escapeHtml(t.name)}</span>${when ? `<span class="travel-when">${escapeHtml(when)}</span>` : ''}</div>
            ${where ? `<div class="todo-notes-preview">${escapeHtml(where)}</div>` : ''}
            <div class="travel-facts travel-card-facts">${TRAVEL_FACTS.map(([f, label]) => f === 'notes' ? '' : travelFactCell(t, f, label)).join('')}</div>
        </div>
    </div>`;
}

function selectTravelFilter(filter) {
    travelFilter = filter;
    travelCurrentTripId = null;
    syncRoute('travel');
    loadTravel();
}

async function openTrip(id) {
    const trip = await Storage.getTrip(id);
    if (!trip) return false;
    travelCurrentTripId = id;
    document.getElementById('travel-history-search').value = '';
    document.getElementById('travel-share').hidden = true;
    await renderTripDetail();
    setRoute('travel', 'trip', id);
    window.scrollTo(0, 0);
}

function closeTrip() {
    travelCurrentTripId = null;
    syncRoute('travel');
    loadTravel();
}

// The trip's head: name, dates and destination edit in place (a click opens
// the editor over them), status is a chip, the family calendar a toggle.
const TRAVEL_TRIP_STATUSES = { planned: 'st-idea', booked: 'st-booked', done: 'st-paid', cancelled: 'st-cancelled' };

function renderTripHead(t) {
    const span = (field, text, empty) => `<span class="travel-head-edit ${text ? '' : 'empty'}" data-field="${field}"
        onclick="editTripHead(this)">${escapeHtml(text || empty)}</span>`;
    document.getElementById('travel-trip-name').innerHTML = span('name', t.name, 'Name this trip');
    const today = travelToday();
    const when = tripIsUpcoming(t, today) ? AcquacottaUtils.tripCountdown(t, today) : '';
    const status = Object.keys(TRAVEL_TRIP_STATUSES).map(s => `<option value="${s}" ${s === t.status ? 'selected' : ''}>${s[0].toUpperCase() + s.slice(1)}</option>`).join('');
    const onCal = t.on_family_calendar !== false;
    document.getElementById('travel-trip-sub').innerHTML = [
        span('dates', AcquacottaUtils.formatTripDates(t.start_date, t.end_date), 'Add dates'),
        span('destination', t.destination, 'Add destination'),
        when && `<span class="travel-when">${escapeHtml(when)}</span>`
    ].filter(Boolean).join(' · ') + `<span class="travel-head-chips">
        ${travelPicker(`ev st ${TRAVEL_TRIP_STATUSES[t.status] || 'st-idea'}`, t.status[0].toUpperCase() + t.status.slice(1),
            `<select aria-label="Trip status" onchange="saveTripHead({ status: this.value })">${status}</select>`)}
        <button class="ev st ${onCal ? 'st-booked' : 'st-none'}" onclick="saveTripHead({ on_family_calendar: ${!onCal} })"
            title="Whether this trip goes in the family calendar file">${onCal ? 'On family calendar' : 'Not on calendar'}</button>
        ${t.share_id ? '<button class="ev st st-paid" onclick="shareTrip()" title="This trip has a read-only link">Shared</button>' : ''}</span>`;
}

// Share: a read-only link to the trip, live as it changes. The trip gets a
// share id (synced to Drive first, because the link is checked against
// it there), then the server seals the link. Stop sharing clears the id,
// which turns every link sent so far off.
async function shareTrip() {
    const panel = document.getElementById('travel-share');
    const say = text => { panel.innerHTML = `<span class="travel-sub">${escapeHtml(text)}</span>`; panel.hidden = false; };
    const t = await Storage.getTrip(travelCurrentTripId);
    if (!t) return;
    say('Making a link…');
    panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    try {
        if (!t.share_id) {
            await Storage.saveTrip({ ...t, share_id: travelShareId() });
            await Storage.syncTravelToCloud();
        }
        const { share_id } = await Storage.getTrip(t.id);
        const body = JSON.stringify({ trip_id: t.id, share_id });
        const res = authStatus?.logged_in
            ? await Storage.authenticatedFetch('/api/travel/share', { method: 'POST', body })
            : await fetch('/api/travel/share', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
        panel.innerHTML = `<input type="text" readonly value="${escapeHtml(location.origin + data.path)}" aria-label="Read-only link" onclick="this.select()">
            <button class="secondary" onclick="copyShareLink(this)">Copy</button>
            ${navigator.share ? '<button class="secondary" onclick="sendShareLink()">Send…</button>' : ''}
            <button class="secondary" onclick="stopSharing(this)">Stop sharing</button>
            <span class="travel-sub">Anyone with this link can see the trip, read-only, as it changes.</span>`;
        renderTripHead(await Storage.getTrip(t.id));
    } catch (e) {
        say(`Couldn't make a link: ${e.message}`);
    }
}

// A v4 UUID from the crypto source; crypto.randomUUID needs https.
function travelShareId() {
    const b = crypto.getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const h = [...b].map(x => x.toString(16).padStart(2, '0')).join('');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

async function copyShareLink(btn) {
    const input = document.querySelector('#travel-share input');
    input.select();
    try {
        await navigator.clipboard.writeText(input.value);
        btn.textContent = 'Copied';
    } catch (e) {
        btn.textContent = document.execCommand('copy') ? 'Copied' : 'Select and copy';
    }
    setTimeout(() => { btn.textContent = 'Copy'; }, 1500);
}

async function sendShareLink() {
    const t = await Storage.getTrip(travelCurrentTripId);
    const url = document.querySelector('#travel-share input').value;
    navigator.share({ title: t.name, url }).catch(() => {});  // dismissing the sheet is fine
}

// Two taps, so a stray one doesn't turn off a link someone is using.
async function stopSharing(btn) {
    if (btn.dataset.armed !== '1') {
        btn.dataset.armed = '1';
        btn.textContent = 'Turn the link off?';
        setTimeout(() => { btn.dataset.armed = ''; btn.textContent = 'Stop sharing'; }, 3000);
        return;
    }
    document.getElementById('travel-share').hidden = true;
    await saveTripHead({ share_id: '' });
}

function editTripHead(el) {
    if (!el || el.querySelector('.travel-editor')) return;
    Storage.getTrip(travelCurrentTripId).then(t => {
        if (!t) return;
        const field = el.dataset.field;
        const mmdd = d => d ? `${d.slice(5, 7)}/${d.slice(8, 10)}/${d.slice(0, 4)}` : '';
        const first = field === 'dates' ? mmdd(t.start_date) : t[field];
        openTravelEditor(el, field === 'dates' ? 'dates' : 'plain', first, async (value, step, keep) => {
            if (!keep) return renderTripHead(t);
            if (field !== 'dates') return saveTripHead({ [field]: value.trim() });
            const near = t.start_date || travelToday();
            const start = AcquacottaUtils.parseTravelDate(value[0], near);
            const end = AcquacottaUtils.parseTravelDate(value[1], start || near);
            if (start === undefined || end === undefined) return renderTripHead(t);
            return saveTripHead({ start_date: start, end_date: end });
        }, { second: mmdd(t.end_date) });
    });
}

// Save trip fields from the head. A blank name, or a return before the
// departure, is put back rather than saved.
async function saveTripHead(fields) {
    const t = await Storage.getTrip(travelCurrentTripId);
    if (!t) return;
    const next = { ...t, ...fields };
    const bad = !next.name.trim() || (next.start_date && next.end_date && next.end_date < next.start_date);
    if (!bad && Object.keys(fields).some(f => JSON.stringify(t[f] ?? null) !== JSON.stringify(next[f] ?? null))) {
        await Storage.saveTrip(next);
    }
    renderTripDetail();
}

// The trip's General Information, every field editable in place (a tap
// opens the editor over it). Empty fields show faintly, ready to fill.
// Parking carries the airport too ("CLE 3B North"): a trip saved with them
// apart shows them together, and the first edit folds them into Parking.
const TRAVEL_FACTS = [['room', 'Room'], ['parking', 'Parking'], ['notes', 'Notes']];
const travelFactValue = (t, field) => field === 'parking' ? [t.airport, t.parking].filter(Boolean).join(' ') : (t[field] || '');

function travelFactCell(t, field, label) {
    const v = travelFactValue(t, field);
    const shown = v ? travelLinkify(v) : 'Add';
    return `<div class="travel-fact ${v ? '' : 'empty'} ${field === 'notes' ? 'wide' : ''}" data-trip="${escapeHtml(t.id)}" data-field="${field}"
        onclick="event.stopPropagation(); editTripFact(this)"><span>${escapeHtml(label)}</span><div>${shown}</div></div>`;
}

async function renderTripDetail() {
    const t = await Storage.getTrip(travelCurrentTripId);
    if (!t) { travelCurrentTripId = null; return loadTravel(); }
    document.getElementById('travel-list-pane').hidden = true;
    document.getElementById('travel-trip-pane').hidden = false;
    renderTripHead(t);
    const factsEl = document.getElementById('travel-trip-facts');
    factsEl.innerHTML = TRAVEL_FACTS.map(([f, label]) => travelFactCell(t, f, label)).join('');
    factsEl.hidden = false;

    refreshTravelRates(t);
    document.getElementById('travel-itinerary').innerHTML = renderItinerary(t);
    await renderTripHistory(t.id);
}

async function editTripFact(el) {
    if (el.querySelector('.travel-editor')) return;
    const t = await Storage.getTrip(el.dataset.trip);
    if (!t) return;
    const field = el.dataset.field;
    const [text, link] = AcquacottaUtils.splitTravelLink(travelFactValue(t, field));
    // Room and Parking are one plain line; Notes is text over its link.
    const notes = field === 'notes';
    openTravelEditor(el.querySelector('div'), notes ? 'text' : 'plain', notes ? text : travelFactValue(t, field), async (typed, step, keep) => {
        const fresh = await Storage.getTrip(t.id);
        const value = !keep ? '' : notes ? AcquacottaUtils.joinTravelLink(...typed) : typed.trim();
        if (keep && fresh && travelFactValue(fresh, field) !== value) {
            try {
                const fold = field === 'parking' ? { airport: '' } : {};
                await Storage.saveTrip({ ...fresh, ...fold, [field]: value });
            } catch (e) {
                alert(e.message);
            }
        }
        travelCurrentTripId ? await renderTripDetail() : await loadTravel();
        if (step) {
            const facts = [...document.querySelectorAll(`.travel-fact[data-trip="${t.id}"]`)];
            const next = facts[facts.findIndex(f => f.dataset.field === field) + step];
            if (next) editTripFact(next);
        }
    }, { second: link });
}

function travelValue(v) {
    if (v === null || v === undefined || v === '') return '—';
    if (Array.isArray(v)) return v.join(', ') || '—';
    if (typeof v === 'object') {
        const what = v.type ? travelTypeLabel(v) : v.event;
        return [v.date, what, v.description || v.city].filter(Boolean).join(' ') || 'row';
    }
    return String(v);
}

function describeTravelChange(c, rows) {
    const [first, rowId, field] = c.path;
    if (first === 'item_order') return 'Reordered rows';
    if (first === 'items' && !field) {
        return `${c.after ? 'Added' : 'Removed'} row: ${escapeHtml(travelValue(c.after || c.before))}`;
    }
    if (first === 'items') {
        const row = rows[rowId];
        const label = row ? `${travelValue({ date: row.date, type: row.type, step: row.step, event: row.event })} ${TRAVEL_FIELD_LABELS[field] || field}` : (TRAVEL_FIELD_LABELS[field] || field);
        return `${escapeHtml(label)}: <del>${escapeHtml(travelValue(c.before))}</del> → ${escapeHtml(travelValue(c.after))}`;
    }
    return `${escapeHtml(TRAVEL_FIELD_LABELS[first] || first)}: <del>${escapeHtml(travelValue(c.before))}</del> → ${escapeHtml(travelValue(c.after))}`;
}

// Older entries fetched on demand for one trip and search; they stay out of the store.
let travelOlder = { tripId: null, q: '', entries: [], more: true };

async function renderTripHistory(tripId) {
    const q = document.getElementById('travel-history-search').value.trim().toLowerCase();
    if (travelOlder.tripId !== tripId || travelOlder.q !== q) travelOlder = { tripId, q, entries: [], more: true };
    const held = await Storage.getTravelHistory(tripId);
    const heldIds = new Set(held.map(e => e.id));
    const all = held.concat(travelOlder.entries.filter(e => !heldIds.has(e.id)));
    // Something older exists (or was folded away) when the oldest held entry's prev is unheld.
    const server = (await Storage.getTravelHistory()).filter(e => !e.pending && e.hash);
    const hashes = new Set(server.map(e => e.hash));
    const tail = server.find(e => e.prev && !hashes.has(e.prev));
    document.getElementById('travel-history-older').hidden = !(authStatus?.logged_in && travelOlder.more && (tail || travelOlder.entries.length));
    const entries = q ? all.filter(e => JSON.stringify([e.trip_name, e.action, e.source, e.changes, e.snapshot]).toLowerCase().includes(q)) : all;
    document.getElementById('travel-history-count').textContent = all.length;
    // Rows named by id in an entry: the trip's current rows, else the row as
    // it was when added or removed.
    const rows = {};
    for (const e of all) for (const c of e.changes || []) {
        if (c.path[0] === 'items' && c.path.length === 2) rows[c.path[1]] = c.after || c.before;
    }
    const trip = await Storage.getTrip(tripId);
    for (const i of trip?.items || []) rows[i.id] = i;
    const byId = Object.fromEntries(all.map(e => [e.id, e]));
    const verbs = { create: 'Created', update: 'Changed', delete: 'Deleted' };
    document.getElementById('travel-history-list').innerHTML = entries.map(e => {
        const when = e.at ? new Date(e.at).toLocaleString() : '';
        const changes = (e.changes || []).map(c => `<li>${describeTravelChange(c, rows)}</li>`).join('');
        const undoOf = e.reverts ? ` · undo of ${byId[e.reverts] ? escapeHtml(new Date(byId[e.reverts].at).toLocaleString()) : 'an earlier change'}` : '';
        return `<div class="travel-history-entry">
            <div>
                <div><strong>${escapeHtml(verbs[e.action] || e.action)}</strong> <span class="travel-history-when">${escapeHtml(when)} · ${escapeHtml(e.source || '')}${undoOf}${e.pending ? ' (not synced yet)' : ''}</span></div>
                ${changes ? `<ul>${changes}</ul>` : ''}
            </div>
            <button class="secondary" onclick="undoTravelChange(${jsArg(e.id)})" title="Put this change back">Undo</button>
        </div>`;
    }).join('') || `<div class="travel-history-entry">${q ? 'No change matches.' : 'No changes recorded yet.'}</div>`;
}

async function loadOlderTripHistory() {
    const tripId = travelCurrentTripId;
    const server = (await Storage.getTravelHistory()).filter(e => !e.pending && e.hash);
    const hashes = new Set(server.map(e => e.hash));
    const tail = server.find(e => e.prev && !hashes.has(e.prev));
    const oldest = travelOlder.entries.length ? travelOlder.entries[travelOlder.entries.length - 1] : tail;
    if (!oldest) return;
    try {
        const q = travelOlder.q;
        const page = await Storage.getOlderTravelHistory(tripId, oldest.id, q);
        if (travelCurrentTripId !== tripId || travelOlder.q !== q) return;
        travelOlder.entries = travelOlder.entries.concat(page.entries);
        travelOlder.more = page.more;
    } catch (e) {
        console.error('Could not load older changes:', e);
        alert('Could not load older changes.');
    }
    await renderTripHistory(tripId);
}

async function undoTravelChange(entryId) {
    const result = await Storage.undoTravelEntry(entryId, travelOlder.entries.find(e => e.id === entryId));
    if (result.error) { alert(result.error); return; }
    if (await Storage.getTrip(travelCurrentTripId)) renderTripDetail();
    else closeTrip();
}

// #travel, #travel/past, #travel/all, #travel/trip/<id>
ROUTES.travel = {
    current: () => travelCurrentTripId ? ['trip', travelCurrentTripId]
        : (travelFilter === 'upcoming' ? [] : [travelFilter]),
    tabs: ['', 'past', 'all'],
    restore: (kind) => { travelFilter = kind || 'upcoming'; },
    past: () => selectTravelFilter('past'),
    all: () => selectTravelFilter('all'),
    trip: (id) => openTrip(id),
};

// + Trip: a trip saved at once and opened with its name ready to type.
async function createTrip() {
    const saved = await Storage.saveTrip({ name: 'New trip', status: 'planned', items: [] });
    await openTrip(saved.id);
    editTripHead(document.querySelector('#travel-trip-name .travel-head-edit'));
}

async function deleteTripConfirm() {
    const t = await Storage.getTrip(travelCurrentTripId);
    if (!t || !confirm(`Delete "${t.name}"? The history keeps a copy you can undo.`)) return;
    await Storage.deleteTrip(t.id);
    closeTrip();
}

async function deleteItemConfirm(itemId) {
    const t = await Storage.getTrip(travelCurrentTripId);
    if (!t || !confirm('Delete this row? The history keeps it, and Undo puts it back.')) return;
    await Storage.saveTrip({ ...t, items: (t.items || []).filter(i => i.id !== itemId) });
    renderTripDetail();
}

// A dev server started with TRAVEL_SAMPLE_FILE offers its trips; anywhere
// else /api/travel/sample is a 404 and the button stays hidden.
let travelSample = undefined;
async function checkTravelSample() {
    if (travelSample === undefined) {
        travelSample = null;
        try {
            const res = await fetch('/api/travel/sample');
            if (res.ok) travelSample = (await res.json()).trips || null;
        } catch (e) { /* offline: no sample */ }
    }
    document.getElementById('travel-sample-btn').hidden = !travelSample?.length;
}

// Loading again resets the sample trips to the file, so a sample an agent
// has since filled in arrives on a device that loaded the older one.
async function loadTravelSample() {
    travelSample = undefined;
    await checkTravelSample();
    for (const trip of travelSample || []) await Storage.saveTrip(trip);
    selectTravelFilter('all');
}

// The server formats the trips this browser holds, so this works synced
// and signed out alike; the file imports into any calendar.
async function downloadTravelCalendar() {
    try {
        const trips = await Storage.getTrips();
        const res = await fetch('/api/travel/calendar.ics', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ trips })
        });
        if (!res.ok) throw new Error((await res.json()).error || `HTTP ${res.status}`);
        const url = URL.createObjectURL(await res.blob());
        const a = document.createElement('a');
        a.href = url;
        a.download = 'acquacotta-travel.ics';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
    } catch (e) {
        alert('Could not build the calendar: ' + e.message);
    }
}

let _travelRefreshTimer = null;
async function refreshTravelIfChanged() {
    if (document.hidden) return;
    if (await Storage.loadTravelFromCloud({ onlyIfChanged: true })) loadTravel();
}

// A sync that took in changes made elsewhere (an agent's, another tab's).
window.addEventListener('acquacotta-travel-merged', () => { if (!document.hidden) loadTravel(); });

function startTravelAutoRefresh() {
    if (_travelRefreshTimer) return;
    _travelRefreshTimer = setInterval(() => {
        if (activeView() === 'travel') refreshTravelIfChanged();
    }, 30000);
}

async function exportTravelCSV() {
    const q = s => {
        let v = (s ?? '').toString();
        if (/^[\s]*[=+\-@\t\r]/.test(v)) v = "'" + v;
        return `"${v.replace(/"/g, '""')}"`;
    };
    const cols = ['date', 'time', 'type', 'step', 'status', 'country', 'city', 'map', 'reservation',
        'cost', 'currency', 'description', 'notes'];
    const lines = [['trip', 'departure', 'return', ...cols].join(',')];
    for (const t of await Storage.getTrips()) {
        const head = [t.name, t.start_date, t.end_date];
        const rows = (t.items || []).length ? t.items : [{}];
        rows.forEach(i => lines.push([...head, ...cols.map(c => i[c])].map(q).join(',')));
    }
    const url = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/csv' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'acquacotta_travel.csv';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
}
