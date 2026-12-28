// History, and adding or editing a pomodoro.

// History — paginated
const HISTORY_PAGE_SIZE = 50;
let historyState = { lastTimestamp: null, hasMore: false, todoMap: null, lastDateGroup: null };

document.getElementById('history-load-more').addEventListener('click', () => loadHistory(false));

async function loadHistory(reset = true) {
    const list = document.getElementById('history-list');
    const loadMoreBtn = document.getElementById('history-load-more');
    const tz = getEffectiveTimezone();

    try {
        if (reset) {
            historyState = { lastTimestamp: null, hasMore: false, todoMap: null, lastDateGroup: null };
            list.innerHTML = '';
        }

        // Once per reset: the map costs two store reads
        if (!historyState.todoMap) {
            historyState.todoMap = {};
            const allTodos = await Storage.getTodos();
            const allLists = await Storage.getTodoLists();
            for (const t of allTodos) {
                const listName = allLists.find(l => l.id === t.list_id)?.name;
                historyState.todoMap[t.id] = listName ? `${listName} > ${t.title}` : t.title;
            }
        }

        const { pomodoros, hasMore } = await Storage.getPomodorosPage(HISTORY_PAGE_SIZE, historyState.lastTimestamp);
        historyState.hasMore = hasMore;

        if (reset && pomodoros.length === 0) {
            list.innerHTML = '<div class="empty">No pomodoros yet. Start your first timer!</div>';
            loadMoreBtn.style.display = 'none';
            return;
        }

        if (pomodoros.length > 0) {
            historyState.lastTimestamp = pomodoros[pomodoros.length - 1].start_time;
        }

        // Group this page by date
        const grouped = {};
        const groupOrder = [];
        pomodoros.forEach(p => {
            const date = formatDateWithDayTz(p.start_time, tz);
            if (!grouped[date]) { grouped[date] = []; groupOrder.push(date); }
            grouped[date].push(p);
        });

        // Render and append
        const fragment = document.createDocumentFragment();
        for (const date of groupOrder) {
            const items = grouped[date];
            // Within each day, sort morning to evening for display
            items.sort((a, b) => new Date(a.start_time) - new Date(b.start_time));

            // If this date matches the last group already on screen, don't add a new header
            if (date !== historyState.lastDateGroup) {
                const h3 = document.createElement('h3');
                h3.textContent = date;
                fragment.appendChild(h3);
            }
            historyState.lastDateGroup = date;

            items.forEach(p => {
                const color = escapeHtml(TYPE_COLORS[p.type] || '#6b7280');
                const time = new Date(p.start_time).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', timeZone: tz });
                const safeId = escapeHtml(p.id);
                const linkedInfo = p.linked_todo_id && historyState.todoMap[p.linked_todo_id]
                    ? ` &middot; <span style="color:var(--success);">${escapeHtml(historyState.todoMap[p.linked_todo_id])}</span>` : '';

                const div = document.createElement('div');
                div.className = 'pomodoro-item';
                div.dataset.id = safeId;
                div.innerHTML = `
                    <div>
                        <span class="pomodoro-name">${escapeHtml(p.name)}</span>
                        <span class="pomodoro-type" style="background:${color}20;color:${color}">${escapeHtml(p.type)}</span>
                        <div class="pomodoro-meta">${time} - ${escapeHtml(p.duration_minutes)} min${linkedInfo}</div>
                    </div>
                    <div class="pomodoro-actions">
                        <button class="delete-btn" title="Delete">&#10005;</button>
                    </div>
                `;
                div.addEventListener('click', () => {
                    document.querySelectorAll('.pomodoro-item.highlighted').forEach(el => el.classList.remove('highlighted'));
                    div.classList.add('highlighted');
                    showEditModal(safeId);
                });
                div.querySelector('.delete-btn').addEventListener('click', (e) => {
                    e.stopPropagation();
                    deletePomodoro(safeId);
                });
                fragment.appendChild(div);
            });
        }
        list.appendChild(fragment);

        loadMoreBtn.style.display = hasMore ? '' : 'none';
    } catch (e) {
        console.error('Error loading history:', e);
        if (reset) list.innerHTML = '<div class="empty">Error loading history. Please refresh.</div>';
    }
}

// Navigate to a specific pomodoro in History tab and highlight it
async function navigateToPomodoro(id) {
    showView('history', { load: false, route: false });

    // Load first page and search for the target pomodoro
    await loadHistory();

    let item = document.querySelector(`.pomodoro-item[data-id="${CSS.escape(id)}"]`);
    // Load up to 10 more pages (500 items) to find the target — cap prevents runaway loading
    let pagesLoaded = 0;
    while (!item && historyState.hasMore && pagesLoaded < 10) {
        await loadHistory(false);
        item = document.querySelector(`.pomodoro-item[data-id="${CSS.escape(id)}"]`);
        pagesLoaded++;
    }

    if (!item) return false;
    document.querySelectorAll('.pomodoro-item.highlighted').forEach(el => el.classList.remove('highlighted'));
    item.scrollIntoView({ behavior: 'smooth', block: 'center' });
    item.classList.add('highlighted');
    setRoute('history', 'pomodoro', id);
    return true;
}

ROUTES.history = { pomodoro: navigateToPomodoro };

async function deletePomodoro(id) {
    await Storage.deletePomodoro(id);
    loadHistory();
    loadWeeklyOverview();
    updateLocalPomodoroCount();
    if (authStatus.logged_in) updateGooglePomodoroCount();
}

let existingPomodoros = []; // Cache for conflict checking

// Get default start time based on working hours (uses configured timezone)
function getDefaultStartTime(now) {
    const tz = getEffectiveTimezone();
    const workStart = settings.working_hours_start || '08:00';
    const workEnd = settings.working_hours_end || '17:00';

    const [startHour, startMin] = workStart.split(':').map(Number);
    const [endHour, endMin] = workEnd.split(':').map(Number);

    // Get current time in configured timezone
    const currentHour = AcquacottaUtils.hourInTz(now, tz);
    const currentMin = parseInt(now.toLocaleString('en-US', { minute: 'numeric', timeZone: tz }));
    const currentTimeMinutes = currentHour * 60 + currentMin;
    const workStartMinutes = startHour * 60 + startMin;
    const workEndMinutes = endHour * 60 + endMin;

    if (currentTimeMinutes < workStartMinutes) {
        // Before working hours: use working hours start
        return workStart;
    } else if (currentTimeMinutes >= workEndMinutes) {
        // After working hours: use 12:00 noon
        return '12:00';
    } else {
        // During working hours: use current time snapped to half hour
        return formatTimeSnappedTz(now, tz);
    }
}

function showAddModal() {
    // Use the date and time in the app timezone
    const now = new Date();
    // Set date using Flatpickr API
    if (addDatePicker) {
        addDatePicker.setDate(AcquacottaUtils.getTodayString(getEffectiveTimezone()), true);
    }
    // Set time using Flatpickr API
    if (addTimePicker) {
        addTimePicker.setDate(getDefaultStartTime(now), true);
    }
    document.getElementById('add-count').value = '1';
    document.getElementById('add-error').style.display = 'none';
    updateAddPreview();
    document.getElementById('add-modal').classList.add('active');

    // Load existing pomodoros for conflict checking
    Storage.getPomodoros().then(p => existingPomodoros = p);
}

function showAddModalForDate(dateStr) {
    // Open the add modal with the specified date pre-filled
    const workStart = settings.working_hours_start || '08:00';
    const date = new Date(dateStr + 'T' + workStart + ':00');
    // Set date using Flatpickr API
    if (addDatePicker) {
        addDatePicker.setDate(date, true);
    }
    // Set time using Flatpickr API
    if (addTimePicker) {
        addTimePicker.setDate(workStart, true);
    }
    document.getElementById('add-count').value = '1';
    document.getElementById('add-duration').value = settings[`timer_preset_${selectedPreset}`] || 25;
    document.getElementById('add-error').style.display = 'none';
    updateAddPreview();
    document.getElementById('add-modal').classList.add('active');

    // Load existing pomodoros for conflict checking
    Storage.getPomodoros().then(p => existingPomodoros = p);
}

function hideAddModal() {
    document.getElementById('add-modal').classList.remove('active');
}

// Align time to nearest half-hour boundary
function alignToHalfHour(date) {
    const minutes = parseInt(date.toLocaleString('en-US', { minute: 'numeric', timeZone: appTimezone }));
    const target = minutes < 15 ? 0 : minutes < 45 ? 30 : 60;
    const aligned = new Date(date.getTime() + (target - minutes) * 60000);
    aligned.setSeconds(0, 0);
    return aligned;
}

// Find next available slot that doesn't conflict
function findNextAvailableSlot(startTime, duration, existingSlots) {
    let candidate = alignToHalfHour(startTime);
    const maxAttempts = 48; // Max 24 hours of searching

    for (let i = 0; i < maxAttempts; i++) {
        const candidateEnd = new Date(candidate.getTime() + duration * 60000);
        let hasConflict = false;

        // Check against existing pomodoros
        for (const p of existingPomodoros) {
            const pStart = new Date(p.start_time);
            const pEnd = new Date(p.end_time);
            if (candidate < pEnd && candidateEnd > pStart) {
                hasConflict = true;
                break;
            }
        }

        // Check against slots we're about to add
        for (const slot of existingSlots) {
            if (candidate < slot.end && candidateEnd > slot.start) {
                hasConflict = true;
                break;
            }
        }

        if (!hasConflict) {
            return candidate;
        }

        // Move to next half-hour
        candidate = new Date(candidate.getTime() + 30 * 60000);
    }

    return null; // No slot found
}

function updateAddPreview() {
    const date = document.getElementById('add-date').value;
    const time = document.getElementById('add-time').value;
    const duration = parseInt(document.getElementById('add-duration').value) || 25;
    const count = parseInt(document.getElementById('add-count').value) || 1;

    if (!date || !time) {
        document.getElementById('add-preview').textContent = '';
        return;
    }

    const startTime = createDateInTimezone(date, time, getEffectiveTimezone());
    const slots = [];
    let currentStart = startTime;

    for (let i = 0; i < count; i++) {
        const slot = findNextAvailableSlot(currentStart, duration, slots);
        if (!slot) {
            document.getElementById('add-preview').textContent = `Can only fit ${i} entries without conflicts`;
            return;
        }
        slots.push({
            start: slot,
            end: new Date(slot.getTime() + duration * 60000)
        });
        currentStart = new Date(slot.getTime() + duration * 60000);
    }

    if (count === 1) {
        const s = slots[0];
        document.getElementById('add-preview').textContent =
            `Will create: ${s.start.toLocaleTimeString([], {hour: '2-digit', minute:'2-digit', timeZone: appTimezone})} - ${s.end.toLocaleTimeString([], {hour: '2-digit', minute:'2-digit', timeZone: appTimezone})}`;
    } else {
        const first = slots[0];
        const last = slots[slots.length - 1];
        document.getElementById('add-preview').textContent =
            `Will create ${count} entries: ${first.start.toLocaleTimeString([], {hour: '2-digit', minute:'2-digit', timeZone: appTimezone})} - ${last.end.toLocaleTimeString([], {hour: '2-digit', minute:'2-digit', timeZone: appTimezone})}`;
    }
}

// Add event listeners for preview updates
document.addEventListener('DOMContentLoaded', () => {
    ['add-date', 'add-duration', 'add-count'].forEach(id => {
        const el = document.getElementById(id);
        if (el) {
            el.addEventListener('input', updateAddPreview);
            el.addEventListener('change', updateAddPreview);
        }
    });
    // Time picker onChange is handled by Flatpickr in initTimePickers()

    // Save edit modal on Enter key (except in textarea)
    document.getElementById('edit-modal').addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && e.target.tagName !== 'TEXTAREA') {
            e.preventDefault();
            saveEditedPomodoro();
        }
    });

    // Submit add modal on Enter key (except in textarea)
    document.getElementById('add-modal').addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && e.target.tagName !== 'TEXTAREA') {
            e.preventDefault();
            addManualPomodoro();
        }
    });
});

async function addManualPomodoro() {
    try {
        const tz = getEffectiveTimezone();
        const name = document.getElementById('add-name').value.trim();
        const type = document.getElementById('add-type').value;
        const date = document.getElementById('add-date').value;
        const time = document.getElementById('add-time').value;
        const duration = parseInt(document.getElementById('add-duration').value);
        const count = parseInt(document.getElementById('add-count').value) || 1;

        if (!date || !time) {
            document.getElementById('add-error').textContent = 'Please select a date and time.';
            document.getElementById('add-error').style.display = 'block';
            return;
        }

        // Create start time in the configured timezone, not browser timezone
        const startTime = createDateInTimezone(date, time, tz);
        const slots = [];
        let currentStart = startTime;

        // Calculate all slots first
        for (let i = 0; i < count; i++) {
            const slot = findNextAvailableSlot(currentStart, duration, slots);
            if (!slot) {
                document.getElementById('add-error').textContent = `Could only find ${i} available slots. Reduce count or change start time.`;
                document.getElementById('add-error').style.display = 'block';
                return;
            }
            slots.push({
                start: slot,
                end: new Date(slot.getTime() + duration * 60000)
            });
            currentStart = new Date(slot.getTime() + duration * 60000);
        }

        // Create all pomodoros
        const { type: resolvedType, linked_todo_id } = parseTypeValue(type);
        for (const slot of slots) {
            await Storage.createManualPomodoro({
                name,
                type: resolvedType,
                start_time: slot.start.toISOString(),
                end_time: slot.end.toISOString(),
                duration_minutes: duration,
                linked_todo_id
            });
        }

        hideAddModal();
        document.getElementById('add-name').value = '';
        document.getElementById('add-count').value = '1';
        document.getElementById('add-error').style.display = 'none';
        await loadHistory();
        loadWeeklyOverview();
        updateLocalPomodoroCount();
        if (authStatus.logged_in) updateGooglePomodoroCount();
    } catch (e) {
        console.error('Error adding manual pomodoro:', e);
        document.getElementById('add-error').textContent = 'Error adding entry: ' + e.message;
        document.getElementById('add-error').style.display = 'block';
    }
}

// Edit pomodoro functions
let allPomodoros = []; // Cache for lookup

// Snap minutes to nearest 30-minute interval
function snapTo30Minutes(minutes) {
    return Math.round(minutes / 30) * 30;
}

// Format time as HH:MM with 30-minute snapping in a specific timezone
function formatTimeSnappedTz(date, tz) {
    const minutes = parseInt(date.toLocaleString('en-US', { minute: 'numeric', timeZone: tz }));
    const snappedMinutes = snapTo30Minutes(minutes);
    let hours = AcquacottaUtils.hourInTz(date, tz);
    if (snappedMinutes >= 60) hours = (hours + 1) % 24;
    return `${String(hours).padStart(2, '0')}:${String(snappedMinutes % 60).padStart(2, '0')}`;
}

// The moment the edit modal opened on. The repeated hour when clocks fall back
// reads the same twice, so an unchanged date and time keeps this moment.
let editOpened = null;

async function showEditModal(id) {
    // Fetch all pomodoros to find the one to edit
    allPomodoros = await Storage.getPomodoros();
    const pomo = allPomodoros.find(p => p.id === id);
    if (!pomo) {
        alert('Pomodoro not found');
        return;
    }

    // Populate the edit form
    document.getElementById('edit-id').value = pomo.id;
    document.getElementById('edit-name').value = pomo.name;
    const editTypeSelect = document.getElementById('edit-type');
    // If the pomodoro's type (e.g. "To-do" from a linked to-do) isn't in the dropdown, add it
    if (!Array.from(editTypeSelect.options).some(o => o.value === pomo.type)) {
        const opt = document.createElement('option');
        opt.value = pomo.type;
        opt.textContent = pomo.type;
        editTypeSelect.prepend(opt);
    }
    editTypeSelect.value = pomo.type;
    // Stash linked ID so save preserves it when type hasn't changed
    editTypeSelect.dataset.linkedTodoId = pomo.linked_todo_id || '';
    document.getElementById('edit-notes').value = pomo.notes || '';
    document.getElementById('edit-duration').value = pomo.duration_minutes;

    // Use the entry's date and time
    // Snap first, so rounding past midnight carries the date with it
    const tz = getEffectiveTimezone();
    const startDate = new Date(pomo.start_time);
    const startMinutes = parseInt(startDate.toLocaleString('en-US', { minute: 'numeric', timeZone: tz }));
    const snappedStart = new Date(startDate.getTime() + (snapTo30Minutes(startMinutes) - startMinutes) * 60000);
    const snappedDay = snappedStart.toLocaleDateString('en-CA', { timeZone: tz });
    const snappedTime = formatTimeSnappedTz(snappedStart, tz);
    editOpened = { day: snappedDay, time: snappedTime, start: snappedStart };
    // Set date using Flatpickr API
    if (editDatePicker) {
        editDatePicker.setDate(snappedDay, true);
    }
    // Set time using Flatpickr API
    if (editTimePicker) {
        editTimePicker.setDate(snappedTime, true);
    }

    document.getElementById('edit-modal').classList.add('active');
    setRoute('history', 'pomodoro', id);
}

function hideEditModal() {
    document.getElementById('edit-modal').classList.remove('active');
    syncRoute('history');
}

async function saveEditedPomodoro() {
    const id = document.getElementById('edit-id').value;
    const name = document.getElementById('edit-name').value.trim();

    const dateStr = document.getElementById('edit-date').value;
    const time = document.getElementById('edit-time').value;
    const duration = parseInt(document.getElementById('edit-duration').value);

    // HTML date input returns YYYY-MM-DD format
    const unchanged = editOpened && editOpened.day === dateStr && editOpened.time === time;
    const startTime = unchanged ? editOpened.start : createDateInTimezone(dateStr, time, getEffectiveTimezone());
    const endTime = new Date(startTime.getTime() + duration * 60000);

    const editTypeSelect = document.getElementById('edit-type');
    const { type: resolvedType, linked_todo_id: parsedLink } = parseTypeValue(editTypeSelect.value);
    // Keep the original link unless the type now names another to-do
    const linked_todo_id = parsedLink || editTypeSelect.dataset.linkedTodoId || null;

    await Storage.updatePomodoro(id, {
        name,
        type: resolvedType,
        linked_todo_id,
        start_time: startTime.toISOString(),
        end_time: endTime.toISOString(),
        duration_minutes: duration,
        notes: document.getElementById('edit-notes').value.trim() || null
    });

    hideEditModal();
    loadHistory();
    loadWeeklyOverview();
}
