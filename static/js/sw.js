// Acquacotta service worker: network first, the last good copy when offline.
//
// Chrome requires a service worker with a fetch handler before it offers to
// install the app, and only an installed app appears in Android's share sheet.
// It also keeps the app shell (the page, its scripts, icons) so the app opens on
// a plane: every GET goes to the network first, exactly as if there were no
// worker, so a deploy is live on the next load; only when the network fails (or
// a page takes too long to answer) is the copy from the last good load served.
// API, auth and MCP calls are never cached; the data itself lives in IndexedDB
// (storage.js).

const SHELL_CACHE = 'acquacotta-shell-v1';
const NEVER_CACHED = /^\/(api|auth|mcp|login|logout|oauth)/;
const PAGE_TIMEOUT_MS = 4000;  // a page slower than this on lie-fi falls back to the copy

self.addEventListener('install', () => self.skipWaiting());

self.addEventListener('activate', (event) => {
    event.waitUntil((async () => {
        for (const key of await caches.keys()) {
            if (key !== SHELL_CACHE) await caches.delete(key);
        }
        await self.clients.claim();
    })());
});

async function networkFirst(request) {
    const cache = await caches.open(SHELL_CACHE);
    const network = fetch(request).then((response) => {
        if (response.ok || response.type === 'opaque') cache.put(request, response.clone());
        return response;
    });
    // Only a page is raced against the clock; a script or icon just waits.
    const answered = request.mode === 'navigate'
        ? Promise.race([network, new Promise((_, reject) => setTimeout(() => reject(new Error('slow network')), PAGE_TIMEOUT_MS))])
        : network;
    try {
        return await answered;
    } catch (err) {
        const cached = await cache.match(request, { ignoreSearch: request.mode === 'navigate' });
        if (cached) return cached;
        return network;  // nothing kept: let the real failure (or the slow answer) through
    }
}

self.addEventListener('fetch', (event) => {
    const url = new URL(event.request.url);
    // Cross-origin: the CDN's scripts, styles and fonts are kept like the shell
    // (the page needs them on a plane); everything else, Google sign-in included,
    // never touches the worker.
    if (url.origin !== self.location.origin) {
        if (event.request.method === 'GET' && ['script', 'style', 'font'].includes(event.request.destination)
                && !/google|gstatic/.test(url.hostname)) {
            event.respondWith(networkFirst(event.request));
        }
        return;
    }
    if (event.request.method !== 'GET' || NEVER_CACHED.test(url.pathname)) {
        event.respondWith(fetch(event.request));
        return;
    }
    event.respondWith(networkFirst(event.request));
});
