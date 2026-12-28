/**
 * Discussions.
 *
 * Part of the Storage layer; storage.js explains how the files fit together.
 */

(function(global) {
    'use strict';

    const parts = global.StorageParts;
    const {
        DISCUSSION_SYNC_DEBOUNCE_MS, STORES, state, generateUUID, getAllFromStore, getFromStore,
        putInStore, bulkPut, deleteFromStore, bulkDelete, authenticatedFetch, sameAccount,
    } = parts;

    Object.assign(parts.api, {
        // Discussions CRUD (conversations to have — a single-document store, no lists)

        getDiscussions: async function() {
            const discussions = await getAllFromStore(STORES.DISCUSSIONS);
            return discussions.sort((a, b) => {
                if (a.status !== b.status) return a.status === 'open' ? -1 : 1;
                return (a.sort_order ?? 999999) - (b.sort_order ?? 999999);
            });
        },

        createDiscussion: async function(data) {
            await this._beforeWrite('discussion');
            const existing = await getAllFromStore(STORES.DISCUSSIONS);
            const maxOrder = existing.reduce((m, d) => Math.max(m, d.sort_order ?? 0), 0);
            const discussion = {
                id: generateUUID(),
                person: data.person || '',
                topic: data.topic || '',
                context: data.context || '',
                talking_points: Array.isArray(data.talking_points) ? data.talking_points : [],
                status: 'open',
                priority: data.priority || 'none',
                outcome: data.outcome || '',
                source: data.source || '',
                due_date: data.due_date || null,
                sort_order: maxOrder + 1,
                created_at: new Date().toISOString(),
                discussed_at: null
            };
            await putInStore(STORES.DISCUSSIONS, discussion);
            this._debounceDiscussionSync();
            return discussion;
        },

        updateDiscussion: async function(id, data) {
            await this._beforeWrite('discussion');
            const existing = await getFromStore(STORES.DISCUSSIONS, id);
            if (!existing) return null;
            const updated = { ...existing, ...data };
            await putInStore(STORES.DISCUSSIONS, updated);
            this._debounceDiscussionSync();
            return updated;
        },

        markDiscussed: async function(id, outcome) {
            await this._beforeWrite('discussion');
            const existing = await getFromStore(STORES.DISCUSSIONS, id);
            if (!existing) return null;
            existing.status = 'discussed';
            existing.discussed_at = new Date().toISOString();
            if (outcome !== undefined && outcome !== null) existing.outcome = outcome;
            await putInStore(STORES.DISCUSSIONS, existing);
            this._debounceDiscussionSync();
            return existing;
        },

        reopenDiscussion: async function(id) {
            await this._beforeWrite('discussion');
            const existing = await getFromStore(STORES.DISCUSSIONS, id);
            if (!existing) return null;
            existing.status = 'open';
            existing.discussed_at = null;
            await putInStore(STORES.DISCUSSIONS, existing);
            this._debounceDiscussionSync();
            return existing;
        },

        deleteDiscussion: async function(id) {
            await this._beforeWrite('discussion');
            await deleteFromStore(STORES.DISCUSSIONS, id);
            this._debounceDiscussionSync();
            return { status: 'ok' };
        },

        // Reorder many discussions in one bulk write (one transaction, one sync),
        // so dragging in a long list doesn't fan out into N serial transactions.
        reorderDiscussions: async function(orderedIds) {
            await this._beforeWrite('discussion');
            const all = await getAllFromStore(STORES.DISCUSSIONS);
            const byId = {};
            all.forEach(d => { byId[d.id] = d; });
            const updated = [];
            orderedIds.forEach((id, i) => {
                if (byId[id]) { byId[id].sort_order = i; updated.push(byId[id]); }
            });
            if (updated.length) {
                await bulkPut({ [STORES.DISCUSSIONS]: updated });
                this._debounceDiscussionSync();
            }
            return { status: 'ok' };
        },

        // Discussions Sync (debounced push of local changes to the cloud backend)

        _discussionSyncTimer: null,
        _discussionSyncFailures: 0,

        _debounceDiscussionSync: function() {
            if (this._discussionSyncTimer) clearTimeout(this._discussionSyncTimer);
            if (!state.authStatus || !state.authStatus.logged_in) return;
            // Mark pending even while offline so a later cloud refresh/load won't
            // clobber the unsynced edit; the 'online' handler flushes it on reconnect.
            this._discussionSyncPending = true;
            if (!state.isOnline) return;
            this._discussionSyncTimer = setTimeout(() => this.syncDiscussionsToCloud(), DISCUSSION_SYNC_DEBOUNCE_MS);
        },

        syncDiscussionsToCloud: async function() {
            this._discussionSyncTimer = null;
            if (!state.authStatus || !state.authStatus.logged_in || !state.isOnline) return;
            try {
                const pushed = await this._pushDocument('discussion');
                if (!pushed) return;
                const { doc, settled } = pushed;
                this._lastDiscussionSignature = this._discussionSignature(doc.discussions);
                if (!this._discussionSyncTimer && settled) await this._setPending('discussion', false);
                this._discussionSyncFailures = 0;
            } catch (e) {
                this._discussionSyncFailures = (this._discussionSyncFailures || 0) + 1;
                const delay = global.AcquacottaUtils.syncRetryDelay(this._discussionSyncFailures);
                console.error(`Discussion sync to cloud failed, retrying in ${Math.round(delay / 1000)}s:`, e);
                if (!this._discussionSyncTimer) {
                    this._discussionSyncTimer = setTimeout(() => this.syncDiscussionsToCloud(), delay);
                }
            }
        },

        // Stable fingerprint of the discussion document, used to detect out-of-band
        // (e.g. MCP-made) changes without re-rendering on every poll.
        _discussionSignature: function(discussions) {
            const rows = discussions
                .map(d => [d.id, d.status, d.person, d.topic, d.context, (d.talking_points || []).join('|'), d.priority, d.outcome, d.source, d.due_date, d.sort_order])
                .sort((a, b) => (a[0] < b[0] ? -1 : 1));
            return JSON.stringify(rows);
        },

        seedDiscussionSignature: async function() {
            const discussions = await getAllFromStore(STORES.DISCUSSIONS);
            this._lastDiscussionSignature = this._discussionSignature(discussions);
        },

        refreshDiscussionsFromCloudIfChanged: async function() {
            if (!state.authStatus || !state.authStatus.logged_in || !state.isOnline) return false;
            if (this._discussionSyncPending) return false;  // don't stomp an unsynced local edit
            const generation = state.cacheGeneration;
            try {
                const res = await authenticatedFetch('/api/discussions/sync');
                if (!res.ok) return false;
                // A local edit may have started while the request was in flight; if so,
                // its debounced push owns the truth — don't overwrite it with this
                // (now stale) snapshot. Re-check after awaiting the response.
                if (this._discussionSyncPending) return false;
                const payload = await res.json();
                const remote = payload.discussions || [];
                const sig = this._discussionSignature(remote);
                if (sig === this._lastDiscussionSignature) return false;
                if (await this._emptyOverLocal('discussion', payload)) return false;

                const local = await getAllFromStore(STORES.DISCUSSIONS);
                // Final guard: a local edit may have landed during the reads above.
                if (this._discussionSyncPending) return false;
                const remoteIds = new Set(remote.map(d => d.id));
                const toDelete = local.filter(d => !remoteIds.has(d.id)).map(d => d.id);
                sameAccount(generation);
                await bulkDelete(STORES.DISCUSSIONS, toDelete);  // one transaction, not N
                sameAccount(generation);
                await bulkPut({ [STORES.DISCUSSIONS]: remote });
                sameAccount(generation);
                await this._saveBase('discussion', payload);
                this._lastDiscussionSignature = sig;
                return true;
            } catch (e) {
                console.error('Discussion refresh check failed:', e);
                return false;
            }
        },

        loadDiscussionsFromCloud: async function() {
            return this._settleLoad('discussion', () => this._loadDiscussionsFromCloud());
        },

        _loadDiscussionsFromCloud: async function() {
            if (!state.authStatus || !state.authStatus.logged_in || !state.isOnline) return false;
            if (this._discussionSyncPending) return false;  // don't clobber an unsynced local edit
            const generation = state.cacheGeneration;
            try {
                const res = await authenticatedFetch('/api/discussions/sync');
                if (!res.ok) return false;
                if (this._discussionSyncPending) return false;  // re-check after the await
                const payload = await res.json();
                if (await this._emptyOverLocal('discussion', payload)) return false;
                const remote = payload.discussions || [];
                // Full replace: drop local records the cloud no longer has (deleted on
                // another device / via MCP) so a stale copy can't be resurrected on the
                // next push, then write the remote set — one bulk delete + one bulk put.
                const local = await getAllFromStore(STORES.DISCUSSIONS);
                // Final guard: a local edit may have landed during the reads above.
                if (this._discussionSyncPending) return false;
                const remoteIds = new Set(remote.map(d => d.id));
                const toDelete = local.filter(d => !remoteIds.has(d.id)).map(d => d.id);
                sameAccount(generation);
                await bulkDelete(STORES.DISCUSSIONS, toDelete);
                sameAccount(generation);
                await bulkPut({ [STORES.DISCUSSIONS]: remote });
                sameAccount(generation);
                await this._saveBase('discussion', payload);
                return true;
            } catch (e) {
                console.error('Discussion load from cloud failed:', e);
                return false;
            }
        },
    });
})(this);
