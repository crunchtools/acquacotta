// Pomodoro types: the dropdowns and the list in Settings.

// Type management functions
// Plugin-contributed timer type items (populated by populateTypeDropdowns)
let _timerTypeProviders = [];

async function populateTypeDropdowns() {
    const types = settings.pomodoro_types || [];
    const stringTypes = types.map(t => String(t)).filter(t => t && t.trim());

    // Query active plugins that contribute timer types
    _timerTypeProviders = [];
    try {
        const pluginRes = await Storage.pluginFetch('/api/plugins');
        const pluginData = pluginRes.ok ? await pluginRes.json() : { plugins: [] };
        const timerTypePlugins = pluginData.plugins.filter(p => p.active && p.has_timer_types);

        for (const plugin of timerTypePlugins) {
            if (plugin.id === 'todos') {
                const lists = await Storage.getTodoLists();
                const todos = (await Storage.getTodos()).filter(t => t.status === 'pending');
                _timerTypeProviders.push({ plugin, lists, todos });
            }
        }
    } catch (e) { /* offline */ }

    const selects = ['pomo-type', 'add-type', 'timer-pomo-type', 'edit-type'];
    selects.forEach(id => {
        const select = document.getElementById(id);
        if (!select) return;
        renderTypeDropdownTopLevel(select, stringTypes);
        if (!select.dataset.cascadeAttached) {
            select.addEventListener('change', () => onTypeDropdownChange(select, stringTypes));
            select.addEventListener('mousedown', () => onTypeDropdownFocus(select, stringTypes));
            select.dataset.cascadeAttached = 'true';
        }
    });
}

function renderTypeDropdownTopLevel(select, stringTypes, preserveValue) {
    const currentValue = preserveValue || select.value;
    let html = stringTypes.map(t => `<option value="${escapeHtml(t)}">${escapeHtml(t)}</option>`).join('');

    // Inject items from all timer type provider plugins
    for (const provider of _timerTypeProviders) {
        if (provider.plugin.id === 'todos' && provider.lists.length > 0) {
            html += '<option disabled>──────────</option>';
            for (const list of provider.lists) {
                const count = provider.todos.filter(t => t.list_id === list.id).length;
                if (count === 0) continue;
                html += `<option value="list:${escapeHtml(list.id)}">📋 ${escapeHtml(list.name)} (${count})</option>`;
            }
        }
    }

    select.innerHTML = html;
    if (currentValue && !currentValue.startsWith('todo:') && !currentValue.startsWith('list:')) {
        const hasOption = Array.from(select.options).some(o => o.value === currentValue);
        if (hasOption) select.value = currentValue;
    }
}

function onTypeDropdownChange(select, stringTypes) {
    const value = select.value;
    if (value && value.startsWith('list:')) {
        const listId = value.slice(5);
        const todosProvider = _timerTypeProviders.find(p => p.plugin.id === 'todos');
        if (!todosProvider) return;
        const listTodos = todosProvider.todos.filter(t => t.list_id === listId);
        const list = todosProvider.lists.find(l => l.id === listId);
        const label = list ? list.name : 'To-do';
        let html = `<option value="" disabled selected>Select from ${escapeHtml(label)}...</option>`;
        for (const t of listTodos) {
            html += `<option value="todo:${escapeHtml(t.id)}">${escapeHtml(t.title)}</option>`;
        }
        select.innerHTML = html;
        requestAnimationFrame(() => {
            try { select.showPicker(); } catch (e) { /* fallback: user clicks again */ }
        });
    }
}

function onTypeDropdownFocus(select, stringTypes) {
    if (select.value && select.value.startsWith('todo:')) {
        renderTypeDropdownTopLevel(select, stringTypes);
    }
}

function renderTypesList() {
    const types = settings.pomodoro_types || [];
    const container = document.getElementById('types-list');
    container.innerHTML = types.map((t, i) => {
        const color = escapeHtml(TYPE_COLORS[t] || '#6b7280');
        return `
        <div class="type-item" draggable="true" data-index="${i}">
            <div style="display: flex; align-items: center;">
                <span class="drag-handle">☰</span>
                <span class="type-color-swatch" onclick="document.getElementById('color-picker-${i}').click()" style="display: inline-block; width: 16px; height: 16px; border-radius: 4px; background: ${color}; margin-right: 0.5rem; cursor: pointer; border: 1px solid rgba(255,255,255,0.2); flex-shrink: 0;" title="Change color"></span>
                <input type="color" id="color-picker-${i}" value="${color}" onchange="updateTypeColor(${i}, this.value)" style="position: absolute; width: 0; height: 0; opacity: 0; pointer-events: none;">
                <span>${escapeHtml(t)}</span>
            </div>
            <button onclick="removeType(${i})" title="Remove">&#10005;</button>
        </div>
    `}).join('');

    // Add drag and drop event listeners
    const items = container.querySelectorAll('.type-item');
    items.forEach(item => {
        item.addEventListener('dragstart', handleDragStart);
        item.addEventListener('dragend', handleDragEnd);
        item.addEventListener('dragover', handleDragOver);
        item.addEventListener('dragleave', handleDragLeave);
        item.addEventListener('drop', handleDrop);
    });
}

let draggedIndex = null;

function handleDragStart(e) {
    const typeItem = e.target.closest('.type-item');
    if (!typeItem) return;
    draggedIndex = parseInt(typeItem.dataset.index);
    typeItem.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
}

function handleDragEnd(e) {
    const typeItem = e.target.closest('.type-item');
    if (typeItem) {
        typeItem.classList.remove('dragging');
    }
    document.querySelectorAll('.type-item').forEach(item => {
        item.classList.remove('drag-over');
    });
}

function handleDragOver(e) {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const item = e.target.closest('.type-item');
    if (item && parseInt(item.dataset.index) !== draggedIndex) {
        item.classList.add('drag-over');
    }
}

function handleDragLeave(e) {
    e.target.closest('.type-item')?.classList.remove('drag-over');
}

function handleDrop(e) {
    e.preventDefault();
    const targetItem = e.target.closest('.type-item');
    if (!targetItem) return;

    const targetIndex = parseInt(targetItem.dataset.index);
    if (targetIndex === draggedIndex) return;

    // Reorder the types array
    const types = settings.pomodoro_types || [];
    const [movedType] = types.splice(draggedIndex, 1);
    types.splice(targetIndex, 0, movedType);
    settings.pomodoro_types = types;

    renderTypesList();
    populateTypeDropdowns();
    autoSaveSettings();
}

function sortTypesAlphabetically() {
    if (!settings.pomodoro_types) return;
    settings.pomodoro_types.sort((a, b) => a.localeCompare(b));
    renderTypesList();
    populateTypeDropdowns();
    autoSaveSettings();
}

async function autoSaveSettings() {
    await Storage.saveSettings(settings);
}

function addNewType() {
    const input = document.getElementById('new-type-input');
    const newType = input.value.trim();
    if (!newType) return;
    if (!settings.pomodoro_types) settings.pomodoro_types = [];
    if (settings.pomodoro_types.includes(newType)) {
        alert('This type already exists');
        return;
    }
    settings.pomodoro_types.push(newType);
    input.value = '';
    renderTypesList();
    populateTypeDropdowns();
    autoSaveSettings();
}

function updateTypeColor(index, color) {
    const typeName = settings.pomodoro_types[index];
    if (!typeName) return;
    if (!settings.type_colors) settings.type_colors = {};
    settings.type_colors[typeName] = color;
    TYPE_COLORS[typeName] = color;
    renderTypesList();
    autoSaveSettings();
}

function removeType(index) {
    if (!settings.pomodoro_types || settings.pomodoro_types.length <= 1) {
        alert('You must have at least one type');
        return;
    }
    settings.pomodoro_types.splice(index, 1);
    renderTypesList();
    populateTypeDropdowns();
    autoSaveSettings();
}

// A picked type may name a plugin's item, such as a to-do
function parseTypeValue(value) {
    if (value && value.startsWith('todo:')) {
        return { type: 'To-do', linked_todo_id: value.slice(5) };
    }
    // Future: ticket:uuid, checklist:uuid, etc.
    return { type: value, linked_todo_id: null };
}
