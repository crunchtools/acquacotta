// A discussion is a conversation to have with someone. Organized by person
// (the bar that's a list bar for To-dos), it carries talking points to raise
// and, once it happens, an outcome. Mirrors the To-do vertical above.

let discussionSelectedPerson = 'all';
let discussionSortOrder = 'manual';
let discussionSortOrders = {};
let discussedVisible = false;
let _discussionPeople = [];  // distinct persons, referenced by index from the bar

const UNASSIGNED_PERSON = '\u2014';  // em dash label for discussions with no person

function escDisc(s) { return escapeHtml(s); }

// Only http(s) sources become clickable links; anything else (e.g. a
// javascript: URL) is rejected so it can't execute when rendered.
function discussionSafeUrl(u) {
    if (!u) return null;
    try {
        const parsed = new URL(u, window.location.origin);
        return (parsed.protocol === 'http:' || parsed.protocol === 'https:') ? u : null;
    } catch (e) {
        return null;
    }
}

PLUGIN_TABS.discussions = {
    edits: 'discussion',
    paint: () => loadDiscussions(),
    sync: async () => {
        await Storage.loadDiscussionsFromCloud();
        if (!authStatus.logged_in) return;
        await loadDiscussions();
        await Storage.seedDiscussionSignature();
        startDiscussionAutoRefresh();
    },
};

async function loadDiscussions() {
    const discussions = await Storage.getDiscussions();

    // People bar — only people who still have an OPEN discussion (one that needs to
    // happen). People whose discussions are all done drop off the bar.
    const openForBar = discussions.filter(d => d.status === 'open');
    const people = [...new Set(openForBar.map(d => (d.person || '').trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
    _discussionPeople = people;  // index-referenced by the bar buttons to avoid quoting names into onclick
    const hasUnassigned = openForBar.some(d => !(d.person || '').trim());
    // If the active filter points at someone with nothing open left, fall back to All.
    if (discussionSelectedPerson === '__none__') {
        if (!hasUnassigned) discussionSelectedPerson = 'all';
    } else if (discussionSelectedPerson !== 'all' && !people.includes(discussionSelectedPerson)) {
        discussionSelectedPerson = 'all';
    }
    // The edit-modal autocomplete still offers every known person, done or not.
    const allPeople = [...new Set(discussions.map(d => (d.person || '').trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
    const bar = document.getElementById('discussion-people-bar');
    let barHtml = `<button class="${discussionSelectedPerson === 'all' ? 'active' : ''}" onclick="selectDiscussionPerson('all')">All</button>`;
    barHtml += people.map((p, i) => `<button class="${discussionSelectedPerson === p ? 'active' : ''}" onclick="selectDiscussionPersonByIndex(${i})">${escDisc(p)}</button>`).join('');
    if (hasUnassigned) {
        barHtml += `<button class="${discussionSelectedPerson === '__none__' ? 'active' : ''}" onclick="selectDiscussionPerson('__none__')">${UNASSIGNED_PERSON}</button>`;
    }
    bar.innerHTML = barHtml;

    // Keep the person datalist current for the edit modal
    document.getElementById('discussion-people-list').innerHTML = allPeople.map(p => `<option value="${escDisc(p)}">`).join('');

    const sortSelect = document.getElementById('discussion-sort');
    if (sortSelect) sortSelect.value = discussionSortOrder;

    // Filter by selected person
    let filtered = discussions;
    if (discussionSelectedPerson === '__none__') {
        filtered = discussions.filter(d => !(d.person || '').trim());
    } else if (discussionSelectedPerson !== 'all') {
        filtered = discussions.filter(d => (d.person || '').trim() === discussionSelectedPerson);
    }
    const open = filtered.filter(d => d.status === 'open');
    const discussed = filtered.filter(d => d.status === 'discussed');

    if (discussionSortOrder === 'priority') {
        const rank = { high: 0, medium: 1, low: 2, none: 3 };
        open.sort((a, b) => (rank[a.priority] ?? 3) - (rank[b.priority] ?? 3));
    } else if (discussionSortOrder === 'person') {
        open.sort((a, b) => (a.person || '').localeCompare(b.person || ''));
    } else if (discussionSortOrder === 'due_date') {
        open.sort((a, b) => {
            if (!a.due_date && !b.due_date) return 0;
            if (!a.due_date) return 1;
            if (!b.due_date) return -1;
            return a.due_date.localeCompare(b.due_date);
        });
    } else if (discussionSortOrder === 'created') {
        open.sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
    }

    const container = document.getElementById('discussion-list-container');
    if (open.length === 0 && discussed.length === 0) {
        container.innerHTML = '<div class="empty">No discussions yet. Tap + Add to track a conversation to have.</div>';
    } else {
        container.innerHTML = open.map(d => renderDiscussionItem(d)).join('');
    }

    if (discussionSortOrder === 'manual') {
        container.querySelectorAll('.todo-item[draggable]').forEach(item => {
            item.addEventListener('dragstart', handleDiscussionDragStart);
            item.addEventListener('dragend', handleDiscussionDragEnd);
            item.addEventListener('dragover', handleDiscussionDragOver);
            item.addEventListener('dragleave', handleDiscussionDragLeave);
            item.addEventListener('drop', handleDiscussionDrop);
        });
    }

    const toggle = document.getElementById('discussion-discussed-toggle');
    const discContainer = document.getElementById('discussion-discussed-container');
    if (discussed.length > 0) {
        toggle.style.display = 'flex';
        document.getElementById('discussion-discussed-count').textContent = discussed.length;
        document.getElementById('discussion-discussed-arrow').innerHTML = discussedVisible ? '&#9660;' : '&#9654;';
        if (discussedVisible) {
            discContainer.style.display = 'block';
            discContainer.innerHTML = discussed.map(d => renderDiscussionItem(d)).join('');
        } else {
            discContainer.style.display = 'none';
        }
    } else {
        toggle.style.display = 'none';
        discContainer.style.display = 'none';
    }
}

function renderDiscussionItem(d) {
    const isDiscussed = d.status === 'discussed';
    const today = new Date().toISOString().slice(0, 10);
    const isOverdue = d.due_date && d.due_date < today && !isDiscussed;
    const points = Array.isArray(d.talking_points) ? d.talking_points : [];

    let metaParts = [];
    if (d.priority && d.priority !== 'none') {
        metaParts.push(`<span class="todo-priority ${escDisc(d.priority)}">${escDisc(d.priority)}</span>`);
    }
    if (d.due_date) {
        metaParts.push(`<span class="todo-due ${isOverdue ? 'overdue' : ''}">${isOverdue ? 'Overdue: ' : 'Due: '}${escDisc(d.due_date)}</span>`);
    }
    if (points.length) {
        metaParts.push(`<span>${points.length} point${points.length === 1 ? '' : 's'}</span>`);
    }
    const safeSource = discussionSafeUrl(d.source);
    if (safeSource) {
        metaParts.push(`<a href="${escDisc(safeSource)}" target="_blank" rel="noopener" onclick="event.stopPropagation()">source</a>`);
    }

    const personLabel = (d.person || '').trim();
    const titleHtml = personLabel
        ? `<span class="discussion-person">${escDisc(personLabel)}</span>${escDisc(d.topic)}`
        : escDisc(d.topic);
    const preview = isDiscussed && d.outcome
        ? `Outcome: ${escDisc(d.outcome)}`
        : (points[0] ? escDisc(points[0]) : (d.context ? escDisc(d.context) : ''));

    const draggable = !isDiscussed && discussionSortOrder === 'manual';
    return `<div class="todo-item ${isDiscussed ? 'completed' : ''}" ${draggable ? `draggable="true" data-discussion-id="${escapeHtml(d.id)}"` : ''} onclick="editDiscussion(${jsArg(d.id)})">
        ${draggable ? '<span class="drag-handle" style="cursor: grab; margin-right: 0.25rem;" onclick="event.stopPropagation()">☰</span>' : ''}
        <button class="todo-checkbox ${isDiscussed ? 'checked' : ''}" onclick="event.stopPropagation(); toggleDiscussion(${jsArg(d.id)})" aria-label="${isDiscussed ? 'Reopen' : 'Mark discussed'}"></button>
        <div class="todo-content">
            <div class="todo-title">${titleHtml}</div>
            ${preview ? `<div class="todo-notes-preview">${preview}</div>` : ''}
            ${metaParts.length ? `<div class="todo-meta">${metaParts.join('')}</div>` : ''}
        </div>
        <div class="todo-actions">
            <button onclick="event.stopPropagation(); deleteDiscussionConfirm(${jsArg(d.id)})" title="Delete">&times;</button>
        </div>
    </div>`;
}

function selectDiscussionPerson(person) {
    discussionSelectedPerson = person;
    discussionSortOrder = discussionSortOrders[person] || 'manual';
    syncRoute('discussions');
    loadDiscussions();
}

// #discussions/person/<name>, #discussions/item/<id> (opens under its person)
ROUTES.discussions = {
    current: () => discussionSelectedPerson === 'all' ? [] : ['person', discussionSelectedPerson],
    tabs: ['', 'person'],
    restore: (kind, person) => { discussionSelectedPerson = person || 'all'; },
    person: (person) => selectDiscussionPerson(person),
    item: async (id) => {
        const d = (await Storage.getDiscussions()).find(x => x.id === id);
        if (!d) return false;
        await editDiscussion(id);
    },
};

function selectDiscussionPersonByIndex(i) {
    selectDiscussionPerson(_discussionPeople[i]);
}

function setDiscussionSort(value) {
    discussionSortOrder = value;
    discussionSortOrders[discussionSelectedPerson] = value;
    Storage.saveSetting('discussion_sort_orders', discussionSortOrders);
    loadDiscussions();
}

async function openDiscussionForCreate() {
    document.getElementById('discussion-modal-title').textContent = 'Add Discussion';
    document.getElementById('discussion-copy-link').hidden = true;
    document.getElementById('discussion-edit-id').value = '';
    document.getElementById('discussion-edit-person').value =
        (discussionSelectedPerson !== 'all' && discussionSelectedPerson !== '__none__') ? discussionSelectedPerson : '';
    document.getElementById('discussion-edit-topic').value = '';
    document.getElementById('discussion-edit-context').value = '';
    document.getElementById('discussion-edit-points').value = '';
    document.getElementById('discussion-edit-priority').value = 'none';
    document.getElementById('discussion-edit-due').value = '';
    document.getElementById('discussion-edit-source').value = '';
    document.getElementById('discussion-edit-outcome').value = '';
    // Create: essentials only. Details collapsed; outcome hidden until the talk happens.
    document.getElementById('discussion-edit-more').open = false;
    document.getElementById('discussion-edit-outcome-group').style.display = 'none';
    document.getElementById('discussion-edit-modal').classList.add('active');
}

async function editDiscussion(id) {
    const discussions = await Storage.getDiscussions();
    const d = discussions.find(x => x.id === id);
    if (!d) return;
    document.getElementById('discussion-modal-title').textContent = 'Edit Discussion';
    document.getElementById('discussion-edit-id').value = id;
    document.getElementById('discussion-edit-person').value = d.person || '';
    document.getElementById('discussion-edit-topic').value = d.topic || '';
    document.getElementById('discussion-edit-context').value = d.context || '';
    document.getElementById('discussion-edit-points').value = (d.talking_points || []).join('\n');
    document.getElementById('discussion-edit-priority').value = d.priority || 'none';
    document.getElementById('discussion-edit-due').value = d.due_date || '';
    document.getElementById('discussion-edit-source').value = d.source || '';
    document.getElementById('discussion-edit-outcome').value = d.outcome || '';
    // Edit: expand details if any are set so nothing hides; show outcome for revisiting.
    const hasDetails = !!(d.context || (d.talking_points || []).length ||
        (d.priority && d.priority !== 'none') || d.due_date || d.source);
    document.getElementById('discussion-edit-more').open = hasDetails;
    document.getElementById('discussion-edit-outcome-group').style.display = '';
    document.getElementById('discussion-copy-link').hidden = false;
    document.getElementById('discussion-edit-modal').classList.add('active');
    setRoute('discussions', 'item', id);
}

function closeDiscussionEditModal() {
    document.getElementById('discussion-edit-modal').classList.remove('active');
    syncRoute('discussions');
}

function parseTalkingPoints(text) {
    return text.split('\n').map(s => s.trim()).filter(Boolean);
}

async function saveDiscussionEdit() {
    const id = document.getElementById('discussion-edit-id').value;
    const data = {
        person: document.getElementById('discussion-edit-person').value.trim(),
        topic: document.getElementById('discussion-edit-topic').value.trim(),
        context: document.getElementById('discussion-edit-context').value.trim(),
        talking_points: parseTalkingPoints(document.getElementById('discussion-edit-points').value),
        priority: document.getElementById('discussion-edit-priority').value,
        due_date: document.getElementById('discussion-edit-due').value || null,
        source: document.getElementById('discussion-edit-source').value.trim(),
        outcome: document.getElementById('discussion-edit-outcome').value.trim()
    };
    if (!data.topic) return;
    if (id) {
        await Storage.updateDiscussion(id, data);
    } else {
        await Storage.createDiscussion(data);
    }
    closeDiscussionEditModal();
    loadDiscussions();
}

async function toggleDiscussion(id) {
    const discussions = await Storage.getDiscussions();
    const d = discussions.find(x => x.id === id);
    if (!d) return;
    if (d.status === 'open') {
        // One click marks it discussed (like todos). A native prompt() here was
        // unreliable on desktop — browsers suppress it, the handler got null and
        // bailed, so the circle did nothing. The outcome is recorded by editing
        // the discussion; the edit modal shows the Outcome field.
        await Storage.markDiscussed(id, d.outcome || '');
    } else {
        await Storage.reopenDiscussion(id);
    }
    loadDiscussions();
}

async function deleteDiscussionConfirm(id) {
    if (confirm('Delete this discussion?')) {
        await Storage.deleteDiscussion(id);
        loadDiscussions();
    }
}

function toggleDiscussedSection() {
    discussedVisible = !discussedVisible;
    loadDiscussions();
}

let _discussionRefreshTimer = null;
// A push that took in changes made elsewhere while this device's waited.
window.addEventListener('acquacotta-discussions-merged', () => { if (activeView() === 'discussions') loadDiscussions(); });

async function refreshDiscussionsIfChanged() {
    if (document.hidden) return;
    if (!authStatus || !authStatus.logged_in) return;
    // Only hit the network while the user is actually viewing Discussions —
    // no background polling from other tabs. Switching to the tab triggers
    // this directly (see the nav handler), so it's still fresh on open.
    if (!document.getElementById('discussions-view').classList.contains('active')) return;
    const changed = await Storage.refreshDiscussionsFromCloudIfChanged();
    if (changed) await loadDiscussions();
}
function startDiscussionAutoRefresh() {
    if (_discussionRefreshTimer) return;
    _discussionRefreshTimer = setInterval(refreshDiscussionsIfChanged, 30000);
}

// Drag to reorder, in the manual sort only
let draggedDiscussionId = null;

function handleDiscussionDragStart(e) {
    const item = e.target.closest('.todo-item');
    if (!item) return;
    draggedDiscussionId = item.dataset.discussionId;
    item.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
}

function handleDiscussionDragEnd(e) {
    const item = e.target.closest('.todo-item');
    if (item) item.classList.remove('dragging');
    document.querySelectorAll('#discussion-list-container .todo-item').forEach(el => el.classList.remove('drag-over'));
}

function handleDiscussionDragOver(e) {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const item = e.target.closest('.todo-item');
    if (item && item.dataset.discussionId !== draggedDiscussionId) {
        item.classList.add('drag-over');
    }
}

function handleDiscussionDragLeave(e) {
    e.target.closest('.todo-item')?.classList.remove('drag-over');
}

async function handleDiscussionDrop(e) {
    e.preventDefault();
    const targetItem = e.target.closest('.todo-item');
    if (!targetItem || targetItem.dataset.discussionId === draggedDiscussionId) return;

    const container = document.getElementById('discussion-list-container');
    const items = Array.from(container.querySelectorAll('.todo-item[data-discussion-id]'));
    const fromIdx = items.findIndex(el => el.dataset.discussionId === draggedDiscussionId);
    const toIdx = items.findIndex(el => el.dataset.discussionId === targetItem.dataset.discussionId);
    if (fromIdx === -1 || toIdx === -1) return;

    const ids = items.map(el => el.dataset.discussionId);
    const [movedId] = ids.splice(fromIdx, 1);
    ids.splice(toIdx, 0, movedId);

    // One bulk IndexedDB write + a single debounced sync (not N serial writes).
    await Storage.reorderDiscussions(ids);
    loadDiscussions();
}

async function exportDiscussionCSV() {
    const discussions = await Storage.getDiscussions();
    const lines = ['person,topic,context,talking_points,priority,status,source,due_date,created_at,discussed_at,outcome'];
    discussions.forEach(d => {
        const q = s => {
            let v = (s || '').toString();
            // Neutralize spreadsheet formula injection: a cell starting with a
            // formula trigger (optionally after whitespace) gets a leading quote.
            if (/^[\s]*[=+\-@\t\r]/.test(v)) v = "'" + v;
            return v.replace(/"/g, '""');
        };
        const points = (d.talking_points || []).join(' | ');
        lines.push(`"${q(d.person)}","${q(d.topic)}","${q(d.context)}","${q(points)}","${d.priority || 'none'}","${d.status}","${q(d.source)}","${d.due_date || ''}","${d.created_at || ''}","${d.discussed_at || ''}","${q(d.outcome)}"`);
    });
    const blob = new Blob([lines.join('\n')], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'acquacotta_discussions.csv';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
}
