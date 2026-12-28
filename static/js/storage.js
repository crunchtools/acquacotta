/**
 * Acquacotta Storage Layer - IndexedDB Implementation
 *
 * Provides a unified interface for data storage using IndexedDB:
 * - Demo mode: Browser IndexedDB only
 * - Logged in: Browser IndexedDB + sync to/from Google Sheets
 *
 * The server is stateless - it only proxies API calls to Google Sheets.
 * All user data lives in the browser's IndexedDB and optionally in their Google Sheets.
 *
 * The layer is split by area into the storage-*.js files, loaded in the order
 * index.html lists them. They share helpers and state through StorageParts
 * (storage-db.js sets it up), and each adds its methods to StorageParts.api.
 * This file loads last and publishes the result as window.Storage, the only
 * name the rest of the app uses.
 *
 * Credit: kirkjerk (original idea for browser-side storage)
 */

(function(global) {
    'use strict';

    const Storage = global.StorageParts.api;

    // Export
    if (typeof window !== 'undefined') {
        window.Storage = Storage;
    }

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = Storage;
    }

})(this);
