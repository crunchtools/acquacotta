/**
 * To-dos and their lists.
 *
 * Part of the Storage layer; storage.js explains how the files fit together.
 */

(function(global) {
    'use strict';

    const parts = global.StorageParts;
    const {
        STORES, firstLoads, state, generateUUID, getAllFromStore, getFromStore, putInStore,
        bulkPut, deleteFromStore, bulkDelete, authenticatedFetch, sameAccount,
    } = parts;

    Object.assign(parts.api, {
        // Todos CRUD (per-list create/read/update/delete against IndexedDB)

        getTodos: async function() {
            const todos = await getAllFromStore(STORES.TODOS);
            return todos.sort((a, b) => {
                if (a.status !== b.status) return a.status === 'pending' ? -1 : 1;
                return (a.sort_order ?? 999999) - (b.sort_order ?? 999999);
            });
        },

        createTodo: async function(data) {
            await this._beforeWrite('todo');
            const existing = await getAllFromStore(STORES.TODOS);
            const maxOrder = existing.reduce((m, t) => Math.max(m, t.sort_order ?? 0), 0);
            const todo = {
                id: generateUUID(),
                title: data.title || '',
                notes: data.notes || '',
                status: 'pending',
                priority: data.priority || 'none',
                due_date: data.due_date || null,
                list_id: data.list_id || null,
                sort_order: maxOrder + 1,
                created_at: new Date().toISOString(),
                completed_at: null
            };
            await putInStore(STORES.TODOS, todo);
            this._debounceTodoSync();
            return todo;
        },

        updateTodo: async function(id, data) {
            await this._beforeWrite('todo');
            const existing = await getFromStore(STORES.TODOS, id);
            if (!existing) return null;
            const updated = { ...existing, ...data };
            await putInStore(STORES.TODOS, updated);
            this._debounceTodoSync();
            return updated;
        },

        completeTodo: async function(id) {
            await this._beforeWrite('todo');
            const existing = await getFromStore(STORES.TODOS, id);
            if (!existing) return null;
            existing.status = 'completed';
            existing.completed_at = new Date().toISOString();
            await putInStore(STORES.TODOS, existing);
            this._debounceTodoSync();
            return existing;
        },

        uncompleteTodo: async function(id) {
            await this._beforeWrite('todo');
            const existing = await getFromStore(STORES.TODOS, id);
            if (!existing) return null;
            existing.status = 'pending';
            existing.completed_at = null;
            await putInStore(STORES.TODOS, existing);
            this._debounceTodoSync();
            return existing;
        },

        deleteTodo: async function(id) {
            await this._beforeWrite('todo');
            await deleteFromStore(STORES.TODOS, id);
            this._debounceTodoSync();
            return { status: 'ok' };
        },

        // Todo Lists CRUD (list metadata: create/rename/delete/reorder)

        getTodoLists: async function() {
            const lists = await getAllFromStore(STORES.TODO_LISTS);
            return lists.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
        },

        createTodoList: async function(data) {
            await this._beforeWrite('todo');
            const lists = await getAllFromStore(STORES.TODO_LISTS);
            const list = {
                id: generateUUID(),
                name: data.name || 'New List',
                order: lists.length
            };
            await putInStore(STORES.TODO_LISTS, list);
            this._debounceTodoSync();
            return list;
        },

        updateTodoList: async function(id, data) {
            await this._beforeWrite('todo');
            const existing = await getFromStore(STORES.TODO_LISTS, id);
            if (!existing) return null;
            const updated = { ...existing, ...data };
            await putInStore(STORES.TODO_LISTS, updated);
            this._debounceTodoSync();
            return updated;
        },

        deleteTodoList: async function(id) {
            await this._beforeWrite('todo');
            await deleteFromStore(STORES.TODO_LISTS, id);
            // Orphan todos in this list → set list_id to null
            const todos = await getAllFromStore(STORES.TODOS);
            for (const todo of todos) {
                if (todo.list_id === id) {
                    todo.list_id = null;
                    await putInStore(STORES.TODOS, todo);
                }
            }
            this._debounceTodoSync();
            return { status: 'ok' };
        },

        // A "General" list may be created only once the cloud copy is known to
        // have none; seeded sooner, it is pushed over the user's real lists.
        canSeedTodos: function() {
            return !firstLoads.todo || firstLoads.todo.ok;
        },

        // Todos Sync (debounced push of local todo/list changes to the cloud backend)

        _todoSyncTimer: null,
        _todoSyncFailures: 0,

        _debounceTodoSync: function() {
            if (this._todoSyncTimer) clearTimeout(this._todoSyncTimer);
            if (!state.authStatus || !state.authStatus.logged_in) return;
            // Mark a local change as pending, offline too, so the auto-refresh poll
            // doesn't pull remote state and clobber an edit that hasn't synced yet;
            // the 'online' handler flushes it on reconnect.
            this._todoSyncPending = true;
            if (!state.isOnline) return;
            this._todoSyncTimer = setTimeout(() => this.syncTodosToCloud(), 2000);
        },

        syncTodosToCloud: async function() {
            this._todoSyncTimer = null;
            if (!state.authStatus || !state.authStatus.logged_in || !state.isOnline) return;
            try {
                const pushed = await this._pushDocument('todo');
                if (!pushed) return;
                const { doc, settled } = pushed;
                // Remote now matches what we just wrote — record the signature so the
                // next auto-refresh poll recognizes our own change and skips a redraw.
                this._lastTodoSignature = this._todoSignature(doc.todos, doc.lists);
                // An edit made while this push was in flight has its own timer and
                // stays pending; only a push with nothing queued behind it clears.
                if (!this._todoSyncTimer && settled) await this._setPending('todo', false);
                this._todoSyncFailures = 0;
            } catch (e) {
                // Stay pending and retry: clearing the flag here would let the next
                // poll reconcile to the remote copy and delete the unsynced edits.
                this._todoSyncFailures = (this._todoSyncFailures || 0) + 1;
                const delay = global.AcquacottaUtils.syncRetryDelay(this._todoSyncFailures);
                console.error(`Todo sync to cloud failed, retrying in ${Math.round(delay / 1000)}s:`, e);
                if (!this._todoSyncTimer) {
                    this._todoSyncTimer = setTimeout(() => this.syncTodosToCloud(), delay);
                }
            }
        },

        // Stable fingerprint of the todo document, used to detect out-of-band
        // (e.g. MCP-made) changes without re-rendering on every poll.
        _todoSignature: function(todos, lists) {
            const todoRows = todos
                .map(todo => [todo.id, todo.status, todo.title, todo.notes, todo.priority, todo.due_date, todo.list_id, todo.sort_order])
                .sort((a, b) => (a[0] < b[0] ? -1 : 1));
            const listRows = lists
                .map(listing => [listing.id, listing.name, listing.order])
                .sort((a, b) => (a[0] < b[0] ? -1 : 1));
            return JSON.stringify([todoRows, listRows]);
        },

        // Seed the signature from local state (call once after the initial load) so
        // the first poll only fires when something actually changed remotely.
        seedTodoSignature: async function() {
            const todos = await getAllFromStore(STORES.TODOS);
            const lists = await getAllFromStore(STORES.TODO_LISTS);
            this._lastTodoSignature = this._todoSignature(todos, lists);
        },

        // Pull the todo document from the cloud and reconcile IndexedDB to match it
        // exactly (adds, updates, AND deletes) when it differs from what we last saw.
        // Returns true if local state changed, so the caller can re-render.
        refreshTodosFromCloudIfChanged: async function() {
            if (!state.authStatus || !state.authStatus.logged_in || !state.isOnline) return false;
            if (this._todoSyncPending) return false;  // don't stomp an unsynced local edit
            const generation = state.cacheGeneration;
            try {
                const res = await authenticatedFetch('/api/todos/sync');
                if (!res.ok) return false;
                // An edit may have started while the request was in flight
                if (this._todoSyncPending) return false;
                const payload = await res.json();
                const remoteTodos = payload.todos || [];
                const remoteLists = payload.lists || [];
                const sig = this._todoSignature(remoteTodos, remoteLists);
                if (sig === this._lastTodoSignature) return false;
                if (await this._emptyOverLocal('todo', payload)) return false;

                const localTodos = await getAllFromStore(STORES.TODOS);
                const localLists = await getAllFromStore(STORES.TODO_LISTS);
                // Final guard: a local edit may have landed during the reads above
                if (this._todoSyncPending) return false;
                const remoteTodoIds = new Set(remoteTodos.map(t => t.id));
                const remoteListIds = new Set(remoteLists.map(l => l.id));
                sameAccount(generation);
                // Same tick as the guard, so an edit's own write lands after these
                await Promise.all([
                    bulkDelete(STORES.TODOS, localTodos.filter(t => !remoteTodoIds.has(t.id)).map(t => t.id)),
                    bulkDelete(STORES.TODO_LISTS, localLists.filter(l => !remoteListIds.has(l.id)).map(l => l.id)),
                    bulkPut({ [STORES.TODOS]: remoteTodos, [STORES.TODO_LISTS]: remoteLists }),
                    this._saveBase('todo', payload),
                ]);
                this._lastTodoSignature = sig;
                return true;
            } catch (e) {
                console.error('Todo refresh check failed:', e);
                return false;
            }
        },

        loadTodosFromCloud: async function() {
            return this._settleLoad('todo', () => this._loadTodosFromCloud());
        },

        _loadTodosFromCloud: async function() {
            if (!state.authStatus || !state.authStatus.logged_in || !state.isOnline) return false;
            // The cached list is editable before this lands: don't clobber an unsynced edit
            if (this._todoSyncPending) return false;
            const generation = state.cacheGeneration;
            try {
                const res = await authenticatedFetch('/api/todos/sync');
                if (!res.ok) return false;
                const syncPayload = await res.json();
                if (await this._emptyOverLocal('todo', syncPayload)) return false;
                if (this._todoSyncPending) return false;  // re-check after the awaits
                sameAccount(generation);
                // The todos plugin's data (todos + their lists) commits atomically.
                await bulkPut({
                    [STORES.TODOS]: syncPayload.todos || [],
                    [STORES.TODO_LISTS]: syncPayload.lists || [],
                });
                sameAccount(generation);
                await this._saveBase('todo', syncPayload);
                return true;
            } catch (e) {
                console.error('Todo load from cloud failed:', e);
                return false;
            }
        },

        getLinkedTodoTime: async function(todoId) {
            const pomodoros = await getAllFromStore(STORES.POMODOROS);
            return pomodoros
                .filter(p => p.linked_todo_id === todoId)
                .reduce((sum, p) => sum + (p.duration_minutes || 0), 0);
        },

        buildTodoTimeMap: async function() {
            const pomodoros = await getAllFromStore(STORES.POMODOROS);
            const map = {};
            for (const p of pomodoros) {
                if (p.linked_todo_id) {
                    map[p.linked_todo_id] = (map[p.linked_todo_id] || 0) + (p.duration_minutes || 0);
                }
            }
            return map;
        },
    });
})(this);
