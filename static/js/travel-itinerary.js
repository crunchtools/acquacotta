// The trip's itinerary: the table, its phone cards and their editors.

// Rows are shown in stored order, which is plan order within a day. Drag a
// row by its handle to move it; dropped beside a row on another day it
// takes that day's date. Every cell edits in place: the chips are pickers,
// other cells open an editor floating over the cell (see openTravelEditor),
// so nothing in the table moves. On a phone a card opens its fields.
// Table columns, Place first as in the sheet: field, header, kind of editor, width (rem). Description
// and Notes have none: they share what is left. Date carries the time
// under it and Place the country under the city, each edited as a pair.
const TRAVEL_COLUMNS = [
    ['city', 'Place', 'place', 6.4], ['date', 'Date', 'when', 3.3], ['day', 'Day', 'day', 3.5],
    ['type', 'Type', 'type', 5.5], ['step', 'Step', 'step', 6.2], ['status', 'Status', 'status', 5.2],
    ['map', 'Location', 'line', 6],
    ['reservation', 'Reservation', 'text', 6.8], ['cost', 'Cost', 'cost', 5.8],
    ['description', 'Description', 'text', null], ['notes', 'Notes', 'text', null]
];
let travelOpenCard = null;  // the phone card showing its fields
let travelShowDone = false;  // done rows are hidden until asked for

// Now on the app's clock, the way a row's date and time are written.
function travelNow() {
    const time = new Date().toLocaleTimeString('en-GB', { timeZone: appTimezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    return { date: travelToday(), time };
}

// Tick or untick a row; a row whose time has passed is done unless unticked.
async function toggleTravelDone(itemId, checked) {
    const t = await Storage.getTrip(travelCurrentTripId);
    const item = t?.items.find(i => i.id === itemId);
    if (item) await saveTravelFields(itemId, { done: AcquacottaUtils.travelDoneValue(item, travelNow(), checked) });
}

function toggleTravelShowDone() {
    travelShowDone = !travelShowDone;
    renderTripDetail();
}

// A new type keeps the step when it has one of that name (Flight to Train),
// else takes its first (see normalizeTravelItem).
function travelTypeSelect(i) {
    return travelChoiceSelect(i, 'type', AcquacottaUtils.TRAVEL_TYPES, `ty-${travelSlug(i.type)}`).replace('ev st', 'ev');
}

// A step chip is green for a start and slate for an end, whatever the type.
function travelStepClass(i) {
    return AcquacottaUtils.TRAVEL_STEPS[i.type].indexOf(i.step) ? 'sp-end' : 'sp-start';
}

// Food and Activity have no step.
function travelStepSelect(i) {
    const steps = AcquacottaUtils.TRAVEL_STEPS[i.type];
    return steps.length ? travelChoiceSelect(i, 'step', steps, travelStepClass(i)) : '';
}

function travelChoiceSelect(i, field, choices, cls) {
    const opts = choices.map(c => `<option value="${escapeHtml(c)}" ${c === i[field] ? 'selected' : ''}>${escapeHtml(c)}</option>`).join('');
    return travelPicker(`ev st ${cls}`, i[field],
        `<select aria-label="${field}" onclick="event.stopPropagation()" onchange="saveTravelField(${jsArg(i.id)}, '${field}', this.value)">${opts}</select>`);
}

// A chip the size of its own label with the native picker laid invisibly
// over it: a tap opens the phone's or browser's own list.
function travelPicker(cls, label, select) {
    return `<span class="ev-pick"><span class="${cls}">${escapeHtml(label)}<i class="ev-caret"></i></span>${select}</span>`;
}

const travelStatusSelect = i => travelChoiceSelect(i, 'status', AcquacottaUtils.TRAVEL_STATUSES, `st-${travelSlug(i.status)}`);

// What a cell shows when it is not being edited
function travelCellView(i, field, first = true) {
    if (field === 'date') {
        const day = i.date ? escapeHtml(`${i.date.slice(5, 7)}/${i.date.slice(8, 10)}`) : 'No date';
        return (first ? day : '') + (i.time ? `<div class="sub">${escapeHtml(i.time)}</div>` : '');
    }
    if (field === 'city') return escapeHtml(i.city) + (i.country ? `<div class="sub">${escapeHtml(i.country)}</div>` : '');
    if (field === 'day') return i.date ? escapeHtml(new Date(i.date + 'T00:00').toLocaleDateString(undefined, { weekday: 'short' })) : '';
    if (field === 'cost') return escapeHtml(travelMoney(i.cost, i.currency));
    if (['notes', 'description', 'reservation', 'map'].includes(field)) return travelCellLink(i[field], field === 'map');
    return escapeHtml(i[field] || '');
}

function renderItinerary(t) {
    const all = t.items || [];
    if (!all.length) {
        return '<div class="empty" style="padding: 1.5rem;">No itinerary yet. Use + Row, or hand the trip to an agent over MCP.</div>';
    }
    // Done rows (ticked, or passed and not unticked) drop out behind one line.
    const now = travelNow();
    const isDone = i => AcquacottaUtils.travelItemDone(i, now);
    const doneCount = all.filter(isDone).length;
    const items = travelShowDone ? all : all.filter(i => !isDone(i));
    const toggle = doneCount ? `<div class="travel-done-toggle">&#10003; ${doneCount} done ·
        <button onclick="toggleTravelShowDone()">${travelShowDone ? 'Hide' : 'Show'}</button></div>` : '';
    if (!items.length) return `${toggle}<div class="empty" style="padding: 1.5rem;">Everything on this trip is done.</div>`;
    const check = i => `<input type="checkbox" ${isDone(i) ? 'checked' : ''} aria-label="Done" title="Done"
        onclick="event.stopPropagation()" onchange="toggleTravelDone(${jsArg(i.id)}, this.checked)">`;
    const handle = i => `<button aria-label="Drag to move; arrow keys move one place" title="Drag to move"
        onpointerdown="startTravelDrag(event, ${jsArg(i.id)})" onkeydown="travelDragKey(event, ${jsArg(i.id)})" onclick="event.stopPropagation()">&#10303;</button>`;
    const del = i => `<button onclick="event.stopPropagation(); deleteItemConfirm(${jsArg(i.id)})" title="Delete row" aria-label="Delete">&times;</button>`;

    const rows = items.map((i, n) => {
        const first = n === 0 || items[n - 1].date !== i.date;
        const cells = TRAVEL_COLUMNS.map(([field, , kind]) => {
            if (kind === 'type') return `<td class="travel-chip-cell">${travelTypeSelect(i)}</td>`;
            if (kind === 'step') return `<td class="travel-chip-cell">${travelStepSelect(i)}</td>`;
            if (kind === 'status') return `<td class="travel-chip-cell">${travelStatusSelect(i)}</td>`;
            // Day follows from Date: shown, never stored.
            if (kind === 'day') {
                return `<td class="travel-day-cell">${first ? travelCellView(i, 'day') : ''}</td>`;
            }
            const cls = { date: 'travel-date', cost: 'travel-cost' }[field] || '';
            // A day's first row shows its date; the rest only a time, as the sheet does.
            const view = travelCellView(i, field, first);
            const tip = ['reservation', 'description', 'notes', 'map'].includes(field) && i[field] ? ` title="${escapeHtml(i[field])}"` : '';
            return `<td class="travel-cell ${cls}" data-item="${escapeHtml(i.id)}" data-field="${field}" data-kind="${kind}"${tip} onclick="editTravelCell(this)"><div class="tc">${view}</div></td>`;
        }).join('');
        const classes = ['travel-row', first && n ? 'travel-new-day' : '', i.status === 'Cancelled' ? 'travel-cancelled' : '',
            isDone(i) ? 'travel-done' : ''].join(' ');
        return `<tr class="${classes}" data-row="${escapeHtml(i.id)}"><td class="travel-drag">${handle(i)}</td><td class="travel-check">${check(i)}</td>${cells}<td class="travel-del">${del(i)}</td></tr>`;
    }).join('');
    const cols = `<col style="width: 2rem"><col style="width: 1.8rem">${TRAVEL_COLUMNS.map(c => c[3] ? `<col style="width: ${c[3]}rem">` : '<col>').join('')}<col style="width: 2.2rem">`;
    const head = TRAVEL_COLUMNS.map(([field, label]) => `<th class="${field === 'cost' ? 'travel-cost' : ''}">${label}</th>`).join('');
    const costAt = TRAVEL_COLUMNS.findIndex(c => c[0] === 'cost');
    const total = travelTotal(t);
    const totalRow = total.sum ? `<tr class="travel-total-row"><td colspan="${costAt + 1}"></td><td>Total</td>
        <td class="travel-cost">${total.sum.split(' · ').map(escapeHtml).join('<br>')}</td>
        <td colspan="${TRAVEL_COLUMNS.length - costAt}" class="travel-total-detail">${escapeHtml(total.detail)}</td></tr>` : '';
    const table = `<div class="travel-table-wrap"><table class="travel-table"><colgroup>${cols}</colgroup>
        <thead><tr><th></th><th></th>${head}<th></th></tr></thead>
        <tbody>${rows}${totalRow}</tbody></table></div>`;

    const cards = items.map((i, n) => {
        const head = n === 0 || items[n - 1].date !== i.date
            ? `<div class="travel-day">${escapeHtml(travelDay(i.date))}</div>` : '';
        if (travelOpenCard === i.id) return head + renderTravelCardForm(i, handle, del);
        // Every card is the same four lines, each cut short with "…": the
        // chips; what it is; when, where and the booking; cost, location, notes.
        const line = parts => parts.filter(Boolean).join(' · ') || '&nbsp;';
        const when = line([i.time && escapeHtml(i.time), escapeHtml([i.city, i.country].filter(Boolean).join(', ')),
            i.reservation && travelCellLink(i.reservation)]);
        const what = line([i.cost !== null && escapeHtml(travelMoney(i.cost, i.currency)),
            i.map && travelCellLink(i.map, true), i.notes && travelCellLink(i.notes)]);
        return `${head}<div class="todo-item travel-item-card ty-${travelSlug(i.type)} ${isDone(i) ? 'travel-done' : ''}" data-row="${escapeHtml(i.id)}" onclick="openTravelCard(${jsArg(i.id)})">
            <div class="travel-drag">${handle(i)}</div>
            <div class="travel-check">${check(i)}</div>
            <div class="todo-content">
                <div class="travel-card-chips">
                    <span class="ev ev-type ty-${travelSlug(i.type)}">${escapeHtml(i.type)}</span>
                    ${i.step ? `<span class="ev ev-step st ${travelStepClass(i)}">${escapeHtml(i.step)}</span>` : '<span class="ev-step"></span>'}
                    <span class="ev ev-status st st-${travelSlug(i.status)}">${escapeHtml(i.status)}</span></div>
                <div class="travel-card-line travel-card-title">${escapeHtml(AcquacottaUtils.splitTravelLink(i.description)[0]) || '<span class="sub">Tap to fill in</span>'}</div>
                <div class="travel-card-line sub">${when}</div>
                <div class="travel-card-line sub">${what}</div>
            </div>
            <div class="travel-del">${del(i)}</div>
        </div>`;
    }).join('');
    const cardsTotal = total.sum ? `<div class="travel-cards-total">Total ${escapeHtml(total.sum)}
        ${total.detail ? `<div class="sub">${escapeHtml(total.detail)}</div>` : ''}</div>` : '';
    return toggle + table + `<div class="travel-cards">${cards}${cardsTotal}</div>`;
}

// A phone card opened in place: the chips as pickers, every other field an
// input that saves when it changes.
function renderTravelCardForm(i, handle, del) {
    const field = (f, label, type = 'text', wide = false) => {
        const value = i[f] ?? '';
        const control = type === 'textarea'
            ? `<textarea rows="2" data-item="${escapeHtml(i.id)}" data-field="${f}" onchange="commitTravelInput(this)">${escapeHtml(value)}</textarea>`
            : `<input type="${type}" ${type === 'number' ? 'step="0.01" inputmode="decimal"' : ''} value="${escapeHtml(value)}" data-item="${escapeHtml(i.id)}" data-field="${f}" onchange="commitTravelInput(this)">`;
        return `<label class="travel-card-field ${wide ? 'wide' : ''}"><span>${label}</span>${control}</label>`;
    };
    const currencies = [...new Set([i.currency, 'USD', 'EUR', 'GBP', 'CHF', 'CAD', 'JPY'])];
    return `<div class="todo-item travel-item-card travel-card-open ty-${travelSlug(i.type)}" data-row="${escapeHtml(i.id)}">
        <div class="travel-drag">${handle(i)}</div>
        <div class="todo-content">
            <div class="travel-card-top">${travelTypeSelect(i)} ${travelStepSelect(i) || '<span class="ev-pick"></span>'} ${travelStatusSelect(i)}</div>
            <div class="travel-card-grid">
                ${field('description', 'Description', 'text', true)}
                ${field('date', 'Date', 'date')}${field('time', 'Time', 'time')}
                ${field('city', 'City')}${field('country', 'Country')}
                ${field('reservation', 'Reservation', 'text', true)}
                ${field('cost', 'Cost', 'number')}
                <label class="travel-card-field"><span>Currency</span><select data-item="${escapeHtml(i.id)}" data-field="currency" onchange="commitTravelInput(this)">
                    ${currencies.map(c => `<option ${c === i.currency ? 'selected' : ''}>${escapeHtml(c)}</option>`).join('')}</select></label>
                ${field('map', 'Location', 'text', true)}
                ${field('notes', 'Notes', 'textarea', true)}
            </div>
            <div class="travel-card-done"><button class="secondary" onclick="closeTravelCard()">Done</button></div>
        </div>
        <div class="travel-del">${del(i)}</div>
    </div>`;
}

function openTravelCard(itemId) {
    travelOpenCard = itemId;
    renderTripDetail();
}

function closeTravelCard() {
    travelOpenCard = null;
    renderTripDetail();
}

// An editor laid exactly over `host` (a table cell, a trip fact's value),
// so nothing around it moves. kind: plain (one line), line or text (one
// line, or wrapping with Shift+Enter for a new line, each over its link),
// cost (free text), when (date over time) or place (city over country). save(value, step) runs once: Enter or leaving saves,
// Escape passes the old value back unchanged, Tab saves with step 1 and
// Shift+Tab with -1 so the caller can open the next field.
function openTravelEditor(host, kind, value, save, extra = {}) {
    const box = document.createElement('div');
    box.className = 'travel-editor';
    const multi = kind === 'text';
    const input = document.createElement(multi ? 'textarea' : 'input');
    input.value = value ?? '';
    input.placeholder = { place: 'City', when: 'MM/DD', cost: '€580' }[kind] || '';
    box.appendChild(input);
    // A pair: a city over its country, a date over its time, text over its link.
    let second = null;
    if (['when', 'place', 'text', 'line', 'dates'].includes(kind)) {
        second = document.createElement('input');
        if (kind !== 'dates') second.className = 'sub';
        second.value = extra.second || '';
        second.placeholder = { when: 'Time', place: 'Country', dates: 'Returns' }[kind] || 'Link (https://…)';
        box.appendChild(second);
    }
    if (kind === 'dates') { box.classList.add('side'); input.placeholder = 'Departs'; }
    if (multi) {
        const hint = document.createElement('div');
        hint.className = 'travel-editor-hint';
        hint.textContent = 'Shift+Enter for a new line';
        box.appendChild(hint);
    }
    let done = false;
    const finish = (keep, step = 0) => {
        if (done) return;
        done = true;
        document.removeEventListener('pointerdown', outside, true);
        const v = second ? [input.value, second.value] : input.value;
        save(keep ? v : null, step, keep);
    };
    const outside = e => { if (!box.contains(e.target)) finish(true); };
    box.addEventListener('keydown', e => {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); }
        else if (e.key === 'Enter' && !(multi && e.shiftKey)) { e.preventDefault(); finish(true); }
        else if (e.key === 'Tab' && !(second && (e.target === input) !== e.shiftKey)) { e.preventDefault(); finish(true, e.shiftKey ? -1 : 1); }
    });
    box.addEventListener('click', e => e.stopPropagation());
    host.appendChild(box);
    input.focus();
    input.select();
    setTimeout(() => document.addEventListener('pointerdown', outside, true));
}

// A table cell's editor, floating over it.
async function editTravelCell(td) {
    if (td.querySelector('.travel-editor')) return;
    const t = await Storage.getTrip(travelCurrentTripId);
    const item = t?.items.find(i => i.id === td.dataset.item);
    if (!item) return;
    const field = td.dataset.field;
    // What the box starts with: the cell as shown, so cost reads "€580.00"
    // and the date "01/25" (travelTypedFields reads it back).
    const shown = field === 'cost' ? travelMoney(item.cost, item.currency)
        : field === 'date' && item.date ? `${item.date.slice(5, 7)}/${item.date.slice(8, 10)}` : item[field];
    const linked = ['text', 'line'].includes(td.dataset.kind) ? AcquacottaUtils.splitTravelLink(item[field]) : null;
    const second = linked ? linked[1] : ({ date: item.time, city: item.country }[field] ?? '');
    openTravelEditor(td, td.dataset.kind, linked ? linked[0] : shown, async (value, step, keep) => {
        if (keep) await saveTravelFields(item.id, travelTypedFields(item, field, value, t), { render: false });
        await renderTripDetail();
        if (step) openNextTravelCell(item.id, field, step);
    }, { second });
}

// The fields a typed cell sets. Free text that can't be read as a cost,
// date or time leaves that field as it was.
function travelTypedFields(item, field, value, trip) {
    const [a, b] = Array.isArray(value) ? value : [value, ''];
    if (field === 'cost') return AcquacottaUtils.parseTravelCost(a, item.currency) || {};
    if (field === 'city') return { city: a.trim(), country: b.trim() };
    if (field === 'date') {
        const fields = {};
        const date = AcquacottaUtils.parseTravelDate(a, item.date || trip.start_date);
        const time = AcquacottaUtils.parseTravelTime(b);
        if (date !== undefined) fields.date = date;
        if (time !== undefined) fields.time = time;
        return fields;
    }
    return { [field]: AcquacottaUtils.joinTravelLink(a, b) };
}

function openNextTravelCell(itemId, field, step) {
    const cells = [...document.querySelectorAll(`#travel-itinerary tr[data-row="${itemId}"] td.travel-cell`)];
    const next = cells[cells.findIndex(c => c.dataset.field === field) + step];
    if (next) editTravelCell(next);
}

// Save one input's value from an open phone card.
async function commitTravelInput(input) {
    const field = input.dataset.field;
    let value = input.value.trim();
    if (field === 'cost') value = value === '' ? null : Number(value);
    if (field === 'date') value = value || null;
    await saveTravelFields(input.dataset.item, { [field]: value });
}

function saveTravelField(itemId, field, value, opts) {
    return saveTravelFields(itemId, { [field]: value }, opts);
}

// Change fields of one row and save the trip: one history entry per edit.
// A new date moves the row to the end of that day.
async function saveTravelFields(itemId, fields, { render = true } = {}) {
    const t = await Storage.getTrip(travelCurrentTripId);
    if (!t) return;
    const items = [...t.items];
    const n = items.findIndex(i => i.id === itemId);
    if (n < 0) return;
    const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
    if (Object.entries(fields).every(([f, v]) => same(items[n][f], v))) return;
    const row = AcquacottaUtils.normalizeTravelItem({ ...items[n], ...fields });
    if (row.date !== items[n].date) {
        items.splice(n, 1);
        AcquacottaUtils.insertInDateOrder(items, row);
    } else {
        items[n] = row;
    }
    await Storage.saveTrip({ ...t, items });
    if (render) renderTripDetail();
}

// Put a row just before or after another; it takes that row's date.
async function placeTravelRow(itemId, targetId, after) {
    const t = await Storage.getTrip(travelCurrentTripId);
    if (!t || itemId === targetId) return;
    const items = [...t.items];
    const from = items.findIndex(i => i.id === itemId);
    if (from < 0) return;
    const [row] = items.splice(from, 1);
    const to = items.findIndex(i => i.id === targetId);
    if (to < 0) return;
    items.splice(to + (after ? 1 : 0), 0, { ...row, date: items[to].date });
    if (items.map(i => i.id).join() === t.items.map(i => i.id).join() && items.every((i, k) => i.date === t.items[k].date)) return;
    await Storage.saveTrip({ ...t, items });
    await renderTripDetail();
}

// Drag by the handle, mouse or finger alike: the row under the pointer
// shows where it will land (a line above or below it).
function startTravelDrag(e, itemId) {
    if (e.button > 0) return;
    e.preventDefault();
    e.stopPropagation();
    const source = e.target.closest('[data-row]');
    const scope = source.closest('tbody, .travel-cards');
    let target = null, after = false;
    const clear = () => scope.querySelectorAll('.travel-drop-before, .travel-drop-after')
        .forEach(el => el.classList.remove('travel-drop-before', 'travel-drop-after'));
    source.classList.add('travel-dragging');
    document.body.classList.add('travel-drag-active');
    const move = ev => {
        const over = document.elementFromPoint(ev.clientX, ev.clientY)?.closest('[data-row]');
        clear();
        target = null;
        if (over && over !== source && scope.contains(over)) {
            const r = over.getBoundingClientRect();
            after = ev.clientY > r.top + r.height / 2;
            over.classList.add(after ? 'travel-drop-after' : 'travel-drop-before');
            target = over.dataset.row;
        }
        if (ev.clientY < 50) window.scrollBy(0, -12);
        else if (ev.clientY > window.innerHeight - 50) window.scrollBy(0, 12);
    };
    const up = () => {
        document.removeEventListener('pointermove', move);
        document.removeEventListener('pointerup', up);
        document.removeEventListener('pointercancel', up);
        document.body.classList.remove('travel-drag-active');
        source.classList.remove('travel-dragging');
        clear();
        if (target) placeTravelRow(itemId, target, after);
    };
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up);
    document.addEventListener('pointercancel', up);
}

// The handle with the keyboard: arrow keys move the row one place.
async function travelDragKey(e, itemId) {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    const t = await Storage.getTrip(travelCurrentTripId);
    const n = t.items.findIndex(i => i.id === itemId);
    const other = t.items[n + (e.key === 'ArrowUp' ? -1 : 1)];
    if (!other) return;
    await placeTravelRow(itemId, other.id, e.key === 'ArrowDown');
    document.querySelector(`#travel-itinerary tr[data-row="${itemId}"] .travel-drag button`)?.focus();
}

// A blank row, saved at once and opened for typing: on `date` (a day's +)
// or after the last row's date.
async function addTravelRow(date) {
    const t = await Storage.getTrip(travelCurrentTripId);
    if (!t) return;
    const last = t.items[t.items.length - 1] || {};
    const row = AcquacottaUtils.normalizeTravelItem({
        id: Storage.newId(), date: date || last.date || t.start_date || null, type: 'Activity', status: 'Idea',
        // A new row is usually where the last one left off.
        country: last.country || '', city: last.city || '', currency: last.currency || 'USD'
    });
    const items = [...t.items];
    AcquacottaUtils.insertInDateOrder(items, row);
    await Storage.saveTrip({ ...t, items });
    travelOpenCard = row.id;
    await renderTripDetail();
    const wide = !document.querySelector('.travel-table-wrap')?.offsetParent ? null
        : document.querySelector(`#travel-itinerary tr[data-row="${row.id}"] td[data-field="description"]`);
    if (wide) {
        wide.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        editTravelCell(wide);
    } else {
        document.querySelector(`.travel-card-open [data-field="description"]`)?.focus();
    }
}
