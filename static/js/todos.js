// To-dos: lists, sorting, drag to reorder and CSV.

let todoSelectedListId = 'all';
let todoCompletedVisible = false;
let todoSortOrder = 'manual';
// Per-list sort preferences ({ listId|'all': sortMode }), persisted in the
// settings store and synced to the active backend. todoSortOrder mirrors the
// entry for the currently selected list.
let todoSortOrders = {};

function escTodo(s) { return escapeHtml(s); }

PLUGIN_TABS.todos = {
    edits: 'todo',
    // The type dropdowns ask the network, so they refresh in sync() instead.
    paint: () => loadTodos({ refreshTypes: false }),
    sync: async () => {
        // Signed out it answers false at once, which opens the edits up.
        await Storage.loadTodosFromCloud();
        await loadTodos();
        if (!authStatus.logged_in) return;
        await Storage.seedTodoSignature();
        startTodoAutoRefresh();
    },
};

async function loadTodos({ refreshTypes = true } = {}) {
    const lists = await Storage.getTodoLists();
    const todos = await Storage.getTodos();

    // Ensure at least one list exists, once the cloud copy is known to have none
    if (lists.length === 0 && Storage.canSeedTodos()) {
        await Storage.createTodoList({ name: 'General' });
        return loadTodos({ refreshTypes });
    }

    // A remembered list may have been deleted since, here or elsewhere
    if (todoSelectedListId !== 'all' && !lists.some(l => l.id === todoSelectedListId)) {
        todoSelectedListId = 'all';
        todoSortOrder = todoSortOrders.all || 'manual';
    }

    // Render list bar
    const bar = document.getElementById('todo-lists-bar');
    bar.innerHTML = `<button class="${todoSelectedListId === 'all' ? 'active' : ''}" onclick="selectTodoList('all')">All</button>` +
        lists.map(l => `<button class="${todoSelectedListId === l.id ? 'active' : ''}" onclick="selectTodoList(${jsArg(l.id)})">${escTodo(l.name)}</button>`).join('');

    // Keep the sort dropdown in sync with this list's saved preference
    const sortSelect = document.getElementById('todo-sort');
    if (sortSelect) sortSelect.value = todoSortOrder;

    // Filter by selected list
    const filtered = todoSelectedListId === 'all' ? todos : todos.filter(t => t.list_id === todoSelectedListId);
    const pending = filtered.filter(t => t.status === 'pending');
    const completed = filtered.filter(t => t.status === 'completed');

    if (todoSortOrder === 'priority') {
        const rank = { high: 0, medium: 1, low: 2, none: 3 };
        pending.sort((a, b) => (rank[a.priority] ?? 3) - (rank[b.priority] ?? 3));
    } else if (todoSortOrder === 'due_date') {
        pending.sort((a, b) => {
            if (!a.due_date && !b.due_date) return 0;
            if (!a.due_date) return 1;
            if (!b.due_date) return -1;
            return a.due_date.localeCompare(b.due_date);
        });
    } else if (todoSortOrder === 'created') {
        pending.sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
    }

    // Build time map once (single IndexedDB read of all pomodoros)
    const pomodoroMap = await buildPomodoroTimeMap();

    // Render pending todos
    const container = document.getElementById('todo-list-container');
    if (pending.length === 0 && completed.length === 0) {
        container.innerHTML = '<div class="empty">No to-dos yet. Tap + Add to create one.</div>';
    } else {
        container.innerHTML = pending.map(t => renderTodoItem(t, lists, pomodoroMap)).join('');
    }

    // Attach drag-to-reorder listeners in manual sort mode
    if (todoSortOrder === 'manual') {
        container.querySelectorAll('.todo-item[draggable]').forEach(item => {
            item.addEventListener('dragstart', handleTodoDragStart);
            item.addEventListener('dragend', handleTodoDragEnd);
            item.addEventListener('dragover', handleTodoDragOver);
            item.addEventListener('dragleave', handleTodoDragLeave);
            item.addEventListener('drop', handleTodoDrop);
        });
    }

    // Completed section
    const toggle = document.getElementById('todo-completed-toggle');
    const compContainer = document.getElementById('todo-completed-container');
    if (completed.length > 0) {
        toggle.style.display = 'flex';
        document.getElementById('todo-completed-count').textContent = completed.length;
        document.getElementById('todo-completed-arrow').innerHTML = todoCompletedVisible ? '&#9660;' : '&#9654;';
        if (todoCompletedVisible) {
            compContainer.style.display = 'block';
            compContainer.innerHTML = completed.map(t => renderTodoItem(t, lists, pomodoroMap)).join('');
        } else {
            compContainer.style.display = 'none';
        }
    } else {
        toggle.style.display = 'none';
        compContainer.style.display = 'none';
    }

    // Populate edit modal list dropdown, keeping the list an open dialog chose
    const editListSelect = document.getElementById('todo-edit-list');
    const chosenList = editListSelect.value;
    editListSelect.innerHTML = lists.map(l => `<option value="${escTodo(l.id)}">${escTodo(l.name)}</option>`).join('');
    if (lists.some(l => l.id === chosenList)) editListSelect.value = chosenList;

    // The type dropdowns list to-dos too; this asks /api/plugins
    if (refreshTypes) await populateTypeDropdowns();
}

async function buildPomodoroTimeMap() {
    return Storage.buildTodoTimeMap();
}

function renderTodoItem(todo, lists, pomodoroMap) {
    const isCompleted = todo.status === 'completed';
    const listName = lists.find(l => l.id === todo.list_id)?.name || '';
    const today = new Date().toISOString().slice(0, 10);
    const isOverdue = todo.due_date && todo.due_date < today && !isCompleted;
    const timeMinutes = pomodoroMap[todo.id] || 0;

    let metaParts = [];
    if (todo.priority && todo.priority !== 'none') {
        metaParts.push(`<span class="todo-priority ${escTodo(todo.priority)}">${escTodo(todo.priority)}</span>`);
    }
    if (todo.due_date) {
        metaParts.push(`<span class="todo-due ${isOverdue ? 'overdue' : ''}">${isOverdue ? 'Overdue: ' : 'Due: '}${escTodo(todo.due_date)}</span>`);
    }
    if (timeMinutes > 0) {
        const hrs = Math.floor(timeMinutes / 60);
        const mins = timeMinutes % 60;
        metaParts.push(`<span class="todo-time">${hrs > 0 ? hrs + 'h ' : ''}${mins}m tracked</span>`);
    }
    if (listName && todoSelectedListId === 'all') {
        metaParts.push(`<span>${escTodo(listName)}</span>`);
    }

    const draggable = !isCompleted && todoSortOrder === 'manual';
    return `<div class="todo-item ${isCompleted ? 'completed' : ''}" ${draggable ? `draggable="true" data-todo-id="${escapeHtml(todo.id)}"` : ''} onclick="editTodo(${jsArg(todo.id)})">
        ${draggable ? '<span class="drag-handle" style="cursor: grab; margin-right: 0.25rem;" onclick="event.stopPropagation()">☰</span>' : ''}
        <button class="todo-checkbox ${isCompleted ? 'checked' : ''}" onclick="event.stopPropagation(); toggleTodo(${jsArg(todo.id)})" aria-label="${isCompleted ? 'Mark incomplete' : 'Mark complete'}"></button>
        <div class="todo-content">
            <div class="todo-title">${escTodo(todo.title)}</div>
            ${todo.notes ? `<div class="todo-notes-preview">${escTodo(todo.notes)}</div>` : ''}
            ${metaParts.length ? `<div class="todo-meta">${metaParts.join('')}</div>` : ''}
        </div>
        <div class="todo-actions">
            <button onclick="event.stopPropagation(); deleteTodoConfirm(${jsArg(todo.id)})" title="Delete">&times;</button>
        </div>
    </div>`;
}

function selectTodoList(listId) {
    todoSelectedListId = listId;
    todoSortOrder = todoSortOrders[listId] || 'manual';
    syncRoute('todos');
    loadTodos();
}

// #todos/list/<listId>, #todos/item/<todoId> (opens in its own list)
ROUTES.todos = {
    current: () => todoSelectedListId === 'all' ? [] : ['list', todoSelectedListId],
    tabs: ['', 'list'],
    restore: (kind, listId) => { todoSelectedListId = listId || 'all'; },
    list: async (listId) => {
        const lists = await Storage.getTodoLists();
        if (listId !== 'all' && !lists.some(l => l.id === listId)) return false;
        selectTodoList(listId);
    },
    item: async (id) => {
        const todo = (await Storage.getTodos()).find(t => t.id === id);
        if (!todo) return false;
        selectTodoList(todo.list_id || 'all');
        await editTodo(id);
    },
};

async function openTodoForCreate() {
    document.getElementById('todo-modal-title').textContent = 'Add To-do';
    document.getElementById('todo-copy-link').hidden = true;
    document.getElementById('todo-edit-id').value = '';
    document.getElementById('todo-edit-title').value = '';
    document.getElementById('todo-edit-notes').value = '';
    document.getElementById('todo-edit-priority').value = 'none';
    document.getElementById('todo-edit-due').value = '';
    const lists = await Storage.getTodoLists();
    const editListSelect = document.getElementById('todo-edit-list');
    editListSelect.innerHTML = lists.map(l => `<option value="${escTodo(l.id)}">${escTodo(l.name)}</option>`).join('');
    if (todoSelectedListId !== 'all') {
        editListSelect.value = todoSelectedListId;
    }
    document.getElementById('todo-edit-modal').classList.add('active');
}

function setTodoSort(value) {
    todoSortOrder = value;
    todoSortOrders[todoSelectedListId] = value;
    // Persists to IndexedDB and syncs to the active backend (JSON/Sheets).
    Storage.saveSetting('todo_sort_orders', todoSortOrders);
    loadTodos();
}

let _todoRefreshTimer = null;
// Poll for out-of-band to-do changes (e.g. made via the MCP server) and
// reconcile IndexedDB, re-rendering only when the todos view is visible.
async function refreshTodosIfChanged() {
    if (document.hidden) return;
    if (!authStatus || !authStatus.logged_in) return;
    const changed = await Storage.refreshTodosFromCloudIfChanged();
    if (changed && document.getElementById('todos-view').classList.contains('active')) {
        await loadTodos();
    }
}
// A push that took in changes made elsewhere while this device's waited.
window.addEventListener('acquacotta-todos-merged', () => { if (activeView() === 'todos') loadTodos(); });

function startTodoAutoRefresh() {
    if (_todoRefreshTimer) return;
    _todoRefreshTimer = setInterval(refreshTodosIfChanged, 30000);
}

// Drag to reorder, in the manual sort only
let draggedTodoId = null;

function handleTodoDragStart(e) {
    const item = e.target.closest('.todo-item');
    if (!item) return;
    draggedTodoId = item.dataset.todoId;
    item.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
}

function handleTodoDragEnd(e) {
    const item = e.target.closest('.todo-item');
    if (item) item.classList.remove('dragging');
    document.querySelectorAll('#todo-list-container .todo-item').forEach(el => el.classList.remove('drag-over'));
}

function handleTodoDragOver(e) {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const item = e.target.closest('.todo-item');
    if (item && item.dataset.todoId !== draggedTodoId) {
        item.classList.add('drag-over');
    }
}

function handleTodoDragLeave(e) {
    e.target.closest('.todo-item')?.classList.remove('drag-over');
}

async function handleTodoDrop(e) {
    e.preventDefault();
    const targetItem = e.target.closest('.todo-item');
    if (!targetItem || targetItem.dataset.todoId === draggedTodoId) return;

    const container = document.getElementById('todo-list-container');
    const items = Array.from(container.querySelectorAll('.todo-item[data-todo-id]'));
    const fromIdx = items.findIndex(el => el.dataset.todoId === draggedTodoId);
    const toIdx = items.findIndex(el => el.dataset.todoId === targetItem.dataset.todoId);
    if (fromIdx === -1 || toIdx === -1) return;

    const ids = items.map(el => el.dataset.todoId);
    const [movedId] = ids.splice(fromIdx, 1);
    ids.splice(toIdx, 0, movedId);

    for (let i = 0; i < ids.length; i++) {
        await Storage.updateTodo(ids[i], { sort_order: i });
    }
    loadTodos();
}

async function toggleTodo(id) {
    const todos = await Storage.getTodos();
    const todo = todos.find(t => t.id === id);
    if (!todo) return;
    if (todo.status === 'pending') {
        await Storage.completeTodo(id);
    } else {
        await Storage.uncompleteTodo(id);
    }
    loadTodos();
}

async function editTodo(id) {
    const todos = await Storage.getTodos();
    const todo = todos.find(t => t.id === id);
    if (!todo) return;
    document.getElementById('todo-modal-title').textContent = 'Edit To-do';
    document.getElementById('todo-edit-id').value = id;
    document.getElementById('todo-edit-title').value = todo.title;
    document.getElementById('todo-edit-notes').value = todo.notes || '';
    document.getElementById('todo-edit-priority').value = todo.priority || 'none';
    document.getElementById('todo-edit-due').value = todo.due_date || '';
    document.getElementById('todo-edit-list').value = todo.list_id || '';
    document.getElementById('todo-copy-link').hidden = false;
    document.getElementById('todo-edit-modal').classList.add('active');
    setRoute('todos', 'item', id);
}

function closeTodoEditModal() {
    document.getElementById('todo-edit-modal').classList.remove('active');
    syncRoute('todos');
}

async function saveTodoEdit() {
    const id = document.getElementById('todo-edit-id').value;
    const data = {
        title: document.getElementById('todo-edit-title').value.trim(),
        notes: document.getElementById('todo-edit-notes').value.trim(),
        priority: document.getElementById('todo-edit-priority').value,
        due_date: document.getElementById('todo-edit-due').value || null,
        list_id: document.getElementById('todo-edit-list').value || null
    };
    if (!data.title) return;
    if (id) {
        await Storage.updateTodo(id, data);
    } else {
        await Storage.createTodo(data);
    }
    closeTodoEditModal();
    loadTodos();
}

async function deleteTodoConfirm(id) {
    if (confirm('Delete this to-do?')) {
        await Storage.deleteTodo(id);
        loadTodos();
    }
}

function toggleCompletedTodos() {
    todoCompletedVisible = !todoCompletedVisible;
    loadTodos();
}

// List manager

async function showListManager() {
    const lists = await Storage.getTodoLists();
    const container = document.getElementById('list-manager-items');
    container.innerHTML = lists.map(l => `
        <div class="type-item" style="margin-bottom: 0.5rem;">
            <span>${escTodo(l.name)}</span>
            <div>
                <button onclick="renameList(${jsArg(l.id)}, ${jsArg(l.name)})" title="Rename">&#9998;</button>
                <button onclick="deleteList(${jsArg(l.id)})" title="Delete">&times;</button>
            </div>
        </div>
    `).join('');
    document.getElementById('list-manager-modal').classList.add('active');
}

function closeListManager() {
    document.getElementById('list-manager-modal').classList.remove('active');
    loadTodos();
}

async function addTodoList() {
    const input = document.getElementById('list-add-name');
    const name = input.value.trim();
    if (!name) return;
    await Storage.createTodoList({ name });
    input.value = '';
    showListManager();
}

async function renameList(id, currentName) {
    const newName = prompt('Rename list:', currentName);
    if (newName && newName.trim()) {
        await Storage.updateTodoList(id, { name: newName.trim() });
        showListManager();
    }
}

async function deleteList(id) {
    const todos = await Storage.getTodos();
    const count = todos.filter(t => t.list_id === id).length;
    const msg = count > 0
        ? `This list has ${count} to-do(s). They will become uncategorized. Delete?`
        : 'Delete this list?';
    if (confirm(msg)) {
        await Storage.deleteTodoList(id);
        if (todoSelectedListId === id) todoSelectedListId = 'all';
        showListManager();
    }
}

// CSV import and export

async function exportTodoCSV() {
    const todos = await Storage.getTodos();
    const lists = await Storage.getTodoLists();
    const listMap = {};
    lists.forEach(l => { listMap[l.id] = l.name; });

    const lines = ['title,list,priority,due_date,status,notes,created_at,completed_at'];
    todos.forEach(t => {
        const title = (t.title || '').replace(/"/g, '""');
        const notes = (t.notes || '').replace(/"/g, '""');
        const list = (listMap[t.list_id] || '').replace(/"/g, '""');
        lines.push(`"${title}","${list}","${t.priority || 'none'}","${t.due_date || ''}","${t.status}","${notes}","${t.created_at || ''}","${t.completed_at || ''}"`);
    });

    const blob = new Blob([lines.join('\n')], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'acquacotta_todos.csv';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
}

async function importTodoCSV(input) {
    const file = input.files[0];
    if (!file) return;

    try {
        const text = await file.text();
        const lines = text.trim().split('\n');
        if (lines.length < 2) { alert('CSV file is empty'); return; }

        function parseCSVLine(line) {
            const result = [];
            let current = '';
            let inQuotes = false;
            for (let i = 0; i < line.length; i++) {
                const char = line[i];
                if (char === '"') {
                    if (inQuotes && line[i + 1] === '"') { current += '"'; i++; }
                    else { inQuotes = !inQuotes; }
                } else if (char === ',' && !inQuotes) {
                    result.push(current); current = '';
                } else { current += char; }
            }
            result.push(current);
            return result;
        }

        // Build list map — create lists that don't exist
        const existingLists = await Storage.getTodoLists();
        const listMap = {};
        existingLists.forEach(l => { listMap[l.name] = l.id; });

        let imported = 0;
        for (let i = 1; i < lines.length; i++) {
            if (!lines[i].trim()) continue;
            const fields = parseCSVLine(lines[i]);
            const [title, listName, priority, due_date, status, notes] = fields;
            if (!title) continue;

            // Create list if needed
            let listId = listMap[listName];
            if (listName && !listId) {
                const newList = await Storage.createTodoList({ name: listName });
                listId = newList.id;
                listMap[listName] = listId;
            }

            const todo = await Storage.createTodo({
                title,
                list_id: listId || null,
                priority: priority || 'none',
                due_date: due_date || null,
                notes: notes || ''
            });

            if (status === 'completed') {
                await Storage.completeTodo(todo.id);
            }
            imported++;
        }

        alert(`Imported ${imported} todos`);
        input.value = '';
        loadTodos();
        updateLocalPomodoroCount();
    } catch (e) {
        alert('Import failed: ' + e.message);
        input.value = '';
    }
}
