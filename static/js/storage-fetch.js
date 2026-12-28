/**
 * Requests to the server carrying the signed-in account's credentials.
 *
 * Part of the Storage layer; storage.js explains how the files fit together.
 */

(function(global) {
    'use strict';

    const parts = global.StorageParts;
    const {
        STORES, BACKEND_CREDENTIAL_FIELDS, state, getFromStore, deleteFromStore,
    } = parts;

    /**
     * Load OAuth credentials from IndexedDB
     */
    async function loadCredentials() {
        try {
            const creds = await getFromStore(STORES.AUTH, 'credentials');
            if (creds) {
                state.storedCredentials = creds;
                return creds;
            }
        } catch (e) {
            console.error('Error loading credentials:', e);
        }
        return null;
    }

    /**
     * Clear OAuth credentials (logout)
     */
    async function clearCredentials() {
        state.storedCredentials = null;
        // Rethrow so logout() knows the IndexedDB delete didn't happen — otherwise a
        // failed delete here leaves stale credentials that loadCredentials() would
        // read back as "still logged in" on the next page load.
        await deleteFromStore(STORES.AUTH, 'credentials');
    }

    /**
     * Make authenticated API call with stored credentials
     * Spreadsheet ID comes from SETTINGS (persistent), credentials from AUTH (ephemeral)
     */
    function _buildCredentialsPayload() {
        const payload = {
            token: state.storedCredentials.token,
            refresh_token: state.storedCredentials.refresh_token,
            token_uri: state.storedCredentials.token_uri,
            client_id: state.storedCredentials.client_id,
            client_secret: state.storedCredentials.client_secret,
            scopes: state.storedCredentials.scopes,
            user_email: state.storedCredentials.user_email,
        };
        // Non-Google backend credentials (e.g. the linked pCloud token), if any
        for (const field of BACKEND_CREDENTIAL_FIELDS) {
            if (state.storedCredentials[field]) payload[field] = state.storedCredentials[field];
        }
        // Include all cached location fields (spreadsheet_id, folder_id, etc.)
        Object.assign(payload, state.cachedLocationFields);
        return payload;
    }

    async function authenticatedFetch(url, options = {}) {
        if (!state.storedCredentials) {
            throw new Error('Not logged in');
        }
        const hasLocation = Object.values(state.cachedLocationFields).some(v => v);
        if (!hasLocation) {
            throw new Error('No storage location configured');
        }

        const method = (options.method || 'GET').toUpperCase();

        if (method === 'GET' || method === 'DELETE') {
            options.headers = options.headers || {};
            options.headers['X-Credentials'] = btoa(JSON.stringify(_buildCredentialsPayload()));
        } else {
            options.headers = options.headers || {};
            options.headers['Content-Type'] = 'application/json';
            const body = options.body ? JSON.parse(options.body) : {};
            body._credentials = _buildCredentialsPayload();
            options.body = JSON.stringify(body);
        }

        return fetch(url, options);
    }

    function authenticatedFetchRaw(url, options = {}) {
        return fetch(url, options);
    }

    // Pull the server's JSON {error} message off a failed response, falling back to
    // the HTTP status. Only parses JSON when the server says it's JSON (our API
    // always does), so there's no error to swallow on a non-JSON body.
    async function apiErrorMessage(res) {
        if ((res.headers.get('content-type') || '').includes('application/json')) {
            const body = await res.json();
            if (body && body.error) return body.error;
        }
        return `HTTP ${res.status}`;
    }

    /**
     * Fetch a /api/plugins endpoint with the user's credentials attached.
     *
     * These endpoints resolve the per-user storage backend from the request
     * credentials (spec 007). A bare fetch() leaves the server unable to tell who
     * is asking, so it answers with the default backend and rejects the storage
     * toggle as unauthenticated. Unlike authenticatedFetch this does not require a
     * storage location: switching backends is exactly the moment the new backend
     * has no location yet. Logged-out callers still get a valid generic answer,
     * which is what the pre-login settings view renders.
     */
    function pluginFetch(url, options = {}) {
        if (!state.storedCredentials) return fetch(url, options);

        const payload = _buildCredentialsPayload();
        const method = (options.method || 'GET').toUpperCase();
        options.headers = options.headers || {};

        if (method === 'GET' || method === 'DELETE') {
            options.headers['X-Credentials'] = btoa(JSON.stringify(payload));
        } else {
            options.headers['Content-Type'] = 'application/json';
            const body = options.body ? JSON.parse(options.body) : {};
            body._credentials = payload;
            options.body = JSON.stringify(body);
        }
        return fetch(url, options);
    }

    Object.assign(parts, {
        loadCredentials, clearCredentials, authenticatedFetch, authenticatedFetchRaw,
        apiErrorMessage, pluginFetch,
    });

    Object.assign(parts.api, {
        /**
         * Fetch a /api/plugins endpoint with the user's credentials attached.
         *
         * These endpoints resolve the per-user storage backend from the request
         * credentials (spec 007). A bare fetch() leaves the server unable to tell
         * who is asking, so it answers with the default backend and rejects the
         * storage toggle as unauthenticated. Unlike authenticatedFetch this does
         * not require a storage location: switching backends is exactly the moment
         * the new backend has no location yet. Logged-out callers still get a valid
         * generic answer, which is what the pre-login settings view renders.
         */
        pluginFetch: function(url, options = {}) {
            return pluginFetch(url, options);
        },

        /**
         * Make authenticated fetch request (includes credentials)
         * @param {string} url - URL to fetch
         * @param {object} options - Fetch options
         * @returns {Promise<Response>}
         */
        authenticatedFetch: authenticatedFetch,
    });
})(this);
